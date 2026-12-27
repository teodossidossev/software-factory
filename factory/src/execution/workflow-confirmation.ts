// User confirmation and replay of decision batches. See ADR 0006, Decision modes, batches and
// the arbiter. Urgent requests go one at a time in ID order, ahead of the one ordinary batch.
// Yes saves every resolution with its receipt before any member is consumed. No only saves a
// receipt. Preflight projects the cursor, counters and ledger in request order without writes.
import { FactoryError } from '../errors.js';
import { type Job, now, oldRun, TERMINAL_STATES } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import type { RunnerRequest } from '../runner.js';
import { ARBITER_HANDLERS, ARBITER_RULES_VERSION, arbiterAuthority, checkCandidate, currentProposal } from '../workflow-arbiter.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { batchOpen, batchReceipt, memberCurrent, type WorkflowDecisionBatchReceipt } from '../workflow-confirmation.js';
import { checkPayload, type DecisionPayload, decisionBinding, type Offer, offersFor, type SettleItem } from '../workflow-decision-policy.js';
import {
  type BatchAnswer, batchId, batchStale, confirmedResolution, type DecisionBatchMember, type DecisionRequestEntry, followUpHolds, isUnsettled, pendingRequests, requestId, URGENT_CATEGORIES,
  type WorkflowDecisionBatchV1, type WorkflowDecisionRequestV1, type WorkflowDecisionResolution,
} from '../workflow-decision-records.js';
import { canonical, canonicalSha256 } from '../workflow-snapshot.js';
import { type JobScope, type JobStorePort, type LockPort, lockedJob, type RunnerPort } from './ports.js';
import { gatherFacts } from './workflow-arbiter.js';
import { type Admit, admitReplayed, decisionAt, preflight, type Recovered, separateDecision } from './workflow-batch-admission.js';
import { settleMember } from './workflow-decision-continue.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import {
  appendRequestEvent, classicRefuses, consumeAnswer, consumeTriage, DECISION_REQUESTED, type DecisionContinuations, decisionMessage, recheck, type Resolved, resolveDecision, withDecisionLock,
} from './workflow-decisions.js';
import { checkpointStore, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { atGuardedStop } from './workflow-guarded-decisions.js';
import { atHookStop } from './workflow-hook-holds.js';
import { atHeldStep, skillHeld } from './agent-holds.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { budgetStopNow } from './workflow-budget.js';
import { BUDGET_STOPS } from './continuation-effects.js';
import { replayTriage, settleTriageAnswer, TRIAGE_HANDLERS, type TriageSettlement } from './workflow-last-review-triage.js';

export { type Admit, preflight, separateDecision };

// Individual answers require the CLI's authority. Either the CLI or dashboard can answer a batch.
// sf serve vouches for the user when it stamps the runner request.
export const DECISION_AUTHORITY_KINDS = ['local_cli', 'dashboard_batch'] as const;
export type DecisionAuthority = { readonly kind: (typeof DECISION_AUTHORITY_KINDS)[number] };
const AUTHORITIES = new WeakSet<object>();

export function issueDecisionAuthority(kind: DecisionAuthority['kind'] = 'local_cli'): DecisionAuthority {
  const authority: DecisionAuthority = Object.freeze({ kind });
  AUTHORITIES.add(authority);
  return authority;
}

// The caller needs an issued authority. An object with the same kind grants no access.
export function checkDecisionAuthority(authority: unknown, allowed: readonly DecisionAuthority['kind'][] = ['local_cli']): void {
  if (typeof authority !== 'object' || authority === null || !AUTHORITIES.has(authority) || !allowed.includes((authority as DecisionAuthority).kind)) {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request, with sf decision resolve or sf decide.');
  }
}

const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);

// Check native offers against the request's saved stop before recording an answer.
export function checkAnswer(checkpoint: WorkflowCheckpointV1 | undefined, answer: { request: string; action: string; payload: unknown }): { entry: DecisionRequestEntry; offer: Offer; payload: DecisionPayload } {
  const requests = checkpoint?.decision_requests ?? {};
  const entry = Object.hasOwn(requests, answer.request) ? requests[answer.request]! : undefined;
  if (entry === undefined) {
    throw new FactoryError('decision_request_unknown', 'No such decision request.');
  }
  const offer = entry.request.offers.find((candidate) => candidate.action === answer.action);
  if (offer === undefined || classicRefuses(entry.request, offer.handler)) {
    throw new FactoryError('decision_action_unknown', 'The request does not offer this action.');
  }
  const checked = checkPayload(offer.payload, answer.payload);
  if (!checked.ok) {
    throw new FactoryError('decision_payload_invalid', checked.reason);
  }
  return { entry, offer, payload: checked.payload };
}

