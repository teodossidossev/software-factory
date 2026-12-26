// A Claude usage limit can park the MR text step. Resume retries the step at the
// workflow cursor. The park keeps no prompt from the interrupted turn.
// See ADR 0006, Pause and Resume in MR preparation.
// Handle the turn under the runner's operation lock.
import { FactoryError } from '../errors.js';
import { checkBranchFree } from '../handoff.js';
import type { Job } from '../jobs.js';
import { rebaseInProgress, unmergedPaths } from '../mr.js';
import type { IdleOutcome } from '../session.js';
import { usageLimit, type UsageLimit } from '../usage-limit.js';
import type { MrControl } from './mr-peers.js';
import { HUMAN_STOP, type MrTextStep } from './mr-text-step.js';
import type { JobStorePort, LivePort, LockPort, StopPort } from './ports.js';
import type { Live } from './shared.js';

export interface MrLimitPorts {
  readonly store: JobStorePort;
  readonly sessions: LivePort;
  readonly stop: StopPort;
  readonly mrText: MrTextStep;
  control(): MrControl;
}

// Use the turn's settled limit when available so the park keeps its reset time.
// Login failures and launch holds are handled outside this usage-limit path.
function cutLimit(outcome: IdleOutcome): { limit: UsageLimit; at?: string; result?: string } | undefined {
  if (outcome.ok || outcome.hold !== undefined || (outcome.code !== 'session_failed' && outcome.code !== 'turn_failed')) {
    return undefined;
  }
  const settled = outcome.settled?.limit;
  if (settled?.kind === 'login') {
    return undefined;
  }
  const limit = settled ?? usageLimit(outcome.message, new Date(), 'claude');
  const result = outcome.settled?.ref?.path;
  return limit === undefined ? undefined : { limit, ...(settled !== undefined ? { at: settled.at } : {}), ...(result !== undefined ? { result } : {}) };
}

function unmergedStop(job: Pick<Job, 'workspace' | 'ticket'>, files: string[]): { code: string; message: string } {
  return {
    code: 'mr_conflict',
    message: `The worktree of ${job.workspace}/${job.ticket} has unmerged files the factory did not leave (${files.join(', ')}): MR preparation did not go on, nothing was launched or rebased, and they were left as they are. Resolve or reset them in the worktree, then resume the job, or send it a message if it has stopped.`.slice(0, 1000),
  };
}

// Takes the Git lock. Refuse an open rebase or unmerged files before delivery
// can overwrite them or treat them as its own conflicts.
// The branch check can reattach a detached worktree before preparation resumes.
export function checkMrWorktree(locks: Pick<LockPort, 'gitLocked'>, checkout: string, job: Job): Promise<void> {
  return locks.gitLocked(job.workspace, async () => {
    await checkBranchFree(checkout, job.worktree, job.branch, job.ticket);
    if (job.worktree !== null && (await rebaseInProgress(job.worktree))) {
      throw new FactoryError('rebase_in_progress', `A rebase the factory did not start is in progress in the worktree of ${job.workspace}/${job.ticket}; MR preparation does not go on over it, and it was left as it is. Finish or abort it in the worktree, then resume the job, or send it a message if it has stopped.`);
    }
    const unmerged = job.worktree === null ? [] : await unmergedPaths(job.worktree);
    if (unmerged.length > 0) {
      const refusal = unmergedStop(job, unmerged);
      throw new FactoryError(refusal.code, refusal.message);
    }
  });
}

export class MrLimit {
  readonly #ports: MrLimitPorts;

  constructor(ports: MrLimitPorts) {
    this.#ports = ports;
  }

  // A runner stop or a replaced job, attempt or session prevents this turn from parking.
  async #admitted(job: Job, live: Live): Promise<Job | undefined> {
    const { store, sessions, stop } = this.#ports;
    const read = await store.jobs.read(job.workspace, job.ticket);
    const same = read?.state === 'preparing_mr' && read.created_at === job.created_at && read.iteration === job.iteration && read.mr_attempts === job.mr_attempts;
    return same && sessions.live.get(`${job.workspace}/${job.ticket}`)?.session === live.session && !stop.isStopping() ? read : undefined;
  }

  #park(job: Job, cut: NonNullable<ReturnType<typeof cutLimit>>): Promise<void> {
    return this.#ports.control().park(job, 'mr_text', cut.limit, { ...(cut.at !== undefined ? { at: cut.at } : {}), ...(cut.result !== undefined ? { result: cut.result } : {}) });
  }

  // True tells the caller to skip failure handling even if a runner stop prevented the park.
  // Conflict turns use their ordinary stop.
  // Settle the draft as a human stop so parking does not count as a delivery failure.
  async writerIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<boolean> {
    const cut = cutLimit(outcome);
    if (cut === undefined || job.mr_conflict_turn) {
      return false;
    }
    if ((await this.#admitted(job, live)) === undefined) {
      return true;
    }
    await this.#ports.mrText.settle(job, HUMAN_STOP);
    const current = await this.#admitted(job, live);
    if (current === undefined) {
      return true;
    }
    await this.#park(current, cut);
    return true;
  }
}
