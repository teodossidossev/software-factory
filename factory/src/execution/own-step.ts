// A workspace's own step after Implement (ADR 0006; the action handler OWN_STEP_HANDLER): one read-only
// Claude session (src/last-review.ts) that reads the version Implement ended with by the skills the
// frozen step names. ReviewsPart.startReview asks here first (start): while the run's active attempt is
// that step's, the session runs in place of the review round, as the job's one RunningReview, so Abort,
// Pause and a runner's end cancel it as they cancel a round. Its end, under the lock (#ended), leaves its
// unified result and its own_step event (src/own-step-result.ts) and goes through the workflow's gate at
// the boundary skill:
// - comments of the kind change, on a step whose findings go to a Fix: one Fix with all of them, which
//   makes no ledger entry and is not judged at SF_MAX_ITERATIONS; the round reads the fixed change;
// - otherwise the review round of the iteration;
// - no valid answer (an error, the turn limit, the time limit): the stop review_failed (ownStepFailed).
// A usage limit parks the job and a guarded launch's hold is published, both as a review round's: the
// same attempt runs again after them, as it does for a runner that was killed before the gate took an
// answer. From there on the answer taken is the one that counts: a runner that takes the job over goes on
// from its result and its event, with the same Fix, round or stop. A write of the gate that fails stops
// the job at review_failed (#gate); Retry review and a message there go on from the answer taken
// (followLeftAnswer). A session that was cut
// (Abort, Pause, the runner's stop, a hold) is recorded as cancelled, with an event marked ignored, when
// it was launched, and what it said is not used. Every session is charged to the run once
// (src/execution/workflow-sessions.ts), as it ends and before the job goes on, parks or stops (#settle);
// the gate that completes the attempt charges one that is not charged yet (stepUsage).
import { readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { claudeReviews, type Job, type JobStore, now } from '../jobs.js';
import { LAST_REVIEW_TIMEOUT_MS, type LastReviewOutput, lastReviewComments, MAX_COMMENTS, ownStepPrompt, runLastReview, skillsMethod } from '../last-review.js';
import { ownStepEvent, ownStepFailed, type OwnStepOutcome } from '../own-step-result.js';
import type { Redactor } from '../redact.js';
import { oneLine, REVIEWER } from '../review.js';
import { readBoundResult, type ResultAttemptRef } from '../review-result-store.js';
import { commentFindings, type ResultFinding, type ReviewResult } from '../review-results.js';
import { USER_SETTINGS_WEAKEN_SANDBOX } from '../sandbox-denials.js';
import { jobSkills } from '../skills.js';
import { TASK_DIR } from '../task-file.js';
import { type UsageLimit, usageLimit } from '../usage-limit.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { AttemptRecord } from '../workflow-checkpoint-schema.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { recoverWorkflow } from '../workflow-recovery.js';
import { goesToFix, OWN_STEP_HANDLER, type Step } from '../workflow-schema.js';
import { publishHold } from './agent-holds.js';
import { journaledLaunch } from './continuation-journal.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';
import { messagesUpTo } from './review-attempt-input.js';
import { reviewRedactor, sessionDenials } from './review-denials.js';
import { type ClaudeSettings, recordOwnStep } from './review-result-hooks.js';
import type { ReviewsControl, ReviewsTurns } from './reviews.js';
import type { RunningReview } from './shared.js';
import { agentLaunchFor, WORKFLOW_AUTH_REFRESH_REQUIRED } from './workflow-agent-launch.js';
import { refuseOverBudget, stepUsage } from './workflow-budget.js';
import { type ClassicStop, jobEngine, runEngine } from './workflow-dispatch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { StepOutcome } from './workflow-dispatch-steps.js';
import { ownStepFixOf } from './workflow-escalation-settlement.js';
import { bindStep, gateFacts } from './workflow-gate-reads.js';
import { stepOf } from './workflow-hooks.js';
import { settleActive } from './workflow-sessions.js';
import { launchModel } from './workflow-step-model.js';
import { admittedLaunch } from './workflow-stock-launch.js';

export interface OwnStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  settings: SettingsPort;
}

