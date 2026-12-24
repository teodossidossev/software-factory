// The user's confirmation of workflow decisions (ADR 0006, decision modes, batches): who may answer,
// an answer's own checks, the decision batches (their preflight, freezing, settlement and replay) and
// the follow-up of an applied reviewer dispute the user corrected. The records:
// src/workflow-decision-records.ts; what is shown: src/workflow-confirmation.ts.
//
// Authority: sf serve issues the local CLI socket handler's (local_cli, src/ipc-handlers.ts) and the
// dashboard's batch answer its own (dashboard_batch, src/dashboard-posts.ts); MCP and the agents hold
// none. An individual resolution takes local_cli alone; a batch either. The runner request carries
// actor user, stamped by sf serve and verified by the runner.
//
// Freezing, in the job's runner once its arbitration settled and its other work (a sibling step that
// may stage another request) ended (src/execution/workflow-arbiter.ts),
// under the operation lock, at the decision stop, with no arbiter attempt of the run in flight: the
// pending urgent requests (cap_reached, infrastructure_error) go first, singly, in request-ID order,
// the lowest one alone offered; while any is unresolved no ordinary batch is frozen. Then the run's one
// ordinary batch: every pending request of the other categories whose arbiter's current proposal
// (currentProposal) is eligible (eligibleMember: the written rules, propose authority, a recorded
// reason, the proposing attempt's vendor the verified independent seat, the offer's action in the
// binding's arbitration.actions and its resolved handler in the arbiter's allowlist (ARBITER_HANDLERS)
// with a payload the offer takes, kept exactly as proposed (an array in any order), the arbiter's
// written candidate rules holding on the facts now (checkCandidate), never a separate decision). A late proposal, after
// it, stays a manual request. The set is preflighted (preflight); an incompatible one is frozen manual,
// which spends the run's ordinary opportunity.
//
// Preflight (src/execution/workflow-batch-admission.ts), in request-ID order: checkAnswer, recheck, checkContinuation on the projected ledger,
// the route (stop, the classic route's native command by its edge, a settlement's or rerun's workflow decision by
// evaluateCommand at the projected cursor, else a rerun's new round of the stock template; none
// (checkAnswerRoute) is incompatible; a triage's settlement by
// settleTriageAnswer), dispatchBudgetStop; the cursor, the counters and the settled ledger IDs
// projected without effects. Incompatible: an unproved admission (any check refused), Stop or a
// triage beside another member, two members' settlements on one ledger ID, a member before the last
// that does not take a workflow decision that moves the cursor (only the last continuation may hold
// the stop's slot), a last one other than Stop while a request outside the set is pending (a workflow
// decision's publication, a triage's, a new round and a native command each leave that request
// unanswerable or are refused while it is pending), a last continuation off the workflow not admitted
// now (admission: the native handler's own checks with no effect, given by the runner as admit: a
// Retry's whole, a guarded stop's guarded Retry included; another command's state checks; the
// going on's on the projected ledger; none given, unproved).
//
// Settlement (confirmBatch, the runner's, under the operation lock): the run, the selector, each
// member's head, proposal and evidence, the urgency (batchOpen: no ordinary batch while an urgent
// request is unresolved, an urgent one only for the lowest) and the compatibility (preflight) revalidated
// for either answer; any change is decision_batch_stale with no byte written, but a Yes whose last
// continuation the native handler refuses, which is that refusal in its own words. Yes records every member's
// user resolution and the receipt in one write (answerDecisionBatch), then carries them out
// (carryConfirmed): each member before the last consumed and its workflow decision applied in place
// (its settlement's ledger written first, then its settle events, each missing one recorded again on a
// replay: settleMember; the pickup of open continuations leaves it to this replay: confirmedMemberKey),
// the last one carried out as an individual answer would be (resolveDecision). No records the receipt
// alone, every member left a manual request. An exact repeat of the recorded answer returns its receipt
// on either engine, whatever became of its members. The pickup replays a Yes a cut left before its
// members were consumed (replayConfirmed, before any hold), each member's own checks first, the last
// one's admission among them.
import { FactoryError } from '../errors.js';
import { type Job, now, TERMINAL_STATES } from '../jobs.js';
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
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { checkpointStore, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { atGuardedStop } from './workflow-guarded-decisions.js';
import { atHookStop } from './workflow-hook-holds.js';
import { atHeldStep, skillHeld } from './agent-holds.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { budgetStopNow } from './workflow-budget.js';
import { BUDGET_STOPS } from './continuation-effects.js';
import { replayTriage, settleTriageAnswer, TRIAGE_HANDLERS, type TriageSettlement } from './workflow-last-review-triage.js';

export { type Admit, preflight, separateDecision };

// Who answers (the header).
export const DECISION_AUTHORITY_KINDS = ['local_cli', 'dashboard_batch'] as const;
export type DecisionAuthority = { readonly kind: (typeof DECISION_AUTHORITY_KINDS)[number] };
const AUTHORITIES = new WeakSet<object>();

// A new authority of a kind, recognized by checkDecisionAuthority alone.
export function issueDecisionAuthority(kind: DecisionAuthority['kind'] = 'local_cli'): DecisionAuthority {
  const authority: DecisionAuthority = Object.freeze({ kind });
  AUTHORITIES.add(authority);
  return authority;
}

// decision_authority_required unless authority is one issueDecisionAuthority issued, of an allowed kind.
export function checkDecisionAuthority(authority: unknown, allowed: readonly DecisionAuthority['kind'][] = ['local_cli']): void {
  if (typeof authority !== 'object' || authority === null || !AUTHORITIES.has(authority) || !allowed.includes((authority as DecisionAuthority).kind)) {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request, with sf decision resolve or sf decide.');
  }
}

const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);

