// A workflow job's decision requests at its stops and their continuations (ADR 0006, decision modes;
// the records: src/workflow-decision-records.ts, the policy: src/workflow-decision-policy.ts).
//
// The request: before a workflow stop publishes needs_human, decisionRequestFor classifies it, and a
// stop whose category the frozen workflow binds is staged: the caps the evaluator counted
// (edge_cap, iteration_cap, cost_cap: the frozen limit with the counter or the usage that reached
// it), offering Stop alone; and the native stops (classifyNative: the review caps, the
// simplification's offer, the escalated and review_disputed disputes, a check that could not run, the
// Implementer's execution_error), each bound to its own proof. The prelaunch gate_budget hold, a classic
// run (a rollback, a pin), an unbound category and an unproved stop (a bound result of the cursor's
// attempt that does not read back, or none that is the cause's own) keep their native stop. A staged request is in the checkpoint and
// its decision_requested event appended, both before the job's state changes (a cut in between
// leaves the request, which the pickup publishes: restoreDecisionHold), and the stop published as
// decision_requested, the stop row that offers only Abort and points to sf decision list. The mode
// (human, propose, arbiter) is frozen with the request; every mode holds for the user.
//
// The proof (evidenceFor): every bound result of the cursor's attempt, its joined children and their
// descendants verified by SHA-256, one of them the cause's own (proofSpec). An Accept waives exactly
// what the classic Accept leaves unapplied (acceptWaivedIds).
//
// The resolution, in the job's runner (resolveDecision): only the trusted user (sf serve sets the
// actor; Execution.resolveDecision takes the local CLI's authority alone). An action the request
// does not offer, or a classic-route one (accept, skip, simplify, retry) whose native handler does
// not admit the saved stop (CLASSIC_ROUTES), is refused before anything is written
// (decision_action_unknown), as is a payload that does not fit (decision_payload_invalid).
// The request must still hold for this run and snapshot (binding, action, evidence) and the
// continuation's own checks pass; the answer is recorded, then consumed under its ID, with its
// continuation kept as decision:<resolution ID> in the same write: stop aborts the job (Core's
// transition, the worktree kept; the stop route); a classic-route action puts the job back at its
// saved stop and hands its native command to the dispatch, pinned (the classic route); settle_findings settles every listed entry in one
// ledger write (with the resolution's ID and time, so a replay finds it applied) and goes on as the
// user's settle would; rerun_review goes on with the ledger kept. A declared settle's or rerun's
// decision is staged with the consumption as decision:<resolution ID>, applied and published once.
// Until its continuation ran the request stays listed and only the consumed action with its payload
// carries it out; any other answer after the consumption is history only, its own ID returned.
// Records of an archived (pinned) run are not listed, answered nor replayed.
//
// A stock command edge's continuation (classic.yaml's command edges) is
// src/execution/workflow-dispatch-adapters.ts's (applyContinuation, settleContinuation,
// openContinuation, pickUpContinuations).
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { acceptFindings } from '../accepted-findings.js';
import { type GateRecord, type Job, now, TERMINAL_STATES } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import { type HeldLock, tryLock, withLock } from '../pid-lock.js';
import { checkNoPendingDecision, withoutDropped } from '../stops.js';
import { readBoundResult } from '../review-result-store.js';
import { recordSettle } from '../user-actions.js';
import { CHECKPOINT_FILE, type ContinuationAction, type ContinuationRecord, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { positionOf } from '../workflow-checkpoint.js';
import { checkPayload, type DecisionCategory, type DecisionPayload, decisionBinding, type Offer, offersFor, type SettleItem } from '../workflow-decision-policy.js';
import {
  type DecisionCause, type DecisionEvidence, type DecisionRequestEntry, evidenceIntact, isUnsettled, REVIEW_CAP_CODES, requestId, settleItems, type WorkflowDecisionRequestV1,
  type WorkflowDecisionResolutionV1,
} from '../workflow-decision-records.js';
import { evaluateCommand, type StopReason, type WorkflowDecision } from '../workflow-evaluator.js';
import { canonicalSha256 } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { readOwnEvidence } from '../decision-settings.js';
import { type ClassicPair, jobEngine, runEngine, stopAction } from './workflow-dispatch.js';
import { latestRound, postReviewBudget, unreconciled } from './workflow-dispatch-adapters.js';
import { checkpointStore, contextOf, pinClassic, RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';

export const DECISION_REQUESTED = 'decision_requested';

// The message of a decision_requested stop.
export const decisionMessage = (job: Pick<Job, 'workspace' | 'ticket'>): string => `Waiting for a decision: sf decision list ${job.workspace} ${job.ticket}`;

// The action handlers that go on as a native command (the classic route: the Accept, Skip, Simplify
// and Retry hand-offs). An answer with one is taken only when the native handler admits the stop the
// request saved (CLASSIC_ROUTES); otherwise it is refused before anything is written.
export const CLASSIC_ROUTE_HANDLERS: readonly string[] = ['accept', 'skip', 'simplify', 'retry'];
// Each classic route's native command and the stops it admits.
export const CLASSIC_ROUTES: Readonly<Record<string, { kind: 'accept' | 'simplify' | 'retry'; stops: readonly string[] }>> = {
  accept: { kind: 'accept', stops: ['gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'tests_failed', 'e2e_failed'] },
  skip: { kind: 'accept', stops: ['simplify_offered'] },
  simplify: { kind: 'simplify', stops: ['simplify_offered'] },
  retry: { kind: 'retry', stops: ['tests_unavailable', 'e2e_unavailable'] },
};
// Whether a request's offer goes the classic route: its handler's native command admits the saved stop.
const classicAdmits = (request: WorkflowDecisionRequestV1, handler: string): boolean => Object.hasOwn(CLASSIC_ROUTES, handler) && CLASSIC_ROUTES[handler]!.stops.includes(request.stop_code);
// The stop reasons the evaluator counts, the only ones staged.
const COUNTED_CAPS: readonly string[] = ['edge_cap', 'iteration_cap', 'cost_cap'];

const unknownAction = (): FactoryError => new FactoryError('decision_action_unknown', 'The request does not offer this action.');
const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);

// The authority Execution.resolveDecision requires: issued to sf serve's local CLI socket handler
// alone (src/ipc-handlers.ts); any other caller (MCP, the dashboard) holds none.
export type DecisionAuthority = { readonly kind: 'local_cli' };
const AUTHORITIES = new WeakSet<object>();

// A new authority for sf decision resolve, recognized by checkDecisionAuthority alone.
export function issueDecisionAuthority(): DecisionAuthority {
  const authority: DecisionAuthority = Object.freeze({ kind: 'local_cli' });
  AUTHORITIES.add(authority);
  return authority;
}

// decision_authority_required unless authority is one issueDecisionAuthority issued.
export function checkDecisionAuthority(authority: unknown): void {
  if (typeof authority !== 'object' || authority === null || !AUTHORITIES.has(authority)) {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request, with sf decision resolve.');
  }
}

// The cap request of an evaluator-counted stop: the frozen limit and the counter or usage that
// reached it, with Stop the only handler it allows; undefined for any other stop (classifyNative's) and for a
// cost cap without a frozen limit.
function classify(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, reason: StopReason): { category: DecisionCategory; allowed: string[]; cause: DecisionCause } | undefined {
  if (reason.code === 'edge_cap' || reason.code === 'iteration_cap') {
    const used = reason.code === 'edge_cap' ? checkpoint.counters.edgeUses[reason.edgeIndex] ?? 0 : checkpoint.counters.iterations;
    return { category: 'cap_reached', allowed: ['stop'], cause: { kind: 'cap', code: reason.code, limit: reason.cap, used, waived_ids: [] } };
  }
  if (reason.code === 'cost_cap') {
    const limit = reason.usage === 'claude_usd' ? workflow.limits.cost_usd : workflow.limits.codex_tokens;
    return limit === null || limit === undefined ? undefined
      : { category: 'cap_reached', allowed: ['stop'], cause: { kind: 'cap', code: 'cost_cap', limit, used: checkpoint.usage[reason.usage].total, waived_ids: [] } };
  }
  return undefined;
}

// The native stops a bound category may stage as a request (classifyNative).
// The Implementer's failed turns (session_failed, turn_failed) are classified by their result
// (execution_error) alone.
const NATIVE_CODES = ['iteration_limit', 'gate_rounds', 'gate_budget', 'review_churn', 'simplify_offered', 'escalated', 'review_disputed', 'tests_unavailable', 'e2e_unavailable', 'execution_error', 'session_failed', 'turn_failed'] as const;

// The request of a native stop, by its classic code, bound to what proves it:
// - the review caps (cap_reached, Stop or Accept): iteration_limit against the frozen
//   stalled_review_rounds and the job's stalled Fix rounds, gate_rounds against stalled_gate_rounds
//   and the job's stalled gate rounds; review_churn is a cap alone (never a dispute), against
//   stalled_review_rounds; gate_budget after a review only: the round that stopped on it (its
//   capture), the snapshot's frozen gate_token_budget its gate tokens reached, and the fresh
//   reviewer result it cites, verified (postReviewBudget; a prelaunch hold cites none: native). Each with the
//   exact findings the classic Accept waives (acceptWaivedIds).
// - the simplification's offer (Skip or Simplify): the published result its saved suggestions bind
//   (SimplifyRecord.result_attempt), their count and SHA-256.
// - escalated and review_disputed (reviewer_dispute: Settle or Rerun): the ledger's escalated, or
//   contested, entries, exactly; none left proves nothing (native).
// - a configured check that could not run (infrastructure_error: Retry or Stop) and the Implementer's
//   execution_error (Stop alone, filtered before any offer is made).
// Undefined for anything else, and where the record it needs is missing (the native stop then).
type Classified = { category: DecisionCategory; allowed: string[]; cause: DecisionCause; requiredIds?: string[]; extra?: DecisionEvidence[] };

async function classifyNative(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, code: string): Promise<Classified | undefined> {
  const { jobs } = ports.store;
  const limits = workflow.limits;
  if (code === 'iteration_limit' || code === 'review_churn' || code === 'gate_rounds') {
    // The frozen limit, and the job's counter at or past it (else it proves no cap).
    const limit = code === 'gate_rounds' ? limits.stalled_gate_rounds : limits.stalled_review_rounds;
    const used = (code === 'gate_rounds' ? job.gate_stalled : job.stalled_fixes) ?? 0;
    return limit === undefined || used < limit ? undefined
      : { category: 'cap_reached', allowed: ['stop', 'accept'], cause: { kind: 'cap', code, limit, used, waived_ids: await waivedNow(ports, job, code) } };
  }
  if (code === 'gate_budget') {
    const budget = await postReviewBudget(jobs, job, limits.gate_token_budget);
    return budget === undefined ? undefined
      : { category: 'cap_reached', allowed: ['stop', 'accept'], extra: budget.extra, cause: { kind: 'cap', code, limit: budget.limit, used: budget.used, waived_ids: await waivedNow(ports, job, code) } };
  }
  if (code === 'simplify_offered') {
    // The saved suggestions bound to the published result they came with, read back as the pass's own.
    const record = await jobs.readSimplify(job.workspace, job.ticket, job.iteration).catch(() => undefined);
    const ref = record !== undefined && 'suggestions' in record ? record.result_attempt : undefined;
    const sidecar = ref === undefined ? undefined : await readOwnEvidence(join(jobs.dir(job.workspace, job.ticket), ref.path)).catch(() => undefined);
    return ref === undefined || sidecar === undefined ? undefined : {
      category: 'simplify_offered', allowed: ['skip', 'simplify'], extra: [{ path: ref.path, sha256: sidecar.sha256 }],
      cause: { kind: 'simplify', attempt: ref.id, suggestions: (record as { suggestions: unknown[] }).suggestions.length, suggestions_sha256: canonicalSha256((record as { suggestions: unknown[] }).suggestions), waived_ids: [] },
    };
  }
  if (code === 'escalated') {
    // The escalated entries the owned Implementer result answered (its proof: proofSpec), exactly.
    const ids = (await readLedger(ports, job)).filter((entry) => entry.status === 'escalated').map((entry) => entry.id);
    return ids.length === 0 ? undefined : { category: 'reviewer_dispute', allowed: ['settle_findings', 'rerun_review'], cause: { kind: 'dispute', code, ledger_ids: ids }, requiredIds: ids };
  }
  if (code === 'review_disputed') {
    // The exact round that stopped as review_disputed (its capture) and every reviewer result it cites;
    // the contests it leaves are the disputed entries. A clean, unrelated, unread or incomplete round proves nothing.
    const captured = await latestRound(jobs, job);
    const contested = captured?.round.classic.code !== 'review_disputed' ? [] : (captured.round.ledger.proposed ?? captured.round.ledger.before).filter((entry) => entry.status === 'contested').map((entry) => entry.id);
    const cited = captured === undefined ? [] : await Promise.all(Object.values(captured.citedPaths).map(async (path) => ({ path, read: await readOwnEvidence(join(jobs.dir(job.workspace, job.ticket), path)).catch(() => undefined) })));
    return captured === undefined || !captured.complete || contested.length === 0 || cited.some((each) => each.read === undefined) ? undefined : {
      category: 'reviewer_dispute', allowed: ['settle_findings', 'rerun_review'], cause: { kind: 'dispute', code, ledger_ids: contested }, requiredIds: contested,
      extra: [{ path: captured.path, sha256: captured.sha256 }, ...cited.map((each) => ({ path: each.path, sha256: each.read!.sha256 }))],
    };
  }
  if (code === 'tests_unavailable' || code === 'e2e_unavailable') {
    // A configured check whose run could not happen: its record unavailable, or an Accept over that (accepted_unavailable).
    const record = await jobs.readTests(job.workspace, job.ticket, job.iteration, code === 'e2e_unavailable' ? 'e2e' : 'tests').catch(() => undefined);
    const unavailable = record?.outcome === 'unavailable' || (record?.outcome === 'accepted_failing' && record.accepted_from === 'unavailable');
    return unavailable ? { category: 'infrastructure_error', allowed: ['retry', 'stop'], cause: { kind: 'infrastructure', code } } : undefined;
  }
  // The Implementer's own execution error (its bound result of the cursor's attempt: outcome
  // execution_error), whatever stop published it: infrastructure, Stop alone.
  const ref = checkpoint.position.attempt === null ? undefined : checkpoint.attempts[checkpoint.position.attempt]?.resultRef;
  const own = ref?.step === 'implementer' ? await readBoundResult(jobs.dir(job.workspace, job.ticket), ref) : undefined;
  return own !== undefined && (own as { implementer?: { outcome?: string } }).implementer?.outcome === 'execution_error'
    ? { category: 'infrastructure_error', allowed: ['stop'], cause: { kind: 'infrastructure', code: 'execution_error' } } : undefined;
}

// The results that prove a cause: the step each must be of and, when it matters, its status. A
// review cap's and a disputed contest's reviewer results with findings; an escalation's Implementer
// result; a simplification's own result; an unavailable check's own run at needs_human. An
// evaluator's cap is proved by its counters.
function proofSpec(cause: DecisionCause): { steps: readonly string[]; status?: string } | undefined {
  switch (cause.kind) {
    case 'cap':
      // A gate budget's reviewer result is the cause's whatever its status (a clean verdict over the budget stops too).
      return (REVIEW_CAP_CODES as readonly string[]).includes(cause.code) ? { steps: ['claude_review', 'codex_gate'], ...(cause.code === 'gate_budget' ? {} : { status: 'findings' }) } : undefined;
    case 'simplify':
      return { steps: ['simplify'] };
    case 'dispute':
      return cause.code === 'escalated' ? { steps: ['implementer'] } : { steps: ['claude_review', 'codex_gate'], status: 'findings' };
    case 'infrastructure':
      return cause.code === 'tests_unavailable' ? { steps: ['tests'], status: 'needs_human' } : cause.code === 'e2e_unavailable' ? { steps: ['e2e'], status: 'needs_human' }
        : cause.code === 'execution_error' ? { steps: ['implementer'], status: 'fail' } : { steps: [] };
  }
}

// The evidence of the cursor's attempt for a cause (the file's header): every bound result of the
// attempt, its joined children and their descendants read back verified, as job-relative paths with their SHA-256;
// undefined when one does not read back, or (counted false) none of them is the cause's own proof
// (proofSpec). counted: an evaluator's cap, proved by its counters.
export async function evidenceFor(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, cause: DecisionCause, counted: boolean): Promise<DecisionEvidence[] | undefined> {
  const attempt = checkpoint.position.attempt;
  const joined = attempt === null ? undefined : checkpoint.joins?.[attempt];
  // The joined children and, for a child that is a group itself, its descendants' results, each once.
  const children = joined?.completions.flatMap((completion) => [completion.result, ...completion.descendantResults].map((result) => result.attempt)) ?? [];
  const attempts = attempt === null ? [] : [...new Set([attempt, ...children])];
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  const spec = counted ? undefined : proofSpec(cause);
  const evidence: DecisionEvidence[] = [];
  let proving = false;
  for (const each of attempts) {
    const ref = checkpoint.attempts[each]?.resultRef;
    if (ref === undefined) {
      continue;
    }
    const read = await readBoundResult(dir, ref, { evidence: true });
    if (read === undefined) {
      return undefined;
    }
    proving ||= spec !== undefined && spec.steps.includes(read.result.step) && (spec.status === undefined || read.result.status === spec.status);
    evidence.push({ path: ref.path, sha256: read.sha256 });
  }
  return counted || proving ? evidence : undefined;
}

// Whether the job's log holds the decision_requested event of a request.
async function hasRequestEvent(ports: WorkflowPorts, job: Job, id: string): Promise<boolean> {
  const text = await readFile(ports.store.jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.includes(`"request_id":"${id}"`);
}

// The decision_requested event of a request, once, with the native stop code the request kept.
async function appendRequestEvent(ports: WorkflowPorts, job: Job, entry: Pick<DecisionRequestEntry, 'request' | 'head'>): Promise<void> {
  if (!(await hasRequestEvent(ports, job, entry.request.id))) {
    const { request } = entry;
    await ports.store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'decision_requested', request_id: request.id, category: request.category, head: entry.head, stop_code: request.stop_code });
  }
}

// The request a workflow stop stages and the stop it publishes instead (decision_requested);
// undefined for a stop that keeps its native routing (the file's header), and for a stop whose
// request was consumed already (a republication: the native stop). Only under the operation lock,
// as the job's runner.
export async function decisionRequestFor(ports: WorkflowPorts, job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, error: ClassicPair): Promise<ClassicPair | undefined> {
  const counted = COUNTED_CAPS.includes(decision.reason.code);
  if ((!counted && !(NATIVE_CODES as readonly string[]).includes(error.code)) || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return undefined;
  }
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  if (checkpoint === undefined || checkpoint.superseded !== undefined) {
    return undefined;
  }
  const workflow = snapshot.payload.workflow;
  const classified: Classified | undefined = counted ? classify(checkpoint, workflow, decision.reason) : await classifyNative(ports, job, workflow, checkpoint, error.code);
  const bound = classified === undefined ? undefined : decisionBinding(workflow, classified.category);
  // An infrastructure error offers Stop alone in every mode (filtered before the offers are made).
  const allowed = classified?.category === 'infrastructure_error' && classified.cause.kind === 'infrastructure' && classified.cause.code === 'execution_error' ? ['stop'] : classified?.allowed ?? [];
  const offers = bound === undefined ? [] : offersFor(bound.binding, allowed, classified!.requiredIds ?? []);
  // A native stop is proved by its own results (proofSpec), never by counters alone, and by the
  // records its cause binds beside them (a round's capture and cited results, a pass's sidecar).
  const own = offers.length === 0 ? undefined : await evidenceFor(ports, job, checkpoint, classified!.cause, counted);
  const evidence = own === undefined ? undefined : [...own, ...(classified!.extra ?? []).filter((item) => !own.some((each) => each.path === item.path))];
  if (evidence === undefined) {
    return undefined;
  }
  const fields = {
    workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: snapshot.digest,
    origin: { step_id: checkpoint.position.stepId, attempt: checkpoint.position.attempt, iterations: checkpoint.counters.iterations }, cause: classified!.cause,
  };
  const request: WorkflowDecisionRequestV1 = {
    schema_version: 1, id: requestId(fields), ...fields, category: classified!.category, binding: bound!.name, mode: bound!.binding.mode, offers, evidence, requested_at: now(), stop_code: error.code, stop_message: error.message,
  };
  const existing = checkpoint.decision_requests?.[request.id];
  if (existing !== undefined && existing.consumed !== null) {
    return undefined;
  }
  // Under the decision lock (a change sf serve makes to the job's files waits, or is waited for); the
  // event after the request is durable, appended by a republication when a cut left it out.
  await withLock(decisionLockPath(ports.settings.config.stateDir, job), async () => {
    await store.stageDecisionRequest(request);
    await appendRequestEvent(ports, job, { request, head: null });
  });
  return { code: DECISION_REQUESTED, message: decisionMessage(job) };
}

// The lock that serializes a decision request's staging (the job's runner) with a change sf serve
// makes to the job's files outside the runner (the planner's note, the last review's Dismiss):
// <state>/locks/decision-<workspace>-<ticket>.lock, a lock of its holder's process.
const decisionLockPath = (stateDir: string, job: Pick<Job, 'workspace' | 'ticket'>): string => join(stateDir, 'locks', `decision-${job.workspace}-${job.ticket}.lock`);

// The decision lock taken, waiting while a live process holds it; the caller releases it.
export async function holdDecisionLock(stateDir: string, job: Pick<Job, 'workspace' | 'ticket'>): Promise<HeldLock> {
  for (;;) {
    const taken = await tryLock(decisionLockPath(stateDir, job));
    if ('held' in taken) {
      return taken.held;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// A stop a classic part publishes itself (the gate's budget and the simplification's offer in
// reviews.ts, the Fix round limit and the escalation in turns.ts): the error to publish, the one
// decisionRequestFor stages for it (classifyNative: a bound category, proved), else the native one. Recovery data
// that fails its checks proves nothing: the native stop is published (the job's own pickup reports
// the data); any other failure is the stop's to surface. Only under the operation lock.
export async function requestHold(ports: WorkflowPorts, job: Job, error: ClassicPair): Promise<ClassicPair> {
  const decision: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: { stepId: '', attempt: null, iterations: 0, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: '', reason: { code: 'result_needs_human' } };
  try {
    return (await decisionRequestFor(ports, job, decision, error)) ?? error;
  } catch (failure) {
    if (failure instanceof FactoryError && failure.code === RECOVERY_INVALID) {
      return error;
    }
    throw failure;
  }
}

// The current run's unfinished requests (not yet continued: staged holds among them), in the order
// they were staged; none on a classic run, a pinned (archived) one, a finished job (its run ended:
// nothing is resolved there but receipts and history) or a job without a checkpoint. A
// checkpoint that fails its checks is the error it fails with.
export async function unfinishedDecisions(ports: WorkflowPorts, job: Job): Promise<DecisionRequestEntry[]> {
  if (runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow' || job.workflow_superseded !== undefined || TERMINAL_STATES.includes(job.state) || !existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return [];
  }
  const { checkpoint } = await validateRecovery(ports, job);
  // A consumed answer whose classic-route continuation is staged is being carried out by its native
  // handler (the job back at its original stop): that handler is no mutation to refuse.
  const carried = (entry: DecisionRequestEntry): boolean => entry.consumed !== null && checkpoint?.continuations?.[`decision:${entry.consumed}`]?.route === 'classic' && job.error?.code !== DECISION_REQUESTED;
  return checkpoint === undefined || checkpoint.superseded !== undefined ? [] : Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued && !carried(entry));
}

// Refuses (stops.ts's checkNoPendingDecision, invalid_state) a mutation of the job while a workflow
// decision of its current run is pending: an unfinished request (unfinishedDecisions; staged holds
// among them), or the job published at decision_requested. A finished job holds no decision of a run
// in progress. Recovery data that fails its checks proves no request: the job's own checks and its
// runner's pickup report it (workflow_recovery_invalid), so only the published stop refuses then.
// Also refuses while a stock command edge's continuation is not reconciled (unreconciled: applied, not
// carried out, wherever the cursor went): its runner reconciles it before anything else changes the
// job; continuing: the caller is that continuation's own handler (Core.continueOnFirstChange's), or a
// request sf serve queues for the runner that reconciles it first (Core.lockedJob), which go on.
// Takes no lock: Core.lockedJob calls it in the lock's turn, a file's section in its own.
export async function refusePendingDecision(ports: WorkflowPorts, job: Job, continuing = false): Promise<void> {
  if (TERMINAL_STATES.includes(job.state)) {
    return;
  }
  const invalidAsNone = (error: unknown): never[] => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return [];
    }
    throw error;
  };
  const unfinished = await unfinishedDecisions(ports, job).catch(invalidAsNone);
  checkNoPendingDecision(job, unfinished.length);
  if (!continuing && (await unreconciled(ports, job).catch(invalidAsNone)).length > 0) {
    throw new FactoryError('invalid_state', 'A command of this job is not carried out yet: its runner reconciles it first, then takes the next command. Only Abort and Reset change the job meanwhile.');
  }
}

// An unfinished request as sf decision list shows it.
export interface PendingDecision {
  id: string;
  category: DecisionCategory;
  head: string | null;
  offers: { action: string; payload: WorkflowDecisionRequestV1['offers'][number]['payload'] }[];
}

// The job's unfinished requests (unfinishedDecisions) as sf decision list shows them.
export async function listDecisions(ports: WorkflowPorts, job: Job): Promise<PendingDecision[]> {
  return (await unfinishedDecisions(ports, job)).map((entry) => ({
    id: entry.request.id, category: entry.request.category, head: entry.head, offers: entry.request.offers.map((offer) => ({ action: offer.action, payload: offer.payload })),
  }));
}

// What the user resolves with: the request, the head they saw (null for none), the action, its
// payload, the reason and the actor (the trusted user only).
export interface DecisionAnswer {
  request: string;
  head: string | null;
  action: string;
  payload: unknown;
  reason: string;
  actor: string;
}

// What a resolution leaves: the receipt, and for a classic-route continuation its key and the native
// command the dispatch runs, pinned (the job back at its original stop), before it is marked carried
// out (WorkflowSide.classicContinued).
export interface Resolved {
  result: { request_id: string; resolution_id: string; state: Job['state'] };
  classic?: { key: string; kind: 'accept' | 'simplify' | 'retry' };
}

// The stop code a request replaces, by its cause.
export const causeCode = (cause: DecisionCause): string => (cause.kind === 'simplify' ? 'simplify_offered' : cause.code);

// The ports a resolution's continuation uses beside the workflow's, under the lock: the classic going
// on (TurnsPart.goOn: the user's Fix items, else the round again) and the publication of a declared
// command's decision (WorkflowRecovery.publish).
export interface DecisionContinuations {
  goOn(job: Job, ledger: LedgerEntry[]): Promise<unknown>;
  publish(job: Job, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision): Promise<Job>;
}

// A gate item's stable ID among the waived findings: gate:<iteration>:<the first 16 hex of the
// canonical SHA-256 of the item>.
export const gateItemId = (iteration: number, item: unknown): string => `gate:${iteration}:${canonicalSha256(item).slice(0, 16)}`;

// The findings the classic Accept of a review stop leaves unapplied (its gate override's unapplied
// list, ReviewsPart.acceptGateInRunner), by the stop's code, each by its ledger ID or, for a gate
// item, its gateItemId, in the override's order: at iteration_limit the open entries; at
// review_churn what acceptFindings settles and adds (src/accepted-findings.ts: the open entries,
// the disputed contests, the fixes the user decided and the gate's items the ledger did not drop);
// at the gate's stops every item of the gate's verdict.
export function acceptWaivedIds(ledger: readonly LedgerEntry[], code: string, gate: GateRecord | undefined, iteration: number): string[] {
  if (code === 'iteration_limit') {
    return ledger.filter((entry) => entry.status === 'open').map((entry) => entry.id);
  }
  const verdict = gate !== undefined && 'verdict' in gate ? gate : undefined;
  if (code === 'review_churn') {
    const accepted = acceptFindings({ ledger, code, iteration, gateItems: verdict === undefined ? [] : withoutDropped(verdict).items, at: '1970-01-01T00:00:00.000Z' });
    return accepted.unapplied.map((item) => item.id ?? gateItemId(iteration, item));
  }
  return verdict === undefined ? [] : verdict.items.map((item) => gateItemId(iteration, item));
}

// The job's ledger (none when it cannot be read: nothing to settle or waive).
const readLedger = (ports: WorkflowPorts, job: Job): Promise<LedgerEntry[]> => ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []);

// The waived findings of the job's review stop as acceptWaivedIds lists them, from its ledger and
// the iteration's gate (none when either cannot be read).
async function waivedNow(ports: WorkflowPorts, job: Job, code: string): Promise<string[]> {
  const gate = await ports.store.jobs.readGate(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  return acceptWaivedIds(await readLedger(ports, job), code, gate, job.iteration);
}

// The saved suggestions of the iteration's simplification pass, by their canonical SHA-256.
async function suggestionsDigest(ports: WorkflowPorts, job: Job): Promise<string> {
  const simplify = await ports.store.jobs.readSimplify(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  return canonicalSha256(simplify !== undefined && 'suggestions' in simplify ? simplify.suggestions : []);
}

// The handler a request binds to a local action.
const handlerOf = (request: WorkflowDecisionRequestV1, action: string): string | undefined => request.offers.find((offer) => offer.action === action)?.handler;

// An answer checked against the checkpoint's requests before anything is written: the request
// (decision_request_unknown, also for a pinned run's archival records), an offered action that is
// not a classic route its native handler refuses (decision_action_unknown) and its payload as kept
// (decision_payload_invalid).
export function checkAnswer(checkpoint: WorkflowCheckpointV1 | undefined, answer: Pick<DecisionAnswer, 'request' | 'action' | 'payload'>): { entry: DecisionRequestEntry; offer: Offer; payload: DecisionPayload } {
  const requests = checkpoint === undefined || checkpoint.superseded !== undefined ? {} : checkpoint.decision_requests ?? {};
  const entry = Object.hasOwn(requests, answer.request) ? requests[answer.request]! : undefined;
  if (entry === undefined) {
    throw new FactoryError('decision_request_unknown', 'No such decision request.');
  }
  const offer = entry.request.offers.find((candidate) => candidate.action === answer.action);
  if (offer === undefined || (CLASSIC_ROUTE_HANDLERS.includes(offer.handler) && !classicAdmits(entry.request, offer.handler))) {
    throw unknownAction();
  }
  const checked = checkPayload(offer.payload, answer.payload);
  if (!checked.ok) {
    throw new FactoryError('decision_payload_invalid', checked.reason);
  }
  return { entry, offer, payload: checked.payload };
}

// The user's answer resolved in the job's runner (the file's header). Only under the operation lock.
export async function resolveDecision(ports: WorkflowPorts, continuations: DecisionContinuations, given: Job, answer: DecisionAnswer): Promise<Resolved> {
  if (answer.actor !== 'user') {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request, with sf decision resolve.');
  }
  const job = await ports.store.job(given.workspace, given.ticket);
  const recovery = await validateRecovery(ports, job);
  const { snapshot, store } = recovery;
  const { entry, offer, payload } = checkAnswer(recovery.checkpoint, answer);
  // checkAnswer found the request in it.
  const checkpoint = recovery.checkpoint!;
  const answerInput = { requestId: answer.request, priorHead: answer.head, action: answer.action, payload: answer.payload, actor: answer.actor, at: now(), reason: answer.reason };
  if (entry.continued) {
    // Carried out already: a receipt, or a correction kept as history only.
    const { resolution } = await store.resolveDecisionRequest(answerInput);
    return { result: { request_id: answer.request, resolution_id: resolution.id, state: job.state } };
  }
  if (entry.consumed === null && (job.state !== 'needs_human' || job.error?.code !== DECISION_REQUESTED)) {
    throw refused(`A decision is resolved at its stop (needs_human with ${DECISION_REQUESTED}); the job is ${job.state}.`);
  }
  const workflow = snapshot.payload.workflow;
  if (entry.consumed !== null) {
    // A consumed answer whose continuation has not run (a runner that ended). Every valid answer is
    // recorded (resolveRequest: a receipt of a recorded one, else history; the head and the consumed
    // continuation unchanged) and its ID returned; only the consumed action with its payload (an
    // exact repeat, or that answer on the head sf decision list shows) carries the consumed
    // continuation out again, rechecked first.
    const consumed = entry.resolutions.find((each) => each.id === entry.consumed)!;
    const again = answer.action === consumed.action && canonicalSha256(payload) === canonicalSha256(consumed.payload);
    if (again) {
      await recheck(ports, job, snapshot.digest, workflow, entry.request, consumed.action);
    }
    const { resolution } = await store.resolveDecisionRequest(answerInput);
    const result = { request_id: answer.request, resolution_id: resolution.id, state: job.state };
    return again ? continueWith(ports, continuations, job, store, entry.request, consumed, result) : { result };
  }
  // Every check of the continuation runs before anything is recorded: a refused answer leaves the
  // request open and the job at its decision stop.
  await recheck(ports, job, snapshot.digest, workflow, entry.request, answer.action);
  await checkContinuation(ports, job, offer.handler, payload);
  const { resolution } = await store.resolveDecisionRequest(answerInput);
  const result = { request_id: answer.request, resolution_id: resolution.id, state: job.state };
  const current = (await store.load())!.decision_requests![answer.request]!;
  if (current.head !== resolution.id) {
    // A receipt of an answer that is no longer the head: nothing to carry out.
    return { result };
  }
  // Consumed under the resolution's ID (inert on a replay), in the same replacement as a declared
  // settle's or rerun's decision staged as decision:<resolution ID>, or a classic-route or stop
  // continuation kept under that key; carried out below.
  const going = goingOn(offer.handler);
  const evaluated = going === undefined ? undefined : evaluateCommand(workflow, positionOf(checkpoint), going, contextOf(checkpoint, Date.now()));
  // Every consumed answer keeps its continuation, with the stop it answers as natively published: stop
  // (Core's Abort), a classic-route action (its native command, pinned), a settlement or rerun the
  // workflow takes (its decision staged under the same key) or goes on classic (pinned).
  const decided = evaluated?.kind === 'decision' ? evaluated.decision : undefined;
  const original_stop = { code: entry.request.stop_code, message: entry.request.stop_message ?? decisionMessage(job) };
  const action = offer.handler as ContinuationAction;
  const record: ContinuationRecord = offer.handler === 'stop' ? { action, original_stop, continued_at: null, route: 'stop' }
    : decided !== undefined ? { action, original_stop, continued_at: null, route: 'workflow', decision: decided, destination_attempt: null }
      : { action, original_stop, continued_at: null, route: 'classic' };
  await store.consumeDecisionResolution(answer.request, resolution.id, decided, record);
  return continueWith(ports, continuations, job, store, entry.request, resolution, result);
}

// The user command a settlement or a rerun goes on as.
const goingOn = (handler: string): 'settle' | 'review' | undefined => (handler === 'settle_findings' ? 'settle' : handler === 'rerun_review' ? 'review' : undefined);

// The continuation's own checks: a settlement's entries still unsettled.
async function checkContinuation(ports: WorkflowPorts, job: Job, handler: string, payload: unknown): Promise<void> {
  if (handler === 'settle_findings' && Array.isArray(payload)) {
    const ledger = await readLedger(ports, job);
    const stale = (payload as SettleItem[]).find((item) => !ledger.some((entry) => entry.id === item.id && isUnsettled(entry)));
    if (stale !== undefined) {
      throw refused(`${stale.id} is no longer unsettled.`);
    }
  }
}

// The request still holds: of this run and snapshot, its binding still binds its category with the
// action's handler, its evidence reads back with its recorded bytes, an Accept's waived IDs are
// exactly those the stop's classic Accept waives now (acceptWaivedIds), and a Skip's or Simplify's
// saved suggestions are those bound.
async function recheck(ports: WorkflowPorts, job: Job, digest: string, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, action: string): Promise<void> {
  const bound = decisionBinding(workflow, request.category);
  const handler = handlerOf(request, action);
  if (request.created_at !== job.created_at || request.snapshot_digest !== digest || bound?.name !== request.binding || (handler !== undefined && bound.binding.actions[action] !== handler)) {
    throw refused('The decision request no longer matches the job\'s run or workflow.');
  }
  if (!(await evidenceIntact(ports.store.jobs.dir(job.workspace, job.ticket), request.evidence))) {
    throw refused('The evidence the decision request was made on has changed.');
  }
  const cause = request.cause;
  if (handler === 'accept' && cause.kind === 'cap' && canonicalSha256(await waivedNow(ports, job, cause.code)) !== canonicalSha256(cause.waived_ids)) {
    throw refused('The findings an Accept would waive changed since the request; it waives only those it listed.');
  }
  if ((handler === 'skip' || handler === 'simplify') && cause.kind === 'simplify' && (await suggestionsDigest(ports, job)) !== cause.suggestions_sha256) {
    throw refused('The saved suggestions changed since the request.');
  }
}

type Store = Awaited<ReturnType<typeof validateRecovery>>['store'];

// The consumed resolution's continuation (the file's header), marked continued once it ran.
async function continueWith(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolutionV1, result: Resolved['result']): Promise<Resolved> {
  const handler = handlerOf(request, resolution.action)!;
  const key = `decision:${resolution.id}`;
  const staged = (await store.load())?.continuations?.[key];
  if (handler === 'stop') {
    // Core's Abort (the worktree kept), from needs_human (the decision's stop); a replay after the
    // abort was written aborts nothing and only carries the continuation out.
    const aborted = job.state === 'aborted' ? job : await ports.store.transition(job, 'aborted', 'abort');
    if (staged !== undefined) {
      await store.markContinuation(key, now());
    }
    await store.markDecisionContinued(request.id);
    return { result: { ...result, state: aborted.state } };
  }
  const going = goingOn(handler);
  if (going === undefined) {
    // The classic route: the job back at the stop the request saved (no state event), and the native
    // command handed to the dispatch, which runs it pinned and then carries the continuation out.
    const current = await ports.store.job(job.workspace, job.ticket);
    if (current.state === 'needs_human' && current.error?.code === DECISION_REQUESTED) {
      await ports.store.jobs.write({ ...current, error: { code: request.stop_code, message: staged?.original_stop.message ?? decisionMessage(current) } });
    }
    return { result, classic: { key, kind: CLASSIC_ROUTES[handler]!.kind } };
  }
  // A settlement in one ledger write (replayed as applied once written), then the job goes on as
  // the user's settle command would; a rerun goes on with the ledger as it is.
  let ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket);
  if (handler === 'settle_findings') {
    const outcome = settleItems(ledger, resolution.payload as SettleItem[], `Settled by workflow decision ${resolution.id}.`, resolution.at);
    if (typeof outcome === 'string') {
      throw refused(outcome);
    }
    ledger = outcome.ledger;
    if (outcome.changed.length > 0) {
      await ports.store.jobs.writeLedger(job.workspace, job.ticket, ledger);
      for (const id of outcome.changed) {
        await recordSettle(ports.store.jobs, job.workspace, job.ticket, job.iteration, ledger, id);
      }
    }
  }
  await goOn(ports, continuations, job, store, ledger, going, causeCode(request.cause), resolution.id);
  // Carried out once published (a replay finds the job gone on and only marks it).
  if (staged !== undefined) {
    await store.markContinuation(key, now());
  }
  await store.markDecisionContinued(request.id);
  return { result: { ...result, state: (await ports.store.jobs.read(job.workspace, job.ticket))?.state ?? job.state } };
}

// A classic-route continuation once its native command ended (the dispatch's; only under the lock).
// key given: it ran, so it and its request are carried out (a consumption from before continuations
// were kept has none to mark). key absent: it refused; a job still at the stop the request saved, on a
// run its handler did not pin, goes back to decision_requested (no state event), so the consumed
// answer can be repeated; a pinned run is the classic engine's, at its native stop.
export async function classicRouteEnded(ports: WorkflowPorts, given: Job, requestId: string, key?: string): Promise<void> {
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  const { store, checkpoint } = await validateRecovery(ports, job);
  const entry = checkpoint?.decision_requests?.[requestId];
  if (key !== undefined) {
    if (checkpoint?.continuations?.[key] !== undefined) {
      await store.markContinuation(key, now());
    }
    await store.markDecisionContinued(requestId);
    return;
  }
  if (entry !== undefined && checkpoint!.superseded === undefined && job.workflow_superseded === undefined && job.state === 'needs_human' && job.error?.code === entry.request.stop_code) {
    await ports.store.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: decisionMessage(job) } });
  }
}

