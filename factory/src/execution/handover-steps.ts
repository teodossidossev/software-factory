// Transfers a job branch to and from the user's checkout.
// Save the handover step before changing the checkout so a restart can recover it.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pushedBranch, targetBranch } from '../continues.js';
import type { Decider } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import { askForChanges, commitMessagePath, finishAsk, handOver, remoteBranch, type RemoteBranch, restoreConfig, takeBack, undoHandover } from '../handoff.js';
import { type FileChange, type Handover, type Job, type JobState, now, oldRun, statesWith } from '../jobs.js';
import { mrMessage } from '../mr.js';
import { SILENT_LINES } from '../notify.js';
import { notificationLine } from '../patch.js';
import { recordPreviewCheckout } from '../preview-checkout.js';
import { recordDeliveryEvidence } from '../ready-to-test.js';
import { checkoutGitDir, type LockScan, removeStaleSandboxLock, staleSandboxLock } from '../sandbox-lock.js';
import type { Workspace } from '../registry.js';
import { updateMarked } from '../update.js';
import { removeWorktree } from '../worktree.js';
import { type JobStorePort, type LockPort, lockedJob, type SettingsPort } from './ports.js';
import type { MrContent } from './dto.js';
import { cutOffError, mrFailure } from './errors.js';
import { journalScope } from './continuation-journal.js';
import { type DeliveryAttempt, handoverOutcome, openAttempt, settleDelivery } from './delivery-effects.js';
import { checkBranchCommit, DESIGN_PROOF_REQUIRED } from './workflow-design-proof.js';
import { refuseOldRun } from './workflow-dispatch.js';
import { HANDOVER_UNDONE } from '../review-results.js';

// Claude Code sandboxes can share the checkout's .git/config.lock in these states.
const SANDBOXED_STATES = statesWith('sandboxed');

// Another sandbox may be using the stale lock. Handover retries automatically, takeback by hand.
const CONFIG_LOCKED_CODE = 'config_locked';
const handoverBy = (retry: boolean): Decider => (retry ? 'rule' : { command: 'handover', actor: 'unknown' });

const CONFIG_LOCKED = {
  handover: 'Another job of this workspace is running; the hand-over runs when it ends.',
  takeback: 'Another job of this workspace is running; Take it back when it ends.',
} as const;

const sandboxesRunning = (jobs: Job[], workspace: string, except?: string): boolean =>
  jobs.some((job) => job.workspace === workspace && job.ticket !== except && SANDBOXED_STATES.includes(job.state));

const lockedOut = (job: Job): boolean => job.state === 'ready_for_human_review' && job.handoff_skipped?.code === CONFIG_LOCKED_CODE;

const SAVED_REF_DAYS = 7;

export type HandoverOperation = 'hand_over' | 'take_back' | 'handed_done' | 'push_check';
export interface HandoverRunning {
  workspace: string;
  ticket: string;
  step: HandoverOperation;
}

export interface HandoverMr {
  mrContent(job: Job): Promise<MrContent>;
  settled(workspaceName: string, ticket: string): Promise<void>;
}

export interface HandoverStatus {
  lastFiles(job: Job): Promise<FileChange[] | undefined>;
}

export interface HandoverPeers {
  readonly mr: HandoverMr;
  readonly status: HandoverStatus;
}

