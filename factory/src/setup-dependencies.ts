// The dependency rule's reads of a ticket's last job (src/setup.ts re-exports them): the facts it
// reads of a job, live or archived; whether a pushed job's branch is merged by Git; the newest
// archived job of a ticket; what the factory recorded of a merge; whether a ticket is merged, asked
// now; and when it landed (the sweep of the Task checks' re-checks, src/task-check-recheck.ts).
// Shared by Setup's dependency states and the automatic landing's eligibility.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergedOnTarget } from './digest-jobs.js';
import { runGit } from './git.js';
import { type JobStore, TERMINAL_STATES } from './jobs.js';
import { mergeTime } from './merge-time.js';
import { shared, type SetupReads } from './setup-reads.js';
import type { TicketRef } from './task-file.js';

// What the dependency rule reads of a job, current or archived; eventsPath: its events.jsonl.
// mr.merged_at: the host's merge time the job recorded (a valid one only, src/merge-time.ts).
export interface JobFacts {
  state: string;
  branch: string;
  base: string;
  prepared_commit: string | null;
  mr: { state: string; merged_at?: string | undefined } | null;
  eventsPath: string;
}

// The members of the job store the dependency rule's reads use.
export type DependencyJobs = Pick<JobStore, 'read' | 'root' | 'eventsPath'>;

// An archived job directory of the ticket: <ticket>.<YYYYMMDDTHHMMSSZ> (JobStore.archive).
const ARCHIVED_JOB_STAMP = /^\d{8}T\d{6}Z$/;

