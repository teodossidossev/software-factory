// The usage limit in a classic MR preparation: a Claude subscription limit that cuts its MR text turn
// or a conflict turn (MR preparation's rebase, or the move's onto the base) parks the job in
// waiting_limit instead of stopping it, and its Resume (the user's, or the run queue's at the reset)
// replays the cut step with the inputs of its cut launch. A workflow claim (a superseded one and a
// canary included: jobEngine, the claim's frozen engine) keeps its stops and its own recovery
// (docs/adr/0006-workflow-engine.md); a guarded launch's hold goes its own way. Only under the
// operation lock, in the runner.
import { targetBranch } from '../continues.js';
import { FactoryError } from '../errors.js';
import { checkBranchFree } from '../handoff.js';
import type { Job, PauseStep } from '../jobs.js';
import { runGit } from '../git.js';
import { abortRebase, rebaseInProgress, rebaseOnto, unmergedPaths } from '../mr.js';
import { conflictPrompt } from '../prompts.js';
import type { Workspace } from '../registry.js';
import { DENIED_TOOLS } from '../rules.js';
import type { IdleOutcome, ImplementerSession } from '../session.js';
import { usageLimit, type UsageLimit } from '../usage-limit.js';
import { recordBasePreparation } from './base-preparation.js';
import type { MrControl } from './mr-peers.js';
import { HUMAN_STOP, type MrTextStep } from './mr-text-step.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort, StopPort } from './ports.js';
import type { Live } from './shared.js';
import { jobEngine } from './workflow-dispatch.js';
import { launchOrStop } from './workflow-stock-launch.js';

// Whose rebase a conflict turn resolves: MR preparation's (after its commit) or the move's onto the base.
export type MrOrigin = 'mr' | 'move';

// What a parked MR preparation's Resume is given: the job's paused record.
type Pause = NonNullable<Job['paused']>;

export interface MrLimitPorts {
  readonly store: JobStorePort;
  readonly locks: LockPort;
  readonly sessions: LivePort;
  readonly settings: SettingsPort;
  readonly stop: StopPort;
  // MR preparation's MR text step: its launch, and the settlement of its open draft.
  readonly mrText: MrTextStep;
  // The park itself (ControlPart.park), reached late.
  control(): MrControl;
  // The job's Implementer session, started when it has none (TurnsPart.session).
  session(job: Job, workspace: Workspace): ImplementerSession;
  // MR preparation's end with its draft (MrPart's ready step).
  ready(job: Job, cwd: string, workspace: Workspace, mrText: string): Promise<void>;
  // The move's end after a clean rebase: the base updated, then a staged Fix, the test step or the ready step (MrPart's).
  moved(job: Job, workspace: Workspace, cwd: string): Promise<Job>;
}

