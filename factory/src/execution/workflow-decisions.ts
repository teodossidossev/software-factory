// Workflow stops can stage decision requests backed by evidence (ADR 0006, Decision modes).
// The request goes in the checkpoint before its event, and both precede the job's hold.
// Pickup can publish the hold if the runner exits between writes.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { SANDBOX_UNAVAILABLE } from '../session-wrapper.js';
import { refusalProved, WORKFLOW_SANDBOX_STOP } from './agent-holds.js';
import { guardedPrefix, guardedProof, isGuardedCause } from './workflow-guarded-decisions.js';
import { type Job, type JobStore, now, oldRun, TERMINAL_STATES } from '../jobs.js';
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
import { type ClassicPair, stopAction } from './workflow-dispatch.js';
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

export { DECISION_REQUESTED };

export const decisionMessage = (job: Pick<Job, 'workspace' | 'ticket'>, request?: Pick<WorkflowDecisionRequestV1, 'stop_code'> & Partial<Pick<WorkflowDecisionRequestV1, 'cause'>>): string => `${guardedPrefix(request) || (request?.stop_code === SANDBOX_UNAVAILABLE ? `${WORKFLOW_SANDBOX_STOP}. ` : '')}Waiting for a decision: sf decision list ${job.workspace} ${job.ticket}`;

