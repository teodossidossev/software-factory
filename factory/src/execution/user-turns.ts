// User messages, quick fixes, and last-review choices.
// The runner rechecks messages and quick fixes before sending them.
import type { ImageRef } from '../attachments.js';
import { FactoryError } from '../errors.js';
import { checkBranchFree } from '../handoff.js';
import { type Job, type JobState, now, statesWith } from '../jobs.js';
import { checkLastReviewSend, dismissShownComments, sendShownComments } from '../last-review-choices.js';
import { heldBackNote, type LedgerEntry, reopenedNote, settle } from '../ledger.js';
import { factoryPrompt, quickFixNote } from '../prompts.js';
import { quickFixBaseline, quickFixRecord, withoutQuickFix } from '../quick-fix.js';
import { DENIED_TOOLS } from '../rules.js';
import type { Workspace } from '../registry.js';
import type { ImplementerSession } from '../session.js';
import { type JobStorePort, type LivePort, type LockPort, lockedJob, type SettingsPort } from './ports.js';
import { cutOffError } from './errors.js';
import { abortLeftRebase } from './onto-target.js';
import { LOGIN_EXHAUSTED_CODE, LOGIN_EXHAUSTED_MESSAGE } from './implementer-adapter.js';
import { pendingFixBlock } from './prompts.js';
import { exists } from './shared.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { guardedChange, refuseAtHookStop } from './workflow-hook-holds.js';
import { quickFixLimits } from './workflow-step-model.js';
import { readersBlock } from './workflow-step-control.js';
import { sayEvidence } from './continuation-effects.js';
import { journaledEvent, journaledJobWrite, journaledLedger, journalOf } from './continuation-journal.js';
import { planSay, recordSay, recordSettle } from '../user-actions.js';
import { atHeldStep, heldPreparation, rerunHeldRound } from './agent-holds.js';
import { atGuardedStop } from './workflow-guarded-decisions.js';
import type { TurnsPeers } from './turns.js';

const LIMIT_STOPS: readonly string[] = ['iteration_limit', 'gate_rounds', 'gate_budget'];

// Replay can continue the message after Ask for changes has cleared the handover record.
const askBegun = (job: Job): boolean => journalOf(job) !== undefined && (job.handover?.step === 'asking' || (job.state === 'handed_over' && job.handover === undefined));

const quickFixBegun = (job: Job): boolean => journalOf(job) !== undefined && job.quick_fix !== undefined;

// Replay the quick fix as a regular reviewed turn if the job stopped or is working without
// its quick-fix record. An earlier replay may have cleared that record before it was interrupted.
const asMessage = (job: Job): boolean => journalOf(job) !== undefined && (job.state === 'needs_human' || (job.state === 'working' && job.quick_fix === undefined));

interface Reopens { id: string; note: string }

// Use the original stop from the journal so replay includes the held-back findings.
async function atIterationLimit(job: Job): Promise<boolean> {
  if (job.state === 'needs_human' && job.error?.code === 'iteration_limit') return true;
  const journal = journalOf(job);
  return journal !== undefined && (await journal.store.load())?.continuations?.[journal.key]?.original_stop.code === 'iteration_limit';
}

// Pin the reopened finding to this iteration so the turn's Report answers it.
// Keep the existing settlement if the same request already reopened it.
function reopenedLedger(ledger: LedgerEntry[], { id, note }: Reopens, iteration: number): LedgerEntry[] {
  if (ledger.some((entry) => entry.id === id && entry.status === 'user_fix' && entry.asked === iteration)) return ledger;
  const settled = settle(ledger, id, 'fix', note, now());
  if (typeof settled === 'string') throw new FactoryError('invalid_state', settled);
  return settled.map((entry) => (entry.id === id ? { ...entry, asked: iteration } : entry));
}

export interface UserTurnsHost {
  session(job: Job, workspace: Workspace): ImplementerSession;
  resumeFix(job: Job): Promise<boolean>;
  rowFix(job: Job): Promise<{ job: Job; prompt: string; images?: ImageRef[] } | undefined>;
  reopen(job: Job, workspace: Workspace): Promise<Job>;
  withChange(prompt: string, ticket: string, change: { diff: string | undefined } | undefined): string;
  imagesLine(job: Job): { dir: string; names: string[] } | undefined;
}

