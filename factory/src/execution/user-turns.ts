// The turns the user asks for (TurnsPart's, src/execution/turns.ts): a message (say; the Send of the last review's comments
// and a change asked for take it too), the last review's comments dismissed, and the quick fix. A message and a quick fix
// are checked where they are asked and again in the runner, which then sends them into the job's session; a dismissal is
// recorded where it is asked, with no turn.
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
import { onWorkflow } from './workflow-landing-recovery.js';
import { guardedChange, refuseAtHookStop } from './workflow-hook-holds.js';
import { quickFixLimits } from './workflow-step-model.js';
import { refuseConflictHold } from '../turn-admission.js';
import { sayEvidence } from './continuation-effects.js';
import { journaledEvent, journaledJobWrite, journaledLedger, journalOf } from './continuation-journal.js';
import { planSay, recordSay, recordSettle } from '../user-actions.js';
import { atHeldStep, heldPreparation, rerunHeldRound } from './agent-holds.js';
import { atGuardedStop } from './workflow-guarded-decisions.js';
import type { TurnsPeers } from './turns.js';

// The stops of the limits: the user's message at one starts their counts again.
const LIMIT_STOPS: readonly string[] = ['iteration_limit', 'gate_rounds', 'gate_budget'];

// Whether a message's replay (in its continuation's journal) meets the Ask for changes it began: cut off, or finished (handed over, the record gone).
const askBegun = (job: Job): boolean => journalOf(job) !== undefined && (job.handover?.step === 'asking' || (job.state === 'handed_over' && job.handover === undefined));

// Whether a quick fix's replay (in its continuation's journal) meets the record its first change put on the job.
const quickFixBegun = (job: Job): boolean => journalOf(job) !== undefined && job.quick_fix !== undefined;

// Whether a quick fix's replay (in its continuation's journal) goes on as an ordinary message, with a full review: at a stop (its
// Ask for changes failed, or its turn did), or working without the record, which such a replay took off before it was cut off itself.
const asMessage = (job: Job): boolean => journalOf(job) !== undefined && (job.state === 'needs_human' || (job.state === 'working' && job.quick_fix === undefined));

// The risk the arbiter accepted that a message reopens (ReviewsPart.settle), with the user's note.
interface Reopens { id: string; note: string }

// Whether a message answers the Fix round limit's stop: the job's own, or, for a replay that finds the job
// moved on to working, the one its continuation's journal was staged at.
async function atIterationLimit(job: Job): Promise<boolean> {
  if (job.state === 'needs_human' && job.error?.code === 'iteration_limit') return true;
  const journal = journalOf(job);
  return journal !== undefined && (await journal.store.load())?.continuations?.[journal.key]?.original_stop.code === 'iteration_limit';
}

// The ledger as a message that reopens a risk leaves it: the entry settled by the user as a fix, asked at the job's iteration, so the
// Report of the message's turn answers it. An entry the same message reopened before a cut stays as it is. Refused with settle's reason.
function reopenedLedger(ledger: LedgerEntry[], { id, note }: Reopens, iteration: number): LedgerEntry[] {
  if (ledger.some((entry) => entry.id === id && entry.status === 'user_fix' && entry.asked === iteration)) return ledger;
  const settled = settle(ledger, id, 'fix', note, now());
  if (typeof settled === 'string') throw new FactoryError('invalid_state', settled);
  return settled.map((entry) => (entry.id === id ? { ...entry, asked: iteration } : entry));
}

// What the user's turns call of the Implementer's turns.
export interface UserTurnsHost {
  session(job: Job, workspace: Workspace): ImplementerSession;
  resumeFix(job: Job): Promise<boolean>;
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

  // The ports of the decision lock (#guarded), of a held review round run again (rerunHeldRound) and of
  // the quick fix's limits (quickFixLimits).
  #holdPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }

