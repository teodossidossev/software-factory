// A workspace's own step at the workflow's cursor: a read-only skill, a command, or a question to a
// person. See ADR 0006.
// After Implement, the Fix of a skill bypasses the iteration cap and the ledger. Before the first
// change there is no Fix, and the end of a step leads to the next step or to the end of the job.
// Publish the result and event before the workflow gate. Recovery can reuse a saved
// answer and finish an interrupted Fix, review or stop.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { imageRefs } from '../attachments.js';
import { readOwnFile } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { claudeReviews, type Job, type JobStore, now } from '../jobs.js';
import { LAST_REVIEW_TIMEOUT_MS, type LastReviewInput, type LastReviewOutput, lastReviewComments, MAX_COMMENTS, MAX_SUMMARY_CHARS, ownStepPrompt, runLastReview, skillsMethod } from '../last-review.js';
import { fileNames } from '../own-files.js';
import { judgementStop, type OwnFindings, ownStepEvent, ownStepFailed, type OwnStepOutcome } from '../own-step-result.js';
import { Redactor } from '../redact.js';
import { oneLine, REVIEWER } from '../review.js';
import { canonicalResultPath, type ResultAttemptRef } from '../review-result-store.js';
import { attemptId, commentFindings, isChangeCount, type OwnResultDetails, parseResult, type ResultFinding, type ReviewResult, safeText } from '../review-results.js';
import { USER_SETTINGS_WEAKEN_SANDBOX } from '../sandbox-denials.js';
import { jobSkills } from '../skills.js';
import { TASK_DIR } from '../task-file.js';
import { usageLimit } from '../usage-limit.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { AttemptRecord } from '../workflow-checkpoint-schema.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { questionLine } from '../workflow-own.js';
import { recoverWorkflow } from '../workflow-recovery.js';
import { goesToFix, isOwnHandler, OWN_COMMAND_HANDLER, OWN_HANDLERS, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, plainShell, type Step } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { publishHold } from './agent-holds.js';
import { journaledLaunch } from './continuation-journal.js';
import { boundResult, earlierSteps, type StepLeft, stepResultsText } from './earlier-results.js';
import { commandFailed, commandUnknown, cutOff, minutes, nameEntry, type OwnStepEnd, runOwnCommand } from './own-command.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';
import { messagesUpTo } from './review-attempt-input.js';
import { reviewRedactor, sessionDenials } from './review-denials.js';
import { type OwnStepLaunch, recordOwnStep } from './review-result-hooks.js';
import type { ReviewsControl, ReviewsTurns } from './reviews.js';
import type { RunningReview } from './shared.js';
import { agentLaunchFor, SANDBOX_UNAVAILABLE, WORKFLOW_AUTH_REFRESH_REQUIRED } from './workflow-agent-launch.js';
import { refuseOverBudget, stepUsage } from './workflow-budget.js';
import type { ClassicStop } from './workflow-dispatch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { StepOutcome, WorkflowSteps } from './workflow-dispatch-steps.js';
import { ownStepFixOf } from './workflow-escalation-settlement.js';
import { answersVisit, bindStep, commandEndFits, gateFacts, type MarkedAnswer, markedAnswer, markedResult } from './workflow-gate-reads.js';
import { stepOf } from './workflow-hooks.js';
import { settleActive } from './workflow-sessions.js';
import { ANSWER_UNSAVED, answerOutcome, NO_TRANSITION_FOR_NO, questionAsked, type StepAnswer } from './workflow-step-control.js';
import { launchModel } from './workflow-step-model.js';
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

// Only the handler run has a shell command, and only the handler question a question, which is
// redacted and on one line.
interface OwnAt { step: Step; shell: string | undefined; question: string | undefined }

type OwnStepAnswer =
  | { ref: ResultAttemptRef | undefined; failed: { code: string; message: string } }
  | { ref: ResultAttemptRef; failed?: undefined; findings: ResultFinding[]; left: string };

const keyOf = (job: Job): string => `${job.workspace}/${job.ticket}`;

// Keep change requests first so the comment cap drops advice and questions before them.
const changesFirst = (output: LastReviewOutput): LastReviewOutput =>
  ({ ...output, comments: [...output.comments.filter((comment) => comment.kind === 'change'), ...output.comments.filter((comment) => comment.kind !== 'change')] });

const changesOf = (stepId: string, output: LastReviewOutput, redactor: Redactor): ResultFinding[] =>
  commentFindings(output, stepId, redactor, (kind) => (kind === 'change' ? 'major' : 'advice')).filter((finding) => finding.severity === 'major');