// The job going on after a settlement or for the round again: a declared command's decision
// (staged with the consumption under decision:<resolution ID>, applied and published once), else
// the classic going on (TurnsPart.goOn) with the run's pin. Only once: a job no longer at its
// decision stop (nor at the stop's own code, restored by a going on that was cut off) went on
// already.
async function goOn(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, store: Store, ledger: LedgerEntry[], kind: 'settle' | 'review', code: string, resolutionId: string): Promise<void> {
  const current = await ports.store.job(job.workspace, job.ticket);
  if (current.state !== 'needs_human' || (current.error?.code !== DECISION_REQUESTED && current.error?.code !== code)) {
    return;
  }
  const restored: Job = { ...current, error: { code, message: decisionMessage(current) } };
  await ports.store.jobs.write(restored);
  const { snapshot, checkpoint } = await validateRecovery(ports, restored);
  const id = `decision:${resolutionId}`;
  const { pending, last } = checkpoint!.decisions;
  let decision = pending?.id === id ? pending.decision : last?.id === id ? last.decision : undefined;
  const evaluated = decision === undefined ? evaluateCommand(snapshot.payload.workflow, positionOf(checkpoint!), kind, contextOf(checkpoint!, Date.now())) : undefined;
  if (evaluated?.kind === 'decision') {
    decision = evaluated.decision;
    await store.stageDecision(id, decision);
  }
  if (decision !== undefined) {
    await store.applyDecision(id);
    await continuations.publish(restored, snapshot.payload.workflow, id, decision);
  } else {
    // Every miss of the workflow (evaluateCommand's fallback) is the classic going on, pinned.
    await continuations.goOn(await pinClassic(ports, restored, 'command'), ledger);
  }
}

