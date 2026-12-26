// Runs whole-test.yml from a temporary branch. Push scope is in ADR 0006, “What it approves”.
// Check the change before contacting GitHub about its branch or commit.
// Attempt branch deletion before returning the result. Saving the result first risks stranding
// the branch on a crash. Deleting first can cost another run if the result is never saved.
// Fixed commit metadata lets a retry find a surviving branch and run.
import { FactoryError } from '../errors.js';
import { chooseForge, type ForgeChoice } from '../forge.js';
import { runGit } from '../git.js';
import { GithubRuns, PAGE_SIZE, type RunJob, type WorkflowRun } from '../github-runs.js';
import { commitsToCheck, guardMessage, scanBranch, scanCommits } from '../guard.js';
import { pause } from '../host-lock.js';
import type { Job } from '../jobs.js';
import { type CheckWorktreeOptions, GIT_TIMEOUT_MS, MERGE_IDENTITY } from '../merge-check.js';
import { gitFailure, originUrl, pushBranch, refuseGuardedLfs } from '../mr.js';
import type { Workspace } from '../registry.js';
import { durationText, FIX_TAIL_BYTES, FIX_TAIL_LINES, type GithubRun, lastLines, type MergedInto, type TestsRecord } from '../test-command.js';
import { GIT_LOCK_WAIT_MS, gitLockWithin } from './landing-turn.js';
import { guardTermsOf } from './mr-guards.js';
import type { LockPort, SettingsPort } from './ports.js';

const WORKFLOW_FILE = 'whole-test.yml';
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
const MAX_REASON = 300;
const MAX_NAME = 60;
const MAX_NAMED = 5;

// All waits are in milliseconds.
export interface GithubWaits {
  ask: number; // Between polls.
  noRun: number; // From polling start, with no run found.
  noAnswer: number; // Since the last usable answer.
  noMachine: number; // From polling start, while queued.
  deleteBranch: number;
  deleteRef: number; // Includes the Git lock wait.
}

const GITHUB_WAITS: GithubWaits = { ask: 15_000, noRun: 3 * 60_000, noAnswer: 5 * 60_000, noMachine: 20 * 60_000, deleteBranch: 8000, deleteRef: 3000 };

export interface GithubTestsPorts {
  locks: LockPort;
  settings: SettingsPort;
  gitLockWaitMs?: number;
}

export interface GithubTestsRun {
  job: Job;
  workspace: Workspace;
  command: string;
  cwd: string;
  merged?: MergedInto | undefined;
  tree: string | undefined;
  // Before or during hooks require local tests.
  hooks: boolean;
  // Starts when the run is first seen and includes GitHub's queue.
  timeoutMs: number;
  signal: AbortSignal;
  // Report waiting after looking for leftovers, before pushing or watching a reused branch.
  // Report each new run ID as a start. Its timestamp is in milliseconds.
  onWaiting: () => Promise<void>;
  onStarted: (at: number, github: GithubRun) => Promise<void>;
}

// A here result gives a one-line fallback reason and the last observed run URL, if any.
// An ended record leaves tree and merge metadata to the caller.
export type GithubTestsEnd =
  | { kind: 'aborted' }
  | { kind: 'here'; reason: string; url?: string }
  | { kind: 'ended'; record: TestsRecord };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// eslint-disable-next-line no-control-regex
const oneLine = (text: string): string => text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim();