// The usage limit a failed turn of the job's classic MR preparation reports, as the park takes it: the
// turn's settlement's (its time and resolved reset, and its record), else the failure message's
// first-line Claude match, resolved by the park now. Undefined for any other end.
function cutLimit(job: Job, outcome: IdleOutcome): { limit: UsageLimit; at?: string; result?: string } | undefined {
  if (outcome.ok || outcome.hold !== undefined || jobEngine(job) !== 'classic' || (outcome.code !== 'session_failed' && outcome.code !== 'turn_failed')) {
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

// The worktree's checked-out branch ref and HEAD's full commit; undefined when Git cannot tell (a
// detached HEAD, no commit, a failure). Only under the workspace's Git lock.
async function checkedOut(cwd: string): Promise<{ ref: string; head: string } | undefined> {
  const ref = await runGit(cwd, ['symbolic-ref', '-q', 'HEAD']);
  const head = await runGit(cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
  return ref.code !== 0 || head.code !== 0 ? undefined : { ref: ref.stdout.toString('utf8').trim(), head: head.stdout.toString('utf8').trim() };
}

// The stop of a replay that found unmerged files the factory did not leave in the job's worktree: nothing launched or rebased.
function unmergedStop(job: Pick<Job, 'workspace' | 'ticket'>, files: string[]): { code: string; message: string } {
  return {
    code: 'mr_conflict',
    message: `The worktree of ${job.workspace}/${job.ticket} has unmerged files the factory did not leave (${files.join(', ')}): MR preparation did not go on, nothing was launched or rebased, and they were left as they are. Resolve or reset them in the worktree, then tell the Implementer how to go on (its iteration is reviewed again).`.slice(0, 1000),
  };
}

export class MrLimit {
  readonly #ports: MrLimitPorts;
  readonly #store: JobStorePort;

  constructor(ports: MrLimitPorts) {
    this.#ports = ports;
    this.#store = ports.store;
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

  #park(job: Job, step: PauseStep, cut: NonNullable<ReturnType<typeof cutLimit>>, mr: NonNullable<Pause['mr']>): Promise<void> {
    return this.#ports.control().park(job, step, cut.limit, { ...(cut.at !== undefined ? { at: cut.at } : {}), ...(cut.result !== undefined ? { result: cut.result } : {}), mr });
  }

  // The end of an MR text turn (MrPart.mrIdle, before its failure is handled): a usage limit parks the
  // job at mr_text, its open draft settled once as a human stop (no delivery failure charged), with the
  // turn's target ref, the guard's rewrites so far (0 for the first draft) and the previous error its
  // prompt carried. Whether the limit handled the end (a stop that won included); false: the ordinary
  // way, a conflict turn among them (mr_conflict_turn) whose rebase is no longer in progress: it parks
  // only once its rebase is aborted (conflictIdle), so it takes its ordinary stop.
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
    const mr = live.mr;
    await this.#park(current, 'mr_text', cut, {
      target_ref: mr?.targetRef ?? targetBranch(current), guard_turns: mr?.guardTurns ?? 0, ...(mr?.previousError !== undefined ? { previous_error: mr.previousError } : {}),
    });
    return true;
  }

  // The end of a conflict turn (MrPart.conflictIdle, before its failure is handled; origin: whose rebase,
  // read before live.mr is replaced): a usage limit aborts the rebase under the Git lock (HEAD back on its
  // pre-rebase commit) and parks the job at mr_rebase or move_rebase with that commit (source_commit),
  // mr_conflict_turn cleared, the MR text and every commit field of job.json kept. Whether the limit
  // handled the end (a stop that won before the park included); false: the ordinary way, an abort that
  // failed, found no rebase or left the worktree off the job's branch among them (its MR stop).
  async conflictIdle(job: Job, live: Live, outcome: IdleOutcome, origin: MrOrigin | undefined, targetRef: string): Promise<boolean> {
    const cut = cutLimit(job, outcome);
    if (cut === undefined || origin === undefined) {
      return false;
    }
    if ((await this.#admitted(job, live)) === undefined) {
      return true;
    }
    // The commit the abort leaves on the job's branch: the replay rebases it, and only it, again.
    const source = await this.#ports.locks.gitLocked(job.workspace, async () => ((await abortRebase(live.cwd)) ? checkedOut(live.cwd) : undefined)).catch((error: unknown) => {
      console.error(error);
      return undefined;
    });
    if (source === undefined || source.ref !== `refs/heads/${job.branch}`) {
      // The conflict turn's own stop, unless a stop came first (it wins as before the abort).
      return (await this.#admitted(job, live)) === undefined;
    }
    const current = await this.#admitted(job, live);
    if (current === undefined) {
      return true;
    }
    await this.#park({ ...current, mr_conflict_turn: false }, origin === 'move' ? 'move_rebase' : 'mr_rebase', cut, { target_ref: targetRef, source_commit: source.head });
    return true;
  }

  // The Resume of a parked MR preparation (the job back in preparing_mr): the cut step again on the job's
  // Task copies, recorded sha256 and images as they were. The MR text turn with the same MR attempt,
  // target ref and target_commit, guard rewrites and previous error (no rewrite spent); a conflict turn's
  // rebase onto target_commit again (the move's and a part's own commit only: from base_commit), its
  // conflict turn again on a conflict, else MR preparation's ready step with the saved MR text or the
  // move's end; only while the job's branch is checked out at the commit the park left and the index has
  // no unmerged files (else mr_conflict: nothing rebased, the files left as they are), and a conflict turn
  // only for the rebase actually in progress (else mr_rebase_failed). Every step first needs the job's branch in its worktree and out of the user's
  // checkout (else branch_in_checkout), no rebase in progress there (else rebase_in_progress) and no
  // unmerged files (else mr_conflict): nothing launched or rebased, what was found there left as it is. A failure stops the job the way its step
  // stops, a refusal with its own code; only a rebase the replay started is aborted. The job as the replay left it (the
  // Resume's reply): still preparing_mr while a turn runs, else where its rebase took it.
  async replay(job: Job, pause: Pause): Promise<Job> {
    const { store, locks, settings } = this.#ports;
    const move = pause.step === 'move_rebase';
    const targetRef = pause.mr?.target_ref ?? targetBranch(job);
    const stop = async (failure: { code: string; message: string }): Promise<void> => {
      const latest = await store.jobs.read(job.workspace, job.ticket);
      if (latest?.state !== 'preparing_mr' || latest.created_at !== job.created_at) {
        return;
      }
      const stopped = { ...latest, mr_conflict_turn: false };
      // from: preparing_mr (the Resume of a parked move, the guard above)
      // from: preparing_mr (the Resume of a parked MR preparation, the guard above)
      await (move ? this.#store.transition(stopped, 'needs_human', 'move', failure) : this.#store.transition(stopped, 'needs_human', 'mr_turn_end', failure));
    };
    // Whether this replay started a rebase: only that one is aborted on a failure; one found in the worktree is never touched.
    let started = false;
    try {
      const workspace = await settings.resolve(job.workspace);
      // No step runs while the job's branch is not in its worktree (checkBranchFree, as before every Implementer turn): the user's
      // checkout holding it, or the worktree switched to another branch while parked, stops the job (branch_in_checkout); nor while
      // a rebase someone started during the park is in progress there (rebase_in_progress), which stays as it is. Nothing launched.
      await locks.gitLocked(job.workspace, async () => {
        await checkBranchFree(workspace.workCheckout, job.worktree, job.branch, job.ticket);
        if (job.worktree !== null && (await rebaseInProgress(job.worktree))) {
          throw new FactoryError('rebase_in_progress', `A rebase the factory did not start is in progress in the worktree of ${job.workspace}/${job.ticket}; MR preparation does not go on over it, and it was left as it is. Finish or abort it in the worktree, then tell the Implementer how to go on (its iteration is reviewed again).`);
        }
        // Nor over unmerged files someone left there during the park (a conflicted merge or stash apply): the writer's commit
        // would reset them, a rebase would take them for its own conflicts. They stay as they are (mr_conflict).
        const unmerged = job.worktree === null ? [] : await unmergedPaths(job.worktree);
        if (unmerged.length > 0) {
          const stop = unmergedStop(job, unmerged);
          throw new FactoryError(stop.code, stop.message);
        }
      });
      if (pause.step === 'mr_text') {
        const turn = { targetRef, targetCommit: job.target_commit!, attempt: job.mr_attempts, previousError: pause.mr?.previous_error, guardTurns: pause.mr?.guard_turns ?? 0 };
        await launchOrStop({ store, locks, settings }, job, 'mr_text', () => this.#ports.mrText.launch(job, workspace, turn));
        return (await store.jobs.read(job.workspace, job.ticket)) ?? job;
      }
      const cwd = job.worktree!;
      // Only the commit the park left is rebased: on the job's branch, at the commit the aborted rebase left (source_commit).
      // Anything else (the branch edited or switched while parked) carries no review: nothing is rebased and the job stops.
      const source = pause.mr?.source_commit;
      const rebased = await locks.gitLocked(job.workspace, async () => {
        const at = await checkedOut(cwd);
        if (at === undefined || at.ref !== `refs/heads/${job.branch}` || source === undefined || at.head !== source) {
          return { kind: 'changed' as const, at };
        }
        // Unmerged files no rebase of the factory left (a conflicted merge or stash apply during the park): left as they are.
        const unmerged = await unmergedPaths(cwd);
        if (unmerged.length > 0) {
          return { kind: 'unmerged' as const, files: unmerged };
        }
        started = true;
        const result = await rebaseOnto(cwd, job.target_commit!, move || job.builds_on !== null ? job.base_commit! : undefined);
        // A conflict turn only for the rebase actually in progress; unmerged files without one are the rebase's failure.
        return result.kind === 'conflict' && !(await rebaseInProgress(cwd))
          ? { kind: 'failed' as const, failure: { code: 'mr_rebase_failed', message: `The rebase onto ${targetRef} (${job.target_commit!.slice(0, 12)}) did not start: the worktree has unmerged files (${result.files.join(', ')}) but no rebase in progress.`.slice(0, 1000) } }
          : result;
      });
      if (rebased.kind === 'unmerged') {
        await stop(unmergedStop(job, rebased.files));
        return (await store.jobs.read(job.workspace, job.ticket)) ?? job;
      }
      if (rebased.kind === 'changed') {
        const where = rebased.at === undefined ? 'on no branch' : rebased.at.ref !== `refs/heads/${job.branch}` ? `on ${rebased.at.ref.replace(/^refs\/heads\//, '')}` : `at ${rebased.at.head.slice(0, 12)}`;
        await stop({ code: 'mr_conflict', message: `The branch ${job.branch} changed while the job was parked: its worktree is ${where}, ${source === undefined ? 'and the park recorded no commit to rebase' : `not at ${source.slice(0, 12)}, the commit the park left`}. Nothing was rebased. Tell the Implementer how to go on (its iteration is reviewed again).`.slice(0, 1000) });
        return (await store.jobs.read(job.workspace, job.ticket)) ?? job;
      }
      if (!move) {
        await recordBasePreparation(store.jobs, job, 'rebase', { state: rebased.kind === 'ready' ? 'done' : 'failed', files: rebased.kind === 'conflict' ? rebased.files : [] }, null);
      }
      if (rebased.kind === 'failed') {
        await stop(rebased.failure);
      } else if (rebased.kind === 'conflict') {
        // From here a stop may leave a resolution no reviewer saw: no Retry.
        const current = { ...job, mr_conflict_turn: true };
        await store.jobs.write(current);
        const session = this.#ports.session(current, workspace);
        this.#ports.sessions.live.get(`${job.workspace}/${job.ticket}`)!.mr = { targetRef, conflicts: rebased.files, origin: move ? 'move' : 'mr' };
        session.send(conflictPrompt({ ticket: job.ticket, targetRef, targetCommit: job.target_commit!, files: rebased.files }), DENIED_TOOLS);
      } else if (move) {
        await this.#ports.moved(job, workspace, cwd);
      } else {
        await this.#ports.ready(job, cwd, workspace, (await store.jobs.readMrText(job.workspace, job.ticket)) ?? '');
      }
    } catch (error) {
      console.error(error);
      // The writer's draft, if one was opened, ends with the job; a rebase this replay started and left in progress is aborted.
      await this.#ports.mrText.settle(job, HUMAN_STOP).catch((settleError: unknown) => console.error(settleError));
      if (started && job.worktree !== null) {
        await locks.gitLocked(job.workspace, () => abortRebase(job.worktree!)).catch((abortError: unknown) => console.error(abortError));
      }
      // A refusal keeps its own code and message (branch_in_checkout among them); anything else is MR preparation failing inside the factory.
      await stop(error instanceof FactoryError ? { code: error.code, message: error.message.slice(0, 1000) }
        : { code: 'mr_failed', message: `MR preparation failed inside the factory after the usage limit: ${(error as Error).message}`.slice(0, 1000) });
    }
    return (await store.jobs.read(job.workspace, job.ticket)) ?? job;
  }
}
