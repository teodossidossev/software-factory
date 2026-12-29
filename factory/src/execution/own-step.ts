// A workspace's own step at the workflow's cursor: a skill, a command, or a question to a person. See
// ADR 0006.
// After Implement, the Fix of these steps bypasses the iteration cap and the ledger, and reader-fix.ts
// says what it holds. A command that failed and a No there lead on, to the next step of their row or to
// that Fix. Before the first change there is no Fix, and the end of a step leads to the next step or to
// the end of the job.
// Publish the result and event before the workflow gate. Recovery can reuse a saved
// answer and finish an interrupted Fix, review or stop.
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { claudeReviews, type Job, now } from '../jobs.js';
import { type LastReviewOutput, lastReviewComments, MAX_SUMMARY_CHARS } from '../last-review.js';
import { fileNames } from '../own-files.js';
import { type OwnFindings, ownStepEvent } from '../own-step-result.js';
import type { Redactor } from '../redact.js';
import { REVIEWER } from '../review.js';
import { attemptId, commentFindings, type ResultFinding, type ReviewResult, safeText } from '../review-results.js';
import type { AttemptRecord } from '../workflow-checkpoint-schema.js';
import { currentResults, readersAfter, readersBefore } from '../workflow-readers.js';
import { goesToFix, OWN_HANDLERS, OWN_STEP_HANDLER } from '../workflow-schema.js';
import { publishHold } from './agent-holds.js';
import { journaledLaunch } from './continuation-journal.js';
import { boundResult, earlierSteps, type StepLeft } from './earlier-results.js';
import { commandUnknown, cutOff, nameEntry, type OwnStepEnd, runOwnCommand } from './own-command.js';
import { answersStep, early, failedAt, failedStop, failureLeadsOn, lostAnswer, type OwnAt, ownAt, type OwnStepAnswer, rowOf, savedAnswer, savedEndOf, tell } from './own-step-recovery.js';
import { ownSession } from './own-step-session.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';
import { answerNext, endOf, leftOut, recoveryOf, savedEnd, unsaved, type Unsent, unsentNext, unsentText, waitingStop } from './reader-fix.js';
import { reviewRedactor } from './review-denials.js';
import { type OwnStepLaunch, recordOwnStep } from './review-result-hooks.js';
import type { ReviewsControl, ReviewsTurns } from './reviews.js';
import type { RunningReview } from './shared.js';
import { WORKFLOW_AUTH_REFRESH_REQUIRED } from './workflow-agent-launch.js';
import type { ClassicStop } from './workflow-dispatch.js';
import { RECOVERY_INVALID, type Recovery, stopInvalidRecovery } from './workflow-dispatch-recovery.js';
import type { StepOutcome, WorkflowSteps } from './workflow-dispatch-steps.js';
import { bindStep, type MarkedAnswer, markedAnswer, markedResult } from './workflow-gate-reads.js';
import { settleActive } from './workflow-sessions.js';
import { ANSWER_UNSAVED, answerOutcome, questionAsked, type StepAnswer } from './workflow-step-control.js';
import { admittedLaunch } from './workflow-stock-launch.js';

export interface OwnStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  settings: SettingsPort & { readonly steps: NonNullable<SettingsPort['steps']> & Pick<WorkflowSteps, 'walk' | 'takeMark'> };
}

export interface OwnStepPeers {
  stopping(): boolean;
  control(): Pick<ReviewsControl, 'park'>;
  turns(): Pick<ReviewsTurns, 'fix'>;
  startReview(job: Job): Promise<void>;
  applying(job: Job, work: () => Promise<void>): Promise<void>;
}

const keyOf = (job: Job): string => `${job.workspace}/${job.ticket}`;

const changesOf = (stepId: string, output: LastReviewOutput, redactor: Redactor): ResultFinding[] =>
  commentFindings(output, stepId, redactor, (kind) => (kind === 'change' ? 'major' : 'advice')).filter((finding) => finding.severity === 'major');

// What can come after a step then: another one of these, or the Implementer.
const EARLY_NEXT: readonly string[] = [...OWN_HANDLERS, 'implement'];
const REVIEWS: readonly string[] = ['claude_review', 'codex_gate'];

export class OwnStep {
  readonly #ports: OwnStepPorts;
  readonly #peers: OwnStepPeers;
  readonly #pending = new Map<Promise<void>, AbortController>();

