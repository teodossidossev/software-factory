// What `sf status` derives for display from a Job and the files of its folder: what its ended Claude
// sessions have cost (src/job-cost.ts; an estimate of the API-equivalent price, not a charge), the
// elapsed wall-clock time and the last state change in local time (SINCE). Nothing here is persisted.
import { costSum, type JobCost, jobCosts } from './job-cost.js';
import { type Job, type JobStore, TERMINAL_STATES } from './jobs.js';
import { localTime } from './local-time.js';

export interface StatusRow {
  job: Job;
  // The job's cost in USD as formatCost gives it; an estimate, shown as EST_USD.
  cost: string;
  // The elapsed time as HH:MM:SS.
  elapsed: string;
  // The last state change in local time, shown as SINCE.
  since: string;
}

// Whole seconds from created_at to now, or to updated_at (the last state change) once the job is
// terminal, so a finished job stops counting. Waiting for review, the user or MR preparation counts.
// A negative difference (clock skew) is zero.
export function elapsedSeconds(job: Job, now: Date): number {
  const end = TERMINAL_STATES.includes(job.state) ? Date.parse(job.updated_at) : now.getTime();
  return Math.max(0, Math.floor((end - Date.parse(job.created_at)) / 1000));
}

// HH:MM:SS with at least two hour digits; hours go beyond 23.
export function formatElapsed(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secondsLeft = seconds % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secondsLeft).padStart(2, '0')}`;
}

// SINCE: updated_at in local time, "YYYY-MM-DD HH:MM:SS"; empty when it is missing or
// does not parse, never the stored value.
export function formatSince(ts: unknown): string {
  return localTime(ts) ?? '';
}

// The hand-over lines of sf status for one job: a handed-over job is "in your checkout on
// <branch>" with the MR title; a job waiting in ready_for_human_review names why it was not handed
// over. [] otherwise.
export function handoverLines(job: Job, mrTitle: string | undefined): string[] {
  if (job.state === 'handed_over') {
    return [`in your checkout on ${job.branch}`, ...(mrTitle !== undefined && mrTitle !== '' ? [`MR title: ${mrTitle}`] : [])];
  }
  if (job.state === 'ready_for_human_review' && job.handoff_skipped !== undefined) {
    return [`not handed over to your checkout: ${job.handoff_skipped.message} (${job.handoff_skipped.code}); sf handover hands it over`];
  }
  return [];
}

// The usage-limit line of sf status for a parked job: whose limit and when it resets, in
// local time; or, once it reset under the rule wait, that the job waits for the user's Resume.
// undefined otherwise.
export function limitLine(job: Job): string | undefined {
  if (job.state !== 'waiting_limit' || job.limit === undefined) {
    return undefined;
  }
  const provider = job.limit.provider === 'claude' ? 'Claude' : 'Codex';
  if (job.limit.reset_seen === true) {
    return `usage limit (${provider}) reset: sf resume ${job.workspace} ${job.ticket} goes on`;
  }
  return `waiting for the usage limit (${provider}): resets at ${localTime(job.limit.resets_at) ?? job.limit.resets_at}`;
}

// EST_USD: the sum with four decimals (0.0000 before the first session has ended), after ">=" (no
// space, so the table's columns stay) when the cost of a session is not known; "unknown" when none is.
export function formatCost({ usd, complete }: JobCost): string {
  if (usd === null) {
    return complete ? '0.0000' : 'unknown';
  }
  return `${complete ? '' : '>='}${usd.toFixed(4)}`;
}

// The rows of the status table, each job's files read now; now is captured once by the caller so every row shares it.
export async function statusRows(jobs: JobStore, list: Job[], now: Date): Promise<StatusRow[]> {
  const rows: StatusRow[] = [];
  for (const job of list) {
    rows.push({ job, cost: formatCost(costSum(await jobCosts(jobs, job.workspace, job.ticket, job))), elapsed: formatElapsed(elapsedSeconds(job, now)), since: formatSince(job.updated_at) });
  }
  return rows;
}