// What the step's end goes on with: the park of a usage limit, the Fix, the review round, and the stop
// of a job whose end could not be applied (ReviewsPart.applying).
export interface OwnStepPeers {
  control(): Pick<ReviewsControl, 'park'>;
  turns(): Pick<ReviewsTurns, 'fix'>;
  startReview(job: Job): Promise<void>;
  applying(job: Job, work: () => Promise<void>): Promise<void>;
}

// A session's end: the outcome with its texts redacted (a guarded launch's hold as it came), the usage
// limit its message reported, the settings it ran with and the redactor of its event.
interface OwnStepEnd { outcome: OwnStepOutcome; limit: UsageLimit | undefined; settings: ClaudeSettings; redactor: Redactor }

// What an answer leads to (#follow), from the session's end or read back after a cut (#bound). ref: its
// result (undefined: it could not be recorded, and then it failed). failed: the stop of a step that gave
// no answer. findings: the changes for a Fix. left: what the Fix's lead line says of the comments left out.
type OwnStepAnswer =
  | { ref: ResultAttemptRef | undefined; failed: { code: string; message: string } }
  | { ref: ResultAttemptRef; failed?: undefined; findings: ResultFinding[]; left: string };

const keyOf = (job: Job): string => `${job.workspace}/${job.ticket}`;

// An answer with its comments of the kind change first, each group in its order, so that the comments
// left out past MAX_COMMENTS are never a change while a question is kept.
const changesFirst = (output: LastReviewOutput): LastReviewOutput =>
  ({ ...output, comments: [...output.comments.filter((comment) => comment.kind === 'change'), ...output.comments.filter((comment) => comment.kind !== 'change')] });

// The blocking findings of an answer, as its result holds them (commentFindings): its kept comments of
// the kind change.
const changesOf = (stepId: string, output: LastReviewOutput, redactor: Redactor): ResultFinding[] =>
  commentFindings(output, stepId, redactor, (kind) => (kind === 'change' ? 'major' : 'advice')).filter((finding) => finding.severity === 'major');

// The Fix of a step's change comments: the lead line, then each comment with its path and line. left:
// what the lead line says of the comments that were left out.
function ownStepFix(stepId: string, iteration: number, findings: readonly Pick<ResultFinding, 'path' | 'line' | 'text'>[], left = ''): string {
  const placeOf = ({ path, line }: Pick<ResultFinding, 'path' | 'line'>): string => (path === null ? '' : `\`${oneLine(path)}${line === null ? '' : `:${line}`}\`: `);
  return [`The step ${stepId} read iteration ${iteration} and asks for these changes${left}:`, ...findings.map((finding) => `- ${placeOf(finding)}${oneLine(finding.text.replace(/^\[change\] /, ''))}`)].join('\n');
}

const leftOut = (dropped: number): string => (dropped === 0 ? '' : ` (${dropped} more comment${dropped === 1 ? ' was' : 's were'} left out: at most ${MAX_COMMENTS} are kept)`);

