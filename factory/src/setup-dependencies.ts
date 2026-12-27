// Resolve ticket dependencies and landing times from current jobs, archives and local Git refs.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergedOnTarget } from './digest-jobs.js';
import { runGit } from './git.js';
import type { JobStore } from './jobs.js';
import { mergeTime } from './merge-time.js';
import type { DependencyState } from './setup.js';
import { shared, type SetupReads } from './setup-reads.js';
import type { TicketRef } from './task-file.js';

export interface JobFacts {
  state: string;
  branch: string;
  base: string;
  prepared_commit: string | null;
  mr: { state: string; merged_at?: string | undefined } | null;
  // The run's events.jsonl.
  eventsPath: string;
}

export type DependencyJobs = Pick<JobStore, 'read' | 'root' | 'eventsPath'>;

// JobStore.archive uses <ticket>.YYYYMMDDTHHMMSSZ.
const ARCHIVED_JOB_STAMP = /^\d{8}T\d{6}Z$/;

async function commitOf(checkout: string, ref: string): Promise<string | undefined> {
  const result = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = result.stdout.toString('utf8').trim();
  return result.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

// Use local tracking refs without fetching. Prefer the prepared commit to a local
// branch that the user may have moved. Return the merged tip when ancestry is confirmed.
export async function branchMerged(checkout: string, job: Omit<JobFacts, 'eventsPath'>): Promise<string | undefined> {
  try {
    const tip = (await commitOf(checkout, `refs/remotes/origin/${job.branch}`)) ?? job.prepared_commit ?? (await commitOf(checkout, `refs/heads/${job.branch}`));
    if (tip === undefined) {
      return undefined;
    }
    return (await runGit(checkout, ['merge-base', '--is-ancestor', tip, `refs/remotes/origin/${job.base}`])).code === 0 ? tip : undefined;
  } catch { // A Git failure leaves the merge unconfirmed.
    return undefined;
  }
}

export interface DecidingRun {
  run: JobFacts | undefined;
  // A newer run ended in completed and was passed over.
  passedCompleted: boolean;
}

// Choose the run that says whether the ticket landed: the current record, else the newest archive.
// Pass over completed runs, which changed nothing that can land, and skip unreadable archives.
// No run older than the chosen one is asked.
export async function decidingRun(
  jobs: Pick<JobStore, 'root' | 'eventsPath'>, ref: TicketRef, current: Omit<JobFacts, 'eventsPath'> | undefined, reads?: SetupReads,
): Promise<DecidingRun> {
  if (current !== undefined && current.state !== 'completed') {
    return { run: { ...current, eventsPath: jobs.eventsPath(ref.workspace, ref.ticket) }, passedCompleted: false };
  }
  let passedCompleted = current !== undefined;
  let names: string[];
  try {
    names = await shared(reads, `jobdirs:${ref.workspace}`, () => readdir(join(jobs.root, ref.workspace)));
  } catch { // A missing or unreadable job directory has no usable archives.
    return { run: undefined, passedCompleted };
  }
  const prefix = `${ref.ticket}.`;
  const archived = names.filter((name) => name.startsWith(prefix) && ARCHIVED_JOB_STAMP.test(name.slice(prefix.length))).sort();
  for (const name of archived.reverse()) {
    try {
      const data = JSON.parse(await readFile(join(jobs.root, ref.workspace, name, 'job.json'), 'utf8')) as Record<string, unknown>;
      const mr = data.mr as Record<string, unknown> | null | undefined;
      if (data.workspace === ref.workspace && data.ticket === ref.ticket && typeof data.state === 'string' && typeof data.branch === 'string' && typeof data.base === 'string') {
        if (data.state === 'completed') {
          passedCompleted = true;
          continue;
        }
        const run: JobFacts = {
          state: data.state, branch: data.branch, base: data.base, prepared_commit: typeof data.prepared_commit === 'string' ? data.prepared_commit : null,
          mr: mr !== null && typeof mr === 'object' && typeof mr.state === 'string' ? { state: mr.state, merged_at: mergeTime(mr.merged_at) } : null, eventsPath: jobs.eventsPath(ref.workspace, name),
        };
        return { run, passedCompleted };
      }
    } catch { // Skip the archive if its job record is unreadable or malformed.
    }
  }
  return { run: undefined, passedCompleted };
}

// The dependency state completed: a completed run was passed over and the run that decides was not pushed.
export async function completedWithoutChange(jobs: DependencyJobs, ref: TicketRef): Promise<boolean> {
  const { run, passedCompleted } = await decidingRun(jobs, ref, await jobs.read(ref.workspace, ref.ticket).catch(() => undefined));
  return passedCompleted &&run?.state !== 'pushed';
}

// lands_after names what comes first, so the end of a workflow without a change fulfils it as a
// merge does. builds_on needs the change itself: a merge or a prepared commit.
export const fulfilsLandsAfter = (state: DependencyState): boolean => state === 'merged' || state === 'completed';

// The state as the queue's list and sf health print it.
export const dependencyWord = (state: DependencyState): string => (state === 'completed' ? 'completed without a change' : state);

// A merged_on_target event takes precedence over the stored merge request state.
// Undefined leaves the decision to Git.
export async function recordedMerge(job: JobFacts): Promise<boolean | undefined> {
  if (await mergedOnTarget(job.eventsPath)) {
    return true;
  }
  return job.mr === null ? undefined : job.mr.state === 'merged';
}

// Check without the dependency check's cache. An unreadable current job counts as absent.
export async function ticketMerged(jobs: DependencyJobs, ref: TicketRef, checkout: string): Promise<boolean> {
  const last = await lastPushedJob(jobs, ref);
  if (last === undefined) {
    return false;
  }
  return (await recordedMerge(last)) ?? (await branchMerged(checkout, last)) !== undefined;
}

// A current record takes precedence over every archive, even when it is not pushed, unless it completed.
async function lastPushedJob(jobs: DependencyJobs, ref: TicketRef): Promise<JobFacts | undefined> {
  const { run } = await decidingRun(jobs, ref, await jobs.read(ref.workspace, ref.ticket).catch(() => undefined));
  return run?.state === 'pushed' ? run : undefined;
}

// Return the host's merge time for the last pushed run if it counts as merged.
// Use merged_at from the earliest dated landing mark, with the merged request time as fallback.
// A mark's timestamp can reflect discovery of an older merge.
export async function ticketLandedAt(jobs: DependencyJobs, ref: TicketRef, checkout: () => Promise<string | undefined>): Promise<string | undefined> {
  const last = await lastPushedJob(jobs, ref);
  if (last === undefined) {
    return undefined;
  }
  // Load landings lazily to avoid the import cycle through stats and setup.
  const { firstLanding, readLandings } = await import('./landings.js');
  const requestMergedAt = last.mr?.state === 'merged' ? mergeTime(last.mr.merged_at) : undefined;
  const read = await readLandings(last.eventsPath);
  if (read.status !== 'read') {
    // If the log is too large or unreadable, use only the merged request's own timestamp.
    return requestMergedAt;
  }
  const mergedAt = firstLanding([{ created_at: '', dir: '', landings: read.landings }])?.landing.merged_at ?? requestMergedAt;
  if (mergedAt === undefined) {
    return undefined;
  }
  const recorded = await recordedMerge(last);
  if (recorded !== undefined) {
    return recorded ? mergedAt : undefined;
  }
  // Git needs the dependency's own workspace checkout. Without it the merge is unconfirmed.
  const at = await checkout().catch(() => undefined);
  return at !== undefined && (await branchMerged(at, last)) !== undefined ? mergedAt : undefined;
}