// An answer checked against the checkpoint's requests before anything is written: the request
// (decision_request_unknown, also for a pinned run's archival records), an offered action that is
// not a classic route its native handler refuses (decision_action_unknown) and its payload as kept
// (decision_payload_invalid).
export function checkAnswer(checkpoint: WorkflowCheckpointV1 | undefined, answer: { request: string; action: string; payload: unknown }): { entry: DecisionRequestEntry; offer: Offer; payload: DecisionPayload } {
  const requests = checkpoint === undefined || checkpoint.superseded !== undefined ? {} : checkpoint.decision_requests ?? {};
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

// The continuation's own checks: a settlement's entries still unsettled in the ledger (the job's, or
// a preflight's projection of it).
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

// The batch member a pending request's current proposal makes (the header's eligibility), else undefined.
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
  // The proposal as the arbiter saved it (a valid array in any order, shown exactly), checked again by the written rules on the facts now (checkCandidate).
  const gathered = checkPayload(offer.payload, proposal.payload).ok ? await gatherFacts(ports, job, checkpoint, snapshot.payload, entry) : undefined;
  if (gathered === undefined || 'hold' in gathered || gathered.seat.vendor !== last.receipt.vendor || !checkCandidate(workflow, gathered.facts, last.candidate!).ok) {
    return undefined;
  }
  return { request_id: request.id, head: entry.head, action: offer.action, payload: proposal.payload, reason: proposal.reason, evidence: request.evidence.map((item) => ({ ...item })), attempt: last.n, vendor: last.receipt.vendor };
}

// A new batch of the run.
function batchOf(job: Job, checkpoint: WorkflowCheckpointV1, kind: WorkflowDecisionBatchV1['kind'], manual: boolean, members: DecisionBatchMember[]): WorkflowDecisionBatchV1 {
  const fields = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: checkpoint.snapshot_digest, kind, manual, members };
  return { schema_version: 1, id: batchId(fields), ...fields, frozen_at: now(), receipt: null };
}

