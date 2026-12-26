// Display values for sf status. EST_USD estimates API-equivalent cost.
import { costSum, type JobCost, jobCosts } from './job-cost.js';
import { type Job, type JobStore, TERMINAL_STATES } from './jobs.js';
import { localTime } from './local-time.js';

export interface StatusRow {
  job: Job;
  cost: string;
  // The elapsed time as HH:MM:SS.
  elapsed: string;
  // The last job update in local time.
  since: string;
}

// Elapsed time includes waits and stops when the job becomes terminal.
export function elapsedSeconds(job: Job, now: Date): number {
  const end = TERMINAL_STATES.includes(job.state) ? Date.parse(job.updated_at) : now.getTime();
  // Clamp negative durations in case the clock moves backward.
  return Math.max(0, Math.floor((end - Date.parse(job.created_at)) / 1000));
}

// Hours can exceed 23.
export function formatElapsed(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secondsLeft = seconds % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secondsLeft).padStart(2, '0')}`;
}

export function formatSince(ts: unknown): string {
  return localTime(ts) ?? '';
}

export function handoverLines(job: Job, mrTitle: string | undefined): string[] {
  if (job.state === 'handed_over') {
    return [`in your checkout on ${job.branch}`, ...(mrTitle !== undefined && mrTitle !== '' ? [`MR title: ${mrTitle}`] : [])];
  }
  if (job.state === 'ready_for_human_review' && job.handoff_skipped !== undefined) {
    return [`not handed over to your checkout: ${job.handoff_skipped.message} (${job.handoff_skipped.code}); sf handover hands it over`];
  }
  return [];
}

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

// Keep the lower-bound prefix attached so EST_USD stays one column.
export function formatCost({ usd, complete }: JobCost): string {
  if (usd === null) {
    return complete ? '0.0000' : 'unknown';
  }
  return `${complete ? '' : '>='}${usd.toFixed(4)}`;
}

// Use one clock reading for every row.
export async function statusRows(jobs: JobStore, list: Job[], now: Date): Promise<StatusRow[]> {
  const rows: StatusRow[] = [];
  for (const job of list) {
    rows.push({ job, cost: formatCost(costSum(await jobCosts(jobs, job.workspace, job.ticket, job))), elapsed: formatElapsed(elapsedSeconds(job, now)), since: formatSince(job.updated_at) });
  }
  return rows;
}
