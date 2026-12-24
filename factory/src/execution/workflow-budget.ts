// The budget fuse in Execution (ADR 0006, "Budget fuse"; the fuse itself: src/workflow-budget.ts).
//
// The claim (ClaimBudgets, which StartPart owns, with its own GoalsRecords kept and pruned across
// claims): a workflow claim whose effective workflow opts in (limits.calibrated_budget) and whose
// Task has points reads the workspace's calibration (src/budget-calibration-records.ts, the scan the
// Goals page makes, at the claim's created_at) and freezes its points' thresholds into the snapshot's
// bytes, digested again (src/workflow-snapshot.ts's fuseSnapshotBytes), before anything is archived
// and before the first job.json. An unpointed claim freezes missing_points and falls back to the
// absolute caps silently; a calibration that fails, or gives no report for the points, freezes
// calibration_failed and the claim goes on under the absolute caps, with one Stream note
// (budget_calibration_off). A classic claim and an opted-out one have no fuse and no note. The caller
// holds the operation lock and the engines' lock (withClaimEngine) around it.
//
// The notes (publishBudgetNotes): the calibration-off note of the claim and the run's warning, each
// appended to the job's events.jsonl once, by its event ID, after its journal is read under the
// claim's or the checkpoint's ownership; a note the snapshot or the checkpoint holds but the log
// lacks is appended again (a replay). The warning's notification goes out once, when its event is
// first appended, best effort, as the workspace's notify setting has it: title "Budget warning",
// priority default, tag warning, the workspace and ticket then the note; brief, ntfy sends
// "<workspace> · budget_warning".
//
// The dispatch: each evaluation's context carries the caps of the job's frozen fuse, derived from the
// verified snapshot the caller holds, or the store's read anew (budgetOf, budgetIn);
// a cost_cap stop requests cap_reached with Stop alone, its limit the effective cap and its usage the
// measured total (costCapCause); an attempt the checkpoint's final admission refuses
// (src/workflow-checkpoint-budget.ts's BudgetRefusal) becomes that stop at its position
// (beginAdmitted); a consumed decision's destination refused at the job's decision stop becomes the
// budget's stop at that hold, under a key tied to the decision and resumable after a cut (admittedOrHeld).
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

// The claim's fuse (the file's header), StartPart's.
export class ClaimBudgets {
  readonly #jobs: JobStore;
  // Kept across claims, pruned by each scan.
  readonly #records: GoalsRecords;
  readonly #maxJobs: number;

  constructor(jobs: JobStore, maxJobs = STATS_MAX_JOBS) {
    this.#jobs = jobs;
    this.#records = new GoalsRecords(jobs);
    this.#maxJobs = maxJobs;
  }