// The job as its runner reads it at its decision stop on the workflow engine, with its recovery data;
// undefined anywhere else (another run included).
async function atDecisionStop(ports: WorkflowPorts, given: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<{ job: Job; recovery: Recovered } | undefined> {
  const job = await ports.store.jobs.read(given.workspace, given.ticket);
  if (job === undefined || job.created_at !== given.created_at || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow' || job.state !== 'needs_human' || job.error?.code !== DECISION_REQUESTED) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  return recovery?.checkpoint === undefined || recovery.checkpoint.superseded !== undefined ? undefined : { job, recovery: recovery as Recovered };
}

// The batch a freeze makes now (the header), before its preflight: the lowest pending urgent request's
// eligible member when it has no batch yet; with none pending, the run's one ordinary batch of the
// eligible members when there is none yet; else undefined (an arbiter attempt of the run in flight too).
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

// The run's batches frozen as the header says, once its arbitration settled (admit: preflight's). Only
// under the operation lock, as the job's runner.
export async function freezeDecisionBatches(ports: WorkflowPorts, given: Job, admit?: Admit): Promise<void> {
  const found = await atDecisionStop(ports, given);
  const due = found === undefined ? undefined : await dueBatch(ports, found.job, found.recovery);
  if (found === undefined || due === undefined) {
    return;
  }
  const { job, recovery } = found;
  await recovery.store.stageDecisionBatch(batchOf(job, recovery.checkpoint, due.kind, (await preflight(ports, job, recovery, due.members, admit)) !== undefined, due.members));
}

// A confirmed Yes's member left to carry out: its confirmed resolution still the request's head, not
// carried out (consumed or not).
function carryLeft(batch: WorkflowDecisionBatchV1, checkpoint: WorkflowCheckpointV1): boolean {
  return batch.receipt?.answer === 'yes' && batch.members.some((member) => {
    const entry = checkpoint.decision_requests?.[member.request_id];
    const resolution = confirmedResolution(batch, member, checkpoint.decision_requests);
    return resolution !== undefined && entry?.head === resolution.id && !entry.continued;
  });
}

// sf serve's start (through arbitrationOutstanding): whether a job no runner owns has confirmation
// work for one at its decision stop: a freeze due (dueBatch: the last proposal made before a runner
// ended, its freeze cut off) or a confirmed Yes with a member left to carry out (carryLeft: the
// runner's pickup replays it, replayConfirmed). Recovery data that fails its checks has none.
export async function confirmationOutstanding(ports: WorkflowPorts, given: Job): Promise<boolean> {
  const found = await atDecisionStop(ports, given);
  if (found === undefined) {
    return false;
  }
  const { checkpoint } = found.recovery;
  return Object.values(checkpoint.decision_batches ?? {}).some((batch) => carryLeft(batch, checkpoint)) || (await dueBatch(ports, found.job, found.recovery)) !== undefined;
}

// The confirmation request the runner takes (RunnerRequest's confirm_decision_batch).
export type BatchRequest = Extract<RunnerRequest, { kind: 'confirm_decision_batch' }>;

// What a confirmation leaves: the receipt, and for a Yes the last member's continuation (its classic
// route's native command among them) that the dispatch carries out.
export interface Confirmed {
  receipt: WorkflowDecisionBatchReceipt;
  carried?: { requestId: string; resolved: Resolved };
}

// The user's answer to a batch in the job's runner (the header's settlement; admit: preflight's). Only
// under the operation lock.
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
    // An exact repeat is its receipt on either engine, whatever became of its members (a member a cut left is the pickup's: replayConfirmed).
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
  // Either answer only on members that still hold together (a settlement's entries still unsettled among the checks); a Yes the
  // last continuation's native handler would refuse is refused in its words, before the receipt and any consumption.
  const refusal = await preflight(ports, job, found.recovery, batch.members, admit);
  if (refusal !== undefined) {
    throw request.answer === 'yes' ? refusal : batchStale();
  }
  const answered = await recovery.store.answerDecisionBatch(batch.id, request.answer, now());
  return { receipt: batchReceipt(answered.batch)!, ...(request.answer === 'yes' ? await carryConfirmed(ports, continuations, job, answered.batch) : {}) };
}

// A member before the last, consumed and applied in place: its settlement first (settleMember, in
// src/execution/workflow-decision-continue.ts beside the journaled settlement), its
// workflow decision staged with the consumption and applied, its continuation and request marked
// carried out. invalid_state when the workflow no longer routes it (the member, and those after it,
// stay with the user).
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

// A Yes just recorded carried out (the header's settlement): each member whose head is still its
// confirmed resolution and not carried out; the last, unconsumed, through resolveDecision (its exact
// answer again: consumed and continued).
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
      // Consumed already, in its journal: the pickup's resumeDecisions carries it out, once.
      return {};
    }
    const answer = { request: member.request_id, head: member.head, action: member.action, payload: member.payload, reason: resolution.reason, actor: 'user' };
    const current = await ports.store.job(job.workspace, job.ticket);
    return { carried: { requestId: member.request_id, resolved: await resolveDecision(ports, continuations, current, answer) } };
  }
  return {};
}

