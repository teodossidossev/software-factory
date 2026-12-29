// The mark of a job before its end: the line on its card of the Board and on its page that says how far
// it is above the usual and what began its later rounds (ADR 0008, "What is unusual"). The jobs to
// compare with are listed and measured at most once a minute, for every workspace together.
import { costSum, type JobCost, keptJobCosts } from './job-cost.js';
import { comparedJobs, isTerminal, jobsToMeasure, type MeasuredJob, type Unusual, unusualJob } from './job-usual.js';
import { type Job, type JobStore, RUNNING_STATES } from './jobs.js';
import { type RoundCause, type RoundCauses, roundCauses } from './round-causes.js';
import { countText, money, tokenText } from './stats.js';

const USUAL_READ_MS = 60_000;
const MEASURED_AT_ONCE = 16;

// In the order of equal numbers.
const CAUSE_WORDS: ReadonlyArray<readonly [Exclude<RoundCause, 'first' | 'unknown'>, string]> = [
  ['review', 'review findings'], ['tests', 'failed tests'], ['message', 'your message'], ['other', 'other'],
];

interface Comparison {
  at: number;
  finished: boolean;
  // Empty after a failure, so that no job has the mark until the next time.
  jobs: Promise<readonly MeasuredJob[]>;
}

function causesText(causes: RoundCauses | undefined): string {
  const number = (cause: RoundCause): number => (causes?.rounds ?? []).filter((round) => round.cause === cause).length;
  const known = CAUSE_WORDS.map(([cause, words]) => ({ n: number(cause), words })).sort((a, b) => b.n - a.n);
  const named = [...known, { n: number('unknown'), words: 'not known' }].filter(({ n }) => n > 0).map(({ n, words }) => `${n} ${words}`);
  return named.length === 0 ? '' : ` · ${named.join(', ')}`;
}

function measuresText({ state, cost, iteration, gate_tokens: tokens }: MeasuredJob, usual: Unusual): string {
  return [
    ...(usual.cost === undefined ? [] : [`${cost.complete ? '' : 'at least '}${money(cost.usd ?? 0)}${RUNNING_STATES.includes(state) ? ' so far' : ''} (usual ${money(usual.cost)})`]),
    ...(usual.iterations === undefined ? [] : [`${iteration} rounds (usual ${countText(usual.iterations)})`]),
    ...(usual.tokens === undefined ? [] : [`${tokenText(tokens)} Codex gate tokens (usual ${tokenText(usual.tokens)})`]),
  ].join('; ');
}

class Usuals {
  readonly #jobs: JobStore;
  #comparison: Comparison | undefined;
  // The words of the causes that were counted for the Board, by workspace and ticket.
  readonly #causes = new Map<string, { run: string; rounds: number; text: string }>();

  constructor(jobs: JobStore) {
    this.#jobs = jobs;
  }

  // The cost and the current records are those that the build has read. The log is read only for a job with
  // a mark whose causes are not kept. Never rejects.
  async onBoard(job: Job, cost: JobCost, current: readonly Job[], events: () => Promise<string>): Promise<string | undefined> {
    const mark = isTerminal(job.state) ? undefined : this.#mark({ ...job, cost }, await this.#compared(current));
    return mark === undefined ? undefined : `${mark}${await this.#boardCauses(job, events)}`;
  }

  // The causes are those of "Rounds and waiting", undefined when there are none or they could not be
  // counted. Never rejects.
  async onPage(job: Job, causes: RoundCauses | undefined): Promise<string | undefined> {
    if (isTerminal(job.state)) {
      return undefined;
    }
    const compared = await this.#compared();
    try {
      const mark = this.#mark({ ...job, cost: costSum(await keptJobCosts(this.#jobs, job.workspace, job.ticket, job)) }, compared);
      return mark === undefined ? undefined : `${mark}${causesText(causes)}`;
    } catch (error) {
      console.error(error);
      return undefined;
    }
  }

  #mark(job: MeasuredJob, compared: readonly MeasuredJob[]): string | undefined {
    const usual = unusualJob(job, compared);
    return usual === undefined ? undefined : `Out of the usual for its ${usual.points === undefined ? 'workspace' : 'size'}: ${measuresText(job, usual)}`;
  }

  // Only a count that succeeded is kept, so a failed one is tried again by the next build.
  async #boardCauses(job: Job, events: () => Promise<string>): Promise<string> {
    const key = `${job.workspace}/${job.ticket}`;
    const kept = this.#causes.get(key);
    if (kept !== undefined && kept.run === job.created_at && kept.rounds === job.iteration) {
      return kept.text;
    }
    try {
      const text = causesText(await roundCauses(this.#jobs, job.workspace, job.ticket, job, await events()));
      this.#causes.set(key, { run: job.created_at, rounds: job.iteration, text });
      return text;
    } catch (error) {
      console.error(error);
      return '';
    }
  }

  // Builds that come while the jobs are listed and measured wait for the same ones.
  #compared(current?: readonly Job[]): Promise<readonly MeasuredJob[]> {
    const at = Date.now();
    if (this.#comparison === undefined || (this.#comparison.finished && at - this.#comparison.at >= USUAL_READ_MS)) {
      const comparison: Comparison = { at, finished: false, jobs: Promise.resolve([]) };
      comparison.jobs = this.#measure(current).catch((error: unknown) => {
        console.error(error);
        return [];
      }).finally(() => {
        comparison.finished = true;
      });
      this.#comparison = comparison;
    }
    return this.#comparison.jobs;
  }

  // The finished jobs to compare with, in the workspaces that have a job before its end. A job whose record
  // cannot be read is left out.
  async #measure(current?: readonly Job[]): Promise<MeasuredJob[]> {
    const dirs = (await this.#jobs.listAll(current)).flatMap(({ job, ...dir }) => (job === undefined ? [] : [{ ...dir, job }]));
    const workspaces = new Set(dirs.filter(({ archived, job }) => !archived && !isTerminal(job.state)).map(({ workspace }) => workspace));
    const chosen = [...workspaces].flatMap((workspace) => {
      const own = dirs.filter((dir) => dir.workspace === workspace);
      const wanted = new Set(jobsToMeasure(own.map(({ job }) => job)));
      return own.filter(({ job }) => wanted.has(job));
    });
    const measured: MeasuredJob[] = [];
    for (let start = 0; start < chosen.length; start += MEASURED_AT_ONCE) {
      measured.push(...(await Promise.all(chosen.slice(start, start + MEASURED_AT_ONCE).map(async ({ workspace, name, job }) => (
        { ...job, workspace, cost: costSum(await keptJobCosts(this.#jobs, workspace, name, job)) })))));
    }
    return comparedJobs(measured);
  }
}

const perStore = new WeakMap<JobStore, Usuals>();
export function usualsOf(jobs: JobStore): Usuals {
  let usuals = perStore.get(jobs);
  if (usuals === undefined) {
    usuals = new Usuals(jobs);
    perStore.set(jobs, usuals);
  }
  return usuals;
}