// Pass the projected ledger in preflight so a later member cannot settle the same finding twice.
export async function checkContinuation(ports: WorkflowPorts, job: Job, handler: string, payload: unknown, ledger?: readonly LedgerEntry[]): Promise<void> {
  if (handler === 'settle_findings' && Array.isArray(payload)) {
    const entries = ledger ?? (await ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []));
    const stale = (payload as SettleItem[]).find((item) => !entries.some((entry) => entry.id === item.id && isUnsettled(entry)));
    if (stale !== undefined) {
      throw refused(`${stale.id} is no longer unsettled.`);
    }
  }
}

const urgent = (entry: DecisionRequestEntry): boolean => URGENT_CATEGORIES.includes(entry.request.category);
const byId = (a: DecisionRequestEntry, b: DecisionRequestEntry): number => (a.request.id < b.request.id ? -1 : a.request.id > b.request.id ? 1 : 0);

export async function eligibleMember(ports: WorkflowPorts, job: Job, recovery: Recovered, entry: DecisionRequestEntry): Promise<DecisionBatchMember | undefined> {
  const { checkpoint, snapshot } = recovery;
  const { request } = entry;
  const workflow = snapshot.payload.workflow;
  const last = checkpoint.arbitrations?.[request.id]?.attempts.at(-1);
  const proposal = currentProposal(entry, checkpoint.arbitrations?.[request.id]);
  const offer = request.offers.find((candidate) => candidate.action === proposal?.action);
  const bound = decisionBinding(workflow, request.category);
  if (proposal === undefined || last === undefined || offer === undefined || last.version !== ARBITER_RULES_VERSION || proposal.reason.trim() === '' || arbiterAuthority(workflow, request, job.workspace) !== 'propose'
    || bound?.binding.actions[offer.action] !== offer.handler || !(bound.binding.arbitration?.actions ?? []).includes(offer.action) || !(ARBITER_HANDLERS[request.category] ?? []).includes(offer.handler)
    || separateDecision(request, offer.handler, proposal.payload)) {
    return undefined;
  }
  // Keep the proposal's original payload order for display even though validation can reorder it.
  const gathered = checkPayload(offer.payload, proposal.payload).ok ? await gatherFacts(ports, job, checkpoint, snapshot.payload, entry) : undefined;
  if (gathered === undefined || 'hold' in gathered || gathered.seat.vendor !== last.receipt.vendor || !checkCandidate(workflow, gathered.facts, last.candidate!).ok) {
    return undefined;
  }
  return { request_id: request.id, head: entry.head, action: offer.action, payload: proposal.payload, reason: proposal.reason, evidence: request.evidence.map((item) => ({ ...item })), attempt: last.n, vendor: last.receipt.vendor };
}

function batchOf(job: Job, checkpoint: WorkflowCheckpointV1, kind: WorkflowDecisionBatchV1['kind'], manual: boolean, members: DecisionBatchMember[]): WorkflowDecisionBatchV1 {
  const fields = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: checkpoint.snapshot_digest, kind, manual, members };
  return { schema_version: 1, id: batchId(fields), ...fields, frozen_at: now(), receipt: null };
}

