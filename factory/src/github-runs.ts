// The questions of a test run on GitHub's machines (src/execution/github-tests.ts), answered with plain
// values: a workflow's runs of a commit, a run's jobs with their steps, the end of a job's log, and the
// branches of a prefix; and the deletion of such a branch. Requests go through the host's client of
// src/forge.ts (its token only to its own host). A log is the one download from another host: its
// address comes from GitHub's redirect, and it is fetched without the token, no further redirect followed.
// Every failure rejects with a FactoryError without the token or a log's address. An answer of another
// shape than expected is a failure too, never read as "none".
import { FactoryError } from './errors.js';
import { asRecord, type Forge, type ForgeChoice, forgeOfChoice, HostClient, isSecure } from './forge.js';
import { KeptOutput } from './test-command.js';

// How long the download of a log may take.
const LOG_TIMEOUT_MS = 60_000;
// The entries GitHub gives in one page; no question here reads a second one.
export const PAGE_SIZE = 100;
// What is kept of a log: its end.
const LOG_BYTES = 64 * 1024;

export interface WorkflowRun {
  id: number;
  // GitHub's word: queued, waiting, in_progress, completed, ...
  status: string;
  // How a completed run ended (success, failure, cancelled, ...); null before.
  conclusion: string | null;
  url: string;
}

export interface RunJob {
  id: number;
  name: string;
  // How the job ended; null while it has no end yet.
  conclusion: string | null;
  // How long it ran; null while it has no end yet.
  ms: number | null;
  // Its steps in order, each with how it ended (null: not yet).
  steps: Array<{ name: string; conclusion: string | null }>;
}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isEnd = (value: unknown): value is string | null => value === null || isText(value);
// A run's address as text and events may show it: a secure URL (isSecure) in visible ASCII characters.
function isAddress(value: unknown): value is string {
  const url = isText(value) && /^[\x21-\x7e]+$/u.test(value) ? URL.parse(value) : null;
  return url !== null && isSecure(url);
}
const distinct = (ids: readonly unknown[]): boolean => new Set(ids).size === ids.length;

export class GithubRuns {
  readonly #client: HostClient;
  readonly #base: string;
  readonly #forge: Forge;

  constructor(choice: Extract<ForgeChoice, { ok: true }>) {
    this.#client = new HostClient(choice, 'GitHub');
    this.#base = `/repos/${choice.path.split('/').map(encodeURIComponent).join('/')}`;
    this.#forge = forgeOfChoice(choice);
  }

