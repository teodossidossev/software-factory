// A workspace's read-only skill step, at the workflow's cursor. See ADR 0006.
// After Implement, its Fix bypasses the iteration cap and the ledger. Before the first change there
// is no Fix, and its answer leads to the next step or to the end of the job.
// Publish the session result and event before the workflow gate. Recovery can reuse a saved
// answer and finish an interrupted Fix, review or stop.
import { readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { claudeReviews, type Job, type JobStore, now } from '../jobs.js';
import { LAST_REVIEW_TIMEOUT_MS, type LastReviewInput, type LastReviewOutput, lastReviewComments, MAX_COMMENTS, ownStepPrompt, runLastReview, skillsMethod } from '../last-review.js';
import { ownStepEvent, ownStepFailed, type OwnStepOutcome } from '../own-step-result.js';
import type { Redactor } from '../redact.js';
import { oneLine, REVIEWER } from '../review.js';
import { readBoundResult, type ResultAttemptRef } from '../review-result-store.js';
import { attemptId, commentFindings, type OwnResultDetails, type ResultFinding, type ReviewResult } from '../review-results.js';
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
import { type ClaudeSettings, type OwnStepLaunch, recordOwnStep } from './review-result-hooks.js';
import type { ReviewsControl, ReviewsTurns } from './reviews.js';
import type { RunningReview } from './shared.js';
import { agentLaunchFor, SANDBOX_UNAVAILABLE, WORKFLOW_AUTH_REFRESH_REQUIRED } from './workflow-agent-launch.js';
import { refuseOverBudget, stepUsage } from './workflow-budget.js';
import type { ClassicStop } from './workflow-dispatch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { StepOutcome, WorkflowSteps } from './workflow-dispatch-steps.js';
import { ownStepFixOf } from './workflow-escalation-settlement.js';
import { answersVisit, bindStep, gateFacts, markedAnswer } from './workflow-gate-reads.js';
import { stepOf } from './workflow-hooks.js';
import { settleActive } from './workflow-sessions.js';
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

interface OwnStepEnd { outcome: OwnStepOutcome; limit: UsageLimit | undefined; settings: ClaudeSettings; redactor: Redactor }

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

const minutes = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`);

async function recoveryOf(ports: WorkflowPorts, job: Job): Promise<Recovery | undefined> {
  return validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  });
}

interface SavedEnd { error: string | undefined; dropped: number }

const savedEnd = (own: OwnResultDetails): SavedEnd => ({ error: own.error ?? undefined, dropped: own.left_out });

// The failure and the dropped-comment count stand in the bound result, or else in the event.
// Without either, both are unknown.
async function endOf(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord): Promise<SavedEnd | undefined> {
  const own = (await boundResult(jobs, job, visit, attempt))?.own;
  if (own !== undefined) {
    return savedEnd(own);
  }
  const ends = await endsOf(jobs, job, attempt).catch((error: unknown) => (console.error(error), []));
  // A null event attempt means no result was published for that session.
  const found = ends.findLast((event) => event.attempt === (attempt.adapterAttempt ?? null));
  return found === undefined ? undefined : { error: typeof found.error === 'string' ? found.error : undefined, dropped: typeof found.left_out === 'number' ? found.left_out : 0 };
}

async function endsOf(jobs: JobStore, job: Job, { stepId, startedAt }: AttemptRecord): Promise<Array<Record<string, unknown>>> {
  const log = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8');
  return log.split('\n').flatMap((line): Array<Record<string, unknown>> => {
    try {
      return line.includes('"own_step"') ? [JSON.parse(line) as Record<string, unknown>] : [];
    } catch { // Malformed JSON, including a partial write. Skip the line.
      return [];
    }
  }).filter((event) => event.type === 'own_step' && event.step === stepId && event.iteration === job.iteration && event.ignored !== true && typeof event.ts === 'string' && event.ts >= startedAt);
}

// A binding proves an answer only as far as the same result would answer the visit unbound.
async function boundResult(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord): Promise<ReviewResult | undefined> {
  const { stepId, adapterAttempt, resultRef, own_launch: launch } = attempt;
  const result = resultRef === undefined ? undefined : await readBoundResult(jobs.dir(job.workspace, job.ticket), resultRef);
  return result?.step === 'skill' && result.step_id === stepId && result.iteration === (launch?.iteration ?? job.iteration) && result.attempt === adapterAttempt
    && answersVisit(result, attempt, visit) ? result : undefined;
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
const failedAt = (job: Job, stepId: string, end: { error: string | undefined } | undefined): { code: string; message: string } =>
  failedStop(job, stepId, end === undefined ? 'The runner ended before it saved the reason.' : end.error ?? NOT_RECORDED);

const savedAnswer = (job: Job, stepId: string, result: ReviewResult, ref: ResultAttemptRef, end: SavedEnd | undefined): OwnStepAnswer =>
  (result.status === 'fail' ? { ref, failed: failedAt(job, stepId, end) } : { ref, findings: changesIn(result), left: leftOutAt(end) });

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
  if (attempt === undefined || stepHandler(snapshot!.payload.workflow, attempt.stepId) !== OWN_STEP_HANDLER || result?.attempt !== source.attempt || result.status !== 'fail') {
    return undefined;
  }
  return failedAt(job, attempt.stepId, await endOf(ports.store.jobs, job, source.attempt, attempt));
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
  // without launching a session.
  async start(job: Job): Promise<boolean> {
    if (early(job)) {
      await this.#walk(job);
      return true;
    }
    const recovery = await recoveryOf(this.#ports, job);
    return recovery !== undefined && this.#atCursor(job, recovery);
  }

  async #walk(job: Job): Promise<void> {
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
    // An answer that the workflow took but did not follow yet still needs its event.
    const { position, attempts, decisions } = recovery.checkpoint ?? {};
    const visit = position?.attempt ?? '';
    const attempt = attempts?.[visit];
    if (attempt?.disposition === 'completed' && attempt.resultRef !== undefined && decisions!.pending === null && !decisions!.applied.includes(`result:${visit}`)) {
      const result = await boundResult(this.#ports.store.jobs, job, visit, attempt);
      if (result === undefined) {
        return stopInvalidRecovery(this.#ports, job);
      }
      await this.#tell(job, attempt, result);
    }
    await this.#ports.settings.steps.walk(job, recovery, async (checkpoint) => void (await this.#atCursor(job, { ...recovery, checkpoint })));
  }

  async #atCursor(job: Job, recovery: Recovery): Promise<boolean> {
    const { checkpoint } = recovery;
    const attempt = checkpoint?.attempts[checkpoint.position.attempt ?? ''];
    if (checkpoint === undefined || attempt?.disposition !== 'active') {
      return false;
    }
    const { workflow } = recovery.snapshot.payload;
    const step = stepHandler(workflow, checkpoint.position.stepId) === OWN_STEP_HANDLER ? stepOf(workflow, checkpoint.position.stepId) : undefined;
    if (step === undefined) {
      return this.#fixLeft(job, recovery);
    }
    const visit = checkpoint.position.attempt!;
    if (attempt.adapterAttempt !== undefined) {
      await this.#peers.applying(job, () => this.#bound(job, step, visit, attempt));
      return true;
    }
    const saved = await markedAnswer(recovery.store.jobDir, attempt, visit);
    if (saved !== undefined) {
      const { result, resultRef, own } = saved;
      await this.#peers.applying(job, async () => {
        await this.#tell(job, attempt, result);
        await this.#follow(job, step.id, savedAnswer(job, step.id, result, { id: resultRef.attempt, path: resultRef.path }, savedEnd(own)));
      });
      return true;
    }
    if (early(job) && this.#peers.stopping()) {
      return true; // The next pickup starts the session.
    }
    const { reviews } = this.#ports.sessions;
    reviews.get(keyOf(job))?.controller.abort();
    // Show the own step as a running review in the dashboard. Claude reads it. Before the first
    // change the Task's choice of reviewers stands for nothing.
    const running: RunningReview = { reviewer: early(job) || claudeReviews(job) ? REVIEWER : GATE_REVIEWER, iteration: job.iteration, controller: new AbortController() };
    reviews.set(keyOf(job), running);
    await journaledLaunch(job, 'review', job.iteration, null, () => {
      const pending: Promise<void> = this.#run(job, running, step, visit)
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
  async #bound(job: Job, step: Step, visit: string, attempt: AttemptRecord): Promise<void> {
    const { jobs } = this.#ports.store;
    const result = await boundResult(jobs, job, visit, attempt);
    if (result === undefined) {
      return stopInvalidRecovery(this.#ports, job);
    }
    await this.#tell(job, attempt, result);
    const ref = { id: result.attempt, path: attempt.resultRef!.path };
    await this.#follow(job, step.id, savedAnswer(job, step.id, result, ref, await endOf(jobs, job, visit, attempt)));
  }

  // The Stream shows an answer by its event. Before the first change, write the event that a dead
  // runner left out, once. A failure here stops the job before the answer is followed.
  async #tell(job: Job, attempt: AttemptRecord, { attempt: answered, findings, own }: ReviewResult): Promise<void> {
    const { jobs } = this.#ports.store;
    if (!early(job) || own === undefined || (await endsOf(jobs, job, attempt)).some((event) => event.attempt === answered)) {
      return;
    }
    await jobs.appendEvent(job.workspace, job.ticket, {
      ts: now(), iteration: job.iteration, type: 'own_step', step: attempt.stepId, attempt: answered, summary: own.summary, comments: findings.length, to_fix: 0,
      ...(own.error !== null ? { error: own.error } : {}), ...(own.left_out > 0 ? { left_out: own.left_out } : {}),
    });
  }

  async #run(job: Job, running: RunningReview, step: Step, visit: string): Promise<void> {
    const session = attemptId(now());
    if (!(await admittedLaunch(this.#ports, job, OWN_STEP_HANDLER, { visit, session, iteration: job.iteration }))) {
      await this.#ports.locks.locked(async () => void this.#release(job, running));
      return;
    }
    const ended = await this.#session(job, running, step);
    await this.#ports.sessions.afterSession(job).catch((error: unknown) => console.error(error));
    await this.#ports.locks.locked(() => this.#ended(job, running, step, ended, { visit, session }));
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
      const skills = await jobSkills(config.stateDir, store.jobs.eventsPath(workspace, ticket));
      const change = async (): Promise<Pick<LastReviewInput, 'patch' | 'patchTruncated' | 'userMessages'>> => {
        const [{ patch }, meta, userMessages] = await Promise.all([store.jobs.readIteration(workspace, ticket, iteration), store.jobs.readMeta(workspace, ticket, iteration), messagesUpTo(store.jobs, job)]);
        return { patch, patchTruncated: meta.patch_truncated, userMessages };
      };
      const read = early(job) ? { patch: Buffer.alloc(0), patchTruncated: false } : await change();
      const method = await skillsMethod(skills.folder, (Object.hasOwn(skills.steps, step.id) ? skills.steps[step.id] : step.skills) ?? []);
      const fix = !early(job) && goesToFix(step);
      outcome = await runLastReview(ownStepPrompt({ ticket, iteration, task, ...read, method, step: step.id, fix }), {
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
    // Parse the usage limit before redaction. Keep the factory's sandbox refusal intact
    // so the user can see the file and setting to fix.
    const limit = outcome.timedOut === true ? undefined : usageLimit(outcome.message, new Date(), 'claude');
    const message = outcome.timedOut === true ? `It reached its time limit of ${minutes(timeoutMs)}.` : refused ? outcome.message : redactor.failure(outcome.message);
    return { ...settled, outcome: { ...outcome, message }, limit };
  }

  async #ended(started: Job, running: RunningReview, step: Step, { outcome, limit, settings, redactor }: OwnStepEnd, launch: Omit<OwnStepLaunch, 'routable'>): Promise<void> {
    const { jobs } = this.#ports.store;
    const counts = this.#release(started, running);
    const job = await jobs.read(started.workspace, started.ticket);
    if (job === undefined || job.created_at !== started.created_at) {
      return;
    }
    const fix = !early(started) && goesToFix(step);
    const hold = outcome.ok ? undefined : outcome.hold;
    const used = counts && hold === undefined && this.#current(started, job);
    const cancelled = !counts || hold !== undefined;
    if (hold?.code === SANDBOX_UNAVAILABLE) {
      await this.#unmark(job, launch).catch((error: unknown) => console.error(error));
    }
    // Every session that came back leaves a result, a cancelled one too: whether its provider had
    // started is not known. Among holds, only provider sign-in comes from a session.
    const cameBack = hold === undefined || hold.code === WORKFLOW_AUTH_REFRESH_REQUIRED;
    // Recovery follows this result if the gate is interrupted.
    const ref = cameBack ? await recordOwnStep(jobs, job, started.iteration, step.id, outcome, fix, settings, cancelled, { ...launch, routable: used && limit === undefined }) : undefined;
    const dropped = outcome.ok ? lastReviewComments(outcome.output).dropped : 0;
    // Only usage shows that a cancelled session said anything for the Stream.
    if (cameBack && (!cancelled || outcome.usage !== undefined)) {
      await jobs.appendEvent(job.workspace, job.ticket, {
        ts: now(), iteration: started.iteration, ...ownStepEvent(step.id, outcome, fix, ref, redactor), ...(dropped > 0 ? { left_out: dropped } : {}), ...(used ? {} : { ignored: true as const }),
      }).catch((error: unknown) => console.error(error));
    }
    if (cameBack) {
      // Charge usage before a gate write can fail and leave the attempt open.
      await this.#settle(job).catch((error: unknown) => console.error(error));
    }
    if (!counts || !this.#current(started, job)) {
      return;
    }
    await this.#peers.applying(job, async () => {
      if (hold !== undefined) {
        await publishHold(this.#ports, job, outcome, { action: early(job) ? 'stop_step' : 'verdict' });
      } else if (limit !== undefined) {
        await this.#peers.control().park(job, early(job) ? 'workflow_step' : claudeReviews(job) ? 'review' : 'gate', limit);
      } else {
        // The workflow needs a published result to route a successful answer.
        await this.#follow(job, step.id, !outcome.ok || ref === undefined ? { ref, failed: failedStop(job, step.id, outcome.ok ? NOT_RECORDED : outcome.message) }
          : { ref, findings: fix ? changesOf(step.id, outcome.output, redactor) : [], left: leftOut(dropped) });
      }
    });
  }

  // The sandbox refused the session, so nothing ran and nothing is charged. A newer mark stays.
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
      const gated = await this.#gate(job, stepId, { status: 'fail', ...(ref === undefined ? { unpublished: true as const } : { attempt: ref.id }) }, { classic: failed, note, ...(early(job) ? { expect: [OWN_STEP_HANDLER] } : {}) });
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
    const gated = await this.#gate(job, stepId, { status: 'pass', attempt }, { note, expect: early(job) ? [OWN_STEP_HANDLER] : ['claude_review', 'codex_gate'] });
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