export const CLASSIC_ROUTE_HANDLERS: readonly string[] = ['accept', 'skip', 'simplify', 'retry'];
export const CLASSIC_ROUTES: Readonly<Record<string, { kind: 'accept' | 'simplify' | 'retry'; stops: readonly string[] }>> = {
  accept: { kind: 'accept', stops: ['gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'tests_failed', 'e2e_failed'] },
  skip: { kind: 'accept', stops: ['simplify_offered'] },
  simplify: { kind: 'simplify', stops: ['simplify_offered'] },
  retry: { kind: 'retry', stops: ['tests_unavailable', 'e2e_unavailable', SANDBOX_UNAVAILABLE, BUILTIN_UNAVAILABLE] },
};
const classicAdmits = (request: WorkflowDecisionRequestV1, handler: string): boolean => Object.hasOwn(CLASSIC_ROUTES, handler) && CLASSIC_ROUTES[handler]!.stops.includes(request.stop_code);
const COUNTED_CAPS: readonly string[] = ['edge_cap', 'iteration_cap', 'cost_cap'];

const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);

export { checkAnswer, checkContinuation, checkDecisionAuthority, type DecisionAuthority, issueDecisionAuthority } from './workflow-confirmation.js';

function classify(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, reason: StopReason): { category: DecisionCategory; allowed: string[]; cause: DecisionCause } | undefined {
  if (reason.code === 'edge_cap' || reason.code === 'iteration_cap') {
    const used = reason.code === 'edge_cap' ? checkpoint.counters.edgeUses[reason.edgeIndex] ?? 0 : checkpoint.counters.iterations;
    return { category: 'cap_reached', allowed: ['stop'], cause: { kind: 'cap', code: reason.code, limit: reason.cap, used, waived_ids: [] } };
  }
  return reason.code === 'cost_cap' ? costCapCause(checkpoint, workflow, { ...reason, code: 'cost_cap' }) : undefined;
}

// Implementer session and turn failures qualify only with a bound execution_error.
const NATIVE_CODES = ['iteration_limit', 'gate_rounds', 'gate_budget', 'review_churn', 'simplify_offered', 'escalated', 'review_disputed', 'tests_unavailable', 'e2e_unavailable', 'execution_error', 'session_failed', 'turn_failed'] as const;

// Without an explicit origin, the request belongs to the attempt at the cursor.
export type Classified = { category: DecisionCategory; allowed: string[]; cause: DecisionCause; requiredIds?: string[]; extra?: DecisionEvidence[]; origin?: DecisionOrigin };

// An incomplete capture or an unreadable cited result cannot prove a stop.
async function stoppedRound(jobs: JobStore, job: Job, code: string): Promise<{ round: ReviewRoundInputV1; extra: DecisionEvidence[] } | undefined> {
  const captured = await latestRound(jobs, job).catch(() => undefined);
  if (captured === undefined || captured.round.classic?.code !== code || !captured.complete) {
    return undefined;
  }
  const cited = await Promise.all(Object.values(captured.citedPaths).map(async (path) => ({ path, read: await readOwnEvidence(join(jobs.dir(job.workspace, job.ticket), path)).catch(() => undefined) })));
  return cited.some((each) => each.read === undefined) ? undefined
    : { round: captured.round, extra: [{ path: captured.path, sha256: captured.sha256 }, ...cited.map((each) => ({ path: each.path, sha256: each.read!.sha256 }))] };
}

// The capture must show the round used the claim's frozen limit, even if the setting matches it.
async function roundUnder(jobs: JobStore, job: Job, code: string, name: keyof ReviewLimits): ReturnType<typeof stoppedRound> {
  const stopped = await stoppedRound(jobs, job, code);
  return stopped !== undefined && provesLimit(stopped.round.policy, name) ? stopped : undefined;
}

async function classifyNative(ports: WorkflowPorts, job: Job, payload: FrozenLimits, checkpoint: WorkflowCheckpointV1, code: string): Promise<Classified | undefined> {
  const { jobs } = ports.store;
  if (code === 'iteration_limit' || code === 'review_churn' || code === 'gate_rounds') {
    // Fix only asks to stage iteration_limit when it used the frozen limit. For the round stops,
    // check the capture so a stop based on workspace settings cannot stage a request.
    const name = code === 'gate_rounds' ? 'stalled_gate_rounds' : 'stalled_review_rounds';
    const limit = frozenLimit(payload, name);
    const stopped = limit === undefined || code === 'iteration_limit' ? undefined : await roundUnder(jobs, job, code, name);
    if (limit === undefined || (code !== 'iteration_limit' && stopped === undefined)) {
      return undefined;
    }
    // Count the stopped gate round too. Its Fix never ran, so the saved count excludes it.
    const used = code === 'gate_rounds' ? stopped!.round.policy.gate_stalled + 1 : job.stalled_fixes ?? 0;
    return used < limit ? undefined
      : { category: 'cap_reached', allowed: ['stop', 'accept'], ...(stopped === undefined ? {} : { extra: stopped.extra }), cause: { kind: 'cap', code, limit, used, waived_ids: await waivedNow(ports, job, code) } };
  }
  if (code === 'gate_budget') {
    const stopped = await roundUnder(jobs, job, code, 'gate_token_budget');
    const budget = stopped === undefined ? undefined : await postReviewBudget(jobs, job, frozenLimit(payload, 'gate_token_budget')).catch(() => undefined);
    // Both checks must prove the same capture. Its hash is first in each evidence list.
    return budget === undefined || budget.extra[0]!.sha256 !== stopped!.extra[0]!.sha256 ? undefined
      : { category: 'cap_reached', allowed: ['stop', 'accept'], extra: budget.extra, cause: { kind: 'cap', code, limit: budget.limit, used: budget.used, waived_ids: await waivedNow(ports, job, code) } };
  }
  if (code === 'simplify_offered') {
    const record = await jobs.readSimplify(job.workspace, job.ticket, job.iteration).catch(() => undefined);
    const ref = record !== undefined && 'suggestions' in record ? record.result_attempt : undefined;
    const sidecar = ref === undefined ? undefined : await readOwnEvidence(join(jobs.dir(job.workspace, job.ticket), ref.path)).catch(() => undefined);
    return ref === undefined || sidecar === undefined ? undefined : {
      category: 'simplify_offered', allowed: ['skip', 'simplify'], extra: [{ path: ref.path, sha256: sidecar.sha256 }],
      cause: { kind: 'simplify', attempt: ref.id, suggestions: (record as { suggestions: unknown[] }).suggestions.length, suggestions_sha256: canonicalSha256((record as { suggestions: unknown[] }).suggestions), waived_ids: [] },
    };
  }
  if (code === 'escalated') {
    const ids = (await readLedger(ports, job)).filter((entry) => entry.status === 'escalated').map((entry) => entry.id);
    return ids.length === 0 ? undefined : { category: 'reviewer_dispute', allowed: ['settle_findings', 'rerun_review'], cause: { kind: 'dispute', code, ledger_ids: ids }, requiredIds: ids };
  }
  if (code === 'review_disputed') {
    // Use the round's saved ledger so later edits cannot change which entries caused the stop.
    const stopped = await stoppedRound(jobs, job, code);
    const contested = stopped === undefined ? [] : (stopped.round.ledger.proposed ?? stopped.round.ledger.before).filter((entry) => entry.status === 'contested').map((entry) => entry.id);
    return stopped === undefined || contested.length === 0 ? undefined : {
      category: 'reviewer_dispute', allowed: ['settle_findings', 'rerun_review'], cause: { kind: 'dispute', code, ledger_ids: contested }, requiredIds: contested, extra: stopped.extra,
    };
  }
  if (code === 'tests_unavailable' || code === 'e2e_unavailable') {
    const record = await jobs.readTests(job.workspace, job.ticket, job.iteration, code === 'e2e_unavailable' ? 'e2e' : 'tests').catch(() => undefined);
    const unavailable = record?.outcome === 'unavailable' || (record?.outcome === 'accepted_failing' && record.accepted_from === 'unavailable');
    return unavailable ? { category: 'infrastructure_error', allowed: ['retry', 'stop'], cause: { kind: 'infrastructure', code } } : undefined;
  }
  const ref = checkpoint.position.attempt === null ? undefined : checkpoint.attempts[checkpoint.position.attempt]?.resultRef;
  const own = ref?.step === 'implementer' ? await readBoundResult(jobs.dir(job.workspace, job.ticket), ref) : undefined;
  return own !== undefined && (own as { implementer?: { outcome?: string } }).implementer?.outcome === 'execution_error'
    ? { category: 'infrastructure_error', allowed: ['stop'], cause: { kind: 'infrastructure', code: 'execution_error' } } : undefined;
}

// Use the originating E2E attempt, which may be a join child.
// The comparison file must match the hash saved on that attempt.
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

function proofSpec(cause: DecisionCause): { steps: readonly string[]; status?: string } | undefined {
  switch (cause.kind) {
    case 'cap':
      // A clean verdict can exceed the gate budget too.
      return (REVIEW_CAP_CODES as readonly string[]).includes(cause.code) ? { steps: ['claude_review', 'codex_gate'], ...(cause.code === 'gate_budget' ? {} : { status: 'findings' }) } : undefined;
    case 'simplify':
      return { steps: ['simplify'] };
    case 'dispute':
      return cause.code === 'escalated' ? { steps: ['implementer'] } : { steps: ['claude_review', 'codex_gate'], status: 'findings' };
    case 'infrastructure':
      return cause.code === 'tests_unavailable' ? { steps: ['tests'], status: 'needs_human' } : cause.code === 'e2e_unavailable' ? { steps: ['e2e'], status: 'needs_human' }
        : cause.code === 'execution_error' ? { steps: ['implementer'], status: 'fail' } : { steps: [] };
    case 'last_review_comments':
      // Last-review triage has its own proof in requestProved.
      return undefined;
    case 'follow_up':
      return undefined;
  }
}

// Read every bound result at the cursor and in its join, including descendants.
// Any unreadable binding invalidates the evidence. Only a counted cap can omit a proving result.
export async function evidenceFor(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, cause: DecisionCause, counted: boolean): Promise<DecisionEvidence[] | undefined> {
  const attempt = checkpoint.position.attempt;
  const joined = attempt === null ? undefined : checkpoint.joins?.[attempt];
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

export async function hasRequestEvent(ports: WorkflowPorts, job: Job, id: string): Promise<boolean> {
  const text = await readFile(ports.store.jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.includes(`"request_id":"${id}"`);
}

export async function appendRequestEvent(ports: WorkflowPorts, job: Job, entry: Pick<DecisionRequestEntry, 'request' | 'head'>): Promise<void> {
  if (!(await hasRequestEvent(ports, job, entry.request.id))) {
    const { request } = entry;
    await ports.store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'decision_requested', request_id: request.id, category: request.category, head: entry.head, stop_code: request.stop_code });
  }
}

// Call under the operation lock in the runner. A supplied cause brings its own evidence.
// An inconclusive E2E comparison without proof keeps its stop and skips native classification.
// The caller uses the original stop when this returns undefined, including on republication.
export async function decisionRequestFor(ports: WorkflowPorts, job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, error: ClassicPair, given?: Classified): Promise<ClassicPair | undefined> {
  // What a request offers needs a change or an Implementer, and before the first change there is neither.
  if (job.state === 'running_step' || job.paused?.from === 'running_step') {
    return undefined;
  }
  const counted = COUNTED_CAPS.includes(decision.reason.code);
  if (!counted && given === undefined && !(NATIVE_CODES as readonly string[]).includes(error.code)) {
    return undefined;
  }
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  if (checkpoint === undefined) {
    return undefined;
  }
  const workflow = snapshot.payload.workflow;
  const compared = given === undefined && decision.reason.code === 'e2e_baseline_inconclusive';
  given = compared ? await comparisonCause(ports, job, workflow, checkpoint) : given;
  if (compared && given === undefined) {
    return undefined;
  }
  // Prefer the proved review cap to the edge counter so the request can offer Accept.
  const reviewCap = decision.reason.code === 'edge_cap' && error.code === 'iteration_limit';
  const native = given === undefined && (!counted || reviewCap) ? await classifyNative(ports, job, snapshot.payload, checkpoint, error.code) : undefined;
  const byCount = counted && (native === undefined || (await evidenceFor(ports, job, checkpoint, native.cause, false)) === undefined);
  const classified: Classified | undefined = given ?? (byCount ? classify(checkpoint, workflow, decision.reason) : native);
  const bound = classified === undefined ? undefined : decisionBinding(workflow, classified.category);
  const allowed = classified?.category === 'infrastructure_error' && classified.cause.kind === 'infrastructure' && classified.cause.code === 'execution_error' ? ['stop'] : classified?.allowed ?? [];
  const e2eRetry = classified?.cause.kind === 'infrastructure' && classified.cause.code === 'e2e_unavailable' ? await retryOffered(ports, job, snapshot.payload, checkpoint) : true;
  const offers = (bound === undefined ? [] : offersFor(bound.binding, allowed, classified!.requiredIds ?? [])).filter((offer) => e2eRetry || offer.handler !== 'retry');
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
  // Store the request before its event so pickup can restore a hold whose event is missing.
  await withLock(decisionLockPath(ports.settings.config.stateDir, job), async () => {
    await store.stageDecisionRequest(request);
    await appendRequestEvent(ports, job, { request, head: null });
  });
  stagedHooks.get(ports.store.jobs.dir(job.workspace, job.ticket))?.();
  return { code: DECISION_REQUESTED, message: decisionMessage(job, request) };
}

// Staging wakes the arbiter. The arbiter checks for a published hold before admitting work.
export const stagedHooks = new Map<string, () => void>();

// The mutation guard exempts a command carrying out its own decision in this process.
export const carryingDecisions = new Set<string>();

// Prevent the runner from staging a request between the server's pending check and file write.
// The server takes this lock after entering its file section. The runner stages without one.
const decisionLockPath = (stateDir: string, job: Pick<Job, 'workspace' | 'ticket'>): string => join(stateDir, 'locks', `decision-${job.workspace}-${job.ticket}.lock`);

export function withDecisionLock<T>(stateDir: string, job: Pick<Job, 'workspace' | 'ticket'>, work: () => Promise<T>): Promise<T> {
  return withLock(decisionLockPath(stateDir, job), work);
}

// The caller releases the lock.
export async function holdDecisionLock(stateDir: string, job: Pick<Job, 'workspace' | 'ticket'>): Promise<HeldLock> {
  for (;;) {
    const taken = await tryLock(decisionLockPath(stateDir, job));
    if ('held' in taken) {
      return taken.held;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Call under the operation lock. Invalid recovery data leaves the original stop in force.
// Pickup reports the recovery failure separately. Other errors propagate.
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

export async function unfinishedDecisions(ports: WorkflowPorts, job: Job): Promise<DecisionRequestEntry[]> {
  if (oldRun(job) || TERMINAL_STATES.includes(job.state) || !existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return [];
  }
  const { checkpoint } = await validateRecovery(ports, job);
  const record = (entry: DecisionRequestEntry): ContinuationRecord | undefined => (entry.consumed === null ? undefined : checkpoint?.continuations?.[`decision:${entry.consumed}`]);
  // Let a command act on its own request once its journal or in-process marker is present.
  // For a command without a journal, leaving the decision hold releases the guard.
  const carried = (entry: DecisionRequestEntry): boolean => record(entry)?.route === 'classic' && (record(entry)!.intent !== undefined
    ? journalOf(job)?.key === `decision:${entry.consumed}` || carryingDecisions.has(`decision:${entry.consumed}`) : job.error?.code !== DECISION_REQUESTED);
  const retired = (entry: DecisionRequestEntry): boolean => entry.consumed === null && (!isPending(entry, checkpoint?.decision_requests) || budgetTookOver(checkpoint!, entry));
  return checkpoint === undefined ? [] : Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued && !carried(entry) && !retired(entry));
}

const atRecoveryFailure = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === RECOVERY_INVALID;

// Takes no lock. Callers may hold the operation lock or the decision lock.
// Invalid recovery data leaves only the published stop in force.
// Pass continuing for the continuation itself or for an action queued behind reconciliation.
// At hook_failed, Restart bypasses its own unanswered hook request.
export async function refusePendingDecision(ports: WorkflowPorts, job: Job, continuing = false, intent?: 'restart'): Promise<void> {
  if (TERMINAL_STATES.includes(job.state) || oldRun(job)) {
    return;
  }
  const invalidAsNone = (error: unknown): never[] => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return [];
    }
    throw error;
  };
  const unfinished = atRecoveryFailure(job) ? [] : (await unfinishedDecisions(ports, job).catch(invalidAsNone)).filter((entry) => intent !== 'restart' || !restartExempt(job, entry));
  checkNoPendingDecision(job, unfinished.length);
  if (intent !== 'restart') {
    refuseAtHookStop(job);
  }
  if (!continuing && (await unreconciled(ports, job).catch(invalidAsNone)).length > 0) {
    throw new FactoryError('invalid_state', 'A command of this job is not carried out yet: its runner reconciles it first, then takes the next command. Only Abort and Reset change the job meanwhile.');
  }
}

export interface PendingDecision {
  id: string;
  category: DecisionCategory;
  head: string | null;
  offers: { action: string; payload: WorkflowDecisionRequestV1['offers'][number]['payload'] }[];
  comments?: Array<{ id: string; text: string; path: string | null; line: number | null }>;
}

// Show triage comments only from the verified review, with its redacted text and original order.
export async function listDecisions(ports: WorkflowPorts, job: Job): Promise<PendingDecision[]> {
  return Promise.all((await unfinishedDecisions(ports, job)).map(async (entry) => {
    const review = entry.request.cause.kind === 'last_review_comments' ? await requestProved(ports, job, entry.request) : undefined;
    return {
      id: entry.request.id, category: entry.request.category, head: entry.head,
      offers: entry.request.offers.filter((offer) => !classicRefuses(entry.request, offer.handler)).map((offer) => ({ action: offer.action, payload: offer.payload })),
      ...(review !== undefined ? { comments: review.comments.map(({ id, text, path, line }) => ({ id, text, path, line })) } : {}),
    };
  }));
}

export interface DecisionAnswer {
  request: string;
  // The head the answer was based on. Null means the caller saw no prior answer.
  head: string | null;
  action: string;
  payload: unknown;
  reason: string;
  actor: string;
}

export interface Resolved {
  result: { request_id: string; resolution_id: string; state: Job['state'] };
  // Set requestId when a sibling request supplies the command that runs.
  classic?: { key: string; kind: 'accept' | 'simplify' | 'retry'; requestId?: string };
}

export const causeCode = (cause: DecisionCause): string => (cause.kind === 'simplify' ? 'simplify_offered' : cause.kind === 'last_review_comments' ? cause.kind
  : cause.kind === 'follow_up' ? FOLLOW_UP_CODE : cause.code);
export const FOLLOW_UP_CODE = 'decision_follow_up';

export interface DecisionContinuations extends TriageContinuations {
  publish(job: Job, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision): Promise<Job>;
}

export { acceptWaivedIds, gateItemId };

// Only the runner's arbiter supplies a grant. It rechecks under the operation lock.
// Its records are written in the same checkpoint replacement as the resolution.
export interface ArbiterGrant {
  recheck(job: Job, entry: DecisionRequestEntry): Promise<void>;
  alongside(next: WorkflowCheckpointV1, resolution: WorkflowDecisionResolution): void;
}

const readLedger = (ports: WorkflowPorts, job: Job): Promise<LedgerEntry[]> => ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []);

