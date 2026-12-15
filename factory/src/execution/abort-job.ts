// sf abort's body (ControlPart.abort): the job ends, its runner stopped (and with it the session,
// the review, the gate and a run of the test command); the worktree stays unless discard, which
// removes it and the branch. At a failed workflow hook's stop, its pending request is answered with
// the user's Stop and consumed first, once the runner drained (workflow-hook-holds.ts's
// settleHookStop), and carried out with the abort; without such a request the Abort is the direct one.
import { FactoryError } from '../errors.js';
import { type Job, type JobState, TERMINAL_STATES } from '../jobs.js';
import { gitBusy } from '../mr.js';
import type { Workspace } from '../registry.js';
import { checkNotInCheckout } from './errors.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import { exists } from './shared.js';
import { settleHookStop } from './workflow-hook-holds.js';

// What the abort uses of the control part and its peers.
export interface AbortDeps {
  locks: Pick<LockPort, 'locked' | 'gitLocked' | 'lockedJob' | 'inFlight' | 'applyInFlight' | 'unlocked'>;
  store: JobStorePort;
  settings: SettingsPort;
  // The hand-over's: no runner may be running while the checkout holds the branch; the checkout left.
  settled(workspace: string, ticket: string): Promise<void>;
  leaveCheckout(job: Job, workspace: Workspace): Promise<Job>;
  endSession(workspace: string, ticket: string): Promise<void>;
  clean(job: Job, iteration: number, cwd: string): Promise<void>;
  discard(checkout: string, job: Job, worktree: string | null): Promise<{ code: string; message: string } | undefined>;
}

export type Aborted = { state: JobState; branch: string; discarded: boolean; worktree: string | null; error?: { code: string; message: string } };

// The abort (the file's header), under the operation lock.
export function abortJob(deps: AbortDeps, workspaceName: string, ticket: string, discard: boolean): Promise<Aborted> {
  return deps.locks.locked(async () => {
    const found = await deps.store.job(workspaceName, ticket);
    if (TERMINAL_STATES.includes(found.state)) {
      throw new FactoryError('invalid_state', `The job is already ${found.state}.`);
    }
    if (discard) {
      checkNotInCheckout(found);
    }
    if (found.state === 'handed_over') {
      // The checkout holds the branch: no runner may be running.
      await deps.settled(workspaceName, ticket);
    }
    const workspace = await deps.settings.resolve(workspaceName);
    const existing = async (job: Job): Promise<string | null> => (job.worktree !== null && (await exists(job.worktree)) ? job.worktree : null);
    const before = await existing(found);
    if (discard && before !== null && (await gitBusy(before))) {
      throw new FactoryError('rebase_in_progress', 'A rebase or a Git lock is in progress in the worktree; discard would lose it. Finish or abort it first, or abort without --discard.');
    }
    await deps.endSession(workspaceName, ticket);
    // The job as its runner left it; one it handed over meanwhile keeps the checkout as it is.
    let job = await deps.store.job(workspaceName, ticket);
    if (discard) {
      checkNotInCheckout(job);
    }
    // A failed hook's hold: its request answered with Stop and consumed now that the runner drained.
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
      const failure = discard ? await deps.locks.gitLocked(workspaceName, () => deps.discard(workspace.workCheckout, ending, worktree)) : undefined;
      const kept = discard && failure === undefined ? null : worktree;
      // The job store port Core implements (the call form the transitions test finds).
      const core = deps.store;
      // from: every state not in TERMINAL_STATES
      next = await core.transition({ ...job, worktree: kept }, 'aborted', 'abort', failure);
      return { state: next.state, branch: next.branch, discarded: discard && failure === undefined, worktree: kept, ...(failure !== undefined ? { error: failure } : {}) };
    } finally {
      await settle?.(next);
    }
  });
}
