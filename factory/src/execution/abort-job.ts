// Stop the runner before aborting the job. Record the user's Stop for a verified failed-hook
// request before writing the abort so recovery can finish the abort after a crash between writes.
import { FactoryError } from '../errors.js';
import { type Job, type JobState, madeWorktree, TERMINAL_STATES } from '../jobs.js';
import { gitBusy } from '../mr.js';
import type { Workspace } from '../registry.js';
import { checkNotInCheckout } from './errors.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import { exists } from './shared.js';
import { settleHookStop } from './workflow-hook-holds.js';

export interface AbortDeps {
  locks: Pick<LockPort, 'locked' | 'gitLocked' | 'lockedJob' | 'inFlight' | 'applyInFlight' | 'unlocked'>;
  store: JobStorePort;
  settings: SettingsPort;
  settled(workspace: string, ticket: string): Promise<void>;
  leaveCheckout(job: Job, workspace: Workspace): Promise<Job>;
  endSession(workspace: string, ticket: string): Promise<void>;
  clean(job: Job, iteration: number, cwd: string): Promise<void>;
  discard(checkout: string, job: Job, worktree: string | null): Promise<{ code: string; message: string } | undefined>;
}

// nothing_made has the meaning it has in Retired (dto.ts).
export type Aborted = { state: JobState; branch: string; discarded: boolean; worktree: string | null; nothing_made?: true; error?: { code: string; message: string } };

function refuseEnded(job: Job): void {
  if (TERMINAL_STATES.includes(job.state)) {
    throw new FactoryError('invalid_state', `The job is already ${job.state}.`);
  }
}

export function abortJob(deps: AbortDeps, workspaceName: string, ticket: string, discard: boolean): Promise<Aborted> {
  return deps.locks.locked(async () => {
    const found = await deps.store.job(workspaceName, ticket);
    refuseEnded(found);
    if (discard) {
      checkNotInCheckout(found);
    }
    if (found.state === 'handed_over') {
      // The checkout holds the job's branch. Require the runner to be idle before releasing it.
      await deps.settled(workspaceName, ticket);
    }
    const workspace = await deps.settings.resolve(workspaceName);
    // Null for a job that made no worktree: what stands at its path may be somebody's.
    const existing = async (job: Job): Promise<string | null> => (madeWorktree(job) && job.worktree !== null && (await exists(job.worktree)) ? job.worktree : null);
    const before = await existing(found);
    if (discard && before !== null && (await gitBusy(before))) {
      throw new FactoryError('rebase_in_progress', 'A rebase or a Git lock is in progress in the worktree; discard would lose it. Finish or abort it first, or abort without --discard.');
    }
    await deps.endSession(workspaceName, ticket);
    // The runner may have handed over the job or completed its workflow while draining. Recheck
    // before anything is touched.
    let job = await deps.store.job(workspaceName, ticket);
    refuseEnded(job);
    if (discard) {
      checkNotInCheckout(job);
    }
    const settle = await settleHookStop({ store: deps.store, locks: deps.locks, settings: deps.settings }, job);
    let next: Job | undefined;
    try {
      if (job.state === 'handed_over') {
        job = await deps.leaveCheckout(job, workspace);
      }
      const worktree = await existing(job);
      if (worktree !== null) {
        await deps.clean(job, job.iteration, worktree);
      }
      const ending = job;
      const made = madeWorktree(ending);
      const failure = discard ? await deps.locks.gitLocked(workspaceName, async () => (made ? deps.discard(workspace.workCheckout, ending, worktree) : undefined)) : undefined;
      const kept = discard && failure === undefined ? null : worktree;
      // Keep the call form recognized by the transitions test.
      const core = deps.store;
      // from: every state not in TERMINAL_STATES
      next = await core.transition({ ...job, worktree: kept }, 'aborted', 'abort', failure);
      return { state: next.state, branch: next.branch, discarded: discard && made && failure === undefined, worktree: kept, ...(made ? {} : { nothing_made: true as const }), ...(failure !== undefined ? { error: failure } : {}) };
    } finally {
      await settle?.(next);
    }
  });
}
