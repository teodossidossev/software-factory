// Triage lets the user dismiss last-review comments or send selected comments to a Fix.
// The answer completes the builtin, so the step takes no hooks.
// See ADR 0006, Last-review triage.
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import { formatLastReviewTriageFix, type TriageComment, triageFixText } from '../last-review-choices.js';
import { readLastReviewResult } from '../review-result-store.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { DecisionPayload } from '../workflow-decision-policy.js';
import { decisionBinding } from '../workflow-decision-policy.js';
import type { DecisionCause, DecisionRequestEntry, WorkflowDecisionRequestV1, WorkflowDecisionResolution } from '../workflow-decision-records.js';
import { evaluateSequential, type StopReason, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { place } from '../workflow-graph.js';
import { isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { builtinStop, runLiveBuiltin } from './workflow-builtin-guards.js';
import { stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { checkpointStore, contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { EffectiveCaps } from '../workflow-budget.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import { admittedOrHeld, finishHeldBudgetStop, heldStopPublished, refuseAtHeldStop, refuseWorkPastBudget } from './workflow-budget.js';
import { DECISION_REQUESTED } from './workflow-decisions.js';

export const LAST_REVIEW_COMMENTS = 'last_review_comments';
export const TRIAGE_HANDLERS: readonly string[] = ['select_comments', 'dismiss_comments'];
export type TriageCause = Extract<DecisionCause, { kind: 'last_review_comments' }>;

export type VerifiedReview = { comments: TriageComment[]; cause: TriageCause; iteration: number };
export type TriageRead = VerifiedReview | { missing: string };

export const stepWithHandler = (workflow: EffectiveWorkflow, handler: string): string | undefined =>
  place(workflow.flow).map((placed) => placed.node).find((node) => !isGroup(node) && stepHandler(workflow, node.id) === handler)?.id;

// Attempts are stored in start order. After dismissal, replay MR preparation if the commit has
// yet to start. Once a commit attempt exists after the dismissal, Retry uses the saved MR text.
export function dismissedToCommit(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): boolean {
  const last = checkpoint.decisions.last;
  const { stepId } = checkpoint.position;
  if (last === null || !last.id.startsWith('decision:') || stepHandler(workflow, last.decision.source.stepId) !== 'last_review_triage' || stepHandler(workflow, stepId) !== 'commit') {
    return false;
  }
  const attempts = Object.entries(checkpoint.attempts);
  return !attempts.slice(attempts.findIndex(([id]) => id === last.decision.source.attempt) + 1).some(([, attempt]) => attempt.stepId === stepId);
}

export const commitDue = (workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): boolean =>
  checkpoint.position.attempt === null && stepHandler(workflow, checkpoint.position.stepId) === 'commit';

function boundReview(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1) {
  const stepId = stepWithHandler(workflow, 'last_review');
  const result = stepId === undefined ? undefined : checkpoint.results[stepId];
  const record = result === undefined ? undefined : checkpoint.attempts[result.attempt];
  const ref = record?.resultRef;
  return result?.status !== 'pass' || record?.disposition !== 'completed' || ref?.step !== 'last_review' || record.adapterAttempt !== ref.attempt || record.stepId !== stepId ? undefined : { result, ref };
}

export function lastReviewTriageDue(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): boolean {
  return decisionBinding(workflow, 'last_review_comments') !== undefined && boundReview(workflow, checkpoint) !== undefined;
}

// Return a reason when review proof is missing or fails verification.
// If last-review.json parses to null or a primitive, this call can reject.
export async function verifiedReview(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, digest: string, workflow: EffectiveWorkflow): Promise<TriageRead> {
  const bound = boundReview(workflow, checkpoint);
  if (bound === undefined || bound.ref.iteration !== job.iteration) {
    return { missing: 'no passing last review of this iteration is bound' };
  }
  return provedAttempt(ports, job, checkpoint, digest, workflow, bound.result.attempt);
}

// A Fix clears current results, so replay uses the completed attempt named in the request.
// Publish the result first. Before last-review.json names it, the result cannot prove the review.
// Read the result from its canonical path, rejecting linked files and checking the bound digest.
async function provedAttempt(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, digest: string, workflow: EffectiveWorkflow, attempt: string): Promise<TriageRead> {
  if (checkpoint.workspace !== job.workspace || checkpoint.ticket !== job.ticket || checkpoint.created_at !== job.created_at || checkpoint.snapshot_digest !== digest) {
    return { missing: 'the checkpoint is not of this run and snapshot' };
  }
  const record = Object.hasOwn(checkpoint.attempts, attempt) ? checkpoint.attempts[attempt]! : undefined;
  const ref = record?.resultRef;
  if (record?.disposition !== 'completed' || record.stepId !== stepWithHandler(workflow, 'last_review') || ref?.step !== 'last_review' || record.adapterAttempt !== ref.attempt) {
    return { missing: 'no passing last review is bound to the attempt' };
  }
  const { jobs } = ports.store;
  const review = await jobs.readLastReview(job.workspace, job.ticket, ref.iteration).catch(() => undefined);
  const saved = review !== undefined && 'comments' in review ? review.result_attempt : undefined;
  if (saved === undefined || saved.id !== ref.attempt || saved.path !== ref.path) {
    return { missing: 'the last review\'s record does not name the bound publication' };
  }
  const read = await readLastReviewResult(jobs.dir(job.workspace, job.ticket), ref.iteration, ref.attempt, ref.sha256);
  if (read === undefined) {
    return { missing: 'the bound result does not read back as a passing last review' };
  }
  // Use the publication's scrubbed findings as the comments in the request and its Fix.
  const comments = read.result.findings.map((finding, index): TriageComment => ({ id: `C${index + 1}`, text: finding.text, path: finding.path, line: finding.line }));
  return { comments, iteration: ref.iteration, cause: { kind: 'last_review_comments', review_attempt: attempt, path: ref.path, sha256: read.sha256 } };
}

// A budget stop at the request's origin supersedes the unanswered request as soon as it is staged.
// Use the last applied decision only when no decision is staged.
export function budgetStopOver(checkpoint: WorkflowCheckpointV1, entry: DecisionRequestEntry): { id: string; source: WorkflowDecision['source']; reason: StopReason } | undefined {
  const last = checkpoint.decisions.pending ?? checkpoint.decisions.last;
  const decision = last?.decision;
  const origin = entry.request.origin;
  if (entry.consumed !== null || entry.request.cause.kind !== 'last_review_comments' || last === null || !last.id.startsWith('budget:') || decision?.kind !== 'needs_human'
    || !['cost_cap', 'usage_incomplete'].includes(decision.reason.code) || decision.source.stepId !== origin.step_id || decision.source.attempt !== origin.attempt || decision.source.iterations !== origin.iterations) {
    return undefined;
  }
  return { id: last.id, source: decision.source, reason: decision.reason };
}

export const budgetTookOver = (checkpoint: WorkflowCheckpointV1, entry: DecisionRequestEntry): boolean => budgetStopOver(checkpoint, entry) !== undefined;

export async function triageOutstanding(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1 | undefined): Promise<string[]> {
  if (checkpoint === undefined || job.state !== 'needs_human') {
    return [];
  }
  const keys: string[] = [];
  for (const entry of Object.values(checkpoint.decision_requests ?? {})) {
    const resolution = entry.consumed === null || entry.continued ? undefined : entry.resolutions.find((each) => each.id === entry.consumed);
    const handler = resolution === undefined ? undefined : entry.request.offers.find((offer) => offer.action === resolution.action)?.handler;
    const over = budgetStopOver(checkpoint, entry);
    if (handler !== undefined && TRIAGE_HANDLERS.includes(handler)) {
      keys.push(`decision:${resolution!.id}`);
    } else if (over !== undefined && !(await heldStopPublished(ports, job, checkpoint, over))) {
      keys.push(over.id);
    }
  }
  return keys;
}

// Recheck the request against the saved review attempt. The path, digest and offered comment IDs
// must match so the answer applies to the same evidence.
export async function requestProved(ports: WorkflowPorts, job: Job, request: WorkflowDecisionRequestV1): Promise<VerifiedReview | undefined> {
  const { snapshot, checkpoint } = await validateRecovery(ports, job).catch(() => ({ snapshot: undefined, checkpoint: undefined }));
  if (snapshot === undefined || checkpoint === undefined || request.cause.kind !== 'last_review_comments' || request.workspace !== job.workspace || request.ticket !== job.ticket
    || request.created_at !== job.created_at || request.snapshot_digest !== snapshot.digest) {
    return undefined;
  }
  const read = await provedAttempt(ports, job, checkpoint, snapshot.digest, snapshot.payload.workflow, request.cause.review_attempt);
  const known = request.offers.find((offer) => offer.payload.type === 'string_array')?.payload;
  const ids = known?.type === 'string_array' ? known.known_ids : undefined;
  const cause = request.cause;
  return 'missing' in read || read.cause.review_attempt !== cause.review_attempt || read.cause.path !== cause.path || read.cause.sha256 !== cause.sha256
    || (ids !== undefined && ids.join(',') !== read.comments.map((each) => each.id).join(',')) ? undefined : read;
}

async function readTriage(ports: WorkflowPorts, job: Job, iteration: number): Promise<TriageRead> {
  if (iteration !== job.iteration) {
    return { missing: 'the triage was asked for another iteration' };
  }
  const { snapshot, checkpoint } = await validateRecovery(ports, job).catch(() => ({ snapshot: undefined, checkpoint: undefined }));
  return snapshot === undefined || checkpoint === undefined ? { missing: 'the recovery data does not verify' } : verifiedReview(ports, job, checkpoint, snapshot.digest, snapshot.payload.workflow);
}

// Missing proof stops delivery before the commit. Retry runs the last review again.
export async function triageStep(ports: WorkflowPorts, job: Job): Promise<{ status: 'pass' | 'needs_human'; classic?: { code: string; message: string }; hold?: VerifiedReview }> {
  const outcome = await runLiveBuiltin(ports, job, 'last_review_triage', { last_review_triage: (current, iteration) => readTriage(ports, current, iteration) }, { iteration: job.iteration });
  if (outcome.kind === 'refused') {
    return { status: 'needs_human', classic: await builtinStop(ports, job, outcome) };
  }
  const read: TriageRead = outcome.kind === 'done' ? (outcome.value as TriageRead) : { missing: outcome.kind === 'classic' ? 'the workflow has no last-review triage step' : 'the triage\'s attempt is no longer current' };
  if ('missing' in read) {
    const message = `The last review of iteration ${job.iteration} cannot be verified (${read.missing}), so nothing is committed. Retry runs the last review again with the MR preparation.`;
    return { status: 'needs_human', classic: { code: 'last_review_failed', message } };
  }
  return read.comments.length === 0 ? { status: 'pass' } : { status: 'needs_human', hold: read };
}

// Stage the request before publishing the hold so pickup can restore it after a crash.
// Keep the triage attempt active until the answer completes it.
export async function triageHold(ports: WorkflowPorts, job: Job, review: VerifiedReview, stage: (decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, error: { code: string; message: string }, given: {
  category: 'last_review_comments'; allowed: string[]; cause: TriageCause; requiredIds: string[]; extra: Array<{ path: string; sha256: string }>;
}) => Promise<{ code: string; message: string } | undefined>): Promise<Job> {
  const { checkpoint } = await validateRecovery(ports, job);
  const position = positionOf(checkpoint!);
  const decision: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: position, findings: [], iterationDelta: 0, kind: 'needs_human', at: position.stepId, reason: { code: 'result_needs_human' } };
  const count = review.comments.length;
  const error = { code: LAST_REVIEW_COMMENTS, message: `The last review of iteration ${review.iteration} left ${count} comment${count === 1 ? '' : 's'}: choose those to fix, or dismiss them.` };
  const staged = await stage(decision, error, {
    category: 'last_review_comments', allowed: [...TRIAGE_HANDLERS], cause: review.cause, requiredIds: review.comments.map((each) => each.id), extra: [{ path: review.cause.path, sha256: review.cause.sha256 }],
  });
  // The transition table test looks for core.transition calls.
  const core = ports.store;
  return core.transition(job, 'needs_human', 'mr_turn_end', staged ?? error);
}

export interface TriageSettlement {
  result: WorkflowResult;
  facts: Record<string, boolean>;
  decision: WorkflowDecision;
  clear: string[];
  fix?: string;
}

// The evaluator must route a selection to Fix and a dismissal to Commit.
// A refused route or a Fix longer than the message limit leaves the request open.
export function triageSettlement(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, handler: string, payload: DecisionPayload, review: VerifiedReview, budget?: EffectiveCaps): TriageSettlement {
  const position = positionOf(checkpoint);
  const attempt = position.attempt;
  if (position.stepId !== request.origin.step_id || attempt === null || attempt !== request.origin.attempt || checkpoint.attempts[attempt]?.disposition !== 'active') {
    throw new FactoryError('invalid_state', 'The last review\'s triage is no longer at its step.');
  }
  const select = handler === 'select_comments';
  const chosen = select ? review.comments.filter((each) => (payload as string[]).includes(each.id)) : [];
  const fix = select ? triageFixText(review.iteration, chosen) : undefined;
  if (fix !== undefined && !fix.ok) {
    throw new FactoryError('invalid_content', `The chosen comments make a Fix of ${fix.length} characters, over a message's limit: choose fewer.`);
  }
  const result: WorkflowResult = {
    stepId: position.stepId, attempt, status: select ? 'findings' : 'pass',
    findings: chosen.map((each) => ({ severity: 'major', path: each.path, line: each.line, text: each.text, source: 'last_review' })),
  };
  const facts = { fix_due: select, last_review_triage_due: false };
  // Use the run's frozen caps so triage applies the same budget as the other steps.
  const context = contextOf(checkpoint, Date.now(), budget);
  const decision = evaluateSequential(workflow, position, result, { ...context, facts: { ...context.facts, ...facts } });
  const routed = decision.kind === 'needs_human' || decision.kind === 'wait' ? undefined : decision.to === null ? 'end' : stepHandler(workflow, decision.to);
  if (select ? decision.kind !== 'back' || routed !== 'fix' : routed !== 'commit') {
    const why = decision.kind === 'needs_human' ? ` (${decision.reason.code})` : '';
    throw new FactoryError('invalid_state', select ? `The workflow takes no further triage Fix here${why}: the request stays held; dismiss the comments or abort the job.` : `The workflow does not go on to the commit here${why}.`);
  }
  // Clear delivery results on a Fix so the next delivery runs a fresh last review.
  const delivery = place(workflow.flow).find((placed) => placed.node.id === stepWithHandler(workflow, 'last_review'))?.ancestors[1];
  const clear = !select || delivery === undefined ? [] : place(workflow.flow).filter((placed) => placed.ancestors.includes(delivery)).map((placed) => placed.node.id);
  return { result, facts, decision, clear, ...(fix?.ok === true ? { fix: fix.text } : {}) };
}

function checkDismissal(handler: string, actor: string): void {
  if (handler === 'dismiss_comments' && actor !== 'user') {
    throw new FactoryError('decision_authority_required', 'Only the user dismisses the last review\'s comments.');
  }
}

// Check authority, evidence and route before recording the answer.
export async function settleTriageAnswer(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, handler: string, payload: DecisionPayload, actor: string, budget?: EffectiveCaps): Promise<TriageSettlement> {
  checkDismissal(handler, actor);
  const review = await requestProved(ports, job, request);
  if (review === undefined) {
    throw new FactoryError('invalid_state', 'The evidence the decision request was made on has changed.');
  }
  return triageSettlement(workflow, checkpoint, request, handler, payload, review, budget);
}

// Check the frozen caps with pending usage. If the budget refuses either answer, publish its stop
// and leave the answer unrecorded. On replay, finish the saved stop with its original reason.
// A bound budget stop offers only Stop. Otherwise the native stop applies.
export async function settleTriageAtStop(ports: WorkflowPorts, job: Job, snapshot: VerifiedSnapshot, checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, handler: string, payload: DecisionPayload, actor: string): Promise<TriageSettlement> {
  checkDismissal(handler, actor);
  const entry = checkpoint.decision_requests?.[request.id];
  const over = entry === undefined ? undefined : budgetStopOver(checkpoint, entry);
  await (over === undefined ? undefined : refuseAtHeldStop(ports, job, over.id, over));
  await refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler);
  return settleTriageAnswer(ports, job, snapshot.payload.workflow, checkpoint, request, handler, payload, actor, budgetOf(snapshot));
}

export interface TriageContinuations {
  triageFix?(job: Job, content: string, byUser: boolean): Promise<unknown>;
  resumePrecommit?(job: Job): Promise<unknown>;
}

type Store = Awaited<ReturnType<typeof validateRecovery>>['store'];

// Consuming the answer writes the triage result, facts and staged decision together.
// Continue from that checkpoint after a crash.
export async function continueTriage(ports: WorkflowPorts, continuations: TriageContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolution, handler: string): Promise<Job> {
  const key = `decision:${resolution.id}`;
  const current = await ports.store.job(job.workspace, job.ticket);
  const atStop = current.state === 'needs_human' && current.error?.code === DECISION_REQUESTED;
  // Recheck the request's evidence before moving a job that is at the decision stop.
  const review = atStop ? await requestProved(ports, current, request) : undefined;
  const chosen = review?.comments.filter((each) => handler === 'select_comments' && (resolution.payload as string[]).includes(each.id)) ?? [];
  if (atStop && (review === undefined || (handler === 'select_comments' && chosen.length === 0))) {
    throw new FactoryError('invalid_state', 'The evidence the decision request was made on has changed.');
  }
  let checkpoint = (await store.applyDecision(key));
  const workflow = (await store.snapshot())!.payload.workflow;
  // Let the MR text gate begin the commit after dismissal. Pickup treats an active commit
  // as interrupted delivery, so beginning it here would prevent replay of MR preparation.
  if (checkpoint.position.attempt === null && handler === 'select_comments') {
    const fixAt = checkpoint;
    const begun = await admittedOrHeld(ports, current, fixAt, key, () => store.beginAttempt(positionOf(fixAt), now(), usageKeysOf(workflow, fixAt.position.stepId)));
    if (begun === undefined) {
      // Final budget admission refused the Fix. Keep its edge use and iteration counted,
      // and close the request so recovery cannot launch the Fix.
      await carriedOut(store, key, request.id);
      return (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    }
    checkpoint = begun;
    await store.setContinuationDestination(key, checkpoint.position.attempt!).catch(() => undefined);
  }
  if (atStop && handler === 'select_comments') {
    if (continuations.triageFix === undefined) {
      throw new FactoryError('invalid_state', 'The triage\'s Fix is not available here.');
    }
    // The saved Fix marker for this iteration lets replay skip a second send.
    if (current.last_applied_fix?.n !== current.iteration) {
      // The workflow evaluator has already enforced the Fix limits for this route.
      await continuations.triageFix(current, formatLastReviewTriageFix(review!.iteration, chosen), resolution.actor === 'user');
    }
  }
  if (atStop && handler === 'dismiss_comments') {
    if (continuations.resumePrecommit === undefined) {
      throw new FactoryError('invalid_state', 'The commit after a dismissal is not available here.');
    }
    // The transition table test looks for core.transition calls.
    const core = ports.store;
    const preparing = await core.transition(current, 'preparing_mr', 'prepare_mr');
    // Close the request before replaying MR preparation. Its gates need the request closed.
    await carriedOut(store, key, request.id);
    await continuations.resumePrecommit(preparing);
  }
  await carriedOut(store, key, request.id);
  return (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
}

async function carriedOut(store: Store, key: string, requestId: string): Promise<void> {
  const checkpoint = await store.load();
  if (checkpoint?.continuations?.[key]?.continued_at === null) {
    await store.markContinuation(key, now());
  }
  if (checkpoint?.decision_requests?.[requestId]?.continued !== true) {
    await store.markDecisionContinued(requestId);
  }
}

// Replay triage before reconciling other continuations, using the checkpoint it leaves.
// Log replay failures and leave unfinished work for the next pickup.
export async function replayTriage(ports: WorkflowPorts, continuations: TriageContinuations, job: Job, checkpoint: WorkflowCheckpointV1): Promise<WorkflowCheckpointV1> {
  for (const entry of Object.values(checkpoint.decision_requests ?? {})) {
    const over = budgetStopOver(checkpoint, entry);
    if (over !== undefined) {
      await ports.locks.locked(async () => finishHeldBudgetStop(ports, await ports.store.job(job.workspace, job.ticket), over.id, over)).catch((error: unknown) => console.error(error));
      continue;
    }
    const resolution = entry.consumed === null || entry.continued ? undefined : entry.resolutions.find((each) => each.id === entry.consumed);
    const handler = resolution === undefined ? undefined : entry.request.offers.find((offer) => offer.action === resolution.action)?.handler;
    if (resolution === undefined || handler === undefined || !TRIAGE_HANDLERS.includes(handler)) {
      continue;
    }
    await ports.locks.locked(async () => {
      const current = await ports.store.job(job.workspace, job.ticket);
      await continueTriage(ports, continuations, current, (await validateRecovery(ports, current)).store, entry.request, resolution, handler);
    }).catch((error: unknown) => console.error(error));
  }
  return (await (await checkpointStore(ports, job)).load().catch(() => undefined)) ?? checkpoint;
}