  // A user message into the session, queued as its next turn (in the runner's queue first, then,
  // while a turn runs, in the session's).
  say(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'say', message }) as Promise<{ state: JobState; queued: boolean }>;
  }

  // A change sf serve makes to the job's files outside its runner, under the decision lock
  // (workflow-hook-holds.ts's guardedChange).
  #guarded<T>(workspaceName: string, ticket: string, change: (read: () => Promise<Job | undefined>) => Promise<T>): Promise<T> {
    return guardedChange(this.#holdPorts(), { workspace: workspaceName, ticket }, change);
  }

  // Send of the last review's comments on the dashboard: the stored texts of the comments the page
  // chose (ids, at the iteration it showed), as one message through say, the User's own (on a
  // handed_over job, Ask for changes). The check, the say and the record of the ids sent and of the
  // other shown ones (shownIds) dismissed are one step under the job's lock (sendShownComments).
  // Refused without sending when the job shows other comments or none at that iteration
  // (review_changed) and for no ids, an id not shown or given twice, or a message too long (invalid_content).
  sendLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[], shownIds: string[]): Promise<{ state: JobState; queued: boolean }> {
    return sendShownComments(this.#store.jobs, workspaceName, ticket, iteration, { ids, shownIds }, () => this.#store.job(workspaceName, ticket), (message) => this.say(workspaceName, ticket, message));
  }

  // Dismiss of the last review's comments: the chosen ids recorded dismissed, refused as a Send is
  // except for the message's length; how many were recorded. Its check runs under the decision lock
  // first in the section, before the sending marker is removed (#guarded).
  dismissLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[]): Promise<{ dismissed: number }> {
    return this.#guarded(workspaceName, ticket, (read) => dismissShownComments(this.#store.jobs, workspaceName, ticket, iteration, ids, () => this.#store.job(workspaceName, ticket), async () => void (await read())));
  }

  // sf say needs a job with a session to go on with and a non-empty text message.
  checkSay(job: Job, message: string): void {
    // A cut-off step of the hand-over is recover()'s to repair first, but an Ask for changes that the message's own replay finishes.
    const asked = askBegun(job);
    if (!asked && job.handover !== undefined && job.handover.step !== null) throw cutOffError(job, job.handover.step);
    // A parked job has no session to queue a message in: Resume carries it.
    if (job.state === 'waiting_limit') {
      throw new FactoryError('invalid_state', `The job waits for the usage limit to reset. Resume the job with sf resume ${job.workspace} ${job.ticket}.`);
    }
    if (!statesWith('sayable').includes(job.state)) {
      throw new FactoryError('invalid_state', `sf say needs working, awaiting_review, needs_human, ready_for_human_review or handed_over; the job is ${job.state}.`);
    }
    refuseAtHookStop(job); // a failed hook takes no message: Restart or Abort
    refuseConflictHold(job); // nor a hold of Commit's conflict turn (turn-admission.ts)
    if (job.state === 'handed_over' && !asked) {
      this.#peers.handover.checkHandedOverJob(job, 'sf say');
    }
    if (message.trim() === '' || message.includes('\0')) {
      throw new FactoryError('invalid_content', 'The message must be non-empty text.');
    }
  }

  // sf quickfix: a user message as one turn, then MR preparation without a review round while the
  // change stays small (src/quick-fix.ts); only on a job ready for human review or handed over.
  quickFix(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'quick_fix', message }) as Promise<{ state: JobState; queued: boolean }>;
  }

  // sf quickfix needs ready_for_human_review or handed_over, the commit the user had (the hand-over's
  // saved commit, or the prepared commit) to measure the fix against, and what sf say needs. Its own
  // replay that finds the record on the job needs only the last.
  checkQuickFix(job: Job, message: string): void {
    const begun = quickFixBegun(job);
    if (!begun && job.state !== 'ready_for_human_review' && job.state !== 'handed_over') {
      throw new FactoryError('invalid_state', `sf quickfix needs ready_for_human_review or handed_over; the job is ${job.state}. Use sf say.`);
    }
    this.checkSay(job, message);
    if (!begun) quickFixBaseline(job);
  }

  // The quick fix in the runner: sayInRunner's steps with the quick fix's record and note.
  quickFixInRunner(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#userTurn(workspaceName, ticket, message, true);
  }

  // The message in the runner. A message at a limit stop, and a new request (a message or a quick
  // fix) to a job ready for review or handed over, starts the limits' counts again (stalled_fixes
  // and gate_stalled to 0, the gate budget from the tokens used so far; least_open stays), written
  // with the turn's transition; after iteration_limit it carries the findings the
  // refused Fix held back (heldBackNote), which the turn's Report answers as a Fix section's. Go on at a
  // guarded launch's hold of MR preparation prepares the MR again (agent-holds.ts's heldPreparation). A
  // message ends a quick fix: its record goes, and the next iteration gets a review round. reopens: the message
  // reopens a risk the arbiter accepted (sf settle fix): it carries the entry, and the ledger is written before it goes.
  // That runs only in its continuation's journal, which makes the ledger's change and the message one piece of work across a cut.
  // Outside one (a run pinned to the classic engine after the command checked it) it is refused before anything is read or written.
  async sayInRunner(workspaceName: string, ticket: string, message: string, reopens?: Reopens): Promise<{ state: JobState; queued: boolean }> {
    if (reopens !== undefined && journalOf({ workspace: workspaceName, ticket }) === undefined) {
      throw new FactoryError('invalid_state', 'The run is on the classic engine now. Nothing was changed. Send sf settle again.');
    }
    const held = await this.#store.jobs.read(workspaceName, ticket);
    refuseConflictHold(held); // checked again as the runner takes it: a queued Go on or Say neither pins the run nor starts work
    const retry = (await heldPreparation(this.#store.jobs, held, message)) ? this.#peers.mr.retryMrInRunner : undefined;
    return retry === undefined ? this.#userTurn(workspaceName, ticket, message, false, reopens) : { ...(await retry.call(this.#peers.mr, workspaceName, ticket)), queued: false };
  }

  // The user's turn of sf say or, with asked, of sf quickfix. The quick fix's record is read on the
  // job as the user had it, before Ask for changes and #reopen change it, and written with the turn's
  // transition, before the turn is sent; in a continuation's journal with the first of those changes,
  // which takes its baseline away, so a replay goes on with it. A message's reopens is checked before
  // anything is written, and its ledger written after every check of the message, right before it goes.
  #userTurn(workspaceName: string, ticket: string, message: string, asked: boolean, reopens?: Reopens): Promise<{ state: JobState; queued: boolean }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      let job = await this.#store.job(workspaceName, ticket);
      const quick = asked && !asMessage(job);
      if (quick) {
        this.checkQuickFix(job, message);
      } else {
        this.checkSay(job, message);
        // The last review's comments a Send is sending go only while the job still waits for the User at the iteration the
        // Send checked: a message that came first may have moved it on (working in a continuation's journal: this message did).
        await (job.state === 'working' && journalOf(job) !== undefined ? undefined : checkLastReviewSend(this.#store.jobs, job, message));
        // Go on at a guarded launch's hold of a review round, or at its reviewer's after hook's guarded stop, runs that round again (agent-holds.ts).
        const rerun = atHeldStep(job) || atGuardedStop(job) ? await rerunHeldRound(this.#holdPorts(), (next) => this.#peers.reviews.startReview(next), job, message) : undefined;
        if (rerun !== undefined) return rerun;
      }
      // Read on the job as it stopped, before anything below changes it; an unreadable ledger refuses the message with nothing written.
      // A message at a limit stop, or a new request to a job ready for review or handed over (its Ask for changes stopped and finished here by its replay too).
      const code = job.state === 'needs_human' ? job.error?.code ?? '' : '';
      const restarts = LIMIT_STOPS.includes(code) || job.state === 'ready_for_human_review' || job.state === 'handed_over' || (code === 'ask_interrupted' && journalOf(job) !== undefined);
      const readLedger = (): Promise<LedgerEntry[]> => this.#store.jobs.readLedger(workspaceName, ticket);
      const reopened = reopens === undefined ? undefined : reopenedLedger(await readLedger(), reopens, job.iteration);
      // The held-back findings have a reopened risk among them; elsewhere the message carries that one alone.
      const note = (await atIterationLimit(job)) ? heldBackNote(reopened ?? (await readLedger()), job.iteration)
        : reopens !== undefined && reopened !== undefined ? reopenedNote(reopened, reopens.id, job.iteration) : '';
      const restart: Pick<Job, 'stalled_fixes' | 'gate_stalled' | 'gate_budget_from'> = restarts ? { stalled_fixes: 0, gate_stalled: 0, gate_budget_from: job.gate_tokens } : {};
      const workspace = this.#sessions.live.get(`${workspaceName}/${ticket}`)?.workspace ?? (await this.#settings.resolve(workspaceName));
      const record = !quick ? undefined : quickFixBegun(job) ? job.quick_fix : await quickFixRecord(job, workspace.workCheckout, await this.#store.jobs.readMeta(workspaceName, ticket, job.iteration));
      if (record !== undefined && journalOf(job) !== undefined) job = { ...job, quick_fix: record };
      if (job.handover !== undefined && (job.state === 'handed_over' || job.handover.step === 'asking')) {
        // Ask for changes, or the rest of one cut off: the checkout's state back into the job; by hand, so the run queue's limit does not apply.
        job = await this.#peers.handover.askForChanges(job, workspace);
      }
      // No turn while the user's checkout holds the branch, before anything else is written.
      const free = job;
      const { worktree } = free;
      const checkFree = (): Promise<void> => checkBranchFree(workspace.workCheckout, worktree, free.branch, ticket);
      // A rebase of the factory's own that a cut of MR preparation left goes first on a run of the workflow engine: the turn
      // starts on the branch. The classic engine's and the conflict turn's are continued at the turn's end.
      const abortsLeft = job.state === 'needs_human' && !job.mr_conflict_turn && onWorkflow(this.#holdPorts(), job);
      await this.#locks.gitLocked(workspaceName, async () => {
        await checkFree();
        if (abortsLeft && worktree !== null && (await exists(worktree)) && (await abortLeftRebase(worktree))) await checkFree(); // the first check says nothing of a worktree in a rebase
      });
      // A Fix saved and not applied (a stop came between its file and its turn) goes first, as saved
      // (fix): its turn gets the Fix, and the message is queued after it with the limits' restart. The
      // message ends a quick fix with the Fix's own state change: a replay after it finds no record.
      if (!quick && (await this.#host.resumeFix(withoutQuickFix(job)))) {
        job = await this.#store.job(workspaceName, ticket);
        if (restarts) {
          job = { ...job, ...restart };
          await journaledJobWrite(this.#store.jobs, 'restart', job);
        }
      }
      if (job.state === 'ready_for_human_review') {
        job = await this.#host.reopen(job, workspace);
      }
      // A commit prepared before this turn is never pushed.
      if (job.prepared_commit !== null) {
        job = { ...job, prepared_commit: null };
        await this.#store.jobs.write(job);
      }
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      const session = this.#host.session(job, workspace);
      const queued = session.busy;
      // A change made while the job was paused and not handed on yet.
      const change = job.task_sha256 === undefined ? undefined : await this.#peers.control.taskChange(workspace, job);
      job = await this.#peers.start.syncTask(workspace, job);
      let text = note === '' ? message : `${message}\n\n${note}`;
      let said: string | undefined;
      if (record !== undefined) {
        const { iteration } = job;
        // A replay that finds the job working has only its message left to send.
        if (job.state !== 'working') {
          // Its journal keeps it as what the user did with this request, as a message's own event.
          await journaledEvent(this.#store.jobs, job, 'user_action/say', () => ({ ts: now(), iteration, type: 'quick_fix', action: 'asked', from: record.from }));
          // from: ready_for_human_review, handed_over (checkQuickFix)
          job = await this.#store.transition({ ...job, ...restart, quick_fix: record }, 'working', 'quick_fix');
        }
        const { maxLines, maxFiles } = await quickFixLimits(this.#holdPorts(), job); // as its change is judged (quick-fix-step.ts)
        text = `${message}\n\n${quickFixNote(maxLines, maxFiles)}`;
      } else if (job.state !== 'working') {
        // A message after the expired login's budget was spent (Go on, Send): the login's retries count again.
        const { login_retries: _retries, ...renewed } = job;
        const stopped = job.state === 'needs_human' && job.error?.code === LOGIN_EXHAUSTED_CODE && job.error.message === LOGIN_EXHAUSTED_MESSAGE ? renewed : job;
        // from: awaiting_review, needs_human, ready_for_human_review, handed_over (checkSay; working changes no state)
        job = await this.#store.transition({ ...withoutQuickFix(stopped), ...restart }, 'working', 'say');
        said = job.updated_at;
      } else if (job.quick_fix !== undefined) {
        job = withoutQuickFix(job);
        await this.#store.jobs.write(job);
      }
      // A new session of a job whose current Fix the Task file shows cut or not at all (a fresh Fix
      // turn stopped before its session started) gets the Fix whole before the message.
      const fixBlock = await pendingFixBlock(this.#store.jobs, job);
      const withFix = fixBlock === undefined ? text : `${fixBlock}\n\n${text}`;
      if (reopens !== undefined) await this.#writeReopened(job, reopens);
      // The user's own message (a planner note or last review comments they sent too); the note of the findings goes in it on their behalf.
      // With the Fix before it, the user's text is recorded as said: the Stream shows it whole and nothing of the frame.
      if (!quick) await planSay(workspaceName, ticket, job.iteration, said, free); // in a continuation's journal, staged before the message goes
      session.send(factoryPrompt(this.#host.withChange(withFix, ticket, change), ticket, job.iteration + 1, this.#host.imagesLine(job), job.base_commit, workspace.testCommand !== undefined), DENIED_TOOLS, undefined, 'user', fixBlock === undefined ? undefined : text, sayEvidence());
      if (!quick) await recordSay(this.#store.jobs, workspaceName, ticket, job.iteration, said, free);
      return { state: job.state, queued };
    });
  }

  // The reopened risk written, from the ledger as it is by then (a saved Fix that went first changed it), and the user's settlement
  // recorded: each once, by its continuation's journal (sayInRunner).
  async #writeReopened(job: Job, reopens: Reopens): Promise<void> {
    const { jobs } = this.#store;
    const { workspace, ticket, iteration } = job;
    const { ledger } = await journaledLedger(jobs, job, 'settle', async () => ({ ledger: reopenedLedger(await jobs.readLedger(workspace, ticket), reopens, iteration) }));
    await recordSettle(jobs, workspace, ticket, iteration, ledger, reopens.id);
  }
}