function reasonOf(text: string, max = MAX_REASON): string {
  const line = (text.split('\n').map(oneLine).find((each) => each !== '') ?? 'no reason given').replace(/\.+$/u, '');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

class Here extends Error {}

// Keep the commit reproducible and unsigned so a retry can find the same temporary branch.
export async function changeCommit(options: Pick<CheckWorktreeOptions, 'checkout' | 'gitLocked' | 'signal'>, tree: string, parent: string, message: string): Promise<string> {
  const args = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit-tree', '--no-gpg-sign', tree, '-p', parent, '-m', message];
  const made = await options.gitLocked(() => runGit(options.checkout, args, 1024 * 1024, GIT_TIMEOUT_MS, MERGE_IDENTITY, undefined, options.signal));
  if (options.signal.aborted) {
    throw new Error('the run was cancelled');
  }
  const commit = made.stdout.toString('utf8').trim();
  if (made.code !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit)) {
    throw new Error(`the change could not be made a commit: ${made.code === null ? `git commit-tree did not finish within ${durationText(GIT_TIMEOUT_MS)}` : made.code !== 0 ? gitFailure(args, made) : 'git commit-tree named no commit'}`);
  }
  return commit;
}

export const changeMessage = ({ ticket, iteration }: Pick<Job, 'ticket' | 'iteration'>): string => `tests of ${ticket}, iteration ${iteration}`;

// A GitHub attempt without a test result returns `here` for local tests, or `aborted` on cancel.
// Only an event write error rejects, after an attempt to delete the branch.
export async function testsOnGithub(ports: GithubTestsPorts, run: GithubTestsRun, waits: Partial<GithubWaits> = {}): Promise<GithubTestsEnd> {
  return new GithubTry(ports, run, { ...GITHUB_WAITS, ...waits }).end();
}

class GithubTry {
  readonly #ports: GithubTestsPorts;
  readonly #run: GithubTestsRun;
  readonly #waits: GithubWaits;
  #runs: GithubRuns | undefined;
  // Set as soon as origin might have the branch, even if the push fails.
  #branch: string | undefined;
  #started: { id: number; at: number; github: GithubRun } | undefined;
  #deadline: number | undefined;
  // Polling starts this clock even when reusing a branch.
  #answered = 0;
  #untold: { error: unknown } | undefined;

  constructor(ports: GithubTestsPorts, run: GithubTestsRun, waits: GithubWaits) {
    this.#ports = ports;
    this.#run = run;
    this.#waits = waits;
  }