  constructor(ports: OwnStepPorts, peers: OwnStepPeers) {
    this.#ports = ports;
    this.#peers = peers;
  }

  // Call under the runner lock. True means the own step or its pending Fix took over
  // from the review round. A bound result, or else the marked session's saved answer, is replayed
  // without launching a session. A person's answer counts only at the step that waits for it.
  async start(job: Job, answer?: StepAnswer): Promise<boolean> {
    if (early(job)) {
      await this.#walk(job, answer);
      return true;
    }
    const recovery = await recoveryOf(this.#ports, job);
    return recovery !== undefined && this.#atCursor(job, recovery, answer);
  }

  async #walk(job: Job, answer?: StepAnswer): Promise<void> {
    if (this.#ports.sessions.reviews.has(keyOf(job))) {
      return;
    }
    // Before a look for an answer's event and before the next session adds one: an event that lacks
    // only its newline can be read until another one joins it.
    await this.#ports.store.jobs.endTornEvent(job.workspace, job.ticket);
    const recovery = await recoveryOf(this.#ports, job);
    if (recovery === undefined) {
      return stopInvalidRecovery(this.#ports, job);
    }
    // An answer that the workflow took but did not follow yet still needs its event, that of a session
    // also where the decision on it is saved. Its result still has to be whole.
    const { position, attempts, decisions } = recovery.checkpoint ?? {};
    const visit = position?.attempt ?? '';
    const attempt = attempts?.[visit];
    const own = attempt === undefined ? undefined : ownAt(job, recovery.snapshot.payload.workflow, attempt.stepId);
    const open = decisions?.pending === null || (own?.handler === OWN_STEP_HANDLER &&decisions?.pending.id === `result:${visit}`);
    if (attempt?.disposition === 'completed' && attempt.resultRef !== undefined && open && !decisions!.applied.includes(`result:${visit}`)) {
      const result = await boundResult(this.#ports.store.jobs, job, visit, attempt);
      if (result === undefined || (own !== undefined && !answersStep(own, result.own))) {
        return stopInvalidRecovery(this.#ports, job);
      }
      await tell(this.#ports.store.jobs, job, attempt, result);
    }
    await this.#ports.settings.steps.walk(job, recovery, async (checkpoint) => void (await this.#atCursor(job, { ...recovery, checkpoint }, answer)));
  }

  async #atCursor(job: Job, recovery: Recovery, answer?: StepAnswer): Promise<boolean> {
    const { checkpoint } = recovery;
    const attempt = checkpoint?.attempts[checkpoint.position.attempt ?? ''];
    if (checkpoint === undefined || attempt?.disposition !== 'active') {
      return false;
    }
    const { workflow } = recovery.snapshot.payload;
    const at = ownAt(job, workflow, checkpoint.position.stepId);
    if (at === undefined) {
      return this.#fixLeft(job, recovery);
    }
    const own: OwnAt = { ...at, row: rowOf(recovery, at.step.id) };
    const visit = checkpoint.position.attempt!;
    const { question } = own;
    const { reviews } = this.#ports.sessions;
    if (failureLeadsOn(job, own.handler)) {
      if (reviews.has(keyOf(job))) {
        return true; // Its command is at work, and only its own end leads on.
      }
      await this.#ports.store.jobs.endTornEvent(job.workspace, job.ticket); // As in #walk.
    }
    if (attempt.adapterAttempt !== undefined) {
      await this.#peers.applying(job, () => this.#bound(job, own, visit, attempt));
      return true;
    }
    const launched = own.shell !== undefined && attempt.own_launch !== undefined;
    const given = (launched || question !== undefined) && answer?.stepId === own.step.id ? answer : undefined;
    // From here an answer goes the way of one that a pickup finds: its event once, then its edge.
    let saved: MarkedAnswer | undefined;
    try {
      saved = given !== undefined ? await this.#saveAnswer(job, recovery.store, visit, given, own)
        : await (launched || question !== undefined ? savedEndOf(this.#ports.store.jobs, job, attempt, visit, own) : markedAnswer(recovery.store.jobDir, attempt, visit));
    } catch (error) {
      if (early(job)) {
        throw error;
      }
      // What the step said was saved, and its file is damaged or gone. No new answer is taken over it.
      console.error(error);
      await stopInvalidRecovery(this.#ports, job);
      return true;
    }
    if (saved !== undefined && answersStep(own, saved.own)) {
      const { result, resultRef } = saved;
      await this.#peers.applying(job, async () => {
        await this.#tell(job, own, visit, attempt, result);
        await this.#follow(job, own, savedAnswer(job, own, result, { id: resultRef.attempt, path: resultRef.path }, savedEnd(saved.own)));
      });
      return true;
    }
    // After the first change only an answer of a reader that does not fit its step stops the job here.
    if (own.handler === OWN_STEP_HANDLER && (early(job) ? await lostAnswer(this.#ports.store.jobs, job, visit, attempt) : saved !== undefined)) {
      await stopInvalidRecovery(this.#ports, job);
      return true;
    }
    if (question !== undefined) {
      // The mark of an answer without its result means that the answer was not saved.
      const last = given !== undefined || attempt.own_launch !== undefined ? ANSWER_UNSAVED : undefined;
      await this.#peers.applying(job, async () => {
        await nameEntry(this.#ports, job, checkpoint);
        await this.#wait(await this.#ports.store.job(job.workspace, job.ticket), questionAsked(own.step.id, question, last));
      });
      return true;
    }
    if (given !== undefined) {
      await this.#peers.applying(job, () => this.#unknown(job, own.step.id, ANSWER_UNSAVED));
      return true;
    }
    if (launched) {
      const left = await markedResult(recovery.store.jobDir, attempt, visit);
      // A command that Pause cut off left no entry in the Stream, and gets none here.
      const told = left?.result.reason === null && left.own.exit_code === null ? left : undefined;
      await this.#peers.applying(job, async () => {
        if (told !== undefined) {
          await tell(this.#ports.store.jobs, job, attempt, told.result).catch((error: unknown) => {
            if (early(job)) throw error;
            console.error(error); // As in #ended: this stop comes without the event too.
          });
        }
        await this.#unknown(job, own.step.id, told?.own.error ?? undefined);
      });
      return true;
    }
    if (early(job) && this.#peers.stopping()) {
      return true; // The next pickup starts the session.
    }
    await (own.shell === undefined ? undefined : nameEntry(this.#ports, job, checkpoint));
    reviews.get(keyOf(job))?.controller.abort();
    // The step runs in the place of a review. The name says nothing of who reads it, or of a command.
    // Before the first change the Task's choice of reviewers stands for nothing.
    const running: RunningReview = { reviewer: early(job) || claudeReviews(job) ? REVIEWER : GATE_REVIEWER, iteration: job.iteration, controller: new AbortController() };
    reviews.set(keyOf(job), running);
    await journaledLaunch(job, 'review', job.iteration, null, () => {
      const pending: Promise<void> = this.#run(job, running, own, visit)
        .catch((error: unknown) => this.#lost(job, running, own, visit, error))
        .catch((error: unknown) => console.error(error))
        .finally(() => this.#pending.delete(pending));
      this.#pending.set(pending, running.controller);
    });
    return true;
  }

  running(): boolean {
    return this.#pending.size > 0;
  }

  // Await outside the lock so sessions can finish recording their results.
  async stopAll(): Promise<void> {
    for (const controller of this.#pending.values()) {
      controller.abort();
    }
    await Promise.all([...this.#pending.keys()]);
  }

  // When Retry review has already entered Fix, send the findings without gating again.
  async #fixLeft(job: Job, recovery: Recovery): Promise<boolean> {
    const due = await this.#due(job, recovery);
    if (due?.fix === undefined) {
      return due === undefined;
    }
    const { fix } = due;
    await this.#peers.applying(job, async () => {
      // The decision stands already, so the gate only publishes it.
      const gated = fix.again ? { go: true, job } : await this.#gate(job, { status: 'findings' }, { note: {}, expect: ['fix'] }, unsentNext(fix));
      await (gated.go ? this.#send(gated.job, fix) : undefined);
    });
    return true;
  }

  // Resume with the bound result. A new session would give an answer the attempt cannot use.
  async #bound(job: Job, own: OwnAt, visit: string, attempt: AttemptRecord): Promise<void> {
    const { jobs } = this.#ports.store;
    const result = await boundResult(jobs, job, visit, attempt);
    if (result === undefined || !answersStep(own, result.own)) {
      return stopInvalidRecovery(this.#ports, job);
    }
    await this.#tell(job, own, visit, attempt, result);
    const ref = { id: result.attempt, path: attempt.resultRef!.path };
    await this.#follow(job, own, savedAnswer(job, own, result, ref, await endOf(jobs, job, visit, attempt)));
  }

  // A reader after Implement goes on also without an event that a dead runner left out.
  async #tell(job: Job, own: OwnAt, visit: string, attempt: AttemptRecord, result: ReviewResult): Promise<void> {
    if (early(job) || own.handler !== OWN_STEP_HANDLER) {
      await tell(this.#ports.store.jobs, job, attempt, result).catch(async (error: unknown) => Promise.reject(await this.#untold(job, own, visit, result, error)));
    }
  }

  // The stop of a saved end whose event could not be written. After Implement it says what follows there,
  // and the binding proves the end in the place of the event, also when its file goes meanwhile.
  async #untold(job: Job, { step, row }: OwnAt, visit: string, { attempt, status }: Pick<ReviewResult, 'attempt' | 'status'>, error: unknown): Promise<unknown> {
    if (early(job)) {
      return error;
    }
    const recovery = await recoveryOf(this.#ports, job).catch((failure: unknown) => void console.error(failure));
    if (recovery?.checkpoint !== undefined) {
      await bindStep(this.#ports, job, recovery.store, recovery.checkpoint, visit, step.id, attempt).catch((failure: unknown) => console.error(failure));
    }
    const { code, message } = waitingStop(error, answerNext(step.id, 0, row?.({ status, findings: [] })));
    return new FactoryError(code, message);
  }

  // Stop where only a person leads on. The visit of the step stays open.
  async #wait(job: Job, stop: { code: string; message: string }): Promise<void> {
    await (early(job) ? this.#ports.store.transition(job, 'needs_human', 'stop_step', stop) : this.#ports.store.transition(job, 'needs_human', 'verdict', stop));
  }

  // A person's answer becomes the result of the visit that waits. The visit gets the answer's mark in
  // the place of its command's first, so a pickup finds the answer once it is saved, and asks again
  // before that. Undefined means it does not count: its mark or its result could not be written. Once
  // its result stands it counts, also where that cannot be read: this throws then.
  async #saveAnswer(job: Job, store: Recovery['store'], visit: string, answer: StepAnswer, own: OwnAt): Promise<MarkedAnswer | undefined> {
    const { jobs } = this.#ports.store;
    const at = now();
    const launch = { session: attemptId(at), iteration: job.iteration };
    let marked: AttemptRecord;
    try {
      // Redact before the cut, which could leave part of a secret visible.
      const text = safeText(answer.text, await reviewRedactor(this.#ports.settings, job)).slice(0, MAX_SUMMARY_CHARS);
      const { attempts } = await store.amend((next) => {
        next.attempts[visit]!.own_launch = launch;
        return true;
      });
      marked = attempts[visit]!;
      answer.saved = (await recordOwnStep(jobs, job, job.iteration, answer.stepId, answerOutcome({ yes: answer.yes, text }, at, own.question !== undefined), 'comments', { reviewModel: undefined }, false, { visit, session: launch.session, routable: true })) !== undefined;
    } catch (error) {
      console.error(error);
      return undefined;
    }
    const saved = answer.saved ? await savedEndOf(jobs, job, marked, visit, own) : undefined;
    answer.saved = saved !== undefined;
    return saved;
  }

  async #run(job: Job, running: RunningReview, own: OwnAt, visit: string): Promise<void> {
    const { step, shell, codex, beforeImplement } = own;
    const left = await this.#earlier(job, step.id);
    const session = attemptId(now());
    if (!(await admittedLaunch(this.#ports, job, OWN_HANDLERS, { visit, session, iteration: job.iteration }))) {
      await this.#ports.locks.locked(async () => void this.#release(job, running));
      return;
    }
    const { signal } = running.controller;
    const ended = await (shell === undefined ? ownSession({ ports: this.#ports, job, step, visit, codex, beforeImplement, signal, left }) : runOwnCommand(this.#ports, job, step, shell, signal, left));
    await this.#ports.sessions.afterSession(job).catch((error: unknown) => console.error(error));
    await this.#ports.locks.locked(() => this.#ended(job, running, own, ended, { visit, session }));
  }

  // What the steps before this one left, in the order of their visits. After Implement those are the
  // whole row before Implement and the steps in front of this one that ended since Implement last did, each
  // with their commands and questions.
  async #earlier(job: Job, stepId: string): Promise<StepLeft[]> {
    const recovery = await recoveryOf(this.#ports, job);
    if (recovery?.checkpoint === undefined) {
      return [];
    }
    const { snapshot: { payload: { workflow } }, checkpoint: { attempts, results } } = recovery;
    const steps = await earlierSteps(this.#ports.store.jobs, job, workflow, { attempts, results: currentResults(workflow, results, attempts) });
    const { readers } = readersAfter(workflow);
    const read = new Set([...readersBefore(workflow), ...readers.slice(0, Math.max(0, readers.findIndex(({ step }) => step.id === stepId)))].map(({ step }) => step.id));
    return early(job) ? steps : steps.filter(({ step }) => read.has(step));
  }

  #release(job: Job, running: RunningReview): boolean {
    const { reviews } = this.#ports.sessions;
    if (reviews.get(keyOf(job)) !== running) {
      return false;
    }
    reviews.delete(keyOf(job));
    return !running.controller.signal.aborted;
  }

  // Report errors outside the session so an active job does not wait on a dead step. A launch whose
  // mark could not be saved stops the job as a pickup with invalid recovery data does. A command after
  // Implement that was started goes on from what it saved, or waits for a person.
  async #lost(job: Job, running: RunningReview, own: OwnAt, visit: string, error: unknown): Promise<void> {
    await this.#ports.locks.locked(async () => {
      const current = await this.#ports.store.jobs.read(job.workspace, job.ticket);
      const { reviews } = this.#ports.sessions;
      if (running.controller.signal.aborted || (reviews.get(keyOf(job)) ?? running) !== running || current === undefined || !this.#current(job, current)) {
        console.error(error);
        return;
      }
      reviews.delete(keyOf(job));
      if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
        console.error(error);
        await stopInvalidRecovery(this.#ports, current);
        return;
      }
      if (failureLeadsOn(current, own.handler) && (await recoveryOf(this.#ports, current))?.checkpoint?.attempts[visit]?.own_launch !== undefined) {
        console.error(error);
        await this.#peers.applying(current, () => this.#peers.startReview(current)); // The mark keeps it from a second start.
        return;
      }
      await this.#peers.applying(current, () => Promise.reject(error instanceof Error ? error : new Error(String(error))));
    });
  }

  #current(started: Job, job: Job): boolean {
    return job.created_at === started.created_at && job.state === started.state && job.iteration === started.iteration;
  }

  async #ended(started: Job, running: RunningReview, own: OwnAt, { outcome: ended, ran, refused, changed, limit, settings, redactor, collected }: OwnStepEnd, launch: Omit<OwnStepLaunch, 'routable'>): Promise<void> {
    const { jobs } = this.#ports.store;
    const { step } = own;
    const counts = this.#release(started, running);
    const job = await jobs.read(started.workspace, started.ticket);
    if (job === undefined || job.created_at !== started.created_at) {
      return;
    }
    const mode: OwnFindings = step.findings === 'fail' ? 'fail' : !early(started) && own.handler === OWN_STEP_HANDLER && goesToFix(step) ? 'fix' : 'comments';
    const hold = ended.ok ? undefined : ended.hold;
    const used = counts && hold === undefined && this.#current(started, job);
    // The end of a command, and any end before the first change, stands only when the job is still at this
    // launch. Judgements run only there.
    const cancelled = !counts || hold !== undefined || (!used && (early(started) || own.shell !== undefined));
    const outcome = cancelled ? cutOff(ended) : ended;
    // The mark stays while a person has to look at a protected file, also after a Pause.
    if (!ran && changed !== true) {
      await this.#unmark(job, launch).catch((error: unknown) => console.error(error));
    }
    // Every session that came back leaves a result, a cancelled one too: whether its provider had
    // started is not known. Among holds, only provider sign-in comes from a session.
    const cameBack = ran && (hold === undefined || hold.code === WORKFLOW_AUTH_REFRESH_REQUIRED);
    const unknown = outcome.command?.exitCode === null;
    const routable = used && limit === undefined && !unknown;
    // Recovery follows this result if the gate is interrupted.
    const ref = cameBack ? await recordOwnStep(jobs, job, started.iteration, step.id, outcome, mode, settings, cancelled, { ...launch, routable, declared: step.files, collected }) : undefined;
    // Only a result that the job follows keeps the files of its step.
    const files = outcome.ok && routable && ref !== undefined ? collected : undefined;
    const dropped = outcome.ok ? lastReviewComments(outcome.output).dropped : 0;
    const event = ownStepEvent(step.id, outcome, cancelled && mode === 'fail' ? 'comments' : mode, ref, redactor);
    // The saved end of a command waits for its event: the job stops, and Retry writes the event before
    // it follows that end. One that could not be saved leaves nothing to write the event from.
    let untold: unknown;
    // Only usage shows that a cancelled session said anything for the Stream.
    if (cameBack && (!cancelled || outcome.usage !== undefined)) {
      await jobs.appendEvent(job.workspace, job.ticket, {
        ts: now(), iteration: started.iteration, ...event, ...(files === undefined ? {} : { files: fileNames(files) }), ...(dropped > 0 ? { left_out: dropped } : {}), ...(used ? {} : { ignored: true as const }),
      }).catch((error: unknown) => {
        console.error(error);
        untold = outcome.command !== undefined && ref !== undefined ? error : undefined;
      });
    }
    if (cameBack) {
      // Charge usage before a gate write can fail and leave the attempt open.
      await this.#settle(job).catch((error: unknown) => console.error(error));
    }
    if (!counts || !this.#current(started, job)) {
      return;
    }
    await this.#peers.applying(job, async () => {
      // After Implement an unknown end leads nowhere that would write the event, so it takes its own stop.
      if (untold !== undefined && (early(job) || !unknown)) {
        throw await this.#untold(job, own, launch.visit, { attempt: launch.session, status: outcome.ok ? 'pass' : 'fail' }, untold);
      }
      if (hold !== undefined) {
        await publishHold(this.#ports, job, outcome, { action: early(job) ? 'stop_step' : 'verdict' });
      } else if (refused !== undefined) {
        // The words of the refusal name sf retry. After Implement the ways on are Retry review and a message.
        await this.#wait(job, early(job) ? refused : failedStop(job, step.id, refused.message.replace(/ Run sf retry to .*$/u, ''), own.row));
      } else if (unknown || (outcome.command !== undefined && ref === undefined)) {
        await this.#unknown(job, step.id, unknown && !outcome.ok ? outcome.message : 'Its result could not be saved.', ran);
      } else if (limit !== undefined) {
        await this.#peers.control().park(job, early(job) ? 'workflow_step' : claudeReviews(job) ? 'review' : 'gate', limit);
      } else {
        // The workflow needs a published result to route a successful answer.
        const end = { error: outcome.ok ? undefined : outcome.message, dropped, lines: outcome.command?.lines ?? '', changes: event.changes_requested };
        const leadsOn = !outcome.ok && ref !== undefined && outcome.command !== undefined && failureLeadsOn(job, own.handler);
        await this.#follow(job, own, leadsOn ? { ref, findings: [], left: '', fails: true }
          : !outcome.ok || ref === undefined || end.changes !== undefined ? { ref, failed: failedAt(job, step.id, end, outcome.command !== undefined, undefined, own.row) }
            : { ref, findings: mode === 'fix' ? changesOf(step.id, outcome.output, redactor) : [], left: leftOut(dropped) });
      }
    });
  }

  // A launched command without an exit code may have done its work. Its visit stays open and no
  // transition of the workflow is followed.
  async #unknown(job: Job, stepId: string, why?: string, ran?: boolean): Promise<void> {
    await this.#wait(job, commandUnknown(stepId, why, ran));
  }

  // The sandbox did not start, so nothing ran and nothing is charged. A newer mark stays.
  async #unmark(job: Job, { visit, session }: Omit<OwnStepLaunch, 'routable'>): Promise<void> {
    const recovery = await recoveryOf(this.#ports, job);
    if (recovery?.checkpoint === undefined) {
      return;
    }
    await recovery.store.amend((next) => {
      const attempt = next.attempts[visit];
      if (attempt?.own_launch?.session !== session) {
        return false;
      }
      delete attempt.own_launch;
      delete attempt.admitted_at;
      return true;
    });
  }

  // Let a running review finish before charging active sessions so an unfinished
  // session is not treated as missing.
  async #settle(job: Job): Promise<void> {
    if (this.#ports.sessions.reviews.has(keyOf(job))) {
      return;
    }
    const recovery = await recoveryOf(this.#ports, job);
    if (recovery?.checkpoint !== undefined) {
      await settleActive(this.#ports.store.jobs, job, recovery.store, recovery.snapshot.payload.workflow);
    }
  }

  async #follow(job: Job, { step: { id: stepId }, row }: OwnAt, answer: OwnStepAnswer): Promise<void> {
    const { ref, failed } = answer;
    const note = ref === undefined ? {} : { results: [ref.path] };
    if (failed !== undefined) {
      const gated = await this.#gate(job, { status: 'fail', ...(ref === undefined ? { unpublished: true as const } : { attempt: ref.id }) }, { classic: failed, note, ...(early(job) ? { expect: EARLY_NEXT } : {}) }, failed.message);
      if (gated.go && early(job)) {
        await this.#peers.startReview(gated.job); // An edge leads on to another of the workspace's own steps.
        return;
      }
      await (gated.go ? this.#ports.store.transition(job, 'needs_human', 'verdict', failed, undefined, note) : undefined);
      return;
    }
    const { ref: { id: attempt }, findings, left, fails } = answer;
    const changes = findings.length;
    const result = fails === true ? { status: 'fail' as const, findings: [] } : changes > 0 ? { status: 'findings' as const, findings } : { status: 'pass' as const, findings: [] };
    const end = row?.(result);
    const expect = early(job) ? EARLY_NEXT : end !== undefined ? [...OWN_HANDLERS, 'fix', ...REVIEWS] : changes > 0 ? ['fix'] : REVIEWS;
    const gated = await this.#gate(job, { ...result, attempt }, { note, expect }, answerNext(stepId, changes, end));
    if (!gated.go) {
      return;
    }
    // Where a row goes on, the checkpoint says, as it does after a restart.
    const recovery = end === undefined ? undefined : await recoveryOf(this.#ports, gated.job);
    if (recovery === undefined) {
      const fix = end === undefined && changes > 0 ? { stepId, asked: [{ stepId, findings, left }], changes, row: undefined } : undefined;
      await (fix === undefined ? this.#peers.startReview(gated.job) : this.#send(gated.job, fix, note));
      return;
    }
    const due = await this.#due(gated.job, recovery);
    await (due === undefined ? undefined : due.fix === undefined ? this.#peers.startReview(gated.job) : this.#send(gated.job, due.fix, note));
  }

  // The Fix that is due at the cursor. Undefined says that the job has stopped, because what a step of the
  // row said cannot be read any more.
  async #due(job: Job, recovery: Recovery): Promise<{ fix: Unsent | undefined } | undefined> {
    try {
      return { fix: await unsaved(this.#ports, job, recovery) };
    } catch (error) {
      if (!(error instanceof FactoryError) || error.code !== RECOVERY_INVALID) {
        throw error;
      }
      console.error(error);
      await stopInvalidRecovery(this.#ports, job);
      return undefined;
    }
  }

  // Use review_failed when the Fix cannot start. Retry review and messages can
  // then recover its findings from the checkpoint.
  async #send(job: Job, fix: Omit<Unsent, 'again'>, note: { results?: string[] } = {}): Promise<void> {
    try {
      await this.#peers.turns().fix(job, unsentText(job.iteration, fix), { overLimit: true }, { by: 'rule', ...note });
    } catch (error) {
      const { code, message } = waitingStop(error, unsentNext(fix));
      throw new FactoryError(code, message);
    }
  }

  // next says what a stop leads to when the decision could not be carried out.
  async #gate(job: Job, outcome: StepOutcome, stop: ClassicStop, next: string): Promise<{ go: boolean; job: Job }> {
    try {
      return await this.#ports.settings.steps.gate(job, OWN_STEP_HANDLER, outcome, stop);
    } catch (error) {
      if (early(job)) {
        throw error; // applying stops the job, and Retry follows what was saved.
      }
      console.error(error);
      const { code, message } = waitingStop(error, next);
      throw new FactoryError(code, message);
    }
  }
}