  // The claim's snapshot bytes: with the fuse frozen for an opted-in workflow claim, as they were
  // otherwise. engine: the claim's; createdAt: the claim's created_at, the calibration's now.
  async prepare(engine: 'classic' | 'workflow', bytes: Buffer, workspace: string, points: TaskPoints | undefined, createdAt: string): Promise<Buffer> {
    if (engine !== 'workflow' || !parseSnapshot(bytes).payload.workflow.limits.calibrated_budget) {
      return bytes;
    }
    return fuseSnapshotBytes(bytes, points === undefined ? unavailableFuse('missing_points', createdAt, BUDGET_WINDOW_MS) : await this.#calibrated(workspace, points, createdAt));
  }

  // The pointed claim's fuse: its cohort's thresholds, or calibration_failed when the calibration
  // fails or has no row for the points.
  async #calibrated(workspace: string, points: TaskPoints, createdAt: string): Promise<FrozenBudgetFuse> {
    try {
      const scan = await scanBudgetRecords(this.#jobs, this.#records, workspace, this.#maxJobs);
      const report = await readBudgetCalibration(this.#jobs, scan, workspace, new Date(createdAt));
      return freezeBudgetFuse(report, points) ?? unavailableFuse('calibration_failed', createdAt, BUDGET_WINDOW_MS);
    } catch (error) { // the claim goes on under the absolute caps; the reason stays in the runner's log
      console.error(`${workspace}: the budget calibration failed: ${error instanceof Error ? error.message : String(error)}`);
      return unavailableFuse('calibration_failed', createdAt, BUDGET_WINDOW_MS);
    }
  }
}

// A Restart's final claim, prepared and validated once its runner drained and before its old worktree
// or branch is retired (src/execution/start.ts): by engine, the claim's snapshot bytes (the fuse frozen)
// or why they could not be prepared. The engine selected now must prepare (its failure refuses the
// Restart, nothing retired). A workflow selection prepares the classic claim too, best effort, so a
// rollback recorded while the old run is retired routes the claim to classic at once with bytes
// validated before the retirement. A classic selection prepares nothing of the workflow's (no skill
// registry, bundle or calibration read): a switch to the workflow engine in that window, which needs
// the user's recorded approval, refuses the claim (restart_failed) and is restarted again.
export type RestartClaim = Partial<Record<'classic' | 'workflow', { bytes: Buffer } | { error: unknown }>>;

export async function prepareRestartClaim(selected: 'classic' | 'workflow', prepare: (engine: 'classic' | 'workflow') => Promise<Buffer>): Promise<RestartClaim> {
  const chosen = { bytes: await prepare(selected) };
  if (selected === 'classic') {
    return { classic: chosen };
  }
  return { workflow: chosen, classic: await prepare('classic').then((bytes) => ({ bytes }), (error: unknown) => ({ error })) };
}

// The bytes prepared for the final selection's engine; the failure their preparation met otherwise.
export function restartClaimBytes(claim: RestartClaim, engine: 'classic' | 'workflow'): Buffer {
  const prepared = claim[engine];
  if (prepared === undefined) {
    throw new FactoryError('restart_failed', 'The workspace switched to the workflow engine while the old run was retired; restart the job again.');
  }
  if ('error' in prepared) {
    throw prepared.error;
  }
  return prepared.bytes;
}

// The usage of the turn that published the job's iteration, for a turn step whose handler runs no
// sessions this file reads (src/execution/workflow-sessions.ts): its meta.json's cost (null: unknown).
async function turnUsage(jobs: Pick<JobStore, 'readMeta'>, job: Job): Promise<Usage> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  return { claude: meta?.cost_usd ?? null };
}

// The budget stop a wake, a Resume, Send or a command meets: the checkpoint's totals with its active
// attempts' pending sessions (workflow-sessions.ts) against the frozen caps; undefined when it may go on.
export async function budgetStopNow(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, snapshot: Pick<VerifiedSnapshot, 'payload'>, checkpoint: WorkflowCheckpointV1 | undefined): Promise<StopReason | undefined> {
  if (checkpoint === undefined) {
    return undefined;
  }
  const pending = await pendingOf(jobs, job, checkpoint, snapshot.payload.workflow);
  return dispatchBudgetStop(snapshot.payload.workflow, withPending(checkpoint.usage, pending), budgetOf(snapshot));
}

// What an ending step's attempt measured, for its settlement (src/execution/workflow-dispatch-steps.ts).
// An attempt of sessions (the Implementer's turns, by kind, so an MR text turn in the same session is
// the MR text step's alone; the MR text's turns; the last review's and an own step's sessions) settles each session not
// settled yet here, once (workflow-sessions.ts's settleSessions, under the checkpoint's ownership), and
// completes with nothing more (zero), or unknown when it ran none (a resumed session's first turn in a
// new runner reports no cost, src/session.ts: unknown too). A turn step of another handler: its
// iteration's meta.json cost. Any other step: its bound result's metrics (Claude's cost, Codex's input
// plus output tokens), for the providers the attempt expects; a provider no reading gives stays unknown.
export async function stepUsage(jobs: Pick<JobStore, 'readMeta' | 'dir' | 'iterationDir'>, job: Job, store: Pick<WorkflowCheckpointStore, 'load' | 'amend'>, workflow: EffectiveWorkflow, attempt: string, boundary: string): Promise<Usage> {
  const record = (await store.load())?.attempts[attempt];
  if (record === undefined) {
    return {};
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const handler = stepHandler(workflow, record.stepId);
  if ((boundary === 'turn' || handler === 'mr_text' || handler === 'last_review' || handler === 'skill') && hasSessions(handler)) {
    const sessions = (await attemptSessions(jobs, job, handler, record, true))!; // the step ending: its sessions ended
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

// The caps an evaluation context carries, from the verified snapshot (src/workflow-checkpoint-budget.ts).
export { budgetIn, budgetOf } from '../workflow-checkpoint-budget.js';

// A cost_cap stop: an enriched one (src/workflow-evaluator.ts's StopReason) or a legacy one.
export type CostStop = { code: 'cost_cap'; usage: UsageKey; effective_cap?: number; measured_total?: number };

// The cap_reached request of a cost_cap stop (the file's header); undefined for a legacy stop whose
// absolute cap is gone.
export function costCapCause(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, reason: CostStop): { category: 'cap_reached'; allowed: string[]; cause: DecisionCause } | undefined {
  const limit = reason.effective_cap ?? (reason.usage === 'claude_usd' ? workflow.limits.cost_usd : workflow.limits.codex_tokens);
  const used = reason.measured_total ?? checkpoint.usage[reason.usage].total;
  return limit === null || limit === undefined ? undefined : { category: 'cap_reached', allowed: ['stop'], cause: { kind: 'cap', code: 'cost_cap', limit, used, waived_ids: [] } };
}

// A new attempt begun at the checkpoint's position, the step at (begin: the store's change), or, when
// the final admission refuses it, the budget stop to apply there under budget:after:<the decision's ID>.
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

// A final admission's refusal (BudgetRefusal) turned into the job's budget stop: staged and applied
// in the checkpoint under budget:<key> (its source the checkpoint's position, at its step; once), then
// published as a decision's stop is: the Stop-only cap_reached request (decisionRequestFor), else the
// workflow's own stop pair (workflowStop), the job moved to needs_human from the state it runs in, its
// decision row with note (a refused round's capture and results). The job read again first: another
// run, or one no longer running, is left as it is. The active attempts' pending sessions are settled
// first (settleActive), so the totals hold what the stop names. A job held at a decision (from:
// needs_human) keeps its state: the stop's error written in place (no state event), its earlier request
// left open. Only under the operation lock, in the job's runner.
export async function publishBudgetStop(ports: WorkflowPorts, given: Job, refusal: BudgetRefusal, note?: DecisionNote, from?: { state: Job['state']; action?: JobAction }): Promise<Job> {
  const job = await ports.store.jobs.read(given.workspace, given.ticket);
  // from: a state outside the running ones the caller moves the job from (a parked job's reset: waiting_limit, limit_reset).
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
    // Staged already (a cut before its application): applied as it was staged.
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

// A review round one of whose reviewers the budget refused at its launch (src/execution/reviews.ts's
// #round): the reviewer that was admitted and ran is recorded as a round records it (its unified result
// and the round's capture, recordRefusedRound) and its child completed with its verdict and measured
// usage (settleRanReviewers), then the budget stop published, its decision row citing the capture, the
// reviewer's result and the iteration's records, as #applyRound's does. Only under the operation lock.
export async function publishRefusedRound(
  ports: WorkflowPorts, deps: RoundDeps, job: Job, place: GatePlace, ends: { claude?: SessionEnd & { refused?: BudgetRefusal }; gate?: SessionEnd & { refused?: BudgetRefusal } }, budget: GateBudget, refusal: BudgetRefusal,
): Promise<Job> {
  const ran = Object.fromEntries((['claude', 'gate'] as const).flatMap((side) => (ends[side] !== undefined && ends[side].refused === undefined ? [[side, ends[side]]] : [])));
  if (Object.keys(ran).length === 0) {
    return publishBudgetStop(ports, job, refusal);
  }
  const round = await prepareRound(deps, job, place, ran, budget);
  // The stop's decision row cites the capture and the reviewer's result, and the iteration's records, as #applyRound's does.
  const note: DecisionNote = {
    results: await recordRefusedRound(deps, job, round, refusal.code),
    iterationResults: [round.stored && 'review.json', round.storedGate && 'gate.json'].filter((name): name is string => typeof name === 'string'),
  };
  const { hookFailed } = await settleRanReviewers(ports, job, { claude_review: ran.claude, codex_gate: ran.gate });
  // An after hook of the admitted reviewer failed for good: its receipt is the run's stop, not the budget's.
  return hookFailed ? publishHookStop(ports, job) : publishBudgetStop(ports, job, refusal, note);
}

// A user's command handled by its classic handler (a command the workflow does not route), refused
// while the job's frozen budget stops dispatch: the cost stop stays Stop-only, with or without a
// decision binding, and its message refuses the command (invalid_state), nothing changed. A run
// pinned to classic, and one without a checkpoint yet, are left to the classic command. The totals
// count the active attempts' pending sessions (budgetStopNow): a stop published from them, or a turn
// that stopped before its settlement, is not passed by a total that misses them.
export async function refuseOverBudget(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, snapshot: Pick<VerifiedSnapshot, 'payload'>, checkpoint: WorkflowCheckpointV1 | undefined): Promise<void> {
  if (checkpoint === undefined || checkpoint.superseded !== undefined) {
    return;
  }
  const stop = await budgetStopNow(jobs, job, snapshot, checkpoint);
  const published = stop === undefined ? undefined : workflowStop(stop, checkpoint.position.stepId);
  if (published !== undefined) {
    throw new FactoryError('invalid_state', published.kind === 'stop' ? published.error.message : 'The workflow budget is reached.');
  }
}

// A stop that goes to needs_human before the workflow gate (a failed Implementer turn, src/execution/
// turns.ts; an invalid or refused final MR draft, src/execution/mr-steps.ts): the active attempts'
// finished sessions settled first (settleActive), so an Abort or a classic pin after it cannot drop a
// measured session. A first warning their charge crosses is committed and published by the store
// (its receipt, Stream event and notification); past the cap the budget stop is published instead
// (publishBudgetStop) and true returned: the caller writes no stop of its own. A run pinned to classic,
// and one without a checkpoint, settle nothing here. Only under the operation lock, in the runner.
export async function settledBeforeStop(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if (job.engine !== 'workflow' || job.workflow_superseded !== undefined) {
    return false;
  }
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot().catch(() => undefined); // data the recovery has to judge: its validation stops the job
  const checkpoint = snapshot === undefined ? undefined : await store.load().catch(() => undefined);
  if (snapshot === undefined || checkpoint === undefined || checkpoint.superseded !== undefined) {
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

// A Claude session that ran before its step's attempt began: the simplification pass runs at the Clean
// step and its attempt is begun once it returns (settleSimplifyOffer); a pass parked on a usage limit
// (src/execution/reviews.ts's #simplifyEnded) never gets one. Before the park it is charged once to the
// totals, its record's id (id: the pass's published result) kept on the cursor's attempt
// (settled_sessions), so Resume and the reset see it; no verified record of it (none written, or one
// that does not read): an unmeasured possible launch, Claude's total incomplete. Only in the runner.
export async function settleDetached(ports: WorkflowPorts, job: Job, handler: string, id: string | undefined, startedAt: string): Promise<void> {
  if (job.engine !== 'workflow' || job.workflow_superseded !== undefined) {
    return;
  }
  const store = await checkpointStore(ports, job);
  const checkpoint = await store.load().catch(() => undefined); // data the recovery has to judge: its validation stops the job
  const cursor = checkpoint?.position.attempt ?? null;
  if (checkpoint === undefined || checkpoint.superseded !== undefined || cursor === null || checkpoint.attempts[cursor] === undefined) {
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
    settleSessions(next, { ...record, usageKeys: keys }, [session]); // charged as a Claude session, whatever the cursor's step expects
    record.settled_sessions = session.id === undefined ? record.settled_sessions : [...(record.settled_sessions ?? []), session.id];
    return true;
  });
}

// A decision's answer whose continuation dispatches work (every handler but Stop: a settlement, a
// rerun, a classic route such as Simplify, a message), refused before it is consumed or replayed
// (by the user, or by the pickup's resumption) while the frozen budget, with the active attempts'
// pending charges (budgetStopNow), stops dispatch: nothing of the answer recorded, and the budget stop
// published at the job's decision stop (publishBudgetStop, held): the Stop-only cap_reached request
// when bound (Stop answers it), else the workflow's stop (Abort ends the job). The refusal names which.
export async function refuseWorkPastBudget(ports: WorkflowPorts, job: Job, snapshot: Pick<VerifiedSnapshot, 'payload'>, checkpoint: WorkflowCheckpointV1 | undefined, handler: string | undefined): Promise<void> {
  if (handler === undefined || handler === 'stop' || checkpoint === undefined || checkpoint.superseded !== undefined) {
    return;
  }
  const stop = await budgetStopNow(ports.store.jobs, job, snapshot, checkpoint);
  if (stop === undefined) {
    return;
  }
  const published = await publishBudgetStop(ports, job, new BudgetRefusal(stop), undefined, { state: 'needs_human' });
  throw pastBudget(stop, checkpoint.position.stepId, published);
}

// The refusal of an answer at a published budget stop: the stop's words, then what holds the job (its
// Stop-only request, or Abort for the native stop).
function pastBudget(stop: StopReason, at: string, published: Job): FactoryError {
  const bound = published.error?.code === DECISION_REQUESTED;
  const reached = workflowStop(stop, at);
  return new FactoryError('invalid_state', `${reached.kind === 'stop' ? reached.error.message : 'The workflow budget is reached.'} ${bound ? `Its Stop-only request is published: ${published.error!.message}` : 'Abort ends the job.'}`);
}

// An answer at a decision stop whose budget stop is staged or applied already (src/execution/
// workflow-last-review-triage.ts's budgetStopOver: id and its saved decision): that stop's missing
// publication finished from what it saved (finishHeldBudgetStop), then the answer refused as
// refuseWorkPastBudget refuses it, with nothing of it recorded and no other budget stop staged. Only
// under the operation lock, in the runner.
export async function refuseAtHeldStop(ports: WorkflowPorts, job: Job, id: string, decision: { source: WorkflowDecision['source']; reason: StopReason }): Promise<never> {
  await finishHeldBudgetStop(ports, await ports.store.job(job.workspace, job.ticket), id, decision);
  throw pastBudget(decision.reason, decision.source.stepId, await ports.store.job(job.workspace, job.ticket));
}

// A review round that parks on a usage limit (src/execution/reviews.ts's #applyRound), its admitted
// reviewers settled first (settleRanReviewers, parking): what each measured charged, so Resume and the
// queue's reset check the frozen budget against it and the rerun passes a fresh admission. Data the
// recovery has to judge settles nothing here (its validation stops the job). True when an after hook of
// a settled reviewer failed for good: its hook stop is published (publishHookStop) and the round must
// not park. round: what the round read, for the Fix a finished reviewer's verdict asks for.
export async function settleParkedRound(ports: WorkflowPorts, job: Job, ends: { claude?: SessionEnd; gate?: SessionEnd }, seams: HookSeams = {}, round?: RoundInput): Promise<boolean> {
  if (job.engine !== 'workflow') {
    return false;
  }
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

// A begin a final admission may refuse: its checkpoint, or, refused, the budget stop published
// (publishBudgetStop) and undefined.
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

// A consumed decision's destination begun at the job's decision stop (src/execution/
// workflow-last-review-triage.ts's selection: its Fix, its decision applied under key): begin's
// checkpoint when the final admission takes it. Refused (the frozen fuse's cap or the absolute one),
// the budget's stop is published at the hold (publishBudgetStop from needs_human: the Stop-only
// cap_reached request when bound, else the native stop) under budget:after:<key>, tied to that
// decision, and undefined returned. Resumable: once a stop is staged or applied under that ID (a
// publication a cut left unfinished), the destination is never admitted again and the stop is
// published with the reason it saved, so its request is the same one whatever the usage since, and
// only a missing application, request, event or hold is added. checkpoint: as the decision's
// application left it. Only under the operation lock.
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
  // Applied, but another decision after it: the job moved on from that stop, nothing to publish again.
  await (reason === undefined ? undefined : publishBudgetStop(ports, job, new BudgetRefusal(reason, id), undefined, { state: 'needs_human' }));
  return undefined;
}

// A budget stop applied at a held job (decision: its ID's, budget:<key>, and its saved needs_human
// decision) and its publication: whether it is complete, the job showing the stop as publishBudgetStop
// leaves it: the native stop's code, or decision_requested with the Stop-only request staged at the
// stop's source (its step, attempt and iterations) and that request's event logged. A job that shows
// neither (a cut before the request, its event or the hold) is not.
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

// An answer-time budget stop (refuseWorkPastBudget's, at a decision stop) whose publication a cut left
// unfinished (heldStopPublished), finished by the job's runner from what it saved: under its ID (id:
// budget:<key>) with its saved reason, whatever the usage since, only its missing request, event or
// hold added (publishBudgetStop, held). A complete one is left as it is. Only under the operation lock.
export async function finishHeldBudgetStop(ports: WorkflowPorts, job: Job, id: string, decision: { source: WorkflowDecision['source']; reason: StopReason }): Promise<void> {
  const checkpoint = await (await checkpointStore(ports, job)).load();
  if (checkpoint === undefined || job.state !== 'needs_human' || (await heldStopPublished(ports, job, checkpoint, decision))) {
    return;
  }
  await publishBudgetStop(ports, job, new BudgetRefusal(decision.reason, id.slice('budget:'.length)), undefined, { state: 'needs_human' });
}

type Appender = Pick<JobStore, 'appendEvent' | 'dir'>;
type Run = Pick<Job, 'workspace' | 'ticket' | 'created_at'>;

// Whether the job's log holds the event of this ID; an unreadable log is taken as holding none.
async function logged(jobs: Pick<JobStore, 'dir'>, job: Run, eventId: string): Promise<boolean> {
  const log = await readFile(join(jobs.dir(job.workspace, job.ticket), 'events.jsonl'), 'utf8').catch(() => '');
  return log.split('\n').some((line) => line.includes(`"event_id":"${eventId}"`));
}

// The claim's calibration-off note, appended once (the file's header).
export async function publishCalibrationNote(jobs: Appender, job: Run, fuse: FrozenBudgetFuse | undefined): Promise<void> {
  const eventId = budgetEventId(job.workspace, job.ticket, job.created_at, 'budget_calibration_off');
  if (!calibrationOff(fuse) || (await logged(jobs, job, eventId))) {
    return;
  }
  await jobs.appendEvent(job.workspace, job.ticket, { ts: job.created_at, iteration: 0, type: 'budget_calibration_off', event_id: eventId, reason: 'calibration_failed' });
}

// The notification of a warning (the file's header).
export function budgetNotification(workspace: string, ticket: string, warning: Pick<BudgetWarning, 'provider' | 'amount' | 'unit' | 'warning'>): { title: string; body: string; priority: 'default'; tags: string } {
  return { title: 'Budget warning', body: `${workspace}/${ticket}\n${budgetWarningText(warning)}`, priority: 'default', tags: 'warning' };
}

// What the warning's notification uses; tests give their own.
export interface BudgetNotifier {
  config?: NotifyConfig;
  modeOf?: typeof workspaceNotifyMode;
  send?: typeof sendNotification;
  // The notification not awaited: sent after the caller's section (the checkpoint's change) returns.
  detach?: boolean;
}

// The run's warning, appended once, and its notification when it is first appended (the file's header).
export async function publishBudgetWarning(jobs: Appender, job: Run, warning: BudgetWarning | undefined, notifier: BudgetNotifier = {}): Promise<void> {
  if (warning === undefined || (await logged(jobs, job, warning.event_id))) {
    return;
  }
  const { event_id: eventId, ts, iteration, provider, amount, unit, warning: threshold } = warning;
  await jobs.appendEvent(job.workspace, job.ticket, { ts, iteration, type: 'budget_warning', event_id: eventId, provider, amount, unit, warning: threshold });
  const sending = notifyWarning(job, warning, notifier);
  await (notifier.detach === true ? undefined : sending);
}

// The warning's notification, best effort: never rejects.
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
  } catch (error) { // best effort: the warning stays in the Stream
    console.error(error);
  }
}

// Both notes of a run replayed from its snapshot and checkpoint (the file's header): what the log lacks
// appended, under the checkpoint's ownership.
export async function publishBudgetNotes(jobs: Appender, job: Run, snapshot: Pick<VerifiedSnapshot, 'payload'> | undefined, checkpoint: Pick<WorkflowCheckpointV1, 'budget_warning'> | undefined, notifier?: BudgetNotifier): Promise<void> {
  await publishCalibrationNote(jobs, job, snapshot?.payload.budget_fuse);
  await publishBudgetWarning(jobs, job, checkpoint?.budget_warning, notifier);
}

// A job's missing budget notes replayed at its runner's pickup in any state (a job held at a decision
// stop too, where the arbiter's settlements land), from its verified snapshot and checkpoint; data
// that cannot be read replays nothing (the recovery's validation has it).
export async function replayBudgetNotes(ports: WorkflowPorts, job: Job): Promise<void> {
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot().catch(() => undefined);
  const checkpoint = snapshot === undefined ? undefined : await store.load().catch(() => undefined);
  await publishBudgetNotes(ports.store.jobs, job, snapshot, checkpoint);
}

// The claim's note from the snapshot it published (StartPart's #claim, after the first job.json).
export async function publishClaimNote(jobs: Appender, job: Run, bytes: Buffer): Promise<void> {
  await publishCalibrationNote(jobs, job, parseSnapshot(bytes).payload.budget_fuse);
}