  async end(): Promise<GithubTestsEnd> {
    let end: GithubTestsEnd;
    try {
      end = { kind: 'ended', record: await this.#record() };
    } catch (error) {
      end = { kind: 'here', reason: reasonOf(messageOf(error)), ...(this.#started !== undefined ? { url: this.#started.github.url } : {}) };
    }
    if (this.#branch !== undefined) {
      await this.#drop(this.#branch);
    }
    if (this.#untold !== undefined) {
      throw this.#untold.error;
    }
    return this.#run.signal.aborted ? { kind: 'aborted' } : end;
  }

  async #record(): Promise<TestsRecord> {
    const { job, signal } = this.#run;
    const runs = (this.#runs = new GithubRuns(await this.#github()));
    const made = await this.#commits();
    const commit = made.at(-1)!;
    const branch = `sf-tests/${job.ticket}-${commit.slice(0, 12)}`;
    await this.#guard(made, branch);
    const left = await this.#leftovers(runs, branch, commit);
    // Ignore old runs after a fresh push. GitHub keeps listing them for the same commit.
    const old = left ? [] : (await runs.runs(WORKFLOW_FILE, commit, signal)).map(({ id }) => id);
    await this.#tell(this.#run.onWaiting());
    if (!left) {
      await this.#push(branch, commit);
    }
    const { over, at } = await this.#watch(runs, commit, old);
    return this.#judge(runs, over, at);
  }

  async #github(): Promise<Extract<ForgeChoice, { ok: true }>> {
    const { job, workspace, hooks, tree } = this.#run;
    if (hooks) {
      throw new Here('the step has hooks, which run on this machine only');
    }
    const choice = chooseForge(await originUrl(workspace.workCheckout), this.#ports.settings.config.forge);
    if (choice.kind === 'gitlab') {
      throw new Here('the origin is not on github.com');
    }
    if (!choice.ok) {
      throw new Here(choice.reason);
    }
    if (tree === undefined || job.base_commit === null) {
      throw new Here('the tree of the change is not known');
    }
    if (job.builds_on !== null) {
      throw new Here('the change builds on another ticket');
    }
    return choice;
  }

  // A change to .github can change the workflow that runs the tests.
  async #commits(): Promise<string[]> {
    const { job, workspace: { name, workCheckout: checkout }, cwd, merged, tree, signal } = this.#run;
    let made: string[];
    if (merged === undefined) {
      made = [await changeCommit({ checkout, signal, gitLocked: (work) => this.#gitLock().gitLocked(name, work) }, tree!, job.base_commit!, changeMessage(job))];
    } else {
      made = (await this.#git(cwd, ['rev-parse', '--verify', 'HEAD^2^{commit}'])).concat(await this.#git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']));
    }
    const commit = made.at(-1)!;
    if ((await commitsToCheck(checkout, { rev: commit, remote: 'origin', history: false })).some((each) => !made.includes(each))) {
      throw new Here('the change stands on a commit that origin does not have');
    }
    const entry = async (at: string, path: string): Promise<string> => (await this.#git(checkout, ['ls-tree', '--full-tree', at, '--', path])).join('\n');
    if ((await entry(commit, '.github')) !== (await entry(merged?.commit ?? job.base_commit!, '.github'))) {
      throw new Here('the change touches .github');
    }
    if (!/^100\d{3} blob /u.test(await entry(commit, WORKFLOW_PATH))) {
      throw new Here(`the change has no ${WORKFLOW_PATH}`);
    }
    return made;
  }

  async #git(cwd: string, args: string[]): Promise<string[]> {
    const result = await runGit(cwd, args, 1024 * 1024, GIT_TIMEOUT_MS, {}, undefined, this.#run.signal);
    if (result.code !== 0) {
      throw new Here(gitFailure(args, result));
    }
    return result.stdout.toString('utf8').split('\n').filter((line) => line !== '');
  }

  // Scan the made commits explicitly. A leftover tracking ref could hide them from commitsToCheck.
  async #guard(made: readonly string[], branch: string): Promise<void> {
    const { job, workspace } = this.#run;
    const refused = (message: string): Here => new Here(`the guard refuses the push: ${message}`);
    let found: string | undefined;
    try {
      const { terms, guarded } = await guardTermsOf(this.#ports.settings, workspace);
      if (guarded) {
        await refuseGuardedLfs(workspace.workCheckout, job.base, made.at(-1)!);
      }
      const hits = [...(await scanCommits(workspace.workCheckout, made, terms)), ...scanBranch(branch, terms)];
      found = hits.length > 0 ? guardMessage(hits, terms) : undefined;
    } catch (error) {
      throw refused(messageOf(error));
    }
    if (found !== undefined) {
      throw refused(found);
    }
  }

  // Match exactly 12 hex digits after the ticket prefix so cleanup skips longer ticket names.
  // Reuse a matching branch only if its full commit ID agrees.
  async #leftovers(runs: GithubRuns, branch: string, commit: string): Promise<boolean> {
    const { job: { ticket }, signal } = this.#run;
    const prefix = `sf-tests/${ticket}-`;
    const mine = (await runs.branches(prefix, signal)).filter(({ name }) => name.startsWith(prefix) && /^[0-9a-f]{12}$/u.test(name.slice(prefix.length)));
    const left = mine.some((each) => each.name === branch && each.commit === commit);
    if (left) {
      this.#branch = branch;
    }
    for (const { name } of mine) {
      if (!(left && name === branch) && !signal.aborted) {
        await this.#drop(name, signal);
      }
    }
    return left;
  }

  // Push only the branch. The guard has not scanned extra refs or submodule pushes.
  // An abort waits for a push already under way.
  async #push(branch: string, commit: string): Promise<void> {
    const { job, workspace: { name, workCheckout: checkout } } = this.#run;
    const failure = await this.#gitLock().gitLocked(name, () => {
      this.#branch = branch;
      return pushBranch(checkout, branch, job.base, commit, { alone: true });
    });
    if (failure !== undefined) {
      throw new Here(failure.message);
    }
  }

  // A newer run takes over with a fresh deadline. Reject status received after the active deadline.
  async #watch(runs: GithubRuns, commit: string, old: readonly number[]): Promise<{ over: WorkflowRun; at: number }> {
    const { timeoutMs, onStarted } = this.#run;
    const since = (this.#answered = Date.now());
    for (;;) {
      const run = await this.#ask(async (signal) => {
        const newest = (await runs.runs(WORKFLOW_FILE, commit, signal)).find(({ id }) => !old.includes(id));
        if (this.#started !== undefined && (newest === undefined || newest.id < this.#started.id)) {
          throw new Error('the run is no longer listed');
        }
        return newest;
      });
      this.#inTime();
      const at = Date.now();
      if (run === undefined) {
        if (at - since >= this.#waits.noRun) {
          throw new Here(`GitHub started no run within ${durationText(this.#waits.noRun)}`);
        }
      } else {
        if (run.id !== this.#started?.id) {
          const github = { url: run.url, commit };
          this.#started = { id: run.id, at, github };
          this.#deadline = at + timeoutMs;
          await this.#tell(onStarted(at, github));
        }
        if (run.status === 'completed') {
          this.#deadline = undefined;
          return { over: run, at };
        }
        if (run.status !== 'in_progress' && at - since >= this.#waits.noMachine) {
          throw new Here(`GitHub gave the run no machine within ${durationText(this.#waits.noMachine)}`);
        }
      }
      await this.#pause();
    }
  }

  #inTime(): void {
    if (this.#deadline !== undefined && Date.now() >= this.#deadline) {
      throw new Here(`the run was not over within ${durationText(this.#run.timeoutMs)}`);
    }
  }