async function atDecisionStop(ports: WorkflowPorts, given: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<{ job: Job; recovery: Recovered } | undefined> {
  const job = await ports.store.jobs.read(given.workspace, given.ticket);
  if (job === undefined || job.created_at !== given.created_at || oldRun(job) || job.state !== 'needs_human' || job.error?.code !== DECISION_REQUESTED) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  return recovery?.checkpoint === undefined ? undefined : { job, recovery: recovery as Recovered };
}

// Even an incompatible set uses the run's one ordinary batch. Later ordinary offers stay manual.
// An urgent request blocks other batches even without an eligible proposal of its own.
async function dueBatch(ports: WorkflowPorts, job: Job, recovery: Recovered): Promise<{ kind: WorkflowDecisionBatchV1['kind']; members: DecisionBatchMember[] } | undefined> {
  const { checkpoint } = recovery;
  const pending = pendingRequests(checkpoint.decision_requests).sort(byId);
  if (pending.some((entry) => checkpoint.arbitrations?.[entry.request.id]?.attempts.at(-1)?.outcome === 'running')) {
    return undefined;
  }
  const batches = Object.values(checkpoint.decision_batches ?? {});
  const first = pending.find(urgent);
  if (first !== undefined) {
    const member = batches.some((each) => each.kind === 'urgent' && each.members[0]!.request_id === first.request.id) ? undefined : await eligibleMember(ports, job, recovery, first);
    return member === undefined ? undefined : { kind: 'urgent', members: [member] };
  }
  if (batches.some((each) => each.kind === 'ordinary')) {
    return undefined;
  }
  const members: DecisionBatchMember[] = [];
  for (const entry of pending) {
    const member = await eligibleMember(ports, job, recovery, entry);
    members.push(...(member === undefined ? [] : [member]));
  }
  return members.length === 0 ? undefined : { kind: 'ordinary', members };
}

// Hold the operation lock after arbitration and sibling work settle.
// A sibling could otherwise stage another request after the only ordinary batch is frozen.
export async function freezeDecisionBatches(ports: WorkflowPorts, given: Job, admit?: Admit): Promise<void> {
  const found = await atDecisionStop(ports, given);
  const due = found === undefined ? undefined : await dueBatch(ports, found.job, found.recovery);
  if (found === undefined || due === undefined) {
    return;
  }
  const { job, recovery } = found;
  await recovery.store.stageDecisionBatch(batchOf(job, recovery.checkpoint, due.kind, (await preflight(ports, job, recovery, due.members, admit)) !== undefined, due.members));
}

function carryLeft(batch: WorkflowDecisionBatchV1, checkpoint: WorkflowCheckpointV1): boolean {
  return batch.receipt?.answer === 'yes' && batch.members.some((member) => {
    const entry = checkpoint.decision_requests?.[member.request_id];
    const resolution = confirmedResolution(batch, member, checkpoint.decision_requests);
    return resolution !== undefined && entry?.head === resolution.id && !entry.continued;
  });
}

export async function confirmationOutstanding(ports: WorkflowPorts, given: Job): Promise<boolean> {
  const found = await atDecisionStop(ports, given);
  if (found === undefined) {
    return false;
  }
  const { checkpoint } = found.recovery;
  return Object.values(checkpoint.decision_batches ?? {}).some((batch) => carryLeft(batch, checkpoint)) || (await dueBatch(ports, found.job, found.recovery)) !== undefined;
}

export type BatchRequest = Extract<RunnerRequest, { kind: 'confirm_decision_batch' }>;

export interface Confirmed {
  receipt: WorkflowDecisionBatchReceipt;
  carried?: { requestId: string; resolved: Resolved };
}

// Hold the operation lock. Recheck the frozen members before recording either answer.
export async function confirmBatch(ports: WorkflowPorts, continuations: DecisionContinuations, given: Job, request: BatchRequest, admit?: Admit): Promise<Confirmed> {
  if (request.actor !== 'user') {
    throw new FactoryError('decision_authority_required', 'Only the user answers a decision batch.');
  }
  const job = await ports.store.job(given.workspace, given.ticket);
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const checkpoint = recovery?.checkpoint;
  const batch = checkpoint?.decision_batches?.[request.batch];
  if (recovery === undefined || checkpoint === undefined || batch === undefined || (batch.receipt !== null && batch.receipt.answer !== request.answer)) {
    throw batchStale();
  }
  if (batch.receipt !== null) {
    // An exact repeat gets the receipt even if pickup has work left or a member became stale.
    return { receipt: batchReceipt(batch)! };
  }
  const found = await atDecisionStop(ports, job);
  if (found === undefined || batch.manual || !batchOpen(batch, checkpoint)) {
    throw batchStale();
  }
  for (const member of batch.members) {
    const entry = checkpoint.decision_requests?.[member.request_id];
    const current = entry === undefined || !memberCurrent(member, checkpoint) ? undefined : await eligibleMember(ports, job, found.recovery, entry);
    if (current === undefined || canonical(current) !== canonical(member)) {
      throw batchStale();
    }
  }
  // Earlier members must move the projected cursor. If the last needs a native handler,
  // check its admission without effects against the request's saved stop.
  // An admission refusal saves nothing. Yes returns that refusal. No reports a stale batch.
  const refusal = await preflight(ports, job, found.recovery, batch.members, admit);
  if (refusal !== undefined) {
    throw request.answer === 'yes' ? refusal : batchStale();
  }
  const answered = await recovery.store.answerDecisionBatch(batch.id, request.answer, now());
  return { receipt: batchReceipt(answered.batch)!, ...(request.answer === 'yes' ? await carryConfirmed(ports, continuations, job, answered.batch) : {}) };
}

// A settlement writes its ledger before its events. Replay fills in missing events.
// Consume the member only after that, so a cut between those writes can be repaired.
async function applyMember(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, entry: DecisionRequestEntry, resolution: WorkflowDecisionResolution): Promise<void> {
  const handler = entry.request.offers.find((offer) => offer.action === resolution.action)!.handler;
  const workflow = (await store.snapshot())!.payload.workflow;
  const key = `decision:${resolution.id}`;
  if (entry.consumed === null) {
    await (handler === 'settle_findings' ? settleMember(ports, job, resolution) : undefined);
    if ((await consumeAnswer(job, store, checkpoint, workflow, entry.request, handler, resolution.id, false)) === undefined) {
      throw refused('The workflow no longer routes this confirmed proposal: it is left to the user.');
    }
  }
  const current = (await store.load())!;
  await (current.decisions.pending?.id === key ? store.applyDecision(key) : undefined);
  await store.markContinuation(key, now());
  await store.markDecisionContinued(entry.request.id);
}

async function carryConfirmed(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, batch: WorkflowDecisionBatchV1): Promise<Pick<Confirmed, 'carried'>> {
  const store = await checkpointStore(ports, job);
  for (const [index, member] of batch.members.entries()) {
    const checkpoint = (await store.load())!;
    const entry = checkpoint.decision_requests?.[member.request_id];
    const resolution = confirmedResolution(batch, member, checkpoint.decision_requests);
    if (entry === undefined || resolution === undefined || entry.continued || entry.head !== resolution.id) {
      continue;
    }
    if (index < batch.members.length - 1) {
      await applyMember(ports, job, store, checkpoint, entry, resolution);
      continue;
    }
    if (entry.consumed !== null) {
      // The last member's journal belongs to resumeDecisions once it is consumed.
      return {};
    }
    const answer = { request: member.request_id, head: member.head, action: member.action, payload: member.payload, reason: resolution.reason, actor: 'user' };
    const current = await ports.store.job(job.workspace, job.ticket);
    return { carried: { requestId: member.request_id, resolved: await resolveDecision(ports, continuations, current, answer) } };
  }
  return {};
}

// Ignore entries already settled by this resolution so replay can check the remaining items
// after a cut between the ledger write and consumption.
export const unapplied =(ledger: readonly LedgerEntry[], resolution: WorkflowDecisionResolution): unknown => (Array.isArray(resolution.payload)
  ? (resolution.payload as SettleItem[]).filter((item) => !ledger.some((each) => each.id === item.id && each.settled?.note === `Settled by workflow decision ${resolution.id}.` && each.settled.at === resolution.at))
  : resolution.payload);

// Hold the operation lock. Finish earlier members even if the crash came after consumption.
// If rechecking an unconsumed member fails, leave it and those after it to the user.
// The Yes receipt stays. True means replay finished an earlier member or ran final consumption.
export async function replayConfirmed(ports: WorkflowPorts, given: Job, checkpoint: WorkflowCheckpointV1, admit?: Admit): Promise<boolean> {
  const found = await atDecisionStop(ports, given);
  if (found === undefined) {
    return false;
  }
  const { job, recovery: { store, snapshot } } = found;
  let replayed = false;
  for (const batch of Object.values(checkpoint.decision_batches ?? {}).filter((each) => each.receipt?.answer === 'yes')) {
    for (const [index, member] of batch.members.entries()) {
      const current = (await store.load())!;
      const entry = current.decision_requests?.[member.request_id];
      const resolution = confirmedResolution(batch, member, current.decision_requests);
      const before = index < batch.members.length - 1;
      if (entry?.continued === true || (!before && entry?.consumed !== null)) {
        continue;
      }
      if (entry === undefined || resolution === undefined || entry.head !== resolution.id) {
        // A replaced answer leaves this member and all later members for the user to resolve.
        break;
      }
      const handler = entry.request.offers.find((offer) => offer.action === resolution.action)!.handler;
      const workflow = snapshot.payload.workflow;
      let triage: TriageSettlement | undefined;
      try {
        if (entry.consumed === null) {
          await recheck(ports, job, snapshot.digest, workflow, entry.request, resolution.action);
          const left = unapplied(await ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []), resolution);
          await checkContinuation(ports, job, handler, left);
          triage = TRIAGE_HANDLERS.includes(handler) ? await settleTriageAnswer(ports, job, workflow, current, entry.request, handler, resolution.payload, 'user', budgetOf(snapshot)) : undefined;
          const refusal = before ? undefined : await admitReplayed(ports, job, current, workflow, entry.request, handler, left, admit, triage);
          if (refusal !== undefined) {
            throw refusal;
          }
        }
      } catch (error) {
        if (error instanceof FactoryError) {
          break;
        }
        throw error;
      }
      // A consumed final triage uses replayTriage. Other final members use resumeDecisions.
      await (before ? applyMember(ports, job, store, current, entry, resolution)
        : triage !== undefined ? consumeTriage(job, store, entry.request, handler, resolution.id, triage)
          : consumeAnswer(job, store, current, workflow, entry.request, handler, resolution.id, true));
      replayed = true;
    }
  }
  return replayed;
}