  // The runs of the workflow file for the commit that a push started, the newest first. A list that is not
  // all of them (GitHub names another number, or a run twice) is a failed question: a run that it leaves
  // out before the push would look like a new one after it.
  async runs(workflow: string, commit: string, signal: AbortSignal): Promise<WorkflowRun[]> {
    const what = 'list the runs of the commit';
    const query = new URLSearchParams({ head_sha: commit, event: 'push', per_page: String(PAGE_SIZE) });
    const data = asRecord(await this.#get(`/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`, what, signal));
    const entries = this.#entries(data.workflow_runs, what);
    if (data.total_count !== entries.length || !distinct(entries.map(({ id }) => id))) {
      throw this.#unknown(what);
    }
    return entries.flatMap(({ id, status, conclusion, html_url: url, head_sha: sha, event }) => {
      if (!isId(id) || !isText(status) || !isEnd(conclusion) || !isAddress(url) || !isText(sha) || !isText(event)) {
        throw this.#unknown(what);
      }
      return sha === commit && event === 'push' ? [{ id, status, conclusion, url }] : [];
    }).sort((a, b) => b.id - a.id);
  }

  // The jobs of a run's latest attempt; total: how many it has, which may be more than the PAGE_SIZE given.
  // A job named twice, or one that has an end but is not completed, is a failed question.
  async jobs(run: number, signal: AbortSignal): Promise<{ total: number; jobs: RunJob[] }> {
    const what = 'list the jobs of the run';
    const data = asRecord(await this.#get(`/actions/runs/${run}/jobs?per_page=${PAGE_SIZE}`, what, signal));
    const { total_count: total } = data;
    const jobs = this.#entries(data.jobs, what).map(({ id, name, status, conclusion, started_at: from, completed_at: to, steps }): RunJob => {
      if (!isId(id) || !isText(name) || !isText(status) || !isEnd(conclusion) || (conclusion !== null && status !== 'completed')) {
        throw this.#unknown(what);
      }
      const ms = conclusion === null || to === null ? null : Date.parse(String(to)) - Date.parse(String(from));
      if (Number.isNaN(ms)) {
        throw this.#unknown(what);
      }
      return {
        id, name, conclusion: ms === null ? null : conclusion, ms,
        // GitHub's own description lets a job come without steps: no step of it is known to have failed then.
        steps: (steps === undefined ? [] : this.#entries(steps, what)).map((step) => {
          if (!isText(step.name) || !isEnd(step.conclusion)) {
            throw this.#unknown(what);
          }
          return { name: step.name, conclusion: step.conclusion };
        }),
      };
    });
    if (typeof total !== 'number' || !Number.isInteger(total) || jobs.length !== Math.min(total, PAGE_SIZE) || !distinct(jobs.map(({ id }) => id))) {
      throw this.#unknown(what);
    }
    return { total, jobs };
  }

  // The last LOG_BYTES of a job's log, in whole lines and without colours; cut: the log is longer.
  async log(job: number, signal: AbortSignal): Promise<{ text: string; cut: boolean }> {
    const address = await this.#client.redirect(`${this.#base}/actions/jobs/${job}/logs`, signal);
    const timeout = AbortSignal.timeout(LOG_TIMEOUT_MS);
    const kept = new KeptOutput(0, LOG_BYTES);
    try {
      const response = await fetch(address, { redirect: 'manual', signal: AbortSignal.any([signal, timeout]) });
      if (response.status !== 200 || response.body === null) {
        await response.body?.cancel();
        throw new FactoryError('mr_host_error', `the download of the log answered HTTP ${response.status}`);
      }
      for await (const chunk of response.body) {
        kept.push(Buffer.from(chunk));
      }
    } catch (error) {
      if (error instanceof FactoryError) {
        throw error;
      }
      // Never the error's own words, which may name the address.
      const code = (error as { cause?: { code?: unknown } }).cause?.code;
      throw new FactoryError('mr_host_unreachable', `the log could not be downloaded${timeout.aborted ? ` within ${LOG_TIMEOUT_MS / 1000} s` : typeof code === 'string' ? ` (${code})` : ''}`);
    }
    const text = kept.text();
    // KeptOutput says on a line of its own, the first one here, what it left out.
    return { text: kept.truncated ? text.slice(text.indexOf('\n') + 1) : text, cut: kept.truncated };
  }

  // The branches whose names begin with the prefix, each with the commit it is on; none is an empty list.
  async branches(prefix: string, signal: AbortSignal): Promise<Array<{ name: string; commit: string }>> {
    const what = 'list the branches of the ticket';
    const refs = await this.#get(`/git/matching-refs/heads/${prefix.split('/').map(encodeURIComponent).join('/')}`, what, signal);
    return this.#entries(refs, what).map(({ ref, object }) => {
      const { sha } = asRecord(object);
      if (!isText(ref) || !ref.startsWith('refs/heads/') || !isText(sha)) {
        throw this.#unknown(what);
      }
      return { name: ref.slice('refs/heads/'.length), commit: sha };
    });
  }

  // 'gone' when GitHub has no such branch.
  deleteBranch(branch: string, signal: AbortSignal): Promise<'deleted' | 'gone'> {
    return this.#forge.deleteBranch(branch, { signal });
  }

  async #get(path: string, what: string, signal: AbortSignal): Promise<unknown> {
    return this.#client.expect(await this.#client.request('GET', `${this.#base}${path}`, undefined, signal), what, 200);
  }

  // A list of objects, or a failed question.
  #entries(value: unknown, what: string): Array<Record<string, unknown>> {
    if (!Array.isArray(value) || value.some((entry) => entry === null || typeof entry !== 'object' || Array.isArray(entry))) {
      throw this.#unknown(what);
    }
    return value as Array<Record<string, unknown>>;
  }

  #unknown(what: string): FactoryError {
    return new FactoryError('mr_host_error', `GitHub answered in an unknown form when asked to ${what}`);
  }
}