function ownStepFix(stepId: string, iteration: number, findings: readonly Pick<ResultFinding, 'path' | 'line' | 'text'>[], left = ''): string {
  const placeOf = ({ path, line }: Pick<ResultFinding, 'path' | 'line'>): string => (path === null ? '' : `\`${oneLine(path)}${line === null ? '' : `:${line}`}\`: `);
  return [`The step ${stepId} read iteration ${iteration} and asks for these changes${left}:`, ...findings.map((finding) => `- ${placeOf(finding)}${oneLine(finding.text.replace(/^\[change\] /, ''))}`)].join('\n');
}

const leftOut = (dropped: number): string => (dropped === 0 ? '' : ` (${dropped} more comment${dropped === 1 ? ' was' : 's were'} left out: at most ${MAX_COMMENTS} are kept)`);

async function recoveryOf(ports: WorkflowPorts, job: Job): Promise<Recovery | undefined> {
  return validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  });
}

// changes stands only on a judgement, and is null when nothing says how many it asks for. gone says
// that its saved result cannot be read, and so its comments cannot.
interface SavedEnd { error: string | undefined; dropped: number; lines: string; changes?: number | null; gone?: true }

// A person's words are not the last lines of a command.
const savedEnd = (own: OwnResultDetails): SavedEnd => ({ error: own.error ?? undefined, dropped: own.left_out, lines: own.answer === undefined ? own.summary : '', changes: own.changes_requested });

// The failure, the dropped-comment count and the changes that a judge asks for stand in the bound
// result, or else in the event. Without either, only the visit's mark still tells a judgement.
async function endOf(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord): Promise<SavedEnd | undefined> {
  const own = (await boundResult(jobs, job, visit, attempt))?.own;
  if (own !== undefined) {
    return savedEnd(own);
  }
  // A null event attempt means no result was published for that session. Only its time tells whose it is.
  const ends = await endsOf(jobs, job, attempt, attempt.adapterAttempt === undefined ? attempt.startedAt : '').catch((error: unknown) => (console.error(error), []));
  const found = ends.findLast((event) => event.attempt === (attempt.adapterAttempt ?? null));
  if (attempt.judged === true) {
    return { error: undefined, dropped: 0, lines: '', changes: isChangeCount(found?.changes_requested) ? found.changes_requested : null, gone: true };
  }
  return found === undefined ? undefined : { error: typeof found.error === 'string' ? found.error : undefined, dropped: typeof found.left_out === 'number' ? found.left_out : 0, lines: found.answer === undefined && typeof found.summary === 'string' ? found.summary : '' };
}

// The step's events of this iteration, from the given time on.
async function endsOf(jobs: JobStore, job: Job, { stepId }: AttemptRecord, since = ''): Promise<Array<Record<string, unknown>>> {
  const log = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8');
  return log.split('\n').flatMap((line): Array<Record<string, unknown>> => {
    try {
      return line.includes('"own_step"') ? [JSON.parse(line) as Record<string, unknown>] : [];
    } catch { // Malformed JSON, including a partial write. Skip the line.
      return [];
    }
  }).filter((event) => event.type === 'own_step' && event.step === stepId && event.iteration === job.iteration && event.ignored !== true && typeof event.ts === 'string' && event.ts >= since);
}

const changesIn = (result: ReviewResult): ResultFinding[] => result.findings.filter((finding) => finding.severity === 'major');

const leftOutAt = (end: { dropped: number } | undefined): string => (end === undefined ? ` (more may have been left out: at most ${MAX_COMMENTS} are kept)` : leftOut(end.dropped));

// Before the first change there is no Implementer to send a message to, and Retry runs the step.
const early = (job: Job): boolean => job.state === 'running_step';

function failedStop(job: Job, stepId: string, why: string): { code: string; message: string } {
  if (!early(job)) {
    return { code: 'review_failed', message: ownStepFailed(stepId, why.slice(0, 700)) };
  }
  const reason = oneLine(why).slice(0, 700);
  return { code: 'own_step_failed', message: `The step ${stepId} failed. ${reason}${/[.!?]$/u.test(reason) ? '' : '.'} Run sf retry to run it again.` };
}
const NOT_RECORDED = 'Its result could not be recorded.';
function failedAt(job: Job, stepId: string, end: SavedEnd | undefined, command = false, question?: string): { code: string; message: string } {
  if (end?.changes !== undefined) {
    return { code: 'own_step_failed', message: judgementStop(stepId, end.changes, end.gone === true) };
  }
  if (question !== undefined) {
    return questionAsked(stepId, question, NO_TRANSITION_FOR_NO);
  }
  const why = end === undefined ? 'The runner ended before it saved the reason.' : end.error ?? NOT_RECORDED;
  return command ? commandFailed(stepId, why, end?.lines ?? '') : failedStop(job, stepId, why);
}

