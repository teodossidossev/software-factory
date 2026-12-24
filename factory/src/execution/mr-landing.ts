// The landing of a merge request through sf mr merge, once the merge check let it go (under the
// lock, src/merge-check.ts MergeChecks.merge), and the merge_request event every merge request
// record writes. The landing captures when the factory saw the merge as soon as the host's merge
// returns, and the host's own merge time: GitLab's merge reply carries it; GitHub's never does,
// so one status read after the merge asks for it (GitLab's too when its reply has no valid time).
// A read that fails or answers for another merge request leaves the time unknown: the merge, its
// event and the deletion of the pushed branch go on.
import { pushedBranch } from '../continues.js';
import type { Forge, MergeRequestStatus } from '../forge.js';
import { type Job, type JobMr, type JobState, now, sameMr } from '../jobs.js';
import type { JobStorePort, NoticePort } from './ports.js';

// What became of the pushed branch on the host after sf mr merge: reason only with kept.
export interface RemoteBranch { name: string; outcome: 'deleted' | 'gone' | 'kept'; reason?: string }

export type MrAction = 'created' | 'reused' | 'merged' | 'updated' | 'found';

// The job's merge_request event, at ts (default: now), with the record's merge commit and merge
// time when known.
export async function writeMrEvent(store: JobStorePort, job: Job, action: MrAction, ts: string = now()): Promise<void> {
  const mr = job.mr!;
  await store.jobs.appendEvent(job.workspace, job.ticket, {
    ts, iteration: job.iteration, type: 'merge_request', action, host: mr.host, number: mr.number, url: mr.url, mr_state: mr.state,
    ...(typeof mr.merge_commit === 'string' ? { merge_commit: mr.merge_commit } : {}),
    ...(mr.merged_at !== undefined ? { merged_at: mr.merged_at } : {}),
  });
}

// Whether a status the host gave is of the recorded merge request: same host, number and URL.
export const sameRequest = (mr: Pick<JobMr, 'host' | 'number' | 'url'>, host: Forge['kind'], status: Pick<MergeRequestStatus, 'number' | 'url'>): boolean =>
  sameMr(mr, { host, number: status.number, url: status.url });

export interface MrLandingPorts {
  store: JobStorePort;
  notice: NoticePort;
}

// The merge, under the lock, only into the job's base, which the request was opened for: the host
// merges (head: the commit the merge check tested), the record
// becomes merged with its merge commit and the host's merge time when known (a time the record
// already holds stays: the first one recorded), the merged event goes
// out at the time the merge returned, and the pushed branch is deleted on the host.
export async function landMergeRequest(ports: MrLandingPorts, job: Job & { mr: JobMr }, forge: Forge, head: string | undefined): Promise<{ state: JobState; branch: string; mr: JobMr; remote_branch: RemoteBranch }> {
  const { store, notice } = ports;
  const merged = await forge.merge(job.mr.number, job.base, head);
  const observed = now();
  const mergedAt = job.mr.merged_at ?? merged.merged_at ?? await statusTime(job, forge);
  const next: Job = { ...job, mr: { ...job.mr, state: 'merged', merge_commit: merged.merge_commit, ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}) } };
  await store.jobs.write(next);
  await writeMrEvent(store, next, 'merged', observed);
  notice.announce(next, [`Merge request #${job.mr.number} merged into ${job.base}`, job.mr.url]);
  const name = pushedBranch(job);
  const remote: RemoteBranch = await forge.deleteBranch(name).then(
    (outcome) => ({ name, outcome }),
    (error: unknown) => ({ name, outcome: 'kept' as const, reason: error instanceof Error ? error.message : String(error) }),
  );
  return { state: next.state, branch: next.branch, mr: next.mr!, remote_branch: remote };
}

// The host's merge time from one status read after the merge: only from a merged status of the
// recorded merge request; a failed read is logged and leaves it unknown.
async function statusTime(job: Job & { mr: JobMr }, forge: Forge): Promise<string | undefined> {
  try {
    const status = await forge.status(job.mr.number);
    return status.state === 'merged' && sameRequest(job.mr, forge.kind, status) ? status.merged_at : undefined;
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: merge request #${job.mr.number} was merged, but its merge time could not be read from ${forge.name}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