// Replay members at the decision stop before resumeDecisions takes the final journal.
// A failed replayConfirmed is logged so a later pickup can retry.
export async function replayAtStop(ports: WorkflowPorts, continuations: DecisionContinuations, open: Job, stopped: Pick<Recovered, 'store' | 'checkpoint'>, admit?: Admit): Promise<void> {
  if (oldRun(open)) {
    return;
  }
  const read = async (): Promise<Job> => (await ports.store.jobs.read(open.workspace, open.ticket)) ?? open;
  const confirmed = await ports.locks.locked(async () => {
    const checkpoint = await stopped.store.load().catch(() => undefined);
    return checkpoint !== undefined && (await replayConfirmed(ports, await read(), checkpoint, admit));
  }).catch((error: unknown) => (console.error(error), false));
  await (confirmed ? replayTriage(ports, continuations, await read(), (await stopped.store.load()) ?? stopped.checkpoint) : undefined);
}

// Return the matching receipt even for a finished run. Return undefined for an unanswered batch
// only if the run can accept a new answer. Otherwise throw decision_batch_stale.
export async function recordedReceipt(ports: WorkflowPorts, job: Job, id: string, answer: BatchAnswer): Promise<WorkflowDecisionBatchReceipt | undefined> {
  const checkpoint = await (await checkpointStore(ports, job)).load().catch(() => undefined);
  const batch = checkpoint?.decision_batches?.[id];
  const open = !oldRun(job) && !TERMINAL_STATES.includes(job.state);
  if (batch === undefined || (batch.receipt !== null && batch.receipt.answer !== answer) || (batch.receipt === null && !open)) {
    throw batchStale();
  }
  return batchReceipt(batch) ?? undefined;
}