const savedAnswer = (job: Job, { step, shell, question }: OwnAt, result: ReviewResult, ref: ResultAttemptRef, end: SavedEnd | undefined): OwnStepAnswer =>
  (result.status === 'fail' ? { ref, failed: failedAt(job, step.id, end, shell !== undefined, question) } : { ref, findings: changesIn(result), left: leftOutAt(end) });

function ownAt(job: Job, workflow: EffectiveWorkflow, stepId: string): OwnAt | undefined {
  const handler = stepHandler(workflow, stepId);
  const step = isOwnHandler(handler) ? stepOf(workflow, stepId) : undefined;
  if (step === undefined) {
    return undefined;
  }
  if (handler === OWN_QUESTION_HANDLER) {
    return typeof step.text === 'string' ? { step, shell: undefined, question: questionLine(step.text, new Redactor({ cwd: job.worktree ?? '' })) } : undefined;
  }
  return { step, shell: handler === OWN_COMMAND_HANDLER && step.command !== undefined ? plainShell(workflow.bindings, step.command) : undefined, question: undefined };
}

// Only a person's answer answers a question. A command's saved end answers with an exit code or with
// a person's answer. One without either says nothing of what it did.
const answersStep = ({ step, shell, question }: OwnAt, own: OwnResultDetails): boolean =>
  shell !== undefined ? commandEndFits(step.files, own) : own.files === undefined && (own.answer !== undefined || question === undefined);

// What is saved under the mark of a visit: the end of a command, or a person's answer. The mark does
// not say which. Only a file that is missing, or one that reads and answers nothing, means that
// nothing is saved. One that cannot be read throws: the job stops with the mark in its place, where no
// new answer is taken, and Retry reads the file again.
async function savedUnderMark(jobDir: string, record: AttemptRecord, visit: string): Promise<MarkedAnswer | undefined> {
  const found = await markedAnswer(jobDir, record, visit);
  const { own_launch: launch, stepId } = record;
  if (found !== undefined || launch === undefined) {
    return found;
  }
  // markedAnswer says the same of a result that is no answer and of one that it could not read.
  const text = await readOwnFile(join(jobDir, canonicalResultPath('skill', launch.iteration, launch.session)!));
  let result: ReviewResult | undefined;
  try {
    result = text === undefined ? undefined : parseResult(JSON.parse(text));
  } catch { // not JSON: the file reads and holds no answer
    return undefined;
  }
  if (result?.step === 'skill' && result.step_id === stepId && answersVisit(result, record, visit)) {
    throw new Error('its saved result could not be read.');
  }
  return undefined;
}

// Use review_failed so Retry review or a message can recover the saved answer.
const waitingStop = (error: unknown, next: string): { code: string; message: string } =>
  ({ code: 'review_failed', message: `${(error instanceof Error ? error.message : String(error)).slice(0, 600)}\n${next}` });
const nextFrom = (stepId: string, changes: number): string => (changes > 0
  ? `The changes the step ${stepId} asks for (${changes}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`
  : `The step ${stepId} has no change for the Implementer. Retry review goes on with the reviews. A message goes to the Implementer, and the reviews follow.`);

// Restore the own step's failure message if the runner stopped before saving it in job.json.
export async function recoveredOwnStepStop(ports: WorkflowPorts, job: Job, { reason, source }: Extract<WorkflowDecision, { kind: 'needs_human' }>): Promise<{ code: string; message: string } | undefined> {
  if (reason.code !== 'unhandled_result' || source.attempt === null) {
    return undefined;
  }
  const { snapshot, checkpoint } = (await recoveryOf(ports, job)) ?? {};
  const attempt = checkpoint?.attempts[source.attempt];
  const result = checkpoint?.results[source.stepId];
  const handler = attempt === undefined ? undefined : stepHandler(snapshot!.payload.workflow, attempt.stepId);
  if (attempt === undefined || !isOwnHandler(handler) || result?.attempt !== source.attempt || result.status !== 'fail') {
    return undefined;
  }
  const question = handler === OWN_QUESTION_HANDLER ? ownAt(job, snapshot!.payload.workflow, attempt.stepId)?.question : undefined;
  return failedAt(job, attempt.stepId, await endOf(ports.store.jobs, job, source.attempt, attempt), handler === OWN_COMMAND_HANDLER, question);
}