// The commit a ref names in the checkout, or undefined.
async function commitOf(checkout: string, ref: string): Promise<string | undefined> {
  const result = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = result.stdout.toString('utf8').trim();
  return result.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

// Whether a pushed job's branch is merged into its base by Git: its tip (origin's branch, else the
// commit the factory prepared and pushed, else the local branch, which the user may have moved) is
// an ancestor of origin/<base> as the checkout last fetched it; that tip when it is, else undefined.
// No fetch, no change of the checkout: its own view of origin, read only.
export async function branchMerged(checkout: string, job: Omit<JobFacts, 'eventsPath'>): Promise<string | undefined> {
  try {
    const tip = (await commitOf(checkout, `refs/remotes/origin/${job.branch}`)) ?? job.prepared_commit ?? (await commitOf(checkout, `refs/heads/${job.branch}`));
    if (tip === undefined) {
      return undefined;
    }
    return (await runGit(checkout, ['merge-base', '--is-ancestor', tip, `refs/remotes/origin/${job.base}`])).code === 0 ? tip : undefined;
  } catch { // Git fails: not taken as merged
    return undefined;
  }
}

// The newest archived job of the ticket (JobStore.archive's <ticket>.<stamp> directories), or
// undefined. reads: a build's shared reads, which list the workspace's job directories once.
export async function lastArchivedJob(jobs: Pick<JobStore, 'root' | 'eventsPath'>, ref: TicketRef, reads?: SetupReads): Promise<JobFacts | undefined> {
  let names: string[];
  try {
    names = await shared(reads, `jobdirs:${ref.workspace}`, () => readdir(join(jobs.root, ref.workspace)));
  } catch { // no job directory of the workspace: no archived job
    return undefined;
  }
  const prefix = `${ref.ticket}.`;
  const archived = names.filter((name) => name.startsWith(prefix) && ARCHIVED_JOB_STAMP.test(name.slice(prefix.length))).sort();
  for (const name of archived.reverse()) {
    try {
      const data = JSON.parse(await readFile(join(jobs.root, ref.workspace, name, 'job.json'), 'utf8')) as Record<string, unknown>;
      const mr = data.mr as Record<string, unknown> | null | undefined;
      if (data.workspace === ref.workspace && data.ticket === ref.ticket && typeof data.state === 'string' && typeof data.branch === 'string' && typeof data.base === 'string') {
        return {
          state: data.state, branch: data.branch, base: data.base, prepared_commit: typeof data.prepared_commit === 'string' ? data.prepared_commit : null,
          mr: mr !== null && typeof mr === 'object' && typeof mr.state === 'string' ? { state: mr.state, merged_at: mergeTime(mr.merged_at) } : null, eventsPath: jobs.eventsPath(ref.workspace, name),
        };
      }
    } catch { // not a readable job record: the one before it
    }
  }
  return undefined;
}

// Whether a pushed job is merged by what the factory recorded: a job with merged_on_target is
// (written by the pass of merged jobs, from its base or its Git host, and by Merged — archive);
// else the merge request state the factory recorded decides when there is one (merged or not:
// open and closed are not merged); undefined without either, when Git decides.
export async function recordedMerge(job: JobFacts): Promise<boolean | undefined> {
  if (await mergedOnTarget(job.eventsPath)) {
    return true;
  }
  return job.mr === null ? undefined : job.mr.state === 'merged';
}

// Whether the ticket is merged by the dependency rule (DependencyState's merged), asked now
// without the merge check's cache: its last job (live or archived) is pushed and merged, by what
// the factory recorded, else by Git in checkout (branchMerged). A live job in any other state
// is not merged; a job record that cannot be read counts as none.
export async function ticketMerged(jobs: DependencyJobs, ref: TicketRef, checkout: string): Promise<boolean> {
  const last = await lastPushedJob(jobs, ref);
  if (last === undefined) {
    return false;
  }
  return (await recordedMerge(last)) ?? (await branchMerged(checkout, last)) !== undefined;
}

// The ticket's last job (live, else the newest archived) when it is pushed; undefined when it is
// another state, a live job runs, or there is none (a job record that cannot be read counts as none).
async function lastPushedJob(jobs: DependencyJobs, ref: TicketRef): Promise<JobFacts | undefined> {
  const current = await jobs.read(ref.workspace, ref.ticket).catch(() => undefined);
  if (current !== undefined && !TERMINAL_STATES.includes(current.state)) {
    return undefined;
  }
  const last: JobFacts | undefined = current !== undefined ? { ...current, eventsPath: jobs.eventsPath(ref.workspace, ref.ticket) } : await lastArchivedJob(jobs, ref);
  return last?.state === 'pushed' ? last : undefined;
}

// When the ticket landed, asked now: the host's merge time of its last job's run (live or archived,
// as ticketMerged reads it) when that run counts as merged now. The time is the run's first dated
// landing mark's merged_at (src/landings.ts), else its merged merge request's merged_at; never a
// mark's ts, so a later event that only records the discovery of an older merge keeps the merge's
// own time. When its events.jsonl is over the size limit or cannot be read (no mark is known), the
// merged request's merged_at alone. Undefined when the ticket is not merged or when its run holds no
// merge time. Only a run whose merge the factory
// did not record (recordedMerge) asks Git, in the checkout checkout() gives (the ticket's own
// workspace's read checkout; undefined: not merged).
export async function ticketLandedAt(jobs: DependencyJobs, ref: TicketRef, checkout: () => Promise<string | undefined>): Promise<string | undefined> {
  const last = await lastPushedJob(jobs, ref);
  if (last === undefined) {
    return undefined;
  }
  // Loaded here, not at the top: src/landings.ts reaches src/server.ts (through src/stats.ts), which
  // needs src/setup.ts, this module's importer, fully loaded.
  const { firstLanding, readLandings } = await import('./landings.js');
  const requestMergedAt = last.mr?.state === 'merged' ? mergeTime(last.mr.merged_at) : undefined;
  const read = await readLandings(last.eventsPath);
  if (read.status !== 'read') {
    // The landing marks are unavailable (the log is over the size limit or cannot be read): the
    // merged request's own time. Its merged state counts as merged (recordedMerge), so the log is
    // not read again.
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
  const at = await checkout().catch(() => undefined);
  return at !== undefined && (await branchMerged(at, last)) !== undefined ? mergedAt : undefined;
}