// sf serve's pickup of a workflow job at needs_human: a consumed decision left at the stop's own code
// is held again (restoreDecisionHold, not the owner); invalid recovery data is left to the stop (Send
// refuses on it); any other failure is the pickup's. The job as it is now.
export async function pickUpHeld(ports: WorkflowPorts, job: Job): Promise<Job> {
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  });
  const held = recovery?.checkpoint !== undefined && (await restoreDecisionHold(ports, job, recovery.checkpoint, false));
  return held ? ((await ports.store.jobs.read(job.workspace, job.ticket)) ?? job) : job;
}

// A mutation that stopped the job's runner after its check passed (Pause: the runner's operation lock
// is another process's): a request the runner staged meanwhile has its hold published as the pickup
// would (pickUpHeld's restoreDecisionHold, not the owner) and the mutation is refused
// (refusePendingDecision's invalid_state), before any of its effects. job: as the runner left it.
export async function refuseStagedMeanwhile(ports: WorkflowPorts, job: Job): Promise<void> {
  try {
    await refusePendingDecision(ports, job);
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'invalid_state') {
      await pickUpHeld(ports, job);
    }
    throw error;
  }
}

// The pickup's restoration of a decision hold, before any replay or dispatch. A consumed request
// whose continuation did not run holds the job while it is at its decision stop (or at the stop's
// own code, which goes back to decision_requested; a repeat of the answer carries it out); a job the
// continuation moved on (or aborted) has it marked continued (owner: the job's runner, which alone
// writes the checkpoint). A request staged but never published (a runner that ended between the
// request and the stop), and an unfinished record of a classic-route action, are published now: the
// event appended when missing (exactly one), the job at decision_requested (from a running state by
// the stop's transition; at needs_human under another code, by the code alone). True when the job is
// held. A pinned run's records are archival: never replayed. Only under the operation lock.
export async function restoreDecisionHold(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, owner = true): Promise<boolean> {
  if (checkpoint.superseded !== undefined) {
    return false;
  }
  const entries = Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued);
  const consumedHandler = (entry: DecisionRequestEntry): string | undefined => handlerOf(entry.request, entry.resolutions.find((each) => each.id === entry.consumed)?.action ?? '');
  const atStop = job.state === 'needs_human' && job.error?.code === DECISION_REQUESTED;
  // A classic-route answer holds only while the job is at the stop its request saved (or the hold).
  const atSaved = (entry: DecisionRequestEntry): boolean => atStop || (job.state === 'needs_human' && job.error?.code === entry.request.stop_code);
  for (const entry of entries) {
    const handler = entry.consumed === null ? undefined : consumedHandler(entry);
    if (handler !== undefined && CLASSIC_ROUTE_HANDLERS.includes(handler) && !atSaved(entry) && owner) {
      // The job moved on from the saved stop (its native command ran, or another the user gave
      // there): reconciled as carried out, never held again.
      const store = await checkpointStore(ports, job);
      if (checkpoint.continuations?.[`decision:${entry.consumed}`]?.continued_at === null) {
        await store.markContinuation(`decision:${entry.consumed}`, now());
      }
      await store.markDecisionContinued(entry.request.id);
    }
    if (handler === undefined || CLASSIC_ROUTE_HANDLERS.includes(handler)) {
      continue;
    }
    if (atStop) {
      return true;
    }
    if (job.state === 'needs_human' && job.error?.code === causeCode(entry.request.cause)) {
      await ports.store.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: decisionMessage(job) } });
      return true;
    }
    if (owner) {
      await (await checkpointStore(ports, job)).markDecisionContinued(entry.request.id);
    }
  }
  const held = entries.find((entry) => entry.consumed === null || (CLASSIC_ROUTE_HANDLERS.includes(consumedHandler(entry) ?? '') && atSaved(entry)));
  if (held === undefined) {
    return false;
  }
  const action = stopAction(job.state);
  if (action === undefined && job.state !== 'needs_human') {
    return false;
  }
  await appendRequestEvent(ports, job, held);
  if (atStop) {
    return true;
  }
  const error = { code: DECISION_REQUESTED, message: decisionMessage(job) };
  switch (action) {
    case 'publish':
      // from: working (stopAction)
      await ports.store.transition(job, 'needs_human', 'publish', error);
      break;
    case 'verdict':
      // from: awaiting_review (stopAction)
      await ports.store.transition(job, 'needs_human', 'verdict', error);
      break;
    case 'mr_turn_end':
      // from: preparing_mr (stopAction)
      await ports.store.transition(job, 'needs_human', 'mr_turn_end', error);
      break;
    default:
      // Already at needs_human under another code (the stop before, its transition cut off).
      await ports.store.jobs.write({ ...job, error });
  }
  return true;
}