async function unsaved(ports: WorkflowPorts, job: Job, { snapshot, checkpoint }: Recovery): Promise<{ stepId: string; again: boolean; findings: ResultFinding[]; left: string } | undefined> {
  const fix = checkpoint === undefined ? undefined : ownStepFixOf(snapshot.payload.workflow, checkpoint);
  if (fix === undefined) {
    return undefined;
  }
  const { findings, attempt } = checkpoint!.results[fix.stepId]!;
  return { ...fix, findings: findings as ResultFinding[], left: leftOutAt(await endOf(ports.store.jobs, job, attempt, checkpoint!.attempts[attempt]!)) };
}

// These findings have no ledger entry. Include them before the user's message.
export async function unsentFix(ports: WorkflowPorts, job: Job): Promise<string | undefined> {
  if (job.state !== 'needs_human' || job.error?.code !== 'review_failed') {
    return undefined;
  }
  const recovery = await recoveryOf(ports, job);
  const fix = recovery === undefined ? undefined : await unsaved(ports, job, recovery);
  return fix === undefined ? undefined : ownStepFix(fix.stepId, job.iteration, fix.findings, fix.left);
}

// Once the cursor has moved, use the last decision until the next attempt begins.
function leftAttempt({ payload: { workflow } }: Recovery['snapshot'], { position, decisions, attempts }: NonNullable<Recovery['checkpoint']>): { id: string; attempt: AttemptRecord } | undefined {
  const id = position.attempt ?? decisions.last?.decision.source.attempt ?? '';
  const attempt = attempts[id];
  const decision = `result:${id}`;
  const other = decisions.pending !== null && decisions.pending.id !== decision;
  const followed = position.attempt === null ? decisions.last?.id !== decision : decisions.applied.includes(decision);
  return attempt === undefined || stepHandler(workflow, attempt.stepId) !== OWN_STEP_HANDLER || other || followed ? undefined : { id, attempt };
}

export async function leftAnswerStop(ports: WorkflowPorts, job: Job, error: unknown): Promise<{ code: string; message: string } | undefined> {
  const { snapshot, checkpoint } = (await recoveryOf(ports, job)) ?? {};
  const left = checkpoint === undefined ? undefined : leftAttempt(snapshot!, checkpoint);
  const result = left === undefined ? undefined : checkpoint!.results[left.attempt.stepId];
  if (left === undefined || left.attempt.disposition !== 'completed' || result?.attempt !== left.id) {
    return undefined;
  }
  const { stepId } = left.attempt;
  return waitingStop(error, result.status === 'fail' ? failedAt(job, stepId, await endOf(ports.store.jobs, job, left.id, left.attempt)).message : nextFrom(stepId, result.findings.length));
}