async function waivedNow(ports: WorkflowPorts, job: Job, code: string): Promise<string[]> {
  const gate = await ports.store.jobs.readGate(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  return acceptWaivedIds(await readLedger(ports, job), code, gate, job.iteration);
}

async function suggestionsDigest(ports: WorkflowPorts, job: Job): Promise<string> {
  const simplify = await ports.store.jobs.readSimplify(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  return canonicalSha256(simplify !== undefined && 'suggestions' in simplify ? simplify.suggestions : []);
}

const handlerOf = (request: WorkflowDecisionRequestV1, action: string): string | undefined => request.offers.find((offer) => offer.action === action)?.handler;
export const classicRefuses = (request: WorkflowDecisionRequestV1, handler: string): boolean => CLASSIC_ROUTE_HANDLERS.includes(handler) && !classicAdmits(request, handler);

// Call in the runner under the operation lock.
// Save consumption with the continuation record so pickup can resume the answer.
export async function resolveDecision(ports: WorkflowPorts, continuations: DecisionContinuations, given: Job, answer: DecisionAnswer, arbiter?: ArbiterGrant): Promise<Resolved> {
  if (answer.actor !== 'user' && (answer.actor !== 'arbiter' || arbiter === undefined)) {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request, with sf decision resolve.');
  }
  const job = await ports.store.job(given.workspace, given.ticket);
  const recovery = await validateRecovery(ports, job);
  const { snapshot, store } = recovery;
  const { entry, offer, payload } = checkAnswer(recovery.checkpoint, answer);
  const checkpoint = recovery.checkpoint!;
  await arbiter?.recheck(job, entry);
  const answerInput = { requestId: answer.request, priorHead: answer.head, action: answer.action, payload: answer.payload, actor: answer.actor, at: now(), reason: answer.reason };
  if (entry.continued) {
    // Retry offering a follow-up even for an exact repeat. A crash may have left the
    // correction recorded without its follow-up.
    const { resolution } = await store.resolveDecisionRequest(answerInput);
    await offerFollowUp(ports, job, entry, resolution);
    return { result: { request_id: answer.request, resolution_id: resolution.id, state: job.state } };
  }
  if (entry.consumed === null && (job.state !== 'needs_human' || (job.error?.code !== DECISION_REQUESTED && !(job.error?.code === HOOK_FAILED && isHookRequest(entry.request))))) {
    throw refused(`A decision is resolved at its stop (needs_human with ${DECISION_REQUESTED}); the job is ${job.state}.`);
  }
  const workflow = snapshot.payload.workflow;
  if (entry.consumed !== null) {
    // Only the consumed action and payload can resume its continuation.
    // Other answers on the current head go into history without changing the head.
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
  // A refusal before recording leaves the request open for another answer.
  await recheck(ports, job, snapshot.digest, workflow, entry.request, answer.action);
  // Only the applied head's action and payload can finish a settlement left in the ledger.
  const { applied, left } = await appliedHead(ports, job, store, entry, answerInput, payload);
  await checkContinuation(ports, job, offer.handler, left);
  const triage = TRIAGE_HANDLERS.includes(offer.handler) ? await settleTriageAtStop(ports, job, snapshot, checkpoint, entry.request, offer.handler, payload, answer.actor) : undefined;
  // Check the budget before the route. A budget refusal publishes its own stop.
  const plan = await planSiblings(ports, continuations, job, snapshot, checkpoint, entry, offer.handler, left);
  const { resolution } = applied !== undefined ? { resolution: applied } : await store.resolveDecisionRequest(answerInput, arbiter?.alongside);
  const result = { request_id: answer.request, resolution_id: resolution.id, state: job.state };
  const current = (await store.load())!.decision_requests![answer.request]!;
  if (current.head !== resolution.id || plan.hold) {
    // The answer is recorded at once. Its request stays open if a sibling is unanswered.
    return { result };
  }
  return carrySiblings(ports, continuations, job, store, workflow, plan, { entry: current, resolution, handler: offer.handler, ...(triage === undefined ? {} : { triage }) }, result);
}

export { consumeAnswer, consumeTriage, type InPlace } from './workflow-decision-continue.js';

// Refuse Accept if the findings it would waive differ from the request's list.
// Refuse Skip or Simplify if the saved suggestions changed after the request was staged.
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

export { answerRoute, classicRouteEnded, restoredReplay, resumeDecisions, withoutRefused } from './workflow-decision-continue.js';

// Invalid recovery data leaves the job at its published stop. Other errors propagate.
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

// Recheck after the runner stops. If it staged a request in the meantime, publish
// the hold and refuse the caller's mutation.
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

// Call under the operation lock before replay. A crash may leave a request without its hold.
// A consumed command can hold again at its saved stop. Only the runner may mark it continued.
// Journaled commands are finalized by replay.
export async function restoreDecisionHold(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, owner = true): Promise<boolean> {
  // Replay an interrupted Abort of a failed hook before restoring any hold.
  if (await replayHookAbort(ports, job, checkpoint, owner)) {
    return true;
  }
  if (atRecoveryFailure(job)) {
    return false;
  }
  const entries = Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued && hookReceiptProved(checkpoint, entry.request) && (entry.consumed !== null || (isPending(entry, checkpoint.decision_requests) && !budgetTookOver(checkpoint, entry))));
  const consumedHandler = (entry: DecisionRequestEntry): string | undefined => handlerOf(entry.request, entry.resolutions.find((each) => each.id === entry.consumed)?.action ?? '');
  const atStop = job.state === 'needs_human' && (job.error?.code === DECISION_REQUESTED || (job.error?.code === HOOK_FAILED && entries.some((entry) => isHookRequest(entry.request))));
  const atSaved = (entry: DecisionRequestEntry): boolean => atStop || (job.state === 'needs_human' && job.error?.code === entry.request.stop_code);
  const journaled = (entry: DecisionRequestEntry): boolean => checkpoint.continuations?.[`decision:${entry.consumed}`]?.intent !== undefined;
  for (const entry of entries) {
    const handler = entry.consumed === null ? undefined : consumedHandler(entry);
    if (handler !== undefined && CLASSIC_ROUTE_HANDLERS.includes(handler) && !atSaved(entry) && owner && !journaled(entry)) {
      // Leaving the saved stop counts as completion, even if another command moved the job on.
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
      await ports.store.transition(job, 'needs_human', 'publish', error);
      break;
    case 'verdict':
      await ports.store.transition(job, 'needs_human', 'verdict', error);
      break;
    case 'mr_turn_end':
      await ports.store.transition(job, 'needs_human', 'mr_turn_end', error);
      break;
    default:
      await ports.store.jobs.write({ ...job, error });
  }
  return true;
}