// A follow-up cannot replace failed hooks, guarded stops, agent holds or pinned skill holds.
// See ADR 0006, Hooks, and Guards and protected paths.
export const protectedStop = (job: Job, checkpoint: WorkflowCheckpointV1): boolean =>
  atHookStop(job) || hookStopOf(checkpoint) !== undefined || atGuardedStop(job) || atHeldStep(job) || skillHeld(job);

// Hold the operation lock. An exact retry can offer the follow-up if the correction was saved
// first. Match the dispute effect and correction because a moved cursor changes the request ID.
// If no follow-up can be offered, restore the retired hold's saved stop if no other request waits.
export async function offerFollowUp(ports: WorkflowPorts, given: Job, entry: DecisionRequestEntry, correction: WorkflowDecisionResolution): Promise<void> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const requests = checkpoint?.decision_requests;
  const current = requests !== undefined && Object.hasOwn(requests, entry.request.id) ? requests[entry.request.id] : undefined;
  if (entry.request.category !== 'reviewer_dispute' || current === undefined || current.consumed === null || current.resolutions.at(-1)?.id !== correction.id || correction.id === current.consumed
    || checkpoint === undefined || job.state !== 'needs_human') {
    return;
  }
  const effect = `decision:${current.consumed}`;
  if (Object.values(requests!).some(({ request: { cause } }) => cause.kind === 'follow_up' && cause.effect === effect && cause.correction === correction.id)) {
    return;
  }
  // Only the latest follow-up can have held the job when this correction retired it.
  // It must have been unconsumed.
  const offeredAt = ({ request: { cause } }: DecisionRequestEntry): number =>
    (cause.kind === 'follow_up' && cause.effect === effect ? current.resolutions.findIndex((each) => each.id === cause.correction) : -1);
  const latest = Object.values(requests!).filter((each) => offeredAt(each) >= 0).sort((a, b) => offeredAt(a) - offeredAt(b)).at(-1);
  const retired = latest?.consumed === null && !followUpHolds(requests, latest.request) ? latest : undefined;
  const back = retired !== undefined && job.error?.code === DECISION_REQUESTED;
  const stop = back ? { code: retired.request.stop_code, message: retired.request.stop_message } : { code: job.error?.code ?? DECISION_REQUESTED, message: job.error?.message };
  const bound = decisionBinding(snapshot.payload.workflow, entry.request.category);
  const routed = decisionAt(snapshot.payload.workflow, checkpoint, positionOf(checkpoint), 'rerun_review', budgetOf(snapshot)) !== undefined;
  const offers = bound === undefined || !routed ? [] : offersFor({ ...bound.binding, mode: 'human' }, ['rerun_review']);
  const held = pendingRequests(requests).length > 0;
  if (correction.actor !== 'user' || held || offers.length !== 1 || bound === undefined || protectedStop(job, checkpoint) || BUDGET_STOPS.includes(stop.code)
    || (await budgetStopNow(ports.store.jobs, job, snapshot, checkpoint)) !== undefined) {
    await (back && !held ? ports.store.jobs.write({ ...job, error: { code: stop.code, message: stop.message ?? decisionMessage(job) } }) : undefined);
    return;
  }
  const fields = {
    workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: snapshot.digest,
    origin: { step_id: checkpoint.position.stepId, attempt: checkpoint.position.attempt, iterations: checkpoint.counters.iterations },
    cause: { kind: 'follow_up' as const, correction: correction.id, effect, inputs_sha256: canonicalSha256({ action: correction.action, payload: correction.payload }) },
  };
  const request: WorkflowDecisionRequestV1 = {
    schema_version: 1, id: requestId(fields), ...fields, category: entry.request.category, binding: bound.name, mode: 'human', offers, evidence: [], requested_at: now(),
    stop_code: stop.code, ...(stop.message === undefined ? {} : { stop_message: stop.message }),
  };
  await withDecisionLock(ports.settings.config.stateDir, job, async () => {
    await store.stageDecisionRequest(request);
    await appendRequestEvent(ports, job, { request, head: null });
  });
  await ports.store.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: decisionMessage(job, request) } });
}