// Call under the runner lock. Finish applying an answer left at review_failed: the bound result, or
// else the marked session's. Without one, return so the step can run again.
// Check command permission and budget before changing the checkpoint. Refuse the command when a
// bound result cannot be verified.
export async function followLeftAnswer(ports: WorkflowPorts, job: Job, guard: () => void): Promise<void> {
  const recovery = job.state === 'needs_human' && job.error?.code === 'review_failed' ? await recoveryOf(ports, job) : undefined;
  const left = recovery?.checkpoint === undefined ? undefined : leftAttempt(recovery.snapshot, recovery.checkpoint);
  if (recovery?.checkpoint === undefined || left === undefined) {
    return;
  }
  guard();
  const { store, snapshot, checkpoint } = recovery;
  const { workflow } = snapshot.payload;
  const { id, attempt } = left;
  const { jobs } = ports.store;
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  if (attempt.disposition === 'active') {
    const { stepId } = attempt;
    const published = attempt.adapterAttempt ?? (await markedAnswer(store.jobDir, attempt, id))?.resultRef.attempt;
    if (published === undefined || !(await bindStep(ports, job, store, checkpoint, id, stepId, published))) {
      return;
    }
    const result = await boundResult(jobs, job, id, (await store.load())!.attempts[id]!);
    if (result === undefined) {
      throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
    }
    const { status } = result;
    const facts = await gateFacts(ports, job, { status }, 'skill', {}, { workflow, checkpoint });
    await store.completeAttempt({ stepId, attempt: id, status, findings: changesIn(result) }, await stepUsage(jobs, job, store, workflow, id, 'skill'), { facts });
  } else if (attempt.disposition !== 'completed') {
    return;
  }
  const outcome = await recoverWorkflow(store, {
    now: Date.now(), worktree: job.worktree ?? '', ownedElsewhere: true, usageKeys: () => [], probeSession: async () => 'unavailable', probeEffect: async () => ({ kind: 'unavailable' }),
  });
  if (outcome.kind === 'dispatch') {
    // Record the next position without charging usage. The command starts its own attempt.
    await store.beginAttempt(positionOf(outcome.checkpoint), now(), []);
  }
}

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
    return recovery !== undefined && this.#atCursor(job, recovery);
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
    // An answer that the workflow took but did not follow yet still needs its event, a judgement also
    // where the decision on it is saved.
    const { position, attempts, decisions } = recovery.checkpoint ?? {};
    const visit = position?.attempt ?? '';
    const attempt = attempts?.[visit];
    const open = decisions?.pending === null || (attempt?.judged === true && decisions?.pending.id === `result:${visit}`);
    if (attempt?.disposition === 'completed' && attempt.resultRef !== undefined && open && !decisions!.applied.includes(`result:${visit}`)) {
      const result = await boundResult(this.#ports.store.jobs, job, visit, attempt);
      if (result === undefined) {
        return stopInvalidRecovery(this.#ports, job);
      }
      await this.#tell(job, attempt, result);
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
    const own = ownAt(job, workflow, checkpoint.position.stepId);
    if (own === undefined) {
      return this.#fixLeft(job, recovery);
    }
    const visit = checkpoint.position.attempt!;
    if (attempt.adapterAttempt !== undefined) {
      await this.#peers.applying(job, () => this.#bound(job, own, visit, attempt));
      return true;
    }
    const { question } = own;
    const launched = own.shell !== undefined && attempt.own_launch !== undefined;
    const given = (launched || question !== undefined) && answer?.stepId === own.step.id ? answer : undefined;
    // From here an answer goes the way of one that a pickup finds: its event once, then its edge.
    const saved = given !== undefined ? await this.#saveAnswer(job, recovery.store, visit, given, question !== undefined)
      : await (launched || question !== undefined ? savedUnderMark : markedAnswer)(recovery.store.jobDir, attempt, visit);
    if (saved !== undefined && answersStep(own, saved.own)) {
      const { result, resultRef } = saved;
      await this.#peers.applying(job, async () => {
        await this.#tell(job, attempt, result);
        await this.#follow(job, own.step.id, savedAnswer(job, own, result, { id: resultRef.attempt, path: resultRef.path }, savedEnd(saved.own)));
      });
      return true;
    }
    // The event of a judgement proves that its result was saved. That result is gone here, and only a
    // person may let the step judge again.
    const session = own.step.findings === 'fail' ? attempt.own_launch?.session : undefined;
    if (session !== undefined && (await endsOf(this.#ports.store.jobs, job, attempt)).some((event) => event.attempt === session && isChangeCount(event.changes_requested))) {
      await stopInvalidRecovery(this.#ports, job);
      return true;
    }
    if (question !== undefined) {
      // The mark of an answer without its result means that the answer was not saved.
      const last = given !== undefined || attempt.own_launch !== undefined ? ANSWER_UNSAVED : undefined;
      await this.#peers.applying(job, async () => {
        await nameEntry(this.#ports, job, checkpoint);
        await this.#ports.store.transition(await this.#ports.store.job(job.workspace, job.ticket), 'needs_human', 'stop_step', questionAsked(own.step.id, question, last));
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
          await this.#tell(job, attempt, told.result);
        }
        await this.#unknown(job, own.step.id, told?.own.error ?? undefined);
      });
      return true;
    }
    if (early(job) && this.#peers.stopping()) {
      return true; // The next pickup starts the session.
    }
    await (own.shell === undefined ? undefined : nameEntry(this.#ports, job, checkpoint));
    const { reviews } = this.#ports.sessions;
    reviews.get(keyOf(job))?.controller.abort();
    // Show the own step as a running review in the dashboard. Claude reads it. Before the first
    // change the Task's choice of reviewers stands for nothing.
    const running: RunningReview = { reviewer: early(job) || claudeReviews(job) ? REVIEWER : GATE_REVIEWER, iteration: job.iteration, controller: new AbortController() };
    reviews.set(keyOf(job), running);
    await journaledLaunch(job, 'review', job.iteration, null, () => {
      const pending: Promise<void> = this.#run(job, running, own, visit)
        .catch((error: unknown) => this.#lost(job, running, error))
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
    const fix = await unsaved(this.#ports, job, recovery);
    if (fix === undefined) {
      return false;
    }
    const { stepId, again, findings, left } = fix;
    await this.#peers.applying(job, () => (again ? this.#send(job, stepId, findings, left) : this.#toFix(job, stepId, findings, left, {})));
    return true;
  }

  // Resume with the bound result. A new session would give an answer the attempt cannot use.
  async #bound(job: Job, own: OwnAt, visit: string, attempt: AttemptRecord): Promise<void> {
    const { jobs } = this.#ports.store;
    const result = await boundResult(jobs, job, visit, attempt);
    if (result === undefined || (result.own === undefined ? own.question !== undefined || own.shell !== undefined : !answersStep(own, result.own))) {
      return stopInvalidRecovery(this.#ports, job);
    }
    await this.#tell(job, attempt, result);
    const ref = { id: result.attempt, path: attempt.resultRef!.path };
    await this.#follow(job, own.step.id, savedAnswer(job, own, result, ref, await endOf(jobs, job, visit, attempt)));
  }

  // The Stream shows an answer by its event. Before the first change, write the event that a dead
  // runner left out, once. A failure here stops the job before the answer is followed.
  async #tell(job: Job, attempt: AttemptRecord, { attempt: answered, findings, own }: ReviewResult): Promise<void> {
    const { jobs } = this.#ports.store;
    // The launch that an event names decides here, not its time: the clock may have been set back.
    if (!early(job) || own === undefined || (await endsOf(jobs, job, attempt)).some((event) => event.attempt === answered)) {
      return;
    }
    await jobs.appendEvent(job.workspace, job.ticket, {
      ts: now(), iteration: job.iteration, type: 'own_step', step: attempt.stepId, attempt: answered, summary: own.summary, comments: findings.length, to_fix: 0,
      ...(own.exit_code === undefined ? {} : { exit_code: own.exit_code }), ...(own.answer === undefined ? {} : { answer: own.answer }),
      ...(own.files === undefined ? {} : { files: fileNames(own.files) }),
      ...(own.changes_requested !== undefined ? { changes_requested: own.changes_requested } : own.error !== null ? { error: own.error } : {}), ...(own.left_out > 0 ? { left_out: own.left_out } : {}),
    });
  }

  // A person's answer becomes the result of the visit that waits. The visit gets the answer's mark in
  // the place of its command's first, so a pickup finds the answer once it is saved, and asks again
  // before that. Undefined means it does not count: its mark or its result could not be written. Once
  // its result stands it counts, also where that cannot be read: this throws then.
  async #saveAnswer(job: Job, store: Recovery['store'], visit: string, answer: StepAnswer, question: boolean): Promise<MarkedAnswer | undefined> {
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
      answer.saved = (await recordOwnStep(jobs, job, job.iteration, answer.stepId, answerOutcome({ yes: answer.yes, text }, at, question), 'comments', { reviewModel: undefined }, false, { visit, session: launch.session, routable: true })) !== undefined;
    } catch (error) {
      console.error(error);
      return undefined;
    }
    const saved = answer.saved ? await savedUnderMark(store.jobDir, marked, visit) : undefined;
    answer.saved = saved !== undefined;
    return saved;
  }

  async #run(job: Job, running: RunningReview, { step, shell }: OwnAt, visit: string): Promise<void> {
    const left = job.state === 'running_step' ? await this.#earlier(job) : undefined;
    const session = attemptId(now());
    if (!(await admittedLaunch(this.#ports, job, OWN_HANDLERS, { visit, session, iteration: job.iteration }))) {
      await this.#ports.locks.locked(async () => void this.#release(job, running));
      return;
    }
    const ended = await (shell === undefined ? this.#session(job, running, step, left && stepResultsText(left)) : runOwnCommand(this.#ports, job, step, shell, running.controller.signal, left));
    await this.#ports.sessions.afterSession(job).catch((error: unknown) => console.error(error));
    await this.#ports.locks.locked(() => this.#ended(job, running, step, ended, { visit, session }));
  }

  // What the steps before this one left, in the order of their visits.
  async #earlier(job: Job): Promise<StepLeft[]> {
    const recovery = await recoveryOf(this.#ports, job);
    return recovery?.checkpoint === undefined ? [] : earlierSteps(this.#ports.store.jobs, job, recovery.snapshot.payload.workflow, recovery.checkpoint);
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
  // mark could not be saved stops the job as a pickup with invalid recovery data does.
  async #lost(job: Job, running: RunningReview, error: unknown): Promise<void> {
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
      await this.#peers.applying(current, () => Promise.reject(error instanceof Error ? error : new Error(String(error))));
    });
  }

  #current(started: Job, job: Job): boolean {
    return job.created_at === started.created_at && job.state === started.state && job.iteration === started.iteration;
  }

  async #session(job: Job, running: RunningReview, step: Step, earlier: string | undefined): Promise<OwnStepEnd> {
    const { store, settings } = this.#ports;
    const { config } = settings;
    const { workspace, ticket, iteration } = job;
    const timeoutMs = step.timeout_ms ?? LAST_REVIEW_TIMEOUT_MS;
    const redactor = await reviewRedactor(settings, job);
    const { model, maxTurns } = await launchModel(this.#ports, job, OWN_STEP_HANDLER);
    const effort = (await settings.steps?.override(job, OWN_STEP_HANDLER))?.effort ?? config.reviewEffort;
    let outcome: OwnStepOutcome;
    let refused = false;
    try {
      const { worktree } = job;
      if (worktree === null) {
        throw new Error('the job has no worktree');
      }
      const launch = await agentLaunchFor(this.#ports, job, 'last_review');
      const task = await store.jobs.readReviewTask(workspace, ticket);
      if (task === undefined) {
        throw new Error(`the job has no copy of ${TASK_DIR}/${ticket}.md`);
      }
      const skills = await jobSkills(config.stateDir, store.jobs.eventsPath(workspace, ticket));
      const change = async (): Promise<Pick<LastReviewInput, 'patch' | 'patchTruncated' | 'userMessages'>> => {
        const [{ patch }, meta, userMessages] = await Promise.all([store.jobs.readIteration(workspace, ticket, iteration), store.jobs.readMeta(workspace, ticket, iteration), messagesUpTo(store.jobs, job)]);
        return { patch, patchTruncated: meta.patch_truncated, userMessages };
      };
      const read = early(job) ? { patch: Buffer.alloc(0), patchTruncated: false } : await change();
      const method = await skillsMethod(skills.folder, (Object.hasOwn(skills.steps, step.id) ? skills.steps[step.id] : step.skills) ?? []);
      const fix = !early(job) && goesToFix(step);
      outcome = await runLastReview(ownStepPrompt({ ticket, iteration, task, ...read, method, step: step.id, fix, judge: step.findings === 'fail', earlier }), {
        ...(early(job) ? { images: imageRefs(ticket, store.jobs.attachmentsDir(workspace, ticket), job.attachments ?? [], task) } : {}),
        cwd: worktree, claudePath: config.claudePath, sandbox: config.sandbox, model, effort, maxTurns, signal: running.controller.signal,
        pathDenials: (sessionTmp) => sessionDenials(settings, job, worktree, sessionTmp), ...launch,
      }, { timeoutMs, noun: 'own step' });
      if (outcome.ok && fix) {
        outcome = { ...outcome, output: changesFirst(outcome.output) };
      }
    } catch (error) {
      const at = now();
      refused = error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX;
      outcome = { ok: false, message: `The session could not start: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000), model: null, startedAt: at, endedAt: at };
    }
    const settled = { settings: { reviewModel: model, reviewEffort: effort }, redactor, ran: outcome.ok || outcome.hold?.code !== SANDBOX_UNAVAILABLE };
    if (outcome.ok) {
      return { ...settled, outcome: { ...outcome, output: redactor.output(outcome.output) }, limit: undefined };
    }
    if (outcome.hold !== undefined) {
      return { ...settled, outcome, limit: undefined };
    }
    // Parse the usage limit before redaction. Keep the factory's sandbox refusal intact
    // so the user can see the file and setting to fix.
    const limit = outcome.timedOut === true ? undefined : usageLimit(outcome.message, new Date(), 'claude');
    const message = outcome.timedOut === true ? `It reached its time limit of ${minutes(timeoutMs)}.` : refused ? outcome.message : redactor.failure(outcome.message);
    return { ...settled, outcome: { ...outcome, message }, limit };
  }

  async #ended(started: Job, running: RunningReview, step: Step, { outcome: ended, ran, refused, changed, limit, settings, redactor, collected }: OwnStepEnd, launch: Omit<OwnStepLaunch, 'routable'>): Promise<void> {
    const { jobs } = this.#ports.store;
    const counts = this.#release(started, running);
    const job = await jobs.read(started.workspace, started.ticket);
    if (job === undefined || job.created_at !== started.created_at) {
      return;
    }
    const mode: OwnFindings = step.findings === 'fail' ? 'fail' : !early(started) && goesToFix(step) ? 'fix' : 'comments';
    const hold = ended.ok ? undefined : ended.hold;
    const used = counts && hold === undefined && this.#current(started, job);
    // The code of a command and a judgement stand only when the job is still at this launch.
    const cancelled = !counts || hold !== undefined || (!used && (ended.command !== undefined || mode === 'fail'));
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
    // Only a result that the job follows keeps the files of its command.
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
      if (untold !== undefined) {
        throw untold;
      }
      if (hold !== undefined) {
        await publishHold(this.#ports, job, outcome, { action: early(job) ? 'stop_step' : 'verdict' });
      } else if (refused !== undefined) {
        await this.#ports.store.transition(job, 'needs_human', 'stop_step', refused);
      } else if (unknown || (outcome.command !== undefined && ref === undefined)) {
        await this.#unknown(job, step.id, unknown && !outcome.ok ? outcome.message : 'Its result could not be saved.', ran);
      } else if (limit !== undefined) {
        await this.#peers.control().park(job, early(job) ? 'workflow_step' : claudeReviews(job) ? 'review' : 'gate', limit);
      } else {
        // The workflow needs a published result to route a successful answer.
        const end = { error: outcome.ok ? undefined : outcome.message, dropped, lines: outcome.command?.lines ?? '', changes: event.changes_requested };
        await this.#follow(job, step.id, !outcome.ok || ref === undefined || end.changes !== undefined ? { ref, failed: failedAt(job, step.id, end, outcome.command !== undefined) }
          : { ref, findings: mode === 'fix' ? changesOf(step.id, outcome.output, redactor) : [], left: leftOut(dropped) });
      }
    });
  }

  // A launched command without an exit code may have done its work. Its visit stays open and no
  // transition of the workflow is followed.
  async #unknown(job: Job, stepId: string, why?: string, ran?: boolean): Promise<void> {
    await this.#ports.store.transition(job, 'needs_human', 'stop_step', commandUnknown(stepId, why, ran));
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

  async #follow(job: Job, stepId: string, answer: OwnStepAnswer): Promise<void> {
    const { ref, failed } = answer;
    const note = ref === undefined ? {} : { results: [ref.path] };
    if (failed !== undefined) {
      const gated = await this.#gate(job, stepId, { status: 'fail', ...(ref === undefined ? { unpublished: true as const } : { attempt: ref.id }) }, { classic: failed, note, ...(early(job) ? { expect: OWN_HANDLERS } : {}) });
      if (gated.go && early(job)) {
        await this.#peers.startReview(gated.job); // An edge leads on to another of the workspace's own steps.
        return;
      }
      await (gated.go ? this.#ports.store.transition(job, 'needs_human', 'verdict', failed, undefined, note) : undefined);
      return;
    }
    const { ref: { id: attempt }, findings, left } = answer;
    if (findings.length > 0) {
      await this.#toFix(job, stepId, findings, left, { attempt }, note);
      return;
    }
    const gated = await this.#gate(job, stepId, { status: 'pass', attempt }, { note, expect: early(job) ? OWN_HANDLERS : ['claude_review', 'codex_gate'] });
    if (gated.go) {
      await this.#peers.startReview(gated.job);
    }
  }

  async #toFix(job: Job, stepId: string, findings: ResultFinding[], left: string, outcome: { attempt?: string }, note: { results?: string[] } = {}): Promise<void> {
    const answer = await this.#gate(job, stepId, { status: 'findings', findings, ...outcome }, { note, expect: ['fix'] });
    await (answer.go ? this.#send(answer.job, stepId, findings, left, note) : undefined);
  }

  // Use review_failed when the Fix cannot start. Retry review and messages can
  // then recover its findings from the checkpoint.
  async #send(job: Job, stepId: string, findings: ResultFinding[], left: string, note: { results?: string[] } = {}): Promise<void> {
    try {
      await this.#peers.turns().fix(job, ownStepFix(stepId, job.iteration, findings, left), { overLimit: true }, { by: 'rule', ...note });
    } catch (error) {
      const { code, message } = waitingStop(error, nextFrom(stepId, findings.length));
      throw new FactoryError(code, message);
    }
  }

  async #gate(job: Job, stepId: string, outcome: StepOutcome, stop: ClassicStop): Promise<{ go: boolean; job: Job }> {
    try {
      return await this.#ports.settings.steps.gate(job, OWN_STEP_HANDLER, outcome, stop);
    } catch (error) {
      if (early(job)) {
        throw error; // applying stops the job, and Retry follows what was saved.
      }
      console.error(error);
      const { code, message } = waitingStop(error, outcome.status === 'fail' ? stop.classic!.message : nextFrom(stepId, outcome.findings?.length ?? 0));
      throw new FactoryError(code, message);
    }
  }
}