// A confirmed settlement's items its ledger does not hold settled by it yet (a cut after settleMember's
// ledger write leaves none: its own checks are not refused by its own write). A sibling's settlement
// applied in place is checked so too (src/execution/workflow-decision-continue.ts).
export const unapplied =(ledger: readonly LedgerEntry[], resolution: WorkflowDecisionResolution): unknown => (Array.isArray(resolution.payload)
  ? (resolution.payload as SettleItem[]).filter((item) => !ledger.some((each) => each.id === item.id && each.settled?.note === `Settled by workflow decision ${resolution.id}.` && each.settled.at === resolution.at))
  : resolution.payload);

// The pickup's replay of a confirmed Yes a cut left before its members were consumed (the header):
// at the decision stop, in order, each unconsumed member's own checks first, as its live carry-out
// runs them (recheck, checkContinuation on its items not applied yet, a triage's settlement; for the
// last, its continuation off the workflow admitted again: admitReplayed, by admit), then each member
// before the last applied in place, the last consumed with its journal (the pickup's resumeDecisions
// carries it out). A member refused stops the replay of its batch there: it and those after it stay
// with the user, unconsumed, nothing of them applied; the receipt stays. True when anything was
// replayed. Only under the operation lock, as the job's runner.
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
        // Answered otherwise since: the user's, and so is every member after it.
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
      // A triage's consumption is carried out by replayTriage (the reconcile's, after this replay); any other last one's by its journal (resumeDecisions).
      await (before ? applyMember(ports, job, store, current, entry, resolution)
        : triage !== undefined ? consumeTriage(job, store, entry.request, handler, resolution.id, triage)
          : consumeAnswer(job, store, current, workflow, entry.request, handler, resolution.id, true));
      replayed = true;
    }
  }
  return replayed;
}

// The reconcile's replay of a confirmed Yes a cut left at the decision stop (no pickup replays a job
// at needs_human; WorkflowRecovery.reconcile): its members consumed under the lock (replayConfirmed),
// then a last triage's carried out (replayTriage, as a cut one's); any other last one's journal is
// resumeDecisions', right after. A failure is logged and leaves it to the next pickup.
export async function replayAtStop(ports: WorkflowPorts, continuations: DecisionContinuations, open: Job, stopped: Pick<Recovered, 'store' | 'checkpoint'>, admit?: Admit): Promise<void> {
  const read = async (): Promise<Job> => (await ports.store.jobs.read(open.workspace, open.ticket)) ?? open;
  const confirmed = await ports.locks.locked(async () => {
    const checkpoint = await stopped.store.load().catch(() => undefined);
    return checkpoint !== undefined && (await replayConfirmed(ports, await read(), checkpoint, admit));
  }).catch((error: unknown) => (console.error(error), false));
  await (confirmed ? replayTriage(ports, continuations, await read(), (await stopped.store.load()) ?? stopped.checkpoint) : undefined);
}