export class HandoverPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #settings: SettingsPort;
  readonly #peers: HandoverPeers;
  readonly #running = new Set<HandoverRunning>();

  constructor(store: JobStorePort, locks: LockPort, settings: SettingsPort, peers: HandoverPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#settings = settings;
    this.#peers = peers;
  }

  running(): HandoverRunning[] {
    return [...this.#running].map((entry) => ({ ...entry }));
  }

  async #tracked<T>(workspace: string, ticket: string, step: HandoverOperation, work: () => Promise<T>): Promise<T> {
    const entry: HandoverRunning = { workspace, ticket, step };
    this.#running.add(entry);
    try {
      return await work();
    } finally {
      this.#running.delete(entry);
    }
  }

  worktreePath(workspace: string, ticket: string): string {
    return join(this.#settings.config.worktreeRoot, workspace, ticket);
  }

  // Hold the operation lock. Finish an interrupted Ask for changes from its snapshot.
  // Undo requires the saved files intact on the job branch or detached at the saved commit.
  // If the checkout is already on its previous ref, the job branch can only be fast-forwarded.
  async repairHandover(job: Job, handover: Handover): Promise<void> {
    const workspace = await this.#settings.resolve(job.workspace);
    const checkout = workspace.workCheckout;
    const worktree = job.worktree ?? this.worktreePath(job.workspace, job.ticket);
    const { ticket, branch } = job;
    if (handover.step === 'asking') {
      let message = 'sf serve restarted during Ask for changes; your edits are in the job\'s worktree; use sf say to go on.';
      let based: { base_commit?: string } = {};
      try {
        const { kept, base } = await this.#locks.gitLocked(job.workspace, () => finishAsk(checkout, worktree, ticket, handover, targetBranch(job)));
        based = { base_commit: base };
        if (kept.length > 0) {
          await this.handoverNote(job, `Ask for changes left these files in your checkout, changed after the snapshot: ${kept.join(', ')}.`);
        }
      } catch (error) {
        message = `sf serve restarted during Ask for changes and it could not be finished (${(error as Error).message.slice(0, 300)}); your checkout is saved as refs/factory/${ticket}-ask.`;
      }
      await this.#store.transition({ ...(await this.#endHandover(job)), worktree, prepared_commit: null, ...based }, 'needs_human', 'repair_handover', { code: 'ask_interrupted', message });
      return;
    }
    // Record recovery as its own attempt. Leave the interrupted attempt without a result.
    const repair = openAttempt();
    const undone = await this.#locks.gitLocked(job.workspace, () => undoHandover(checkout, worktree, ticket, handover)).catch((error: unknown) => {
      console.error(error);
      return false;
    });
    if (!undone) {
      // Try to restore the factory's Git settings even if undo fails.
      await this.#locks.gitLocked(job.workspace, () => restoreConfig(checkout, ticket, handover)).catch((error: unknown) => console.error(error));
    }
    await settleDelivery(this.#store.jobs, job, 'handover', repair, undone ? { status: 'pass', reason: null, details: HANDOVER_UNDONE } : { status: 'fail', reason: 'handover failed' });
    const ended = await this.#endHandover(job);
    if (undone) {
      const skipped = { code: 'handover_interrupted', message: `${ticket}: sf serve restarted during the hand-over, which was undone; hand it over again when you are ready.` };
      await this.#store.transition({ ...ended, worktree, handoff_skipped: skipped }, 'ready_for_human_review', 'repair_handover');
      return;
    }
    await this.#store.transition(ended, 'needs_human', 'repair_handover', {
      code: 'handover_interrupted',
      message: `sf serve restarted during the hand-over of ${ticket} and your checkout is not as the factory left it, so nothing was changed there: the branch ${branch} may be checked out in your checkout, the job's commit is saved as refs/factory/${ticket}, and the job's worktree may be detached or gone.`,
    });
  }

  // A ref ending in -ask may also name a ticket. Keep it while either possible owner needs it.
  // Each owner must be gone or have been pushed or aborted for over seven days before deletion.
  async cleanSavedRefs(): Promise<void> {
    const jobs = new Map((await this.#store.jobs.list()).map((job) => [`${job.workspace}/${job.ticket}`, job]));
    const gone = (workspace: string, ticket: string): boolean => {
      const job = jobs.get(`${workspace}/${ticket}`);
      return job === undefined || ((job.state === 'pushed' || job.state === 'aborted') && Date.now() - Date.parse(job.updated_at) > SAVED_REF_DAYS * 24 * 3600 * 1000);
    };
    for (const name of await this.#store.jobs.workspaceNames()) {
      let workspace: Workspace;
      try {
        workspace = await this.#settings.resolve(name);
      } catch { // Skip a workspace whose checkout cannot be resolved.
        continue;
      }
      await this.#locks.gitLocked(name, async () => {
        const listed = await runGit(workspace.workCheckout, ['for-each-ref', '--format=%(refname)', 'refs/factory/']);
        for (const ref of listed.stdout.toString('utf8').split('\n').filter((line) => line.startsWith('refs/factory/'))) {
          const short = ref.slice('refs/factory/'.length);
          const owners = short.endsWith('-ask') ? [short, short.slice(0, -'-ask'.length)] : [short];
          if (owners.every((ticket) => gone(name, ticket))) {
            await runGit(workspace.workCheckout, ['update-ref', '-d', ref]);
          }
        }
      });
    }
  }

  // Hold the operation lock. Save the commit ref, then the step, before changing the checkout.
  // Settle the supplied or new attempt before returning. Recording failure is only logged.
  async handOver(job: Job, workspace: Workspace, content: MrContent, attempt?: DeliveryAttempt): Promise<{ ok: true; job: Job } | { ok: false; job: Job; error: { code: string; message: string } }> {
    const own = attempt ?? openAttempt();
    let outcome: Awaited<ReturnType<HandoverPart['handOver']>>;
    try {
      outcome = await this.#handOver(job, workspace, content);
    } catch (error) {
      await settleDelivery(this.#store.jobs, job, 'handover', own, handoverOutcome('handover_failed'));
      throw error;
    }
    await settleDelivery(this.#store.jobs, job, 'handover', own, handoverOutcome(outcome.ok ? undefined : outcome.error.code));
    return outcome;
  }

  async #handOver(job: Job, workspace: Workspace, content: MrContent): Promise<{ ok: true; job: Job } | { ok: false; job: Job; error: { code: string; message: string } }> {
    let current = job;
    const record = async (handover: Handover): Promise<void> => {
      current = { ...current, handover };
      await this.#store.jobs.write(current);
    };
    try {
      const done = await this.#locks.gitLocked(job.workspace, async () => {
        // Check the design proof before touching the checkout or writing delivery evidence.
        const tip = await checkBranchCommit(this.#store.jobs, job, workspace.workCheckout);
        await this.#freeConfig(job, workspace.workCheckout, 'handover');
        const input = {
          checkout: workspace.workCheckout, worktree: job.worktree, ticket: job.ticket, branch: job.branch, tip,
          saved: job.prepared_commit!, base: job.base_commit!, message: `${content.title}\n\n${content.body}`, at: now(), record,
        };
        // Tie the delivery evidence and preview receipt to the handover's time and saved commit.
        // Either record can fail without blocking the handover.
        await recordDeliveryEvidence(this.#store.jobs, job, workspace.e2eCommand !== undefined, input);
        await recordPreviewCheckout(this.#store.jobs.dir(job.workspace, job.ticket), job, input);
        return handOver(input);
      });
      const { handoff_skipped: _skipped, ...rest } = current;
      const next: Job = { ...rest, handover: done.handover, worktree: done.removeFailure === undefined ? null : job.worktree };
      await this.#store.jobs.write(next);
      await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'handover', action: 'handed_over', handover: done.handover });
      if (done.removeFailure !== undefined) {
        await this.handoverNote(next, `The worktree could not be removed after the hand-over: ${done.removeFailure}`);
      }
      return { ok: true, job: next };
    } catch (error) {
      const failure = error instanceof FactoryError ? { code: error.code, message: error.message } : mrFailure(error);
      // Keep the step after a failed undo so startup can recover it.
      if (failure.code === 'handover_interrupted') {
        return { ok: false, job: current, error: failure };
      }
      const { handover: _record, ...rest } = current;
      await this.#store.jobs.write(rest);
      return { ok: false, job: rest, error: failure };
    }
  }

  #scan(): LockScan {
    return this.#locks.lockProc === undefined ? {} : { proc: this.#locks.lockProc };
  }

  // Hold the workspace's Git lock. Another job's sandbox can be using a stale lock,
  // so return busy and leave it in place. Without a job log, report removal to the console.
  async #sandboxLock(workspace: string, checkout: string, except: string | undefined, log: { job: Job; iteration: number } | undefined): Promise<'removed' | 'busy' | 'none'> {
    const gitDir = await checkoutGitDir(checkout);
    if (!(await staleSandboxLock(gitDir, this.#scan()))) {
      return 'none';
    }
    if (sandboxesRunning(await this.#store.jobs.list(), workspace, except)) {
      return 'busy';
    }
    // Recheck the lock before removal in case its ownership changed.
    const path = await removeStaleSandboxLock(gitDir, this.#scan());
    if (path === undefined) {
      return 'none';
    }
    if (log !== undefined) {
      await this.#store.jobs.appendEvent(log.job.workspace, log.job.ticket, { ts: now(), iteration: log.iteration, type: 'sandbox_lock_removed', path });
    } else {
      console.log(`${workspace}: removed the sandbox's leftover ${path}`);
    }
    return 'removed';
  }

  // Take the Git lock only if the first scan finds a stale lock. Failures are only logged.
  async clearAfter(workspace: string, except: string | undefined, log: { job: Job; iteration: number } | undefined): Promise<void> {
    try {
      const { workCheckout } = await this.#settings.resolve(workspace);
      if (!(await staleSandboxLock(await checkoutGitDir(workCheckout), this.#scan()))) {
        return;
      }
      await this.#locks.gitLocked(workspace, () => this.#sandboxLock(workspace, workCheckout, except, log));
    } catch (error) {
      console.error(error);
    }
  }

  // Hold the workspace's Git lock. Leave an active config lock for Git to handle.
  async #freeConfig(job: Job, checkout: string, action: keyof typeof CONFIG_LOCKED): Promise<void> {
    if ((await this.#sandboxLock(job.workspace, checkout, job.ticket, { job, iteration: job.iteration })) === 'busy') {
      throw new FactoryError(CONFIG_LOCKED_CODE, CONFIG_LOCKED[action]);
    }
  }

  // Call after the workspace's last Task check ends. Its worktree shares the Git config lock.
  async afterTaskCheck(workspaceName: string, ticket: string): Promise<void> {
    const job = await this.#store.jobs.read(workspaceName, ticket).catch(() => undefined);
    await this.clearAfter(workspaceName, undefined, job === undefined ? undefined : { job, iteration: job.iteration });
  }

  // Retry when a job moves to ready_for_human_review with config_locked or leaves sandboxed states.
  // A retry's own writes do not trigger another retry.
  async afterJobChange(job: Job, from: JobState | null): Promise<void> {
    const left = from !== null && SANDBOXED_STATES.includes(from) && !SANDBOXED_STATES.includes(job.state);
    const waiting = from !== job.state && lockedOut(job);
    if (left || waiting) {
      await this.handOverLocked(job.workspace);
    }
  }

  // Skip old runs. During an update, leave retries to the catch-up after the update.
  // Per-job retry failures are logged.
  async handOverLocked(workspace?: string): Promise<void> {
    if (updateMarked(this.#settings.config.stateDir)) {
      return;
    }
    const all = await this.#store.jobs.list();
    for (const job of all.filter((one) => lockedOut(one) && !oldRun(one) && (workspace === undefined || one.workspace === workspace))) {
      if (sandboxesRunning(all, job.workspace)) {
        continue;
      }
      try {
        const outcome = await this.#tracked(job.workspace, job.ticket, 'hand_over', () => this.#handoverLocked(job.workspace, job.ticket, true));
        if (outcome !== undefined) {
          console.log(`${job.workspace}/${job.ticket}: handed over to the checkout now that no other job of the workspace runs`);
        }
      } catch (error) {
        console.error(`${job.workspace}/${job.ticket}: the hand-over after config_locked failed: ${(error as Error).message}`);
      }
    }
  }

  async handoverNote(job: Job, note: string): Promise<void> {
    console.error(`${job.workspace}/${job.ticket}: ${note}`);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'handover', action: 'note', note });
  }

  async #endHandover(job: Job): Promise<Job> {
    const { handover, ...rest } = job;
    if (handover !== undefined) {
      await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'handover', action: 'ended', handover });
    }
    return rest;
  }

  handover(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string }> {
    return this.#tracked(workspaceName, ticket, 'hand_over', () => this.#handoverLocked(workspaceName, ticket, false)) as Promise<{ state: JobState; branch: string }>;
  }

  // A retry returns undefined if the job stopped waiting or handOver refuses it.
  // Recheck after the runner settles because it can change the job.
  #handoverLocked(workspaceName: string, ticket: string, retry: boolean): Promise<{ state: JobState; branch: string } | undefined> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const check = (job: Job): boolean => {
        refuseOldRun(job);
        if (retry && !lockedOut(job)) {
          return false;
        }
        if (job.state !== 'ready_for_human_review') {
          throw new FactoryError('invalid_state', `sf handover needs ready_for_human_review; the job is ${job.state}.`);
        }
        if (job.prepared_commit === null || job.base_commit === null) {
          throw new FactoryError('invalid_state', `The job ${workspaceName}/${ticket} has no prepared commit to hand over.`);
        }
        return true;
      };
      if (!check(await this.#store.job(workspaceName, ticket))) {
        return undefined;
      }
      await this.#peers.mr.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      if (!check(job)) {
        return undefined;
      }
      const workspace = await this.#settings.resolve(workspaceName);
      const content = await this.#peers.mr.mrContent(job);
      const outcome = await this.handOver(job, workspace, content);
      if (!outcome.ok) {
        if (outcome.error.code === 'handover_interrupted' || outcome.error.code === DESIGN_PROOF_REQUIRED) {
          await this.#store.transition(outcome.job, 'needs_human', 'hand_over', outcome.error, undefined, { by: handoverBy(retry) });
        } else if (retry || outcome.error.code === CONFIG_LOCKED_CODE) {
          await this.#store.jobs.write({ ...outcome.job, handoff_skipped: outcome.error });
        }
        if (retry) {
          console.error(`${workspaceName}/${ticket}: not handed over: ${outcome.error.message} (${outcome.error.code})`);
          return undefined;
        }
        throw new FactoryError(outcome.error.code, outcome.error.message);
      }
      const next = await this.#store.transition(outcome.job, 'handed_over', 'hand_over', undefined, [content.title, notificationLine((await this.#peers.status.lastFiles(job)) ?? [])], { by: handoverBy(retry) });
      return { state: next.state, branch: next.branch };
    });
  }

  // Takeback uses no runner slot. With silent, suppress the state notification.
  // The still callback checks that the locked job matches the caller's selection.
  takeback(workspaceName: string, ticket: string, silent = false, still?: (job: Job) => boolean): Promise<{ state: JobState; branch: string; worktree: string }> {
    return this.#tracked(workspaceName, ticket, 'take_back', () => lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      this.checkHandedOverJob(await this.#store.job(workspaceName, ticket), 'sf takeback');
      await this.#peers.mr.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      if (still !== undefined && !still(job)) {
        throw new FactoryError('invalid_state', `The job for ${workspaceName}/${ticket} changed since it was chosen; nothing was taken back.`);
      }
      const taken = await this.#takenBack(job, await this.#settings.resolve(workspaceName), 'sf takeback');
      const next = await this.#store.transition(taken, 'ready_for_human_review', 'take_back', undefined, silent ? SILENT_LINES : undefined);
      return { state: next.state, branch: next.branch, worktree: taken.worktree! };
    }));
  }

  // Hold the operation lock. Takeback checks that the user's checkout is on the job's branch
  // at its base and matches the saved files, so it cannot discard the user's edits.
  async #takenBack(job: Job, workspace: Workspace, command: string): Promise<Job> {
    const handover = this.checkHandedOverJob(job, command);
    const worktree = job.worktree ?? this.worktreePath(job.workspace, job.ticket);
    await this.#locks.gitLocked(job.workspace, async () => {
      // Check the sandbox lock before switching so restoring Git config can succeed afterward.
      await this.#freeConfig(job, workspace.workCheckout, 'takeback');
      await takeBack(workspace.workCheckout, worktree, job.ticket, handover);
    });
    return { ...(await this.#endHandover(job)), worktree, prepared_commit: handover.saved };
  }

  checkHandedOverJob(job: Job, command: string): Handover {
    if (job.state !== 'handed_over' || job.handover === undefined) {
      throw new FactoryError('invalid_state', `${command} needs handed_over; the job is ${job.state}.`);
    }
    if (job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    return job.handover;
  }

  handedDone(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string; commit?: string; same_tree?: boolean | null }> {
    return this.#pushCheck(workspaceName, ticket, true);
  }

  // Trust the user's merge confirmation or the caller's evidence without querying origin.
  // The still callback checks that the evidence matches the job read under the lock.
  markHandedDone(workspaceName: string, ticket: string, silent = false, still?: (job: Job) => boolean): Promise<{ state: JobState; branch: string }> {
    return this.#tracked(workspaceName, ticket, 'handed_done', () => lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      this.checkHandedOverJob(await this.#store.job(workspaceName, ticket), 'sf handed-done --merged');
      await this.#peers.mr.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      this.checkHandedOverJob(job, 'sf handed-done --merged');
      if (still !== undefined && !still(job)) {
        throw new FactoryError('invalid_state', `The job for ${workspaceName}/${ticket} changed since it was found merged; nothing was marked.`);
      }
      await this.#store.jobs.appendEvent(workspaceName, ticket, { ts: now(), iteration: job.iteration, type: 'handover_marked_done' });
      const ended = await this.leaveCheckout(job, await this.#settings.resolve(workspaceName), true);
      const lines = silent ? SILENT_LINES : [mrMessage((await this.#store.jobs.readMrText(job.workspace, job.ticket)) ?? '').title];
      const next = await this.#store.transition(ended, 'pushed', 'marked_done', undefined, lines);
      return { state: next.state, branch: next.branch };
    }));
  }

  // Query origin outside the operation lock. minIntervalMs limits background requests.
  // On check failure, log it and return the saved state if the job can be read.
  async checkHandedOver(workspaceName: string, ticket: string, minIntervalMs = 0): Promise<{ state: JobState; branch: string; commit?: string; same_tree?: boolean | null }> {
    try {
      return await this.#pushCheck(workspaceName, ticket, false, minIntervalMs);
    } catch (error) {
      console.error(error);
      const job = await this.#store.jobs.read(workspaceName, ticket);
      return { state: job?.state ?? 'handed_over', branch: job?.branch ?? '' };
    }
  }

  #pushCheck(workspaceName: string, ticket: string, done: boolean, minIntervalMs = 0): Promise<{ state: JobState; branch: string; commit?: string; same_tree?: boolean | null }> {
    return this.#tracked(workspaceName, ticket, done ? 'handed_done' : 'push_check', () => this.#pushCheckTracked(workspaceName, ticket, done, minIntervalMs));
  }

  async #pushCheckTracked(workspaceName: string, ticket: string, done: boolean, minIntervalMs: number): Promise<{ state: JobState; branch: string; commit?: string; same_tree?: boolean | null }> {
    const asked = await this.#locks.locked(async () => {
      const job = await this.#store.job(workspaceName, ticket);
      if (!done && (job.state !== 'handed_over' || job.handover === undefined || job.handover.step !== null)) {
        return { job };
      }
      this.checkHandedOverJob(job, 'sf handed-done');
      const checked = job.handover!.checked_at;
      if (!done && checked !== null && Date.now() - Date.parse(checked) < minIntervalMs) {
        return { job };
      }
      await this.#peers.mr.settled(workspaceName, ticket);
      // Only background requests update the timestamp used to throttle origin checks.
      if (done) {
        return { job, handover: job.handover! };
      }
      const next: Job = { ...job, handover: { ...job.handover!, checked_at: now() } };
      await this.#store.jobs.write(next);
      return { job: next, handover: next.handover! };
    });
    if (asked.handover === undefined) {
      return { state: asked.job.state, branch: asked.job.branch };
    }
    const workspace = await this.#settings.resolve(workspaceName);
    const remote = await remoteBranch(workspace.workCheckout, ticket, asked.handover, pushedBranch(asked.job));
    return this.#locks.locked(async () => {
      const job = await this.#store.job(workspaceName, ticket);
      // Discard the reply if the handover ended, was replaced, or has a step in progress.
      if (job.state !== 'handed_over' || job.handover?.at !== asked.handover.at || job.handover.step !== null) {
        if (done) {
          throw new FactoryError('invalid_state', `The job changed while origin was asked; it is ${job.state}.`);
        }
        return { state: job.state, branch: job.branch };
      }
      await this.#peers.mr.settled(workspaceName, ticket);
      const pushed = this.#pushedCommit(job, remote, done);
      if (pushed === undefined) {
        return { state: job.state, branch: job.branch };
      }
      await this.#store.jobs.appendEvent(workspaceName, ticket, { ts: now(), iteration: job.iteration, type: 'handover_pushed', commit: pushed.commit, same_tree: pushed.same_tree });
      const ended = await this.leaveCheckout(job, workspace, true);
      const next = await this.#store.transition({ ...ended, prepared_commit: pushed.commit }, 'pushed', 'pushed_by_user', undefined, [mrMessage((await this.#store.jobs.readMrText(job.workspace, job.ticket)) ?? '').title], { by: done ? { command: 'handed-done', actor: 'unknown' } : 'rule' });
      return { state: next.state, branch: next.branch, commit: pushed.commit, same_tree: pushed.same_tree };
    });
  }

  // The background check ignores a commit unknown locally. Explicit handed-done accepts it
  // with same_tree set to null.
  #pushedCommit(job: Job, remote: RemoteBranch, done: boolean): { commit: string; same_tree: boolean | null } | undefined {
    if (remote.kind === 'pushed') {
      return { commit: remote.commit, same_tree: remote.same_tree };
    }
    if (remote.kind === 'unknown' && done) {
      return { commit: remote.commit, same_tree: null };
    }
    if (!done) {
      return undefined;
    }
    const why = remote.kind === 'unrelated'
      ? `The branch ${pushedBranch(job)} on origin (${remote.commit.slice(0, 12)}) does not descend from the job's base ${job.handover!.base.slice(0, 12)}; push your changes to it first.`
      : `The branch ${pushedBranch(job)} is not on origin with your changes; push it first.`;
    throw new FactoryError('not_pushed', `${why} If you merged it another way, use Merged — archive (sf handed-done --merged).`);
  }

  // Only restore settings that still hold the factory's values, preserving the user's edits.
  async leaveCheckout(job: Job, workspace: Workspace, pushed: boolean): Promise<Job> {
    const checkout = workspace.workCheckout;
    let worktree = job.worktree;
    if (job.handover !== undefined) {
      const handover = job.handover;
      await this.#locks.gitLocked(job.workspace, async () => {
        await restoreConfig(checkout, job.ticket, handover);
        if (pushed) {
          await rm(await commitMessagePath(checkout, job.ticket), { force: true });
        }
      });
    }
    if (pushed && worktree !== null) {
      const failure = await this.#locks.gitLocked(job.workspace, () => removeWorktree(checkout, worktree!));
      if (failure === undefined) {
        worktree = null;
      } else {
        await this.handoverNote(job, `The worktree could not be removed after the push: ${failure}`);
      }
    }
    return { ...(await this.#endHandover(job)), worktree };
  }

  // Hold the operation lock. Save the checkout snapshot before recording the asking step.
  // After that write, retry from the snapshot once. A replay gets one try.
  // On failure, keep the step for recovery and stop with ask_interrupted.
  async askForChanges(job: Job, workspace: Workspace): Promise<Job> {
    const begun = job.handover?.step === 'asking' ? job.handover : undefined;
    const handover = begun ?? this.checkHandedOverJob(job, 'sf say');
    const checkout = workspace.workCheckout;
    const worktree = job.worktree ?? this.worktreePath(job.workspace, job.ticket);
    let current = job;
    // Treat the Ask as started only after its recovery record is durable.
    const record = async (next: Handover): Promise<void> => {
      const asking = { ...current, handover: next };
      await this.#store.jobs.write(asking);
      current = asking;
    };
    const target = targetBranch(job);
    let kept: string[];
    let base: string;
    const finish = (from: Handover): ReturnType<typeof finishAsk> => this.#locks.gitLocked(job.workspace, () => finishAsk(checkout, worktree, job.ticket, from, target));
    try {
      ({ kept, base } = begun !== undefined ? await finish(begun) : await this.#locks.gitLocked(job.workspace, () => askForChanges({ checkout, worktree, ticket: job.ticket, handover, target, record })));
    } catch (error) {
      const recorded = current.handover;
      if (recorded?.step !== 'asking') {
        throw error;
      }
      try {
        if (begun !== undefined) {
          throw error;
        }
        ({ kept, base } = await finish(recorded));
      } catch (again) {
        console.error(again);
        if (job.state === 'needs_human') {
          throw new FactoryError('ask_interrupted', job.error?.message ?? (again as Error).message);
        }
        const message = `Ask for changes failed after your checkout was saved as refs/factory/${job.ticket}-ask (${(error as Error).message.slice(0, 300)}); sf serve finishes it when it starts again.`;
        // Keep this stop outside the message journal because a successful replay skips it.
        await journalScope.exit(() => this.#store.transition({ ...current, prepared_commit: null }, 'needs_human', 'ask_for_changes', { code: 'ask_interrupted', message }));
        throw new FactoryError('ask_interrupted', message);
      }
    }
    if (kept.length > 0) {
      await this.handoverNote(current, `Ask for changes left these files in your checkout, changed after the snapshot: ${kept.join(', ')}.`);
    }
    return { ...(await this.#endHandover(current)), worktree, prepared_commit: null, base_commit: base };
  }
}