  // A failure in a workflow's own step takes precedence over setup failures in other jobs.
  async #judge(runs: GithubRuns, over: WorkflowRun, at: number): Promise<TestsRecord> {
    const { total, jobs } = await this.#ask(async (signal) => {
      const answer = await runs.jobs(over.id, signal);
      const open = answer.jobs.find(({ conclusion }) => conclusion === null);
      if (answer.total <= PAGE_SIZE && open !== undefined) {
        throw new Error(`${shortName(open.name)} has no end yet`);
      }
      return answer;
    });
    if (total > PAGE_SIZE) {
      throw new Here(`the run has more than ${PAGE_SIZE} jobs`);
    }
    const failed = jobs.flatMap((job) => {
      const step = job.conclusion === 'failure' ? job.steps.find(({ name, conclusion }) => conclusion === 'failure' && isOwnStep(name)) : undefined;
      return step === undefined ? [] : [{ job, step: shortName(step.name) }];
    });
    if (failed.length > 0) {
      const logs: FailedJob[] = [];
      for (const { job, step } of failed) {
        logs.push({ name: shortName(job.name), step, ...failedPart(await this.#ask((signal) => runs.log(job.id, signal))) });
      }
      return this.#ended(at, over.url, { exit_code: 1, outcome: 'failed', ...failureOutput(logs) }, namesOf(logs.map(({ name }) => name)));
    }
    const other = jobs.find(({ conclusion }) => conclusion !== 'success');
    if (other !== undefined) {
      throw new Here(noResult(other));
    }
    if (over.conclusion !== 'success' || jobs.length === 0) {
      throw new Here(`the run ended as ${shortName(over.conclusion ?? 'nothing')}, and no job says why`);
    }
    const lines = jobs.map((job) => `${shortName(job.name)}: passed in ${durationText(job.ms ?? 0)}`);
    return this.#ended(at, over.url, { exit_code: 0, outcome: 'passed', output: [...lines, over.url, ''].join('\n'), output_truncated: false });
  }

  #ended(at: number, url: string, end: Pick<TestsRecord, 'exit_code' | 'outcome' | 'output' | 'output_truncated'>, failed?: string): TestsRecord {
    const { at: from, github: { commit } } = this.#started!;
    return {
      command: this.#run.command, started_at: new Date(from).toISOString(), ended_at: new Date(at).toISOString(), duration_ms: at - from,
      timed_out: false, ...end, github: { url, commit, ...(failed !== undefined ? { failed } : {}) },
    };
  }

  // One deadline covers retries and requests until GitHub gives a usable answer.
  async #ask<T>(question: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { signal } = this.#run;
    const until = this.#answered + this.#waits.noAnswer;
    let last = 'GitHub did not answer in time';
    for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
      const late = AbortSignal.timeout(left);
      try {
        const answer = await question(AbortSignal.any([signal, late]));
        const at = Date.now();
        if (at < until) {
          this.#answered = at;
          return answer;
        }
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        // Keep the last diagnostic when the deadline itself cut off the request.
        last = late.aborted ? last : messageOf(error);
      }
      await this.#pause(until);
    }
    throw new Here(`no usable answer from GitHub for ${durationText(this.#waits.noAnswer)} (${reasonOf(last, MAX_REASON - 60)})`);
  }

  async #pause(until = Infinity): Promise<void> {
    const left = Math.max(Math.min(until, this.#deadline ?? Infinity) - Date.now(), 0);
    if (!(await pause(Math.min(this.#waits.ask, left), this.#run.signal))) {
      throw new Error('the run was cancelled');
    }
    this.#inTime();
  }

  async #tell(written: Promise<void>): Promise<void> {
    try {
      await written;
    } catch (error) {
      this.#untold = { error };
      throw error;
    }
  }

  #gitLock(): Pick<LockPort, 'gitLocked'> {
    return gitLockWithin(this.#ports.locks, { waitMs: this.#ports.gitLockWaitMs ?? GIT_LOCK_WAIT_MS, signal: this.#run.signal });
  }

  // Bound cleanup so it can finish during runner shutdown. The current branch's cleanup ignores
  // run cancellation. Cleanup of leftovers may be cancelled.
  async #drop(branch: string, signal?: AbortSignal): Promise<void> {
    const { job, workspace: { name, workCheckout: checkout } } = this.#run;
    const { deleteBranch, deleteRef } = this.#waits;
    const failed = (what: string, error: unknown): void => console.error(`${name}/${job.ticket}: ${what} could not be deleted: ${messageOf(error)}`);
    const within = AbortSignal.timeout(deleteBranch);
    try {
      await this.#runs!.deleteBranch(branch, signal === undefined ? within : AbortSignal.any([signal, within]));
    } catch (error) {
      failed(`the temporary branch ${branch} on GitHub`, within.aborted ? new FactoryError('mr_host_unreachable', `GitHub did not answer within ${durationText(deleteBranch)}`) : error);
    }
    const args = ['update-ref', '-d', `refs/remotes/origin/${branch}`];
    const until = Date.now() + deleteRef;
    try {
      const result = await gitLockWithin(this.#ports.locks, { waitMs: deleteRef, signal }).gitLocked(name, () => runGit(checkout, args, 1024 * 1024, Math.max(until - Date.now(), 1)));
      if (result.code !== 0) {
        throw new Error(result.code === null ? `git update-ref did not finish within ${durationText(deleteRef)}` : gitFailure(args, result));
      }
    } catch (error) {
      failed(`the tracking reference of ${branch}`, error);
    }
  }
}

function shortName(name: string): string {
  const line = [...oneLine(name)];
  return line.length > MAX_NAME ? `${line.slice(0, MAX_NAME - 1).join('')}…` : line.join('');
}

function namesOf(names: readonly string[]): string {
  const shown = names.length > MAX_NAMED ? [...names.slice(0, MAX_NAMED), `${names.length - MAX_NAMED} more`] : names;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)!}`;
}

// Treat setup and GitHub's own steps as infrastructure. The space after Post preserves names
// such as Postgres tests.
const isOwnStep = (name: string): boolean => !name.startsWith('Set up') && !name.startsWith('Post ') && name !== 'Complete job';

function noResult({ name, conclusion, steps }: RunJob): string {
  if (conclusion !== 'failure') {
    return `${shortName(name)} ended as ${shortName(conclusion ?? 'nothing')}`;
  }
  const step = steps.find((each) => each.conclusion === 'failure');
  return step === undefined ? `${shortName(name)} failed without a failed step` : `${shortName(name)} failed at "${shortName(step.name)}"`;
}

interface FailedJob {
  name: string;
  step: string;
  text: string;
  cut: boolean; // The beginning of the excerpt is missing.
}

const LINE_START = /^\u{feff}?(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?)?/u;

// Start after the last command group's closing marker, when present.
// Stop before the last error marker if it is at or after the excerpt's start.
function failedPart(log: { text: string; cut: boolean }): { text: string; cut: boolean } {
  const lines = log.text.split('\n').map((line) => line.replace(LINE_START, ''));
  const group = lines.findLastIndex((line) => line.startsWith('##[group]Run '));
  const head = group < 0 ? -1 : lines.findIndex((line, index) => index > group && line.startsWith('##[endgroup]'));
  const error = lines.findLastIndex((line) => line.startsWith('##[error]'));
  return { text: lines.slice(head + 1, error > head ? error : undefined).join('\n').replace(/\n+$/u, ''), cut: head < 0 && log.cut };
}

// Share the Fix section's output budget across distinct failures. Reserve room for headings and
// count omitted jobs when each failure cannot get a useful excerpt.
function failureOutput(jobs: readonly FailedJob[]): Pick<TestsRecord, 'output' | 'output_truncated'> {
  const blocks = new Map<string, FailedJob[]>();
  for (const job of jobs) {
    const key = JSON.stringify([job.step, job.text]);
    blocks.set(key, [...(blocks.get(key) ?? []), job]);
  }
  const all = [...blocks.values()].map((same) => {
    const heading = `${namesOf(same.map(({ name }) => name))}, step ${same[0]!.step}:`;
    // Budget for the newlines around each block.
    return { heading, room: Buffer.byteLength(heading, 'utf8') + 2, text: same[0]!.text, jobs: same.length };
  });
  const shares = (count: number): { lines: number; bytes: number } => {
    const [lines, bytes] = count === all.length ? [0, 0] : [1, OTHERS_BYTES];
    return { lines: Math.floor((FIX_TAIL_LINES - lines) / count) - 2, bytes: Math.floor((FIX_TAIL_BYTES - bytes) / count) };
  };
  const fits = (count: number): boolean => {
    const { lines, bytes } = shares(count);
    return lines >= 1 && all.slice(0, count).every(({ room }) => bytes >= room + MIN_TEXT_BYTES);
  };
  let count = all.length;
  while (count > 1 && !fits(count)) {
    count -= 1;
  }
  const { lines, bytes } = shares(count);
  const others = all.slice(count).reduce((sum, block) => sum + block.jobs, 0);
  let cut = others > 0 || jobs.some((job) => job.cut);
  const parts = all.slice(0, count).map(({ heading, room, text }) => {
    const kept = lastLines(text, lines, bytes - room);
    cut ||= kept !== text;
    return `${heading}\n${kept}`;
  });
  return { output: `${[...parts, ...(others > 0 ? [othersLine(others)] : [])].join('\n\n')}\n`, output_truncated: cut };
}

const MIN_TEXT_BYTES = 80;
const othersLine = (count: number): string => `${count} more failed ${count === 1 ? 'job is' : 'jobs are'} not shown here.`;
const OTHERS_BYTES = 80;
