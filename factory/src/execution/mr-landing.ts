// Record when the merge returns separately from the host's merge time.
// GitHub's merge reply has no merge time. GitLab's can omit it.
// If a status read cannot fill in the time, finish recording the merge anyway.
import { pushedBranch } from '../continues.js';
import type { Forge, MergeRequestStatus } from '../forge.js';
import { type Job, type JobMr, type JobState, now, sameMr } from '../jobs.js';
import type { JobStorePort, NoticePort } from './ports.js';

// reason is only set when the branch was kept.
export interface RemoteBranch { name: string; outcome: 'deleted' | 'gone' | 'kept'; reason?: string }

export type MrAction = 'created' | 'reused' | 'merged' | 'updated' | 'found';

// The caller must supply a job with a recorded MR.
export async function writeMrEvent(store: JobStorePort, job: Job, action: MrAction, ts: string = now()): Promise<void> {
  const mr = job.mr!;
  await store.jobs.appendEvent(job.workspace, job.ticket, {
    ts, iteration: job.iteration, type: 'merge_request', action, host: mr.host, number: mr.number, url: mr.url, mr_state: mr.state,
    ...(typeof mr.merge_commit === 'string' ? { merge_commit: mr.merge_commit } : {}),
    ...(mr.merged_at !== undefined ? { merged_at: mr.merged_at } : {}),
  });
}

export const sameRequest = (mr: Pick<JobMr, 'host' | 'number' | 'url'>, host: Forge['kind'], status: Pick<MergeRequestStatus, 'number' | 'url'>): boolean =>
  sameMr(mr, { host, number: status.number, url: status.url });

export interface MrLandingPorts {
  store: JobStorePort;
  notice: NoticePort;
}

// Call under the lock. head is the commit the merge check tested.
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

async function statusTime(job: Job & { mr: JobMr }, forge: Forge): Promise<string | undefined> {
  try {
    const status = await forge.status(job.mr.number);
    return status.state === 'merged' && sameRequest(job.mr, forge.kind, status) ? status.merged_at : undefined;
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: merge request #${job.mr.number} was merged, but its merge time could not be read from ${forge.name}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