const minutes = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`);

// The recovery data of a job on the workflow engine; undefined on the classic one, and when it proves
// nothing.
async function recoveryOf(ports: WorkflowPorts, job: Job): Promise<Recovery | undefined> {
  if (job.engine !== 'workflow' || job.workflow_superseded !== undefined || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return undefined;
  }
  return validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  });
}

// The own_step event of the session whose answer an attempt of the step stands on: the last one of that
// step, iteration and result (attempt: null where the result could not be recorded) since the attempt
// began. It keeps what the result does not: the error of a failed session, and how many comments were
// left out. Undefined when the log has none or cannot be read.
async function endOf(jobs: JobStore, job: Job, attempt: AttemptRecord): Promise<{ error: string | undefined; dropped: number } | undefined> {
  const ends = await endsOf(jobs, job, attempt).catch((error: unknown) => (console.error(error), []));
  const found = ends.findLast((event) => event.attempt === (attempt.adapterAttempt ?? null));
  return found === undefined ? undefined : { error: typeof found.error === 'string' ? found.error : undefined, dropped: typeof found.left_out === 'number' ? found.left_out : 0 };
}

// The own_step events of the sessions an attempt of the step ran on the job's iteration, in their order,
// without those whose session was cut. A log that cannot be read throws.
async function endsOf(jobs: JobStore, job: Job, { stepId, startedAt }: AttemptRecord): Promise<Array<Record<string, unknown>>> {
  const log = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8');
  return log.split('\n').flatMap((line): Array<Record<string, unknown>> => {
    try {
      return line.includes('"own_step"') ? [JSON.parse(line) as Record<string, unknown>] : [];
    } catch { // a line that a cut left unfinished
      return [];
    }
  }).filter((event) => event.type === 'own_step' && event.step === stepId && event.iteration === job.iteration && event.ignored !== true && typeof event.ts === 'string' && event.ts >= startedAt);
}

// The result an attempt of the step is bound to, read back as that step's on the job's iteration;
// undefined when it does not read back as that.
async function boundResult(jobs: JobStore, job: Job, { stepId, adapterAttempt, resultRef }: AttemptRecord): Promise<ReviewResult | undefined> {
  const result = resultRef === undefined ? undefined : await readBoundResult(jobs.dir(job.workspace, job.ticket), resultRef);
  return result?.step === 'skill' && result.step_id === stepId && result.iteration === job.iteration && result.attempt === adapterAttempt ? result : undefined;
}

// The changes of a result, as the gate routes them: its major findings.
const changesIn = (result: ReviewResult): ResultFinding[] => result.findings.filter((finding) => finding.severity === 'major');

// What the lead line of a Fix made again says of the comments left out.
const leftOutAt = (end: { dropped: number } | undefined): string => (end === undefined ? ` (more may have been left out: at most ${MAX_COMMENTS} are kept)` : leftOut(end.dropped));

// The stop of an own step that failed, and why.
const failedStop = (stepId: string, why: string): { code: string; message: string } => ({ code: 'review_failed', message: ownStepFailed(stepId, why.slice(0, 700)) });
const NOT_RECORDED = 'Its result could not be recorded.';
const failedAt = (stepId: string, end: { error: string | undefined } | undefined): { code: string; message: string } =>
  failedStop(stepId, end === undefined ? 'The runner ended before it saved the reason.' : end.error ?? NOT_RECORDED);

// The stop at which an answer waits because the way on from it failed (error): review_failed whatever the
// cause, for only there do Retry review and a message go on from the answer. next: what they do.
const waitingStop = (error: unknown, next: string): { code: string; message: string } =>
  ({ code: 'review_failed', message: `${(error instanceof Error ? error.message : String(error)).slice(0, 600)}\n${next}` });
// What they do with an answer that asks for so many changes.
const nextFrom = (stepId: string, changes: number): string => (changes > 0
  ? `The changes the step ${stepId} asks for (${changes}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`
  : `The step ${stepId} has no change for the Implementer. Retry review goes on with the reviews. A message goes to the Implementer, and the reviews follow.`);

// The stop of a decision that a runner's pickup publishes (WorkflowRecovery.publish), as the step's own
// end would have: the decision left an own step's attempt that failed, and a cut kept its stop from
// job.json. Undefined for every other decision.
export async function recoveredOwnStepStop(ports: WorkflowPorts, job: Job, { reason, source }: Extract<WorkflowDecision, { kind: 'needs_human' }>): Promise<{ code: string; message: string } | undefined> {
  if (reason.code !== 'unhandled_result' || source.attempt === null) {
    return undefined;
  }
  const { snapshot, checkpoint } = (await recoveryOf(ports, job)) ?? {};
  const attempt = checkpoint?.attempts[source.attempt];
  const result = checkpoint?.results[source.stepId];
  if (attempt === undefined || stepHandler(snapshot!.payload.workflow, attempt.stepId) !== OWN_STEP_HANDLER || result?.attempt !== source.attempt || result.status !== 'fail') {
    return undefined;
  }
  return failedAt(attempt.stepId, await endOf(ports.store.jobs, job, attempt));
}

// The Fix that an own step's answer led to and whose section was never saved, from the findings the
// checkpoint kept (ownStepFixOf) and the session's event (endOf); undefined when there is none.
async function unsaved(ports: WorkflowPorts, job: Job, { snapshot, checkpoint }: Recovery): Promise<{ stepId: string; again: boolean; findings: ResultFinding[]; left: string } | undefined> {
  const fix = checkpoint === undefined ? undefined : ownStepFixOf(snapshot.payload.workflow, checkpoint);
  if (fix === undefined) {
    return undefined;
  }
  const { findings, attempt } = checkpoint!.results[fix.stepId]!;
  return { ...fix, findings: findings as ResultFinding[], left: leftOutAt(await endOf(ports.store.jobs, job, checkpoint!.attempts[attempt]!)) };
}

// The text of that Fix at the stop it left when it could not start, for a message there: the changes are
// in no ledger, so they go to the Implementer before the message (TurnsPart). Undefined anywhere else.
export async function unsentFix(ports: WorkflowPorts, job: Job): Promise<string | undefined> {
  if (job.state !== 'needs_human' || job.error?.code !== 'review_failed') {
    return undefined;
  }
  const recovery = await recoveryOf(ports, job);
  const fix = recovery === undefined ? undefined : await unsaved(ports, job, recovery);
  return fix === undefined ? undefined : ownStepFix(fix.stepId, job.iteration, fix.findings, fix.left);
}

// The own step's attempt whose answer was not followed to its end: the cursor's, while its decision is
// not applied, or the one whose decision moved the cursor to a step that was never begun.
function leftAttempt({ payload: { workflow } }: Recovery['snapshot'], { position, decisions, attempts, superseded }: NonNullable<Recovery['checkpoint']>): { id: string; attempt: AttemptRecord } | undefined {
  const id = position.attempt ?? decisions.last?.decision.source.attempt ?? '';
  const attempt = attempts[id];
  const decision = `result:${id}`;
  const other = decisions.pending !== null && decisions.pending.id !== decision;
  const followed = position.attempt === null ? decisions.last?.id !== decision : decisions.applied.includes(decision);
  return superseded !== undefined || attempt === undefined || stepHandler(workflow, attempt.stepId) !== OWN_STEP_HANDLER || other || followed ? undefined : { id, attempt };
}

// The stop of a runner's pickup that failed (error) while it replayed what such an answer leads to: the
// same as where the step's own gate failed (#gate). Undefined for a pickup that failed at anything else.
export async function leftAnswerStop(ports: WorkflowPorts, job: Job, error: unknown): Promise<{ code: string; message: string } | undefined> {
  const { snapshot, checkpoint } = (await recoveryOf(ports, job)) ?? {};
  const left = checkpoint === undefined ? undefined : leftAttempt(snapshot!, checkpoint);
  const result = left === undefined ? undefined : checkpoint!.results[left.attempt.stepId];
  if (left === undefined || left.attempt.disposition !== 'completed' || result?.attempt !== left.id) {
    return undefined;
  }
  const { stepId } = left.attempt;
  return waitingStop(error, result.status === 'fail' ? failedAt(stepId, await endOf(ports.store.jobs, job, left.attempt)).message : nextFrom(stepId, result.findings.length));
}

// The answer of an own step whose way to its Fix, its round or its stop a failed write ended, taken there
// before the user's Retry review or message at the stop it left (review_failed, #gate): the checkpoint
// gets what the gate would still have written, each part once, so that the command finds the job as it
// is at a Fix that could not start (ownStepFixOf), at a review round, or at a step that failed. The
// answer is the one the attempt is bound to, else the one its last session left (its event names the
// result). Nothing at any other stop, for an attempt whose answer was followed to its end, and for one
// without an answer that reads back: Retry review then runs the step again. Refused, with nothing
// changed, where the command's own guards refuse it (guard throws; asked only when there is an answer to
// go on from, for routeCommand asks them for every command), past the frozen budget and when the event
// cannot be read. Only under the lock, in the runner.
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
    const published = attempt.adapterAttempt ?? (await endsOf(jobs, job, attempt).catch((error: unknown) => {
      console.error(error);
      throw new FactoryError('invalid_state', `What the step ${stepId} asks for could not be read (events.jsonl), so nothing was changed. Try again.`);
    })).at(-1)?.attempt;
    if (typeof published !== 'string' || !(await bindStep(ports, job, store, checkpoint, id, stepId, published))) {
      return;
    }
    const result = await boundResult(jobs, job, (await store.load())!.attempts[id]!);
    if (result === undefined) {
      return;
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
    // Nothing runs on this attempt, so it reports no usage: the command begins its own in its place.
    await store.beginAttempt(positionOf(outcome.checkpoint), now(), []);
  }
}

export class OwnStep {
  readonly #ports: OwnStepPorts;
  readonly #peers: OwnStepPeers;
  // Every session still under way to its result, and what cancels it.
  readonly #pending = new Map<Promise<void>, AbortController>();

  constructor(ports: OwnStepPorts, peers: OwnStepPeers) {
    this.#ports = ports;
    this.#peers = peers;
  }

  // Runs what the job's workflow has before the round of its iteration; true when it did, so no round
  // starts now. The run's active attempt is an own step's: its session (a new one for an attempt a cut
  // left), or, once the attempt is bound to a session's result, what that very answer leads to (#bound).
  // It is the Fix that such a step's answer led to, whose turn a cut kept from being written: that
  // Fix, from the findings the checkpoint kept. False for every other job, and for one whose recovery
  // data proves nothing (the round's gate stops it). Only under the lock, in the runner.
  async start(job: Job): Promise<boolean> {
    const recovery = await recoveryOf(this.#ports, job);
    const { checkpoint } = recovery ?? {};
    const attempt = checkpoint?.attempts[checkpoint.position.attempt ?? ''];
    if (recovery === undefined || checkpoint === undefined || attempt?.disposition !== 'active') {
      return false;
    }
    const { workflow } = recovery.snapshot.payload;
    const step = stepHandler(workflow, checkpoint.position.stepId) === OWN_STEP_HANDLER ? stepOf(workflow, checkpoint.position.stepId) : undefined;
    if (step === undefined) {
      return this.#fixLeft(job, recovery);
    }
    if (attempt.adapterAttempt !== undefined) {
      await this.#peers.applying(job, () => this.#bound(job, step, attempt));
      return true;
    }
    const { reviews } = this.#ports.sessions;
    reviews.get(keyOf(job))?.controller.abort();
    // The page shows the round's first reviewer at work.
    const running: RunningReview = { reviewer: claudeReviews(job) ? REVIEWER : GATE_REVIEWER, iteration: job.iteration, controller: new AbortController() };
    reviews.set(keyOf(job), running);
    await journaledLaunch(job, 'review', job.iteration, null, () => {
      const pending: Promise<void> = this.#run(job, running, step)
        .catch((error: unknown) => this.#lost(job, running, error))
        .catch((error: unknown) => console.error(error))
        .finally(() => this.#pending.delete(pending));
      this.#pending.set(pending, running.controller);
    });
    return true;
  }

  // Whether a session is under way, or a cancelled one has not written its result yet (the runner stays
  // while one is).
  running(): boolean {
    return this.#pending.size > 0;
  }

  // Cancels every session (stop()) and resolves once each has written its result; it takes the lock for
  // that, so it is awaited outside it.
  async stopAll(): Promise<void> {
    for (const controller of this.#pending.values()) {
      controller.abort();
    }
    await Promise.all([...this.#pending.keys()]);
  }

  // The Fix of an own step whose decision was applied and whose section was never saved (unsaved; a saved
  // one is TurnsPart.resumeFix's): the gate publishes that decision again and the Fix starts; at once when
  // a Retry review entered the Fix again.
  async #fixLeft(job: Job, recovery: Recovery): Promise<boolean> {
    const fix = await unsaved(this.#ports, job, recovery);
    if (fix === undefined) {
      return false;
    }
    const { stepId, again, findings, left } = fix;
    await this.#peers.applying(job, () => (again ? this.#send(job, stepId, findings, left) : this.#toFix(job, stepId, findings, left, {})));
    return true;
  }

  // The answer of an attempt that a cut left between its binding to the session's result and its
  // completion: that result read back, followed as the session's own end would have, with no second
  // session, whose answer the checkpoint would not name. One that no longer reads back as the step's stops
  // the job as invalid recovery data.
  async #bound(job: Job, step: Step, attempt: AttemptRecord): Promise<void> {
    const { jobs } = this.#ports.store;
    const result = await boundResult(jobs, job, attempt);
    if (result === undefined) {
      return stopInvalidRecovery(this.#ports, job);
    }
    const end = await endOf(jobs, job, attempt);
    const ref = { id: result.attempt, path: attempt.resultRef!.path };
    await this.#follow(job, step.id, result.status === 'fail' ? { ref, failed: failedAt(step.id, end) } : { ref, findings: changesIn(result), left: leftOutAt(end) });
  }

  // The attempt's session once the run's budget admits it (admittedLaunch publishes the budget's stop
  // itself), then its end under the lock.
  async #run(job: Job, running: RunningReview, step: Step): Promise<void> {
    if (!(await admittedLaunch(this.#ports, job, OWN_STEP_HANDLER))) {
      await this.#ports.locks.locked(async () => void this.#release(job, running));
      return;
    }
    const ended = await this.#session(job, running, step);
    await this.#ports.sessions.afterSession(job).catch((error: unknown) => console.error(error));
    await this.#ports.locks.locked(() => this.#ended(job, running, step, ended));
  }

  // Lets the job's running review go when it is still this one, and whether it was, not cancelled.
  #release(job: Job, running: RunningReview): boolean {
    const { reviews } = this.#ports.sessions;
    if (reviews.get(keyOf(job)) !== running) {
      return false;
    }
    reviews.delete(keyOf(job));
    return !running.controller.signal.aborted;
  }

  // A run that failed outside its session (an unreadable file, a failed write): the job stops rather
  // than wait at a step nobody runs.
  async #lost(job: Job, running: RunningReview, error: unknown): Promise<void> {
    await this.#ports.locks.locked(async () => {
      const current = await this.#ports.store.jobs.read(job.workspace, job.ticket);
      const { reviews } = this.#ports.sessions;
      if (running.controller.signal.aborted || (reviews.get(keyOf(job)) ?? running) !== running || current === undefined || !this.#current(job, current)) {
        console.error(error);
        return;
      }
      reviews.delete(keyOf(job));
      await this.#peers.applying(current, () => Promise.reject(error instanceof Error ? error : new Error(String(error))));
    });
  }

  // Whether the job read now is still the run's, awaiting review of the iteration the session read.
  #current(started: Job, job: Job): boolean {
    return job.created_at === started.created_at && job.state === 'awaiting_review' && job.iteration === started.iteration;
  }

  // One session: the last review's tools, isolation and answer, with the step's model, effort and time
  // limit, and as its method the whole folder of each skill the step names, from the job's own copy. An
  // error before the session is a failed one.
  async #session(job: Job, running: RunningReview, step: Step): Promise<OwnStepEnd> {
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
      const [{ patch }, meta, skills, userMessages] = await Promise.all([
        store.jobs.readIteration(workspace, ticket, iteration), store.jobs.readMeta(workspace, ticket, iteration), jobSkills(config.stateDir, store.jobs.eventsPath(workspace, ticket)),
        messagesUpTo(store.jobs, job),
      ]);
      const method = await skillsMethod(skills.folder, (Object.hasOwn(skills.steps, step.id) ? skills.steps[step.id] : step.skills) ?? []);
      const fix = goesToFix(step);
      outcome = await runLastReview(ownStepPrompt({ ticket, iteration, task, patch, patchTruncated: meta.patch_truncated, method, userMessages, step: step.id, fix }), {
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
    const settled = { settings: { reviewModel: model, reviewEffort: effort }, redactor };
    if (outcome.ok) {
      return { ...settled, outcome: { ...outcome, output: redactor.output(outcome.output) }, limit: undefined };
    }
    if (outcome.hold !== undefined) {
      return { ...settled, outcome, limit: undefined };
    }
    // The usage limit is read from the message as the session wrote it, before redaction. The refusal of
    // weakened user settings is the factory's own text, which names the file and the key for the user.
    const limit = outcome.timedOut === true ? undefined : usageLimit(outcome.message, new Date(), 'claude');
    const message = outcome.timedOut === true ? `It reached its time limit of ${minutes(timeoutMs)}.` : refused ? outcome.message : redactor.failure(outcome.message);
    return { ...settled, outcome: { ...outcome, message }, limit };
  }

  // The end of a session, under the lock (the file's header).
  async #ended(started: Job, running: RunningReview, step: Step, { outcome, limit, settings, redactor }: OwnStepEnd): Promise<void> {
    const { jobs } = this.#ports.store;
    const counts = this.#release(started, running);
    const job = await jobs.read(started.workspace, started.ticket);
    if (job === undefined || job.created_at !== started.created_at) {
      return;
    }
    const fix = goesToFix(step);
    const hold = outcome.ok ? undefined : outcome.hold;
    const used = counts && hold === undefined && this.#current(started, job);
    // A session cut before its launch leaves nothing, nor does one its sandbox refused: only a hold of
    // the provider's sign-in comes from a session that ran.
    const cancelled = !counts || hold !== undefined;
    const launched = !cancelled || (outcome.usage !== undefined && (hold === undefined || hold.code === WORKFLOW_AUTH_REFRESH_REQUIRED));
    const ref = launched ? await recordOwnStep(jobs, job, started.iteration, step.id, outcome, fix, settings, cancelled) : undefined;
    const dropped = outcome.ok ? lastReviewComments(outcome.output).dropped : 0;
    if (launched) {
      // Before the gate: what a cut from here on leaves to be done is made from this event (endOf) and the result.
      await jobs.appendEvent(job.workspace, job.ticket, {
        ts: now(), iteration: started.iteration, ...ownStepEvent(step.id, outcome, fix, ref, redactor), ...(dropped > 0 ? { left_out: dropped } : {}), ...(used ? {} : { ignored: true as const }),
      }).catch((error: unknown) => console.error(error));
      // Before the gate too: a stop that a failed write of it causes may leave the attempt open for good.
      await this.#settle(job).catch((error: unknown) => console.error(error));
    }
    if (!counts || !this.#current(started, job)) {
      return;
    }
    await this.#peers.applying(job, async () => {
      if (hold !== undefined) {
        await publishHold(this.#ports, job, outcome, { action: 'verdict' });
      } else if (limit !== undefined) {
        await this.#peers.control().park(job, claudeReviews(job) ? 'review' : 'gate', limit);
      } else {
        // An answer whose result could not be recorded counts as none: the workflow has no proof of it.
        await this.#follow(job, step.id, !outcome.ok || ref === undefined ? { ref, failed: failedStop(step.id, outcome.ok ? NOT_RECORDED : outcome.message) }
          : { ref, findings: fix ? changesOf(step.id, outcome.output, redactor) : [], left: leftOut(dropped) });
      }
    });
  }

  // The sessions of the run's active attempts charged, each once (settleSessions), before what follows
  // from the end of one. Nothing while another session of the job runs: its own end charges both.
  async #settle(job: Job): Promise<void> {
    if (this.#ports.sessions.reviews.has(keyOf(job))) {
      return;
    }
    const recovery = await recoveryOf(this.#ports, job);
    if (recovery?.checkpoint !== undefined && recovery.checkpoint.superseded === undefined) {
      await settleActive(this.#ports.store.jobs, job, recovery.store, recovery.snapshot.payload.workflow);
    }
  }

  // Where the answer leads, once the gate settled it (the file's header).
  async #follow(job: Job, stepId: string, answer: OwnStepAnswer): Promise<void> {
    const { ref, failed } = answer;
    const note = ref === undefined ? {} : { results: [ref.path] };
    if (failed !== undefined) {
      const { go } = await this.#gate(job, stepId, { status: 'fail', ...(ref === undefined ? { unpublished: true as const } : { attempt: ref.id }) }, { classic: failed, note });
      // from: awaiting_review (#current); only a run the workflow's gate no longer has
      await (go ? this.#ports.store.transition(job, 'needs_human', 'verdict', failed, undefined, note) : undefined);
      return;
    }
    const { ref: { id: attempt }, findings, left } = answer;
    if (findings.length > 0) {
      await this.#toFix(job, stepId, findings, left, { attempt }, note);
      return;
    }
    const gated = await this.#gate(job, stepId, { status: 'pass', attempt }, { note, expect: ['claude_review', 'codex_gate'] });
    if (gated.go) {
      await this.#peers.startReview(gated.job);
    }
  }

  // The gate at the step's end with findings, then their Fix.
  async #toFix(job: Job, stepId: string, findings: ResultFinding[], left: string, outcome: { attempt?: string }, note: { results?: string[] } = {}): Promise<void> {
    const answer = await this.#gate(job, stepId, { status: 'findings', findings, ...outcome }, { note, expect: ['fix'] });
    await (answer.go ? this.#send(answer.job, stepId, findings, left, note) : undefined);
  }

  // The Fix of the findings. One that cannot start (the user's checkout holds the branch) stops the job at
  // review_failed whatever its cause, for the changes are in no ledger: its Retry review sends them, and
  // so does a message there, before itself (unsentFix).
  async #send(job: Job, stepId: string, findings: ResultFinding[], left: string, note: { results?: string[] } = {}): Promise<void> {
    try {
      await this.#peers.turns().fix(job, ownStepFix(stepId, job.iteration, findings, left), { overLimit: true }, { by: 'rule', ...note });
    } catch (error) {
      const { code, message } = waitingStop(error, nextFrom(stepId, findings.length));
      throw new FactoryError(code, message);
    }
  }

  // The gate at the step's end. One that fails (a write of it did) stops the job at review_failed whatever
  // its cause, for only there do Retry review and a message go on from the answer (followLeftAnswer).
  async #gate(job: Job, stepId: string, outcome: StepOutcome, stop: ClassicStop): Promise<{ go: boolean; job: Job }> {
    try {
      return (await this.#ports.settings.steps?.gate(job, OWN_STEP_HANDLER, outcome, stop)) ?? { go: true, job };
    } catch (error) {
      console.error(error);
      const { code, message } = waitingStop(error, outcome.status === 'fail' ? stop.classic!.message : nextFrom(stepId, outcome.findings?.length ?? 0));
      throw new FactoryError(code, message);
    }
  }
}