// A batch's recorded receipt for an exact repeat of its answer, read without the runner, in any state
// of the run (pinned to classic or finished since included); decision_batch_stale for another answer,
// or a selector the job's current run does not hold (a Reset, a Restart, a classic Start); undefined
// (the answer goes to the runner) for a batch not answered yet that the run can still take (on the
// workflow engine, not pinned, not finished), else stale. A Yes's receipt whatever became of its
// members (one a cut left, or that its own checks refused since, is the pickup's: replayConfirmed).
export async function recordedReceipt(ports: WorkflowPorts, job: Job, id: string, answer: BatchAnswer): Promise<WorkflowDecisionBatchReceipt | undefined> {
  const checkpoint = await (await checkpointStore(ports, job)).load().catch(() => undefined);
  const batch = checkpoint?.decision_batches?.[id];
  const open = runEngine(ports.settings.engine ?? jobEngine, job) === 'workflow' && checkpoint?.superseded === undefined && !TERMINAL_STATES.includes(job.state);
  if (batch === undefined || (batch.receipt !== null && batch.receipt.answer !== answer) || (batch.receipt === null && !open)) {
    throw batchStale();
  }
  return batchReceipt(batch) ?? undefined;
}

// A stop no follow-up replaces (ADR 0006, Hooks; Guards and protected paths): a failed hook's (the job
// at hook_failed, or the run's durable failed receipt) and a guarded step's typed stop, which take only
// their own Retry, Restart or Abort; and an agent's native hold, which has no decision request: the
// host-refresh hold (workflow_auth_refresh_required) and a workflow agent's native sandbox refusal,
// whose Go on runs the held step again (atHeldStep), and a pinned skill's skill_unavailable (skillHeld).
export const protectedStop = (job: Job, checkpoint: WorkflowCheckpointV1): boolean =>
  atHookStop(job) || hookStopOf(checkpoint) !== undefined || atGuardedStop(job) || atHeldStep(job) || skillHeld(job);

// An applied reviewer dispute's correction offered its follow-up (the header): while the job waits at
// a stop that is not protected (protectedStop: there the correction shows as a manual follow-up) nor
// a native budget stop (BUDGET_STOPS, the job's own or a retired follow-up's saved one), with budget
// room (budgetStopNow: the frozen budget with the active attempts' pending charges), with a declared
// review edge of the frozen workflow that takes the rerun there (decisionAt) and with
// no other request pending (the dispute's earlier follow-up this correction retired aside:
// followUpHolds), a request of the dispute's category, mode human, offering the workflow's rerun
// alone, staged and its hold published at the stop the job waited at before (a retired follow-up's
// saved stop); anywhere else (or without a rerun to offer) nothing, and the correction shows as a
// manual follow-up, a job its retired follow-up held put back at that saved stop. Only the dispute's
// latest correction is offered one (an earlier one's receipt, or the consumed answer's, offers none).
// Called again for the same correction (an exact retry of its resolve): offered when no follow-up of
// it was staged (a runner that ended between the correction and its follow-up); else a receipt, found
// by the dispute's effect and the correction (not by request ID: its origin moves with the cursor),
// answered or not: nothing staged, the job's stop and error as they are. Only under the operation lock.
export async function offerFollowUp(ports: WorkflowPorts, given: Job, entry: DecisionRequestEntry, correction: WorkflowDecisionResolution): Promise<void> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const requests = checkpoint?.decision_requests;
  const current = requests !== undefined && Object.hasOwn(requests, entry.request.id) ? requests[entry.request.id] : undefined;
  if (entry.request.category !== 'reviewer_dispute' || current === undefined || current.consumed === null || current.resolutions.at(-1)?.id !== correction.id || correction.id === current.consumed
    || checkpoint === undefined || checkpoint.superseded !== undefined || job.state !== 'needs_human') {
    return;
  }
  const effect = `decision:${current.consumed}`;
  if (Object.values(requests!).some(({ request: { cause } }) => cause.kind === 'follow_up' && cause.effect === effect && cause.correction === correction.id)) {
    return;
  }
  // The follow-up that held the job right before this correction: the dispute's latest one (offered for
  // its latest correction among them), when unanswered and retired by this correction; an older one,
  // retired or answered before it, never holds it.
  const offeredAt = ({ request: { cause } }: DecisionRequestEntry): number =>
    (cause.kind === 'follow_up' && cause.effect === effect ? current.resolutions.findIndex((each) => each.id === cause.correction) : -1);
  const latest = Object.values(requests!).filter((each) => offeredAt(each) >= 0).sort((a, b) => offeredAt(a) - offeredAt(b)).at(-1);
  const retired = latest?.consumed === null && !followUpHolds(requests, latest.request) ? latest : undefined;
  // The stop the job waits at: a retired follow-up's saved one when that follow-up holds it, else its own.
  const back = retired !== undefined && job.error?.code === DECISION_REQUESTED;
  const stop = back ? { code: retired.request.stop_code, message: retired.request.stop_message } : { code: job.error?.code ?? DECISION_REQUESTED, message: job.error?.message };
  const bound = decisionBinding(snapshot.payload.workflow, entry.request.category);
  // Offered only where a declared review edge of the frozen workflow takes its rerun.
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

