// The usage limit in MR preparation: a Claude subscription limit that cuts the MR text turn of a run on
// the workflow engine parks the job in waiting_limit instead of stopping it (mrTurnParks). The park keeps
// no input of the cut turn: its Resume (the user's, or the run queue's at the reset) leaves the job to the
// workflow's recovery, which runs the step at the cursor again (docs/adr/0006-workflow-engine.md). Any
// other turn of MR preparation, and a run on the classic engine or pinned to it, takes its ordinary stop,
// and a guarded launch's hold goes its own way. A Resume first checks the worktree (checkMrWorktree). Only
// under the operation lock, in the runner.
import { FactoryError } from '../errors.js';
import { checkBranchFree } from '../handoff.js';
import type { Job } from '../jobs.js';
import { rebaseInProgress, unmergedPaths } from '../mr.js';
import type { IdleOutcome } from '../session.js';
import { usageLimit, type UsageLimit } from '../usage-limit.js';
import { mrTurnParks } from './implementer-adapter.js';
import type { MrControl } from './mr-peers.js';
import { HUMAN_STOP, type MrTextStep } from './mr-text-step.js';
import type { JobStorePort, LivePort, LockPort, StopPort } from './ports.js';
import type { Live } from './shared.js';

export interface MrLimitPorts {
  readonly store: JobStorePort;
  readonly sessions: LivePort;
  readonly stop: StopPort;
  // MR preparation's MR text step: the settlement of its open draft.
  readonly mrText: MrTextStep;
  // The park itself (ControlPart.park), reached late.
  control(): MrControl;
}

// The usage limit a failed MR text turn of the job reports, as the park takes it: the turn's
// settlement's (its time and resolved reset, and its record), else the failure message's first-line
// Claude match, resolved by the park now. Undefined for any other end, and for a run whose MR text turn
// does not park (mrTurnParks).
function cutLimit(job: Job, outcome: IdleOutcome): { limit: UsageLimit; at?: string; result?: string } | undefined {
  if (outcome.ok || outcome.hold !== undefined || !mrTurnParks(job, 'mr_text') || (outcome.code !== 'session_failed' && outcome.code !== 'turn_failed')) {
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

// The refusal of a Resume that found unmerged files the factory did not leave in the job's worktree: nothing launched or rebased.
function unmergedStop(job: Pick<Job, 'workspace' | 'ticket'>, files: string[]): { code: string; message: string } {
  return {
    code: 'mr_conflict',
    message: `The worktree of ${job.workspace}/${job.ticket} has unmerged files the factory did not leave (${files.join(', ')}): MR preparation did not go on, nothing was launched or rebased, and they were left as they are. Resolve or reset them in the worktree, then resume the job, or send it a message if it has stopped.`.slice(0, 1000),
  };
}

// Whether MR preparation may go on in the job's worktree after a pause or a park; a refusal otherwise, with
// nothing launched and what was found there left as it is. The job's branch must be in the worktree
// (checkBranchFree, as before every Implementer turn: a detached worktree is switched back to it), neither
// held by the user's checkout (checkout) nor left for another branch (branch_in_checkout); no rebase someone started meanwhile may be in progress there
// (rebase_in_progress); and no unmerged files may be left there (a conflicted merge or stash apply;
// mr_conflict): the writer's commit would reset them, a rebase would take them for its own conflicts. It
// takes the workspace's Git lock itself.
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

  // The job as job.json holds it while the cut turn may still park it: the same job (created_at) in
  // preparing_mr on the same iteration and MR attempt, its live session the one registered for it, and
  // the runner not stopping (a stop wins: nothing parks). Undefined otherwise.
  async #admitted(job: Job, live: Live): Promise<Job | undefined> {
    const { store, sessions, stop } = this.#ports;
    const read = await store.jobs.read(job.workspace, job.ticket);
    const same = read?.state === 'preparing_mr' && read.created_at === job.created_at && read.iteration === job.iteration && read.mr_attempts === job.mr_attempts;
    return same && sessions.live.get(`${job.workspace}/${job.ticket}`)?.session === live.session && !stop.isStopping() ? read : undefined;
  }

  #park(job: Job, cut: NonNullable<ReturnType<typeof cutLimit>>): Promise<void> {
    return this.#ports.control().park(job, 'mr_text', cut.limit, { ...(cut.at !== undefined ? { at: cut.at } : {}), ...(cut.result !== undefined ? { result: cut.result } : {}) });
  }

  // The end of an MR text turn (MrPart.mrIdle, before its failure is handled): a usage limit parks the
  // job at mr_text, its open draft settled once as a human stop (no delivery failure charged). Whether
  // the limit handled the end (a stop that won included); false: the ordinary way, a conflict turn among
  // them (mr_conflict_turn) whose rebase is no longer in progress: it takes its ordinary stop.
  async writerIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<boolean> {
    const cut = cutLimit(job, outcome);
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