export class UserTurns {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #sessions: LivePort;
  readonly #settings: SettingsPort;
  readonly #peers: TurnsPeers;
  readonly #host: UserTurnsHost;

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, settings: SettingsPort, peers: TurnsPeers, host: UserTurnsHost) {
    this.#store = store;
    this.#locks = locks;
    this.#sessions = sessions;
    this.#settings = settings;
    this.#peers = peers;
    this.#host = host;
  }

  #holdPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }

  say(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'say', message }) as Promise<{ state: JobState; queued: boolean }>;
  }

  #guarded<T>(workspaceName: string, ticket: string, change: (read: () => Promise<Job | undefined>) => Promise<T>): Promise<T> {
    return guardedChange(this.#holdPorts(), { workspace: workspaceName, ticket }, change);
  }

  // Send uses the stored comment text and checks the full set the page saw.
  // Dismiss waits for Send in this process. Choices are recorded only after the send succeeds.
  sendLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[], shownIds: string[]): Promise<{ state: JobState; queued: boolean }> {
    return sendShownComments(this.#store.jobs, workspaceName, ticket, iteration, { ids, shownIds }, () => this.#store.job(workspaceName, ticket), (message) => this.say(workspaceName, ticket, message));
  }

  // Check for a pending decision under the lock before clearing an interrupted Send's marker.
  dismissLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[]): Promise<{ dismissed: number }> {
    return this.#guarded(workspaceName, ticket, (read) => dismissShownComments(this.#store.jobs, workspaceName, ticket, iteration, ids, () => this.#store.job(workspaceName, ticket), async () => void (await read())));
  }

  checkSay(job: Job, message: string): void {
    // A message can finish the interrupted Ask for changes it began.
    const asked = askBegun(job);
    if (!asked && job.handover !== undefined && job.handover.step !== null) throw cutOffError(job, job.handover.step);
    if (job.state === 'waiting_limit') {
      throw new FactoryError('invalid_state', `The job waits for the usage limit to reset. Resume the job with sf resume ${job.workspace} ${job.ticket}.`);
    }
    if (!statesWith('sayable').includes(job.state)) {
      throw new FactoryError('invalid_state', `sf say needs working, awaiting_review, needs_human, ready_for_human_review or handed_over; the job is ${job.state}.`);
    }
    refuseAtHookStop(job);
    if (job.state === 'handed_over' && !asked) {
      this.#peers.handover.checkHandedOverJob(job, 'sf say');
    }
    if (message.trim() === '' || message.includes('\0')) {
      throw new FactoryError('invalid_content', 'The message must be non-empty text.');
    }
  }

  // A quick fix can go straight to MR preparation if the change stays within its limits.
  quickFix(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'quick_fix', message }) as Promise<{ state: JobState; queued: boolean }>;
  }

  checkQuickFix(job: Job, message: string): void {
    const begun = quickFixBegun(job);
    if (!begun && job.state !== 'ready_for_human_review' && job.state !== 'handed_over') {
      throw new FactoryError('invalid_state', `sf quickfix needs ready_for_human_review or handed_over; the job is ${job.state}. Use sf say.`);
    }
    this.checkSay(job, message);
    if (!begun) quickFixBaseline(job);
  }

  quickFixInRunner(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#userTurn(workspaceName, ticket, message, true);
  }

  // Reopening a risk requires a continuation journal so replay can finish both the ledger write
  // and the message after a cut.
  async sayInRunner(workspaceName: string, ticket: string, message: string, reopens?: Reopens): Promise<{ state: JobState; queued: boolean }> {
    if (reopens !== undefined && journalOf({ workspace: workspaceName, ticket }) === undefined) {
      throw new FactoryError('invalid_state', 'This risk could not be reopened. Nothing was changed. Send sf settle again.');
    }
    const retry = (await heldPreparation(this.#store.jobs, await this.#store.jobs.read(workspaceName, ticket), message)) ? this.#peers.mr.retryMrInRunner : undefined;
    return retry === undefined ? this.#userTurn(workspaceName, ticket, message, false, reopens) : { ...(await retry.call(this.#peers.mr, workspaceName, ticket)), queued: false };
  }

  // Read the quick-fix baseline before Ask for changes or reopen clears it.
  // With a journal, save the baseline with the first such write so replay can find it.
  #userTurn(workspaceName: string, ticket: string, message: string, asked: boolean, reopens?: Reopens): Promise<{ state: JobState; queued: boolean }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      let job = await this.#store.job(workspaceName, ticket);
      const quick = asked && !asMessage(job);
      if (quick) {
        this.checkQuickFix(job, message);
      } else {
        this.checkSay(job, message);
        // Another message may have moved the job past the review that Send showed.
        // A journaled replay can find the job working because its own message moved it there.
        await (job.state === 'working' && journalOf(job) !== undefined ? undefined : checkLastReviewSend(this.#store.jobs, job, message));
        const rerun = atHeldStep(job) || atGuardedStop(job) ? await rerunHeldRound(this.#holdPorts(), (next) => this.#peers.reviews.startReview(next), job, message) : undefined;
        if (rerun !== undefined) return rerun;
      }
      const code = job.state === 'needs_human' ? job.error?.code ?? '' : '';
      // Reset the turn limits on an ask_interrupted replay, just as on its first handover request.
      const restarts = LIMIT_STOPS.includes(code) || job.state === 'ready_for_human_review' || job.state === 'handed_over' || (code === 'ask_interrupted' && journalOf(job) !== undefined);
      // Read any needed ledger before changing the job so a failed read leaves it untouched.
      const readLedger = (): Promise<LedgerEntry[]> => this.#store.jobs.readLedger(workspaceName, ticket);
      const reopened = reopens === undefined ? undefined : reopenedLedger(await readLedger(), reopens, job.iteration);
      // At the Fix round limit, the held-back findings include any risk reopened by this message.
      const note = (await atIterationLimit(job)) ? heldBackNote(reopened ?? (await readLedger()), job.iteration)
        : reopens !== undefined && reopened !== undefined ? reopenedNote(reopened, reopens.id, job.iteration) : '';
      const restart: Pick<Job, 'stalled_fixes' | 'gate_stalled' | 'gate_budget_from'> = restarts ? { stalled_fixes: 0, gate_stalled: 0, gate_budget_from: job.gate_tokens } : {};
      const workspace = this.#sessions.live.get(`${workspaceName}/${ticket}`)?.workspace ?? (await this.#settings.resolve(workspaceName));
      const record = !quick ? undefined : quickFixBegun(job) ? job.quick_fix : await quickFixRecord(job, workspace.workCheckout, await this.#store.jobs.readMeta(workspaceName, ticket, job.iteration));
      if (record !== undefined && journalOf(job) !== undefined) job = { ...job, quick_fix: record };
      if (job.handover !== undefined && (job.state === 'handed_over' || job.handover.step === 'asking')) {
        job = await this.#peers.handover.askForChanges(job, workspace);
      }
      const free = job;
      const { worktree } = free;
      const checkFree = (): Promise<void> => checkBranchFree(workspace.workCheckout, worktree, free.branch, ticket);
      // Abort a factory rebase left by interrupted MR preparation before starting the turn.
      // Check branch ownership again after the abort, which can reattach the worktree.
      const abortsLeft = job.state === 'needs_human';
      await this.#locks.gitLocked(workspaceName, async () => {
        await checkFree();
        if (abortsLeft && worktree !== null && (await exists(worktree)) && (await abortLeftRebase(worktree))) await checkFree();
      });
      let said: string | undefined;
      // What a row of readers asked for opens this message's own turn.
      const row = quick ? undefined : await this.#host.rowFix(withoutQuickFix(job));
      if (row !== undefined) {
        said = job.state === 'working' ? undefined : row.job.updated_at;
        job = row.job;
      } else if (!quick && (await this.#host.resumeFix(withoutQuickFix(job)))) {
        // Start a saved Fix first so this message queues behind it.
        // Clear the quick-fix record with the Fix's state change so a replay sees it cleared.
        job = await this.#store.job(workspaceName, ticket);
        if (restarts) {
          job = { ...job, ...restart };
          await journaledJobWrite(this.#store.jobs, 'restart', job);
        }
      }
      if (job.state === 'ready_for_human_review') {
        job = await this.#host.reopen(job, workspace);
      }
      // Withdraw the prepared commit so approval cannot push it after this turn changes the job.
      if (job.prepared_commit !== null) {
        job = { ...job, prepared_commit: null };
        await this.#store.jobs.write(job);
      }
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      const session = this.#host.session(job, workspace);
      const queued = session.busy;
      const change = job.task_sha256 === undefined ? undefined : await this.#peers.control.taskChange(workspace, job);
      job = await this.#peers.start.syncTask(workspace, job);
      let text = note === '' ? message : `${message}\n\n${note}`;
      if (record !== undefined) {
        const { iteration } = job;
        if (job.state !== 'working') {
          await journaledEvent(this.#store.jobs, job, 'user_action/say', () => ({ ts: now(), iteration, type: 'quick_fix', action: 'asked', from: record.from }));
          job = await this.#store.transition({ ...job, ...restart, quick_fix: record }, 'working', 'quick_fix');
        }
        // Give the Implementer the same limits used to judge whether the fix needs review.
        const { maxLines, maxFiles } = await quickFixLimits(this.#holdPorts(), job);
        text = `${message}\n\n${quickFixNote(maxLines, maxFiles)}`;
      } else if (job.state !== 'working') {
        const { login_retries: _retries, ...renewed } = job;
        const stopped = job.state === 'needs_human' && job.error?.code === LOGIN_EXHAUSTED_CODE && job.error.message === LOGIN_EXHAUSTED_MESSAGE ? renewed : job;
        job = await this.#store.transition({ ...withoutQuickFix(stopped), ...restart }, 'working', 'say');
        said = job.updated_at;
      } else if (job.quick_fix !== undefined) {
        job = withoutQuickFix(job);
        await this.#store.jobs.write(job);
      }
      // Give a fresh session the full Fix if the Task file did not show it in full.
      const fixBlock = row === undefined ? await pendingFixBlock(this.#store.jobs, job) : row.prompt;
      // A fresh session at iteration 0 gets what the steps before Implement left. A turn at work has it.
      const earlier = job.session_id === null && !queued ? await readersBlock(this.#store.jobs, job) : '';
      const before = [fixBlock ?? '', earlier].filter((block) => block !== '');
      const withBlocks = [...before, text].join('\n\n');
      // Save the reopened risk before sending the message that asks the Implementer to fix it.
      if (reopens !== undefined) await this.#writeReopened(job, reopens);
      // Pass the message separately when prepending a block so the Stream shows the user's text
      // and the findings they are sending, without the factory's Fix or the earlier results.
      // Stage the Say record before sending so replay can record that same action.
      if (!quick) await planSay(workspaceName, ticket, job.iteration, said, free);
      session.send(factoryPrompt(this.#host.withChange(withBlocks, ticket, change), ticket, job.iteration + 1, this.#host.imagesLine(job), job.base_commit, workspace.testCommand !== undefined), DENIED_TOOLS, row?.images, 'user', before.length === 0 ? undefined : text, sayEvidence());
      if (!quick) await recordSay(this.#store.jobs, workspaceName, ticket, job.iteration, said, free);
      return { state: job.state, queued };
    });
  }

  // Read the ledger again because a saved Fix may have changed it.
  // The journal lets replay finish the ledger write and settlement record without repeating them.
  async #writeReopened(job: Job, reopens: Reopens): Promise<void> {
    const { jobs } = this.#store;
    const { workspace, ticket, iteration } = job;
    const { ledger } = await journaledLedger(jobs, job, 'settle', async () => ({ ledger: reopenedLedger(await jobs.readLedger(workspace, ticket), reopens, iteration) }));
    await recordSettle(jobs, workspace, ticket, iteration, ledger, reopens.id);
  }
}
