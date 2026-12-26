// A workflow job's decision requests at its stops and their continuations (ADR 0006, decision modes;
// the records: src/workflow-decision-records.ts, the policy: src/workflow-decision-policy.ts).
//
// The request: before a workflow stop publishes needs_human, decisionRequestFor classifies it, and a stop whose category the frozen workflow binds
// is staged: the native stops (classifyNative: the review caps, the simplification's offer, the escalated and review_disputed disputes, a check that
// could not run, the Implementer's execution_error), each bound to its own proof; and the caps the evaluator counted (edge_cap, iteration_cap,
// cost_cap: the frozen limit with the counter or the usage that reached it), offering Stop alone. The cap of the review's edge is the review cap
// iteration_limit where that is proved, and a counted one otherwise. The prelaunch gate_budget hold, a review cap that stopped at the setting's
// limit (not frozen, or the run unreadable then), a classic run (a rollback, a pin), an unbound category and an unproved stop (a bound result of the
// cursor's attempt that does not read back, or none that is the cause's own) keep their native stop. A staged request is in the checkpoint and its
// decision_requested event appended, both before the job's state changes (a cut in between
// leaves the request, which the pickup publishes: restoreDecisionHold), and the stop published as
// decision_requested, the stop row that offers only Abort and points to sf decision list. The mode
// (human, propose, arbiter) is frozen with the request; every mode holds for the user.
//
// The proof (evidenceFor): every bound result of the cursor's attempt, its joined children and their
// descendants verified by SHA-256, one of them the cause's own (proofSpec). An Accept waives exactly
// what the classic Accept leaves unapplied (acceptWaivedIds).
//
// The resolution, in the job's runner (resolveDecision): the trusted user (sf serve sets the actor;
// Execution.resolveDecision takes the local CLI's authority alone), or the arbiter with the grant only
// the runner's own arbitration holds (ArbiterGrant: its recheck under the lock first, its records
// written with the resolution). An action the request
// does not offer, or a classic-route one (accept, skip, simplify, retry) whose native handler does
// not admit the saved stop (CLASSIC_ROUTES), is refused before anything is written
// (decision_action_unknown), as is a payload that does not fit (decision_payload_invalid).
// The request must still hold for this run and snapshot (binding, action, evidence), the
// continuation's own checks pass and the frozen workflow have a route for it, whoever answers
// (src/execution/workflow-decision-continue.ts's checkAnswerRoute, else refused); the answer is
// recorded, then consumed under its ID, with its
// continuation kept as decision:<resolution ID> in the same write: stop aborts the job (Core's
// transition, the worktree kept; the stop route); a classic-route action puts the job back at its
// saved stop and hands its command to the dispatch (the classic route), which takes the frozen
// workflow's own command route (answerRoute); settle_findings settles every listed entry in one
// ledger write (with the resolution's ID and time, so a replay finds it applied) and goes on as the
// user's settle would; rerun_review goes on with the ledger kept. A declared settle's or rerun's
// decision is staged with the consumption as decision:<resolution ID>, applied and published once.
// Until its continuation ran the request stays listed and only the consumed action with its payload
// carries it out; any other answer after the consumption is history only, its own ID returned.
// Records of an archived (pinned) run are not listed, answered nor replayed. The last review's
// triage (select_comments, dismiss_comments) is staged with its proved cause by its step, settled with
// its consumption and carried out in src/execution/workflow-last-review-triage.ts; sf decision list
// shows its verified comments.
//
// A stock command edge's continuation (classic.yaml's command edges) is
// src/execution/workflow-continuations.ts's (applyContinuation, settleContinuation,
// openContinuation, pickUpContinuations).
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { SANDBOX_UNAVAILABLE } from '../session-wrapper.js';
import { refusalProved, WORKFLOW_SANDBOX_STOP } from './agent-holds.js';
import { guardedPrefix, guardedProof, isGuardedCause } from './workflow-guarded-decisions.js';
import { type Job, type JobStore, now, TERMINAL_STATES } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import { type HeldLock, tryLock, withLock } from '../pid-lock.js';
import { BUILTIN_UNAVAILABLE, checkNoPendingDecision, DECISION_REQUESTED } from '../stops.js';
import { acceptWaivedIds, gateItemId } from '../workflow-arbiter.js';
import { readBoundResult } from '../review-result-store.js';
import { CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { type DecisionCategory, decisionBinding, offersFor } from '../workflow-decision-policy.js';
import {
  type DecisionCause, type DecisionEvidence, type DecisionOrigin, type DecisionRequestEntry, evidenceIntact, followUpHolds, isPending, REVIEW_CAP_CODES, requestId, type WorkflowDecisionRequestV1,
  type WorkflowDecisionResolution,
} from '../workflow-decision-records.js';
import type { StopReason, WorkflowDecision } from '../workflow-evaluator.js';
import { canonicalSha256 } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { readOwnEvidence } from '../decision-settings.js';
import { type ClassicPair, jobEngine, runEngine, stopAction } from './workflow-dispatch.js';
import { costCapCause, refuseWorkPastBudget } from './workflow-budget.js';
import { comparisonStop } from './workflow-command-adapters.js';
import { latestRound, postReviewBudget } from './workflow-dispatch-adapters.js';
import { unreconciled } from './workflow-continuations.js';
import { createHash } from 'node:crypto';
import { evidenceBytes } from '../result-evidence.js';
import type { ReviewResult } from '../review-results.js';
import type { ReviewLimits } from '../round.js';
import { provesLimit, type ReviewRoundInputV1 } from '../workflow-review-input.js';
import { type FrozenLimits, frozenLimit } from './workflow-step-model.js';
import { e2eAttemptOf } from '../workflow-e2e-baseline.js';
import { retryOffered } from './e2e-baseline.js';
import { checkpointStore, RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { appliedHead, carrySiblings, continueWith, planSiblings } from './workflow-decision-continue.js';
import { journalOf } from './continuation-journal.js';
import { HOOK_FAILED, HOOK_FAILED_MESSAGE } from '../workflow-hook-checkpoint.js';
import { hookReceiptProved, isHookRequest, refuseAtHookStop, replayHookAbort, restartExempt } from './workflow-hook-holds.js';
import { budgetTookOver, requestProved, settleTriageAtStop, TRIAGE_HANDLERS, type TriageContinuations } from './workflow-last-review-triage.js';
import { checkAnswer, checkContinuation, offerFollowUp, protectedStop } from './workflow-confirmation.js';

// The stop's code is shared with the classic side (src/stops.ts).
export { DECISION_REQUESTED };

// The message of a decision_requested stop; a workflow agent's sandbox refusal's starts with WORKFLOW_SANDBOX_STOP, a guarded command's or builtin's with its stop's words (guardedPrefix).
export const decisionMessage = (job: Pick<Job, 'workspace' | 'ticket'>, request?: Pick<WorkflowDecisionRequestV1, 'stop_code'> & Partial<Pick<WorkflowDecisionRequestV1, 'cause'>>): string => `${guardedPrefix(request) || (request?.stop_code === SANDBOX_UNAVAILABLE ? `${WORKFLOW_SANDBOX_STOP}. ` : '')}Waiting for a decision: sf decision list ${job.workspace} ${job.ticket}`;

// The action handlers that go on as a native command (the classic route: the Accept, Skip, Simplify
// and Retry hand-offs). An answer with one is taken only when the native handler admits the stop the
// request saved (CLASSIC_ROUTES); otherwise it is refused before anything is written.
export const CLASSIC_ROUTE_HANDLERS: readonly string[] = ['accept', 'skip', 'simplify', 'retry'];
// Each classic route's native command and the stops it admits.
export const CLASSIC_ROUTES: Readonly<Record<string, { kind: 'accept' | 'simplify' | 'retry'; stops: readonly string[] }>> = {
  accept: { kind: 'accept', stops: ['gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'tests_failed', 'e2e_failed'] },
  skip: { kind: 'accept', stops: ['simplify_offered'] },
  simplify: { kind: 'simplify', stops: ['simplify_offered'] },
  retry: { kind: 'retry', stops: ['tests_unavailable', 'e2e_unavailable', SANDBOX_UNAVAILABLE, BUILTIN_UNAVAILABLE] },
};
// Whether a request's offer goes the classic route: its handler's native command admits the saved stop.
const classicAdmits = (request: WorkflowDecisionRequestV1, handler: string): boolean => Object.hasOwn(CLASSIC_ROUTES, handler) && CLASSIC_ROUTES[handler]!.stops.includes(request.stop_code);
// The stop reasons the evaluator counts, the only ones staged.
const COUNTED_CAPS: readonly string[] = ['edge_cap', 'iteration_cap', 'cost_cap'];

const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);

// The user's authority, an answer's own checks and the decision batches live in
// src/execution/workflow-confirmation.ts; re-exported here for their importers.
export { checkAnswer, checkContinuation, checkDecisionAuthority, type DecisionAuthority, issueDecisionAuthority } from './workflow-confirmation.js';

// The cap request of an evaluator-counted stop: the frozen limit and the counter or usage that
// reached it, with Stop the only handler it allows; undefined for any other stop (classifyNative's) and for a
// cost cap without a frozen limit.
function classify(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, reason: StopReason): { category: DecisionCategory; allowed: string[]; cause: DecisionCause } | undefined {
  if (reason.code === 'edge_cap' || reason.code === 'iteration_cap') {
    const used = reason.code === 'edge_cap' ? checkpoint.counters.edgeUses[reason.edgeIndex] ?? 0 : checkpoint.counters.iterations;
    return { category: 'cap_reached', allowed: ['stop'], cause: { kind: 'cap', code: reason.code, limit: reason.cap, used, waived_ids: [] } };
  }
  return reason.code === 'cost_cap' ? costCapCause(checkpoint, workflow, { ...reason, code: 'cost_cap' }) : undefined; // the effective cap and the measured total
}

// The native stops a bound category may stage as a request (classifyNative).
// The Implementer's failed turns (session_failed, turn_failed) are classified by their result
// (execution_error) alone.
const NATIVE_CODES = ['iteration_limit', 'gate_rounds', 'gate_budget', 'review_churn', 'simplify_offered', 'escalated', 'review_disputed', 'tests_unavailable', 'e2e_unavailable', 'execution_error', 'session_failed', 'turn_failed'] as const;

// The request of a native stop, by its classic code, bound to what proves it:
// - the review caps (cap_reached, Stop or Accept), each only against the limit its claim froze
//   (frozenLimit) and the stop went by: the round by its capture (roundUnder), the Fix by its own
//   read (TurnsPart.fix asks for a request only then); a stop at the setting's limit is native.
//   iteration_limit against stalled_review_rounds and the job's stalled Fix rounds;
//   review_churn is a cap alone (never a dispute), against the same; gate_rounds against stalled_gate_rounds and the stalled gate rounds of
//   the round that stopped (its capture, stoppedRound) plus one for that round itself, which the job's
//   own count leaves out, as its Fix was refused; gate_budget after a review only: the round that stopped on it
//   (its capture), the gate_token_budget its gate tokens reached, and the fresh reviewer result it
//   cites, verified (postReviewBudget; a prelaunch hold cites none: native). Each with the exact
//   findings the classic Accept waives (acceptWaivedIds).
// - the simplification's offer (Skip or Simplify): the published result its saved suggestions bind
//   (SimplifyRecord.result_attempt), their count and SHA-256.
// - escalated and review_disputed (reviewer_dispute: Settle or Rerun): the ledger's escalated, or
//   contested, entries, exactly; none left proves nothing (native).
// - a configured check that could not run (infrastructure_error: Retry or Stop) and the Implementer's
//   execution_error (Stop alone, filtered before any offer is made).
// Undefined for anything else, and where the record it needs is missing (the native stop then). origin: a given cause's own (a parallel round's refusing child), else the cursor's.
export type Classified = { category: DecisionCategory; allowed: string[]; cause: DecisionCause; requiredIds?: string[]; extra?: DecisionEvidence[]; origin?: DecisionOrigin };

// The exact round that stopped with this code (the iteration's latest capture) and, as evidence, the
// capture with every reviewer result it cites; undefined for a clean, unrelated, unread, malformed or incomplete one.
async function stoppedRound(jobs: JobStore, job: Job, code: string): Promise<{ round: ReviewRoundInputV1; extra: DecisionEvidence[] } | undefined> {
  const captured = await latestRound(jobs, job).catch(() => undefined);
  if (captured === undefined || captured.round.classic?.code !== code || !captured.complete) {
    return undefined;
  }
  const cited = await Promise.all(Object.values(captured.citedPaths).map(async (path) => ({ path, read: await readOwnEvidence(join(jobs.dir(job.workspace, job.ticket), path)).catch(() => undefined) })));
  return cited.some((each) => each.read === undefined) ? undefined
    : { round: captured.round, extra: [{ path: captured.path, sha256: captured.sha256 }, ...cited.map((each) => ({ path: each.path, sha256: each.read!.sha256 }))] };
}

// stoppedRound of a round whose capture proves this limit (provesLimit); undefined for one that went by
// the setting, as when the run could not be read as the round started, or whose policy is malformed.
async function roundUnder(jobs: JobStore, job: Job, code: string, name: keyof ReviewLimits): ReturnType<typeof stoppedRound> {
  const stopped = await stoppedRound(jobs, job, code);
  return stopped !== undefined && provesLimit(stopped.round.policy, name) ? stopped : undefined;
}

async function classifyNative(ports: WorkflowPorts, job: Job, payload: FrozenLimits, checkpoint: WorkflowCheckpointV1, code: string): Promise<Classified | undefined> {
  const { jobs } = ports.store;
  if (code === 'iteration_limit' || code === 'review_churn' || code === 'gate_rounds') {
    // The frozen limit, which the round that stopped went by, and the counter at or past it (else it proves no cap).
    const name = code === 'gate_rounds' ? 'stalled_gate_rounds' : 'stalled_review_rounds';
    const limit = frozenLimit(payload, name);
    const stopped = limit === undefined || code === 'iteration_limit' ? undefined : await roundUnder(jobs, job, code, name);
    if (limit === undefined || (code !== 'iteration_limit' && stopped === undefined)) {
      return undefined;
    }
    const used = code === 'gate_rounds' ? stopped!.round.policy.gate_stalled + 1 : job.stalled_fixes ?? 0;
    return used < limit ? undefined
      : { category: 'cap_reached', allowed: ['stop', 'accept'], ...(stopped === undefined ? {} : { extra: stopped.extra }), cause: { kind: 'cap', code, limit, used, waived_ids: await waivedNow(ports, job, code) } };
  }
  if (code === 'gate_budget') {
    const stopped = await roundUnder(jobs, job, code, 'gate_token_budget');
    const budget = stopped === undefined ? undefined : await postReviewBudget(jobs, job, frozenLimit(payload, 'gate_token_budget')).catch(() => undefined); // malformed: no proof
    return budget === undefined || budget.extra[0]!.sha256 !== stopped!.extra[0]!.sha256 ? undefined // both reads of the same capture, first in each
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
    // The contests the round that stopped leaves are the disputed entries.
    const stopped = await stoppedRound(jobs, job, code);
    const contested = stopped === undefined ? [] : (stopped.round.ledger.proposed ?? stopped.round.ledger.before).filter((entry) => entry.status === 'contested').map((entry) => entry.id);
    return stopped === undefined || contested.length === 0 ? undefined : {
      category: 'reviewer_dispute', allowed: ['settle_findings', 'rerun_review'], cause: { kind: 'dispute', code, ledger_ids: contested }, requiredIds: contested, extra: stopped.extra,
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

// The request of an inconclusive E2E comparison's stop (infrastructure_error: Retry or Stop), bound to
// the e2e attempt it originates from (its origin: that attempt, the cursor's join child or a
// standalone step's own): its bound failed result's sidecar read back verified with its SHA-256, and
// the comparison's evidence file with the SHA-256 the attempt's completion kept, its bytes hashed again
// to it. Undefined, and the native stop, when it is not such a stop (comparisonStop) or any of that
// does not read back.
async function comparisonCause(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<Classified | undefined> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  const attempt = e2eAttemptOf(checkpoint, workflow, checkpoint.position.attempt);
  const record = attempt === undefined ? undefined : checkpoint.attempts[attempt];
  const baseline = record?.e2eBaseline;
  if (attempt === undefined || record?.resultRef === undefined || baseline === undefined || baseline.path === null || baseline.sha256 === null || !(await comparisonStop(dir, job, checkpoint, workflow))) {
    return undefined;
  }
  const sidecar = await readBoundResult(dir, record.resultRef, { evidence: true });
  const bytes = sidecar === undefined || !('command_proof' in sidecar.result) ? undefined : await evidenceBytes(dir, sidecar.result as ReviewResult, baseline.path);
  if (sidecar === undefined || bytes === undefined || createHash('sha256').update(bytes).digest('hex') !== baseline.sha256) {
    return undefined;
  }
  return {
    category: 'infrastructure_error', allowed: ['retry', 'stop'], cause: { kind: 'infrastructure', code: 'e2e_unavailable' },
    extra: [{ path: record.resultRef.path, sha256: sidecar.sha256 }, { path: baseline.path, sha256: baseline.sha256 }],
    origin: { step_id: record.stepId, attempt, iterations: checkpoint.counters.iterations },
  };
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
    case 'last_review_comments':
      // Proved by its own chain (workflow-last-review-triage.ts's requestProved), never by the cursor's results.
      return undefined;
    case 'follow_up':
      return undefined;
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
export async function hasRequestEvent(ports: WorkflowPorts, job: Job, id: string): Promise<boolean> {
  const text = await readFile(ports.store.jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.includes(`"request_id":"${id}"`);
}

// The decision_requested event of a request, once, with the native stop code the request kept.
export async function appendRequestEvent(ports: WorkflowPorts, job: Job, entry: Pick<DecisionRequestEntry, 'request' | 'head'>): Promise<void> {
  if (!(await hasRequestEvent(ports, job, entry.request.id))) {
    const { request } = entry;
    await ports.store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'decision_requested', request_id: request.id, category: request.category, head: entry.head, stop_code: request.stop_code });
  }
}

// The request a workflow stop stages and the stop it publishes instead (decision_requested);
// undefined for a stop that keeps its native routing (the file's header), and for a stop whose
// request was consumed already (a republication: the native stop). Only under the operation lock, as
// the job's runner. given: a cause its caller proved (a sandbox refusal, agent-holds.ts), its evidence its extra alone.
// An inconclusive E2E comparison's stop (e2e_baseline_inconclusive) is bound to the e2e attempt it
// originates from (comparisonCause), never classified natively; one that proves nothing keeps the native stop.
export async function decisionRequestFor(ports: WorkflowPorts, job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, error: ClassicPair, given?: Classified): Promise<ClassicPair | undefined> {
  const counted = COUNTED_CAPS.includes(decision.reason.code);
  if ((!counted && given === undefined && !(NATIVE_CODES as readonly string[]).includes(error.code)) || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return undefined;
  }
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  if (checkpoint === undefined || checkpoint.superseded !== undefined) {
    return undefined;
  }
  const workflow = snapshot.payload.workflow;
  const compared = given === undefined && decision.reason.code === 'e2e_baseline_inconclusive';
  given = compared ? await comparisonCause(ports, job, workflow, checkpoint) : given;
  if (compared && given === undefined) {
    return undefined;
  }
  const reviewCap = decision.reason.code === 'edge_cap' && error.code === 'iteration_limit'; // the review's edge: the job's rounds without progress and the reviewers' own results prove it, else its counter alone
  const native = given === undefined && (!counted || reviewCap) ? await classifyNative(ports, job, snapshot.payload, checkpoint, error.code) : undefined;
  const byCount = counted && (native === undefined || (await evidenceFor(ports, job, checkpoint, native.cause, false)) === undefined);
  const classified: Classified | undefined = given ?? (byCount ? classify(checkpoint, workflow, decision.reason) : native);
  const bound = classified === undefined ? undefined : decisionBinding(workflow, classified.category);
  // An infrastructure error offers Stop alone in every mode (filtered before the offers are made).
  const allowed = classified?.category === 'infrastructure_error' && classified.cause.kind === 'infrastructure' && classified.cause.code === 'execution_error' ? ['stop'] : classified?.allowed ?? [];
  const e2eRetry = classified?.cause.kind === 'infrastructure' && classified.cause.code === 'e2e_unavailable' ? await retryOffered(ports, job, snapshot.payload, checkpoint) : true; // a Retry the workflow would refuse is never offered
  const offers = (bound === undefined ? [] : offersFor(bound.binding, allowed, classified!.requiredIds ?? [])).filter((offer) => e2eRetry || offer.handler !== 'retry');
  // A native stop is proved by its own results (proofSpec), never by counters alone, and by the
  // records its cause binds beside them (a round's capture and cited results, a pass's sidecar).
  const own = offers.length === 0 ? undefined : given !== undefined ? [] : await evidenceFor(ports, job, checkpoint, classified!.cause, byCount);
  const evidence = own === undefined ? undefined : [...own, ...(classified!.extra ?? []).filter((item) => !own.some((each) => each.path === item.path))];
  if (evidence === undefined) {
    return undefined;
  }
  const fields = {
    workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: snapshot.digest,
    origin: classified!.origin ?? { step_id: checkpoint.position.stepId, attempt: checkpoint.position.attempt, iterations: checkpoint.counters.iterations }, cause: classified!.cause,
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
  stagedHooks.get(ports.store.jobs.dir(job.workspace, job.ticket))?.();
  return { code: DECISION_REQUESTED, message: decisionMessage(job, request) };
}

// What a staged request starts in this process, by the job's folder (the runner's arbiter: set by
// src/execution/workflow-dispatch.ts); it runs once the stop is published, under the lock the caller holds.
export const stagedHooks = new Map<string, () => void>();

// The classic-route decision continuations this process is carrying out (decision:<resolution ID>; the
// dispatch's #carryOut, the arbiter's stock edge included): their native command is no mutation to refuse.
export const carryingDecisions = new Set<string>();

// The lock that serializes a decision request's staging (the job's runner) with a change sf serve
// makes to the job's files outside the runner (the planner's note, the last review's Dismiss):
// <state>/locks/decision-<workspace>-<ticket>.lock, a lock of its holder's process.
const decisionLockPath = (stateDir: string, job: Pick<Job, 'workspace' | 'ticket'>): string => join(stateDir, 'locks', `decision-${job.workspace}-${job.ticket}.lock`);

// Work under the job's decision lock (a staging's, the failed hook's request with its receipt among
// them: src/execution/workflow-hooks.ts), waiting while a live process holds it.
export function withDecisionLock<T>(stateDir: string, job: Pick<Job, 'workspace' | 'ticket'>, work: () => Promise<T>): Promise<T> {
  return withLock(decisionLockPath(stateDir, job), work);
}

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
// they were staged; none on a classic run, a finished job (its run ended: nothing is resolved there but
// receipts and history) or a job without a checkpoint; never a follow-up a later correction retired
// (unanswerable: offerFollowUp offers its successor). A run claimed on the workflow engine and pinned
// since keeps only its consumed answers whose journaled continuation is not finalized (nothing carries
// them out there): their records are archival otherwise. A checkpoint that fails its checks is the error it fails with.
export async function unfinishedDecisions(ports: WorkflowPorts, job: Job): Promise<DecisionRequestEntry[]> {
  if ((ports.settings.engine ?? jobEngine)(job) !== 'workflow' || TERMINAL_STATES.includes(job.state) || !existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return [];
  }
  const { checkpoint } = await validateRecovery(ports, job);
  const pinned = job.workflow_superseded !== undefined || checkpoint?.superseded !== undefined;
  const record = (entry: DecisionRequestEntry): ContinuationRecord | undefined => (entry.consumed === null ? undefined : checkpoint?.continuations?.[`decision:${entry.consumed}`]);
  // A consumed answer whose classic-route continuation is staged is being carried out by its native
  // handler: a journaled one's in its journal here (journalOf) or by this process (carryingDecisions),
  // else the job back at its original stop. That handler is no mutation to refuse.
  const carried = (entry: DecisionRequestEntry): boolean => record(entry)?.route === 'classic' && (record(entry)!.intent !== undefined
    ? journalOf(job)?.key === `decision:${entry.consumed}` || carryingDecisions.has(`decision:${entry.consumed}`) : job.error?.code !== DECISION_REQUESTED);
  // A follow-up a later correction of its dispute retired (isPending), and a triage the budget's stop took over (budgetTookOver), are answered by nobody: not unfinished.
  const retired = (entry: DecisionRequestEntry): boolean => entry.consumed === null && (!isPending(entry, checkpoint?.decision_requests) || budgetTookOver(checkpoint!, entry));
  return checkpoint === undefined ? [] : Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued && !carried(entry) && !retired(entry) && (!pinned || record(entry)?.intent !== undefined));
}

// A job stopped on its recovery data (workflow_recovery_invalid, stopRecovery's; a decision's hold it
// replaced included): a request of the run neither holds it again nor refuses the stop's own actions.
const atRecoveryFailure = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === RECOVERY_INVALID;

// Refuses (stops.ts's checkNoPendingDecision, invalid_state) a mutation of the job while a workflow
// decision of its current run is pending: an unfinished request (unfinishedDecisions; staged holds
// among them), or the job published at decision_requested. A finished job holds no decision of a run
// in progress, and an old run (runEngine) none at all: whatever it stopped at or left open, the own checks
// of a command decide (refuseOldRun's, or those of Pause, Restart and the others it takes). Recovery data that fails its checks proves no request: the job's own checks and its
// runner's pickup report it (workflow_recovery_invalid), so only the published stop refuses then.
// Also refuses while a stock command edge's continuation is not reconciled (unreconciled: applied, not
// carried out, wherever the cursor went): its runner reconciles it before anything else changes the
// job; continuing: the caller is that continuation's own handler (Core.continueOnFirstChange's), or a
// request sf serve queues for the runner that reconciles it first (Core.lockedJob), which go on.
// Takes no lock: Core.lockedJob calls it in the lock's turn, a file's section in its own. At a failed
// hook's stop (workflow-hook-holds.ts) every mutation but a Restart is refused; a Restart (intent) is
// not refused by that hold's own unconsumed request.
export async function refusePendingDecision(ports: WorkflowPorts, job: Job, continuing = false, intent?: 'restart'): Promise<void> {
  if (TERMINAL_STATES.includes(job.state) || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return;
  }
  const invalidAsNone = (error: unknown): never[] => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return [];
    }
    throw error;
  };
  // At the recovery failure (atRecoveryFailure) the run's requests prove nothing either: only that stop refuses.
  const unfinished = atRecoveryFailure(job) ? [] : (await unfinishedDecisions(ports, job).catch(invalidAsNone)).filter((entry) => intent !== 'restart' || !restartExempt(job, entry));
  checkNoPendingDecision(job, unfinished.length);
  if (intent !== 'restart') {
    refuseAtHookStop(job);
  }
  if (!continuing && (await unreconciled(ports, job).catch(invalidAsNone)).length > 0) {
    throw new FactoryError('invalid_state', 'A command of this job is not carried out yet: its runner reconciles it first, then takes the next command. Only Abort and Reset change the job meanwhile.');
  }
}

// An unfinished request as sf decision list shows it; a last review's triage with its comments, in
// the review's order, as the verified result keeps them (their redacted text, file and line).
export interface PendingDecision {
  id: string;
  category: DecisionCategory;
  head: string | null;
  offers: { action: string; payload: WorkflowDecisionRequestV1['offers'][number]['payload'] }[];
  comments?: Array<{ id: string; text: string; path: string | null; line: number | null }>;
}

// The job's unfinished requests (unfinishedDecisions) as sf decision list shows them; a triage's
// comments only when its proof holds (requestProved), none otherwise.
export async function listDecisions(ports: WorkflowPorts, job: Job): Promise<PendingDecision[]> {
  return Promise.all((await unfinishedDecisions(ports, job)).map(async (entry) => {
    const review = entry.request.cause.kind === 'last_review_comments' ? await requestProved(ports, job, entry.request) : undefined;
    return {
      id: entry.request.id, category: entry.request.category, head: entry.head,
      // The gated offers (a classic route its native handler refuses at the saved stop: checkAnswer's) left out.
      offers: entry.request.offers.filter((offer) => !classicRefuses(entry.request, offer.handler)).map((offer) => ({ action: offer.action, payload: offer.payload })),
      ...(review !== undefined ? { comments: review.comments.map(({ id, text, path, line }) => ({ id, text, path, line })) } : {}),
    };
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

// What a resolution leaves: the receipt, and for a classic-route continuation its key and the
// command the dispatch carries by its route (the job back at its original stop), before it is marked
// carried out (WorkflowSide.classicContinued).
export interface Resolved {
  result: { request_id: string; resolution_id: string; state: Job['state'] };
  // requestId: the sibling request whose answer this is, when not the answered one (carrySiblings).
  classic?: { key: string; kind: 'accept' | 'simplify' | 'retry'; requestId?: string };
}

// The stop code a request replaces, by its cause.
export const causeCode = (cause: DecisionCause): string => (cause.kind === 'simplify' ? 'simplify_offered' : cause.kind === 'last_review_comments' ? cause.kind
  : cause.kind === 'follow_up' ? FOLLOW_UP_CODE : cause.code);
// The stop code a follow-up request's going on restores before it is published.
export const FOLLOW_UP_CODE = 'decision_follow_up';

// The ports a resolution's continuation uses beside the workflow's, under the lock: the publication of
// a declared command's decision (WorkflowRecovery.publish) and the triage's handlers.
export interface DecisionContinuations extends TriageContinuations {
  publish(job: Job, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision): Promise<Job>;
}

// The waived findings' IDs (gateItemId) and the classic Accept's list of them (acceptWaivedIds) are
// the arbiter's rules' too (src/workflow-arbiter.ts).
export { acceptWaivedIds, gateItemId };

// What the arbiter's resolution brings beside its answer (src/execution/workflow-arbiter.ts, in the
// runner's own process; a queued request never carries one): its checks of the request under the
// lock, before anything is written, and its records written in the same replacement as the resolution.
export interface ArbiterGrant {
  recheck(job: Job, entry: DecisionRequestEntry): Promise<void>;
  alongside(next: WorkflowCheckpointV1, resolution: WorkflowDecisionResolution): void;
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
// Whether a classic-route offer's native handler admits the request's saved stop (checkAnswer's).
export const classicRefuses = (request: WorkflowDecisionRequestV1, handler: string): boolean => CLASSIC_ROUTE_HANDLERS.includes(handler) && !classicAdmits(request, handler);

// The user's answer resolved in the job's runner (the file's header). Only under the operation lock.
export async function resolveDecision(ports: WorkflowPorts, continuations: DecisionContinuations, given: Job, answer: DecisionAnswer, arbiter?: ArbiterGrant): Promise<Resolved> {
  if (answer.actor !== 'user' && (answer.actor !== 'arbiter' || arbiter === undefined)) {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request, with sf decision resolve.');
  }
  const job = await ports.store.job(given.workspace, given.ticket);
  const recovery = await validateRecovery(ports, job);
  const { snapshot, store } = recovery;
  const { entry, offer, payload } = checkAnswer(recovery.checkpoint, answer);
  // checkAnswer found the request in it.
  const checkpoint = recovery.checkpoint!;
  await arbiter?.recheck(job, entry);
  const answerInput = { requestId: answer.request, priorHead: answer.head, action: answer.action, payload: answer.payload, actor: answer.actor, at: now(), reason: answer.reason };
  if (entry.continued) {
    // Carried out already: a receipt, or a correction kept as history only. An applied dispute's
    // correction is offered its follow-up (src/execution/workflow-confirmation.ts's offerFollowUp),
    // again on an exact retry: a runner that ended after the correction was recorded left it unoffered.
    const { resolution } = await store.resolveDecisionRequest(answerInput);
    await offerFollowUp(ports, job, entry, resolution);
    return { result: { request_id: answer.request, resolution_id: resolution.id, state: job.state } };
  }
  if (entry.consumed === null && (job.state !== 'needs_human' || (job.error?.code !== DECISION_REQUESTED && !(job.error?.code === HOOK_FAILED && isHookRequest(entry.request))))) {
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
      await refuseWorkPastBudget(ports, job, snapshot, checkpoint, handlerOf(entry.request, consumed.action));
    }
    const { resolution } = await store.resolveDecisionRequest(answerInput);
    const result = { request_id: answer.request, resolution_id: resolution.id, state: job.state };
    if (!again) {
      return { result };
    }
    return continueWith(ports, continuations, job, store, entry.request, consumed, result);
  }
  // Every check of the continuation runs before anything is recorded: a refused answer leaves the
  // request open and the job at its decision stop.
  await recheck(ports, job, snapshot.digest, workflow, entry.request, answer.action);
  // A head whose settlement a cut left applied in place, finished only by its own answer on the current head or its exact repeat (appliedHead).
  const { applied, left } = await appliedHead(ports, job, store, entry, answerInput, payload);
  await checkContinuation(ports, job, offer.handler, left);
  // The last review's triage: the budget guard first (past it, the budget's stop published, nothing recorded), then its settlement checked (the route, the Fix's size, a dismissal the user's).
  const triage = TRIAGE_HANDLERS.includes(offer.handler) ? await settleTriageAtStop(ports, job, snapshot, checkpoint, entry.request, offer.handler, payload, answer.actor) : undefined;
  // Its sibling requests' answers (src/execution/workflow-decision-continue.ts's header), checked too; past the frozen budget nothing
  // of the answer is recorded and the budget stop is published instead, and then the route it goes by is asked.
  const plan = await planSiblings(ports, continuations, job, snapshot, checkpoint, entry, offer.handler, left);
  const { resolution } = applied !== undefined ? { resolution: applied } : await store.resolveDecisionRequest(answerInput, arbiter?.alongside);
  const result = { request_id: answer.request, resolution_id: resolution.id, state: job.state };
  const current = (await store.load())!.decision_requests![answer.request]!;
  if (current.head !== resolution.id || plan.hold) {
    // A receipt of an answer that is no longer the head, or an answer recorded alone while a sibling is unanswered: nothing to carry out.
    return { result };
  }
  return carrySiblings(ports, continuations, job, store, workflow, plan, { entry: current, resolution, handler: offer.handler, ...(triage === undefined ? {} : { triage }) }, result);
}

// An answer's consumption (consumeAnswer, consumeTriage) lives in src/execution/workflow-decision-continue.ts; re-exported for its importers.
export { consumeAnswer, consumeTriage, type InPlace } from './workflow-decision-continue.js';

// The request still holds: of this run and snapshot, its binding still binds its category with the
// action's handler, its evidence reads back with its recorded bytes, an Accept's waived IDs are
// exactly those the stop's classic Accept waives now (acceptWaivedIds), a Skip's or Simplify's
// saved suggestions are those bound, and a follow-up's correction is still the latest answer of its
// applied dispute (followUpHolds), at a stop that is not protected (protectedStop: a failed hook's, a
// guarded step's, an agent's native hold).
export async function recheck(ports: WorkflowPorts, job: Job, digest: string, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, action: string): Promise<void> {
  const bound = decisionBinding(workflow, request.category);
  const handler = handlerOf(request, action);
  if (request.created_at !== job.created_at || request.snapshot_digest !== digest || bound?.name !== request.binding || (handler !== undefined && bound.binding.actions[action] !== handler)) {
    throw refused('The decision request no longer matches the job\'s run or workflow.');
  }
  const held = (await validateRecovery(ports, job)).checkpoint;
  if (!followUpHolds(held?.decision_requests, request)) {
    throw refused('The correction this follow-up was offered for is no longer the latest answer of its dispute.');
  }
  if (request.cause.kind === 'follow_up' && held !== undefined && protectedStop(job, held)) {
    throw refused('A failed hook, a guarded step or an agent\'s hold holds the job: its follow-up is manual; answer that stop first.');
  }
  if ((request.cause.kind === 'last_review_comments' && (await requestProved(ports, job, request)) === undefined) || !hookReceiptProved((await validateRecovery(ports, job)).checkpoint, request) || !(await evidenceIntact(ports.store.jobs.dir(job.workspace, job.ticket), request.evidence)) || !(await refusalProved(ports.store.jobs.dir(job.workspace, job.ticket), request)) || (isGuardedCause(request.cause) && !(await guardedProof(ports.store.jobs.dir(job.workspace, job.ticket), request, (await validateRecovery(ports, job)).checkpoint)))) {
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

// The continuation carried out, the classic route's end and the pickup's resumption live in
// src/execution/workflow-decision-continue.ts.
export { answerRoute, classicRouteEnded, restoredReplay, resumeDecisions, withoutRefused } from './workflow-decision-continue.js';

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
  // A failed hook's Stop the Abort consumed and a cut left undone: carried out from its journal first.
  if (await replayHookAbort(ports, job, checkpoint, owner)) {
    return true;
  }
  // The recovery failure stands: no request writes its hold back over it.
  if (atRecoveryFailure(job)) {
    return false;
  }
  // A follow-up a later correction retired (isPending), and a triage the budget's stop took over (budgetTookOver: that stop stands), hold nothing.
  const entries = Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued && hookReceiptProved(checkpoint, entry.request) && (entry.consumed !== null || (isPending(entry, checkpoint.decision_requests) && !budgetTookOver(checkpoint, entry))));
  const consumedHandler = (entry: DecisionRequestEntry): string | undefined => handlerOf(entry.request, entry.resolutions.find((each) => each.id === entry.consumed)?.action ?? '');
  // A failed hook's request holds at its native hook_failed (its row offers Restart and Abort).
  const atStop = job.state === 'needs_human' && (job.error?.code === DECISION_REQUESTED || (job.error?.code === HOOK_FAILED && entries.some((entry) => isHookRequest(entry.request))));
  // A classic-route answer holds only while the job is at the stop its request saved (or the hold).
  const atSaved = (entry: DecisionRequestEntry): boolean => atStop || (job.state === 'needs_human' && job.error?.code === entry.request.stop_code);
  // A journaled continuation is carried out only by its finalization (resumeDecisions): never marked here.
  const journaled = (entry: DecisionRequestEntry): boolean => checkpoint.continuations?.[`decision:${entry.consumed}`]?.intent !== undefined;
  for (const entry of entries) {
    const handler = entry.consumed === null ? undefined : consumedHandler(entry);
    if (handler !== undefined && CLASSIC_ROUTE_HANDLERS.includes(handler) && !atSaved(entry) && owner && !journaled(entry)) {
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
      await (isHookRequest(entry.request) ? undefined : ports.store.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: decisionMessage(job, entry.request) } }));
      return true;
    }
    if (owner && !journaled(entry)) {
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
  const error = isHookRequest(held.request) ? { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE } : { code: DECISION_REQUESTED, message: decisionMessage(job, held.request) };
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