// sf serve's side of a runner request (ControlPart.request): under the lock (so approve, abort and
// reset see it queued) the state is checked first, so a request the runner would refuse starts no
// runner, and the request is queued; then the runner's reply, outside the lock, is the result. A
// decision answer takes the operation lock alone (a pending decision refuses every other request
// first, under the job-scoped lock); an unreconciled stock continuation does not refuse: its runner
// reconciles it, then checks (reconciling).
export async function queueRequest(parts: { locks: LockPort; store: JobStorePort; runner: RunnerPort; check(job: Job): void }, scope: JobScope, request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown> {
  const decision = request.kind === 'resolve_decision' || request.kind === 'confirm_decision_batch';
  const lock = <T>(work: (reconciling: boolean) => Promise<T>): Promise<T> => (decision ? parts.locks.locked(() => work(false)) : lockedJob(parts.locks, scope, work, true));
  const id = await lock(async (reconciling) => {
    const job = await parts.store.job(scope.workspace, scope.ticket);
    if (!reconciling) parts.check(job);
    // Ask for changes and every other answer of the user is not a new start: the run queue's limit does not apply.
    return parts.runner.serveRunners().queue(scope.workspace, scope.ticket, request);
  });
  return parts.runner.serveRunners().reply(scope.workspace, scope.ticket, id);
}

// The decision guard of a runner request, the same in sf serve and in the runner: only the trusted
// user, and only a job a runner still serves (a finished job decides nothing; a batch's repeat
// receipt is read before, without the runner).
export function checkDecisionRequest(job: Job, request: Extract<RunnerRequest, { kind: 'resolve_decision' | 'confirm_decision_batch' }>): void {
  if (request.actor !== 'user') {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request.');
  }
  if (TERMINAL_STATES.includes(job.state)) {
    throw request.kind === 'confirm_decision_batch' ? batchStale() : refused(`A decision is resolved on a job that is not finished; the job is ${job.state}.`);
  }
}

// A decision answer on the classic engine: no workflow request (a batch's selector retired).
export const classicDecision = (request: Extract<RunnerRequest, { kind: 'resolve_decision' | 'confirm_decision_batch' }>): FactoryError =>
  (request.kind === 'confirm_decision_batch' ? batchStale() : refused('Decision requests are a workflow job\'s; this job runs on the classic engine.'));
