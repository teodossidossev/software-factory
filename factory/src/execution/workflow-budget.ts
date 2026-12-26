// Freeze claim budgets, publish budget stops and replay budget notes. See ADR 0006, Budget fuse.
// Write the fuse into the snapshot before archiving the previous job or writing the new job record.
// Missing points fall back to absolute caps silently. Failed calibration also leaves a Stream note.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readBoundResult } from '../review-result-store.js';
import { attemptSessions, hasSessions, pendingOf, settleActive, settleSessions, withPending } from './workflow-sessions.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { BUDGET_WINDOW_MS } from '../budget-calibration.js';
import { readBudgetCalibration, scanBudgetRecords } from '../budget-calibration-records.js';
import { GoalsRecords } from '../goals-records.js';
import type { Job, JobAction, JobStore, TaskPoints } from '../jobs.js';
import { FactoryError } from '../errors.js';
import { dispatchBudgetStop } from '../workflow-evaluator.js';
import { notifyConfig, type NotifyConfig, sendNotification, withNotifyMode } from '../notify.js';
import { workspaceNotifyMode } from '../registry.js';
import { STATS_MAX_JOBS } from '../stats.js';
import { budgetEventId, type BudgetWarning, budgetWarningText, calibrationOff, type FrozenBudgetFuse, freezeBudgetFuse, unavailableFuse } from '../workflow-budget.js';
import { BudgetRefusal, budgetOf } from '../workflow-checkpoint-budget.js';
import { checkpointStore, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { DECISION_REQUESTED, decisionRequestFor, hasRequestEvent } from './workflow-decisions.js';
import { stopAction, workflowStop } from './workflow-dispatch.js';
import { prepareRound, recordRefusedRound, type RoundDeps } from './review-round.js';
import { type HookSeams, settleRanReviewers } from './workflow-dispatch-hooks.js';
import { publishHookStop } from './workflow-hook-holds.js';
import type { GateBudget, GatePlace, RoundInput, SessionEnd } from '../round.js';
import type { DecisionNote } from '../decision-records.js';
import type { Usage, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { DecisionCause } from '../workflow-decision-records.js';
import type { StopReason, UsageKey, WorkflowDecision } from '../workflow-evaluator.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { fuseSnapshotBytes, parseSnapshot, type VerifiedSnapshot } from '../workflow-snapshot.js';

export class ClaimBudgets {
  readonly #jobs: JobStore;
  // Reuse cached records across claims. Each scan drops entries for missing directories.
  readonly #records: GoalsRecords;
  readonly #maxJobs: number;

  constructor(jobs: JobStore, maxJobs = STATS_MAX_JOBS) {
    this.#jobs = jobs;
    this.#records = new GoalsRecords(jobs);
    this.#maxJobs = maxJobs;
  }

  // Hold the operation lock. End the calibration window at the claim's created_at.
  async prepare(bytes: Buffer, workspace: string, points: TaskPoints | undefined, createdAt: string): Promise<Buffer> {
    if (!parseSnapshot(bytes).payload.workflow.limits.calibrated_budget) {
      return bytes;
    }
    return fuseSnapshotBytes(bytes, points === undefined ? unavailableFuse('missing_points', createdAt, BUDGET_WINDOW_MS) : await this.#calibrated(workspace, points, createdAt));
  }

  async #calibrated(workspace: string, points: TaskPoints, createdAt: string): Promise<FrozenBudgetFuse> {
    try {
      const scan = await scanBudgetRecords(this.#jobs, this.#records, workspace, this.#maxJobs);
      const report = await readBudgetCalibration(this.#jobs, scan, workspace, new Date(createdAt));
      return freezeBudgetFuse(report, points) ?? unavailableFuse('calibration_failed', createdAt, BUDGET_WINDOW_MS);
    } catch (error) {
      console.error(`${workspace}: the budget calibration failed: ${error instanceof Error ? error.message : String(error)}`);
      return unavailableFuse('calibration_failed', createdAt, BUDGET_WINDOW_MS);
    }
  }
}

// For turn handlers without session accounting, use the iteration's cost. Null means unknown.
async function turnUsage(jobs: Pick<JobStore, 'readMeta'>, job: Job): Promise<Usage> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  return { claude: meta?.cost_usd ?? null };
}

// Include pending session charges so an unsettled turn cannot slip past the frozen caps.
export async function budgetStopNow(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, snapshot: Pick<VerifiedSnapshot, 'payload'>, checkpoint: WorkflowCheckpointV1 | undefined): Promise<StopReason | undefined> {
  if (checkpoint === undefined) {
    return undefined;
  }
  const pending = await pendingOf(jobs, job, checkpoint, snapshot.payload.workflow);
  return dispatchBudgetStop(snapshot.payload.workflow, withPending(checkpoint.usage, pending), budgetOf(snapshot));
}

// Filter sessions by handler so MR text in the Implementer's session counts only toward MR text.
// Return zero after settling sessions to avoid charging them twice. Missing usage stays unknown.
// A resumed session's first turn in a new runner has no previous total to measure against.
export async function stepUsage(jobs: Pick<JobStore, 'readMeta' | 'dir' | 'iterationDir'>, job: Job, store: Pick<WorkflowCheckpointStore, 'load' | 'amend'>, workflow: EffectiveWorkflow, attempt: string, boundary: string): Promise<Usage> {
  const record = (await store.load())?.attempts[attempt];
  if (record === undefined) {
    return {};
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const handler = stepHandler(workflow, record.stepId);
  if ((boundary === 'turn' || handler === 'mr_text' || handler === 'last_review' || handler === 'skill') && hasSessions(handler)) {
    const sessions = (await attemptSessions(jobs, job, handler, record, true, attempt))!;
    const settled = await store.amend((next) => next.attempts[attempt]?.disposition === 'active' && settleSessions(next, next.attempts[attempt], sessions));
    const ran = sessions.length > 0 || (settled.attempts[attempt]?.settled_sessions?.length ?? 0) > 0;
    return ran ? Object.fromEntries(record.usageKeys.map((key) => [key, 0])) : {};
  }
  if (boundary === 'turn') {
    return turnUsage(jobs, job);
  }
  const bound = record.resultRef === undefined ? undefined : await readBoundResult(jobDir, record.resultRef).catch(() => undefined);
  const metrics = bound !== undefined && 'metrics' in bound ? bound.metrics : undefined;
  const usage: Usage = {};
  if (record.usageKeys.includes('claude') && typeof metrics?.cost_usd === 'number') {
    usage.claude = metrics.cost_usd;
  }
  if (record.usageKeys.includes('codex') && metrics?.tokens !== null && metrics?.tokens !== undefined) {
    usage.codex = metrics.tokens.input + metrics.tokens.output;
  }
  return usage;
}

export { budgetIn, budgetOf } from '../workflow-checkpoint-budget.js';

export type CostStop = { code: 'cost_cap'; usage: UsageKey; effective_cap?: number; measured_total?: number };

// Saved stops without an effective cap use the workflow's absolute cap, if present.
export function costCapCause(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, reason: CostStop): { category: 'cap_reached'; allowed: string[]; cause: DecisionCause } | undefined {
  const limit = reason.effective_cap ?? (reason.usage === 'claude_usd' ? workflow.limits.cost_usd : workflow.limits.codex_tokens);
  const used = reason.measured_total ?? checkpoint.usage[reason.usage].total;
  return limit === null || limit === undefined ? undefined : { category: 'cap_reached', allowed: ['stop'], cause: { kind: 'cap', code: 'cost_cap', limit, used, waived_ids: [] } };
}

export async function beginAdmitted(
  checkpoint: WorkflowCheckpointV1, id: string, at: string, begin: (from: WorkflowCheckpointV1, to: string) => Promise<WorkflowCheckpointV1>,
): Promise<{ checkpoint: WorkflowCheckpointV1 } | { id: string; decision: WorkflowDecision }> {
  try {
    return { checkpoint: await begin(checkpoint, at) };
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) {
      throw error;
    }
    return { id: `budget:after:${id}`, decision: { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at, reason: error.reason } };
  }
}

// Hold the operation lock in the runner. Settle sessions first so the checkpoint has the usage
// named by the stop. Apply the keyed decision before publishing the stop. At an existing
// decision hold, write the new error in place and keep the earlier request open.
export async function publishBudgetStop(ports: WorkflowPorts, given: Job, refusal: BudgetRefusal, note?: DecisionNote, from?: { state: Job['state']; action?: JobAction }): Promise<Job> {
  const job = await ports.store.jobs.read(given.workspace, given.ticket);
  // from can supply a transition from a parked state, such as waiting_limit on reset.
  const held = job !== undefined && from?.state === 'needs_human' && job.state === 'needs_human';
  const action = job === undefined || job.created_at !== given.created_at ? undefined : from !== undefined && job.state === from.state ? from.action : stopAction(job.state);
  if (job === undefined || (action === undefined && !held) || job.created_at !== given.created_at) {
    return job ?? given;
  }
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot();
  if (snapshot === undefined || (await store.load()) === undefined) {
    return job;
  }
  await settleActive(ports.store.jobs, job, store, snapshot.payload.workflow);
  let checkpoint = (await store.load())!;
  const id = `budget:${refusal.key ?? `after:${checkpoint.decisions.last?.id ?? 'start'}`}`;
  const decision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0 as const, kind: 'needs_human' as const, at: checkpoint.position.stepId, reason: refusal.reason };
  if (!checkpoint.decisions.applied.includes(id)) {
    // After a cut, apply the saved decision if it was already staged.
    await (checkpoint.decisions.pending?.id === id ? undefined : store.stageDecision(id, decision));
    checkpoint = await store.applyDecision(id);
  }
  const stop = workflowStop(refusal.reason, decision.at);
  const error = stop.kind === 'stop' ? (await decisionRequestFor(ports, job, decision, stop.error)) ?? stop.error : { code: refusal.code, message: refusal.message };
  if (action === undefined) {
    const written: Job = { ...job, error };
    await ports.store.jobs.write(written);
    return written;
  }
  return ports.store.transition(job, 'needs_human', action, error, undefined, note);
}

// Hold the operation lock. Save and settle the work of any reviewer that ran before publishing
// the budget stop, so the decision row can cite that review evidence.
export async function publishRefusedRound(
  ports: WorkflowPorts, deps: RoundDeps, job: Job, place: GatePlace, ends: { claude?: SessionEnd & { refused?: BudgetRefusal }; gate?: SessionEnd & { refused?: BudgetRefusal } }, budget: GateBudget, refusal: BudgetRefusal,
): Promise<Job> {
  const ran = Object.fromEntries((['claude', 'gate'] as const).flatMap((side) => (ends[side] !== undefined && ends[side].refused === undefined ? [[side, ends[side]]] : [])));
  if (Object.keys(ran).length === 0) {
    return publishBudgetStop(ports, job, refusal);
  }
  const round = await prepareRound(deps, job, place, ran, budget);
  const note: DecisionNote = {
    results: await recordRefusedRound(deps, job, round, refusal.code),
    iterationResults: [round.stored && 'review.json', round.storedGate && 'gate.json'].filter((name): name is string => typeof name === 'string'),
  };
  const { hookFailed } = await settleRanReviewers(ports, job, { claude_review: ran.claude, codex_gate: ran.gate });
  // A failed after hook takes precedence over the budget stop.
  return hookFailed ? publishHookStop(ports, job) : publishBudgetStop(ports, job, refusal, note);
}

// Reject work past the cap without changing the job. Without a checkpoint, skip this check.
export async function refuseOverBudget(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, snapshot: Pick<VerifiedSnapshot, 'payload'>, checkpoint: WorkflowCheckpointV1 | undefined): Promise<void> {
  if (checkpoint === undefined) {
    return;
  }
  const stop = await budgetStopNow(jobs, job, snapshot, checkpoint);
  const published = stop === undefined ? undefined : workflowStop(stop, checkpoint.position.stepId);
  if (published !== undefined) {
    throw new FactoryError('invalid_state', published.kind === 'stop' ? published.error.message : 'The workflow budget is reached.');
  }
}

// Hold the operation lock in the runner. Settle finished sessions first so an Abort cannot lose
// their usage. True means the caller must leave the budget stop in place.
export async function settledBeforeStop(ports: WorkflowPorts, job: Job): Promise<boolean> {
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot().catch(() => undefined); // Recovery handles invalid data.
  const checkpoint = snapshot === undefined ? undefined : await store.load().catch(() => undefined);
  if (snapshot === undefined || checkpoint === undefined) {
    return false;
  }
  await settleActive(ports.store.jobs, job, store, snapshot.payload.workflow);
  const stop = dispatchBudgetStop(snapshot.payload.workflow, (await store.load())!.usage, budgetOf(snapshot));
  if (stop?.code !== 'cost_cap') {
    return false;
  }
  await publishBudgetStop(ports, job, new BudgetRefusal(stop));
  return true;
}

// Charge a parked simplification that never got its own attempt. Save its result ID on the current
// attempt to avoid charging it twice after reset. Without proof, mark Claude's total incomplete.
export async function settleDetached(ports: WorkflowPorts, job: Job, handler: string, id: string | undefined, startedAt: string): Promise<void> {
  const store = await checkpointStore(ports, job);
  const checkpoint = await store.load().catch(() => undefined); // Recovery handles invalid data.
  const cursor = checkpoint?.position.attempt ?? null;
  if (checkpoint === undefined || cursor === null || checkpoint.attempts[cursor] === undefined) {
    return;
  }
  const keys = ['claude' as const];
  const sessions = (await attemptSessions(ports.store.jobs, job, handler, { startedAt, usageKeys: keys })) ?? [];
  const session = sessions.find((each) => id !== undefined && each.id === id) ?? { readings: { claude: null } };
  await store.amend((next) => {
    const record = next.attempts[cursor]!;
    if (session.id !== undefined && (record.settled_sessions ?? []).includes(session.id)) {
      return false;
    }
    // Charge Claude regardless of what the cursor step expects.
    settleSessions(next, { ...record, usageKeys: keys }, [session]);
    record.settled_sessions = session.id === undefined ? record.settled_sessions : [...(record.settled_sessions ?? []), session.id];
    return true;
  });
}

// Check before consuming or replaying an answer. Stop may proceed. If work is barred, publish
// the budget stop at the current hold before refusing the answer.
export async function refuseWorkPastBudget(ports: WorkflowPorts, job: Job, snapshot: Pick<VerifiedSnapshot, 'payload'>, checkpoint: WorkflowCheckpointV1 | undefined, handler: string | undefined): Promise<void> {
  if (handler === undefined || handler === 'stop' || checkpoint === undefined) {
    return;
  }
  const stop = await budgetStopNow(ports.store.jobs, job, snapshot, checkpoint);
  if (stop === undefined) {
    return;
  }
  const published = await publishBudgetStop(ports, job, new BudgetRefusal(stop), undefined, { state: 'needs_human' });
  throw pastBudget(stop, checkpoint.position.stepId, published);
}

function pastBudget(stop: StopReason, at: string, published: Job): FactoryError {
  const bound = published.error?.code === DECISION_REQUESTED;
  const reached = workflowStop(stop, at);
  return new FactoryError('invalid_state', `${reached.kind === 'stop' ? reached.error.message : 'The workflow budget is reached.'} ${bound ? `Its Stop-only request is published: ${published.error!.message}` : 'Abort ends the job.'}`);
}

// Hold the operation lock. Finish the saved stop before refusing the answer so a retry
// cannot stage a second stop or change its reason.
export async function refuseAtHeldStop(ports: WorkflowPorts, job: Job, id: string, decision: { source: WorkflowDecision['source']; reason: StopReason }): Promise<never> {
  await finishHeldBudgetStop(ports, await ports.store.job(job.workspace, job.ticket), id, decision);
  throw pastBudget(decision.reason, decision.source.stepId, await ports.store.job(job.workspace, job.ticket));
}

// Settle reviewers before parking so reset sees their charges. True means a failed after hook
// published its own stop and the round must skip parking.
export async function settleParkedRound(ports: WorkflowPorts, job: Job, ends: { claude?: SessionEnd; gate?: SessionEnd }, seams: HookSeams = {}, round?: RoundInput): Promise<boolean> {
  const settled = await settleRanReviewers(ports, job, { claude_review: ends.claude, codex_gate: ends.gate }, seams, { round }).catch((error: unknown) => {
    if (!(error instanceof FactoryError)) {
      throw error;
    }
    return { hookFailed: false };
  });
  if (!settled.hookFailed) {
    return false;
  }
  await publishHookStop(ports, job);
  return true;
}

// Undefined means final admission refused the attempt and the budget stop was handled.
export async function admittedOrStopped(ports: WorkflowPorts, job: Job, begin: () => Promise<WorkflowCheckpointV1>): Promise<WorkflowCheckpointV1 | undefined> {
  try {
    return await begin();
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) {
      throw error;
    }
    await publishBudgetStop(ports, job, error);
    return undefined;
  }
}

// Hold the operation lock. A refusal returns undefined and saves the stop under budget:after:<key>.
// A staged or applied stop bars relaunch. Reuse its saved reason to keep the request ID stable.
// Pass the checkpoint left by applying the answer.
export async function admittedOrHeld(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, key: string, begin: () => Promise<WorkflowCheckpointV1>): Promise<WorkflowCheckpointV1 | undefined> {
  const id = `after:${key}`;
  const { applied, pending, last } = checkpoint.decisions;
  const saved = pending?.id === `budget:${id}` ? pending.decision : last?.id === `budget:${id}` ? last.decision : undefined;
  let reason = saved?.kind === 'needs_human' ? saved.reason : undefined;
  if (!applied.includes(`budget:${id}`) && pending?.id !== `budget:${id}`) {
    try {
      return await begin();
    } catch (error) {
      if (!(error instanceof BudgetRefusal)) {
        throw error;
      }
      reason = error.reason;
    }
  }
  // If a later decision replaced this stop, there is no saved reason and nothing to publish.
  await (reason === undefined ? undefined : publishBudgetStop(ports, job, new BudgetRefusal(reason, id), undefined, { state: 'needs_human' }));
  return undefined;
}

// A native stop is proved by its error code. A decision hold also needs a request from the saved
// source and its event, which can be missing after a cut.
export async function heldStopPublished(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, decision: { source: WorkflowDecision['source']; reason: StopReason }): Promise<boolean> {
  const stop = workflowStop(decision.reason, decision.source.stepId);
  if (stop.kind === 'stop' && job.error?.code === stop.error.code) {
    return true;
  }
  const { source, reason } = decision;
  const request = Object.values(checkpoint.decision_requests ?? {}).find(({ request: each }) => each.cause.kind === 'cap' && each.cause.code === reason.code
    && each.origin.step_id === source.stepId && each.origin.attempt === source.attempt && each.origin.iterations === source.iterations);
  return job.state === 'needs_human' && job.error?.code === DECISION_REQUESTED && request !== undefined && (await hasRequestEvent(ports, job, request.request.id));
}

// Hold the operation lock. Repair publication from the saved ID and reason even if usage changed.
export async function finishHeldBudgetStop(ports: WorkflowPorts, job: Job, id: string, decision: { source: WorkflowDecision['source']; reason: StopReason }): Promise<void> {
  const checkpoint = await (await checkpointStore(ports, job)).load();
  if (checkpoint === undefined || job.state !== 'needs_human' || (await heldStopPublished(ports, job, checkpoint, decision))) {
    return;
  }
  await publishBudgetStop(ports, job, new BudgetRefusal(decision.reason, id.slice('budget:'.length)), undefined, { state: 'needs_human' });
}

type Appender = Pick<JobStore, 'appendEvent' | 'dir'>;
type Run = Pick<Job, 'workspace' | 'ticket' | 'created_at'>;

// Treat an unreadable events log as empty.
async function logged(jobs: Pick<JobStore, 'dir'>, job: Run, eventId: string): Promise<boolean> {
  const log = await readFile(join(jobs.dir(job.workspace, job.ticket), 'events.jsonl'), 'utf8').catch(() => '');
  return log.split('\n').some((line) => line.includes(`"event_id":"${eventId}"`));
}

export async function publishCalibrationNote(jobs: Appender, job: Run, fuse: FrozenBudgetFuse | undefined): Promise<void> {
  const eventId = budgetEventId(job.workspace, job.ticket, job.created_at, 'budget_calibration_off');
  if (!calibrationOff(fuse) || (await logged(jobs, job, eventId))) {
    return;
  }
  await jobs.appendEvent(job.workspace, job.ticket, { ts: job.created_at, iteration: 0, type: 'budget_calibration_off', event_id: eventId, reason: 'calibration_failed' });
}

export function budgetNotification(workspace: string, ticket: string, warning: Pick<BudgetWarning, 'provider' | 'amount' | 'unit' | 'warning'>): { title: string; body: string; priority: 'default'; tags: string } {
  return { title: 'Budget warning', body: `${workspace}/${ticket}\n${budgetWarningText(warning)}`, priority: 'default', tags: 'warning' };
}

export interface BudgetNotifier {
  config?: NotifyConfig;
  modeOf?: typeof workspaceNotifyMode;
  send?: typeof sendNotification;
  // Start sending after the event without waiting for delivery.
  detach?: boolean;
}

// Append the Stream event before sending. Replay repairs missing events and skips notices for
// events already in the log.
export async function publishBudgetWarning(jobs: Appender, job: Run, warning: BudgetWarning | undefined, notifier: BudgetNotifier = {}): Promise<void> {
  if (warning === undefined || (await logged(jobs, job, warning.event_id))) {
    return;
  }
  const { event_id: eventId, ts, iteration, provider, amount, unit, warning: threshold } = warning;
  await jobs.appendEvent(job.workspace, job.ticket, { ts, iteration, type: 'budget_warning', event_id: eventId, provider, amount, unit, warning: threshold });
  const sending = notifyWarning(job, warning, notifier);
  await (notifier.detach === true ? undefined : sending);
}

// Never rejects. Log delivery failures and leave the Stream event in place.
async function notifyWarning(job: Run, warning: BudgetWarning, notifier: BudgetNotifier): Promise<void> {
  try {
    const mode = await (notifier.modeOf ?? workspaceNotifyMode)(job.workspace);
    const notification = withNotifyMode(budgetNotification(job.workspace, job.ticket, warning), mode, `${job.workspace} · budget_warning`);
    if (notification !== undefined) {
      for (const result of await (notifier.send ?? sendNotification)(notification, notifier.config ?? notifyConfig())) {
        if (result.status === 'failed') {
          console.error(`${job.workspace}/${job.ticket}: the budget warning's notification via ${result.channel} failed: ${result.message}`);
        }
      }
    }
  } catch (error) {
    console.error(error);
  }
}

// Replay missing events by ID. The caller must serialize publication for the run.
export async function publishBudgetNotes(jobs: Appender, job: Run, snapshot: Pick<VerifiedSnapshot, 'payload'> | undefined, checkpoint: Pick<WorkflowCheckpointV1, 'budget_warning'> | undefined, notifier?: BudgetNotifier): Promise<void> {
  await publishCalibrationNote(jobs, job, snapshot?.payload.budget_fuse);
  await publishBudgetWarning(jobs, job, checkpoint?.budget_warning, notifier);
}

// Replay from verified state. An unreadable checkpoint can still leave a snapshot note to replay.
export async function replayBudgetNotes(ports: WorkflowPorts, job: Job): Promise<void> {
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot().catch(() => undefined);
  const checkpoint = snapshot === undefined ? undefined : await store.load().catch(() => undefined);
  await publishBudgetNotes(ports.store.jobs, job, snapshot, checkpoint);
}

// Publish after the first job.json, using the snapshot bytes the claim wrote.
export async function publishClaimNote(jobs: Appender, job: Run, bytes: Buffer): Promise<void> {
  await publishCalibrationNote(jobs, job, parseSnapshot(bytes).payload.budget_fuse);
}