// Check and queue under the lock so approve, abort and reset see the queued request.
// An unreconciled continuation defers the check to the runner, after reconciliation.
// Wait for the reply outside the lock so the runner can take it.
export async function queueRequest(parts: { locks: LockPort; store: JobStorePort; runner: RunnerPort; check(job: Job): void | Promise<void> }, scope: JobScope, request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown> {
  const decision = request.kind === 'resolve_decision' || request.kind === 'confirm_decision_batch';
  // Answers take the operation lock directly so the pending decision cannot block its own answer.
  const lock = <T>(work: (reconciling: boolean) => Promise<T>): Promise<T> => (decision ? parts.locks.locked(() => work(false)) : lockedJob(parts.locks, scope, work, true));
  const id = await lock(async (reconciling) => {
    const job = await parts.store.job(scope.workspace, scope.ticket);
    if (!reconciling) await parts.check(job);
    // The run queue limit applies to new starts. User answers can queue even at that limit.
    return parts.runner.serveRunners().queue(scope.workspace, scope.ticket, request);
  });
  return parts.runner.serveRunners().reply(scope.workspace, scope.ticket, id);
}

// An exact batch repeat gets its receipt before this runner guard.
export function checkDecisionRequest(job: Job, request: Extract<RunnerRequest, { kind: 'resolve_decision' | 'confirm_decision_batch' }>): void {
  if (request.actor !== 'user') {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request.');
  }
  if (TERMINAL_STATES.includes(job.state)) {
    throw request.kind === 'confirm_decision_batch' ? batchStale() : refused(`A decision is resolved on a job that is not finished; the job is ${job.state}.`);
  }
}

export const classicDecision = (request: Extract<RunnerRequest, { kind: 'resolve_decision' | 'confirm_decision_batch' }>): FactoryError =>
  (request.kind === 'confirm_decision_batch' ? batchStale() : refused('There is no job to take this answer. Nothing was changed.'));
