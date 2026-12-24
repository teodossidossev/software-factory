// The last review's triage on the workflow engine (ADR 0006, Amendment 2026-12-12: Last-review
// triage): the builtin step last_review_triage between delivery and the commit, due only where the
// frozen workflow binds the last_review_comments decision and the current delivery's last review
// passed with its result bound (lastReviewTriageDue).
//
// The proof (verifiedReview): the checkpoint of this run and snapshot; the last review's current
// result passing, its completed attempt's bound result (resultRef) a last_review of the job's
// iteration whose adapter attempt is that result's; the iteration's last-review.json naming that very
// publication (result_attempt); and the result read back as proof (readLastReviewResult: its canonical
// path through directories of the job's own, a regular file of a single link, the digest bound, a
// pass). Its comments are numbered C1 onward in the review's order, each with its stored, redacted
// text and its place. A request is proved by the same chain, its run, snapshot and cause (the
// checkpoint attempt, path and SHA-256) matching (requestProved).
//
// The step (triageStep) runs as its guarded builtin (runGuardedBuiltin, through runLiveBuiltin):
// missing or invalid proof stops the job before the commit (last_review_failed: Retry runs the review
// again); an empty review passes; comments stage the request (decisionRequestFor with the proved
// cause) and hold the job at decision_requested, the step's attempt left active (triageHold).
//
// The answer (settleTriageAtStop): the shared budget guard first (refuseWorkPastBudget): past the
// budget either answer publishes the budget's own stop and records nothing. Then (triageSettlement):
// dismiss_comments completes the step pass; select_comments completes
// it findings, one derived major per chosen comment, fix_due set, and the decision is the evaluator's
// (evaluateSequential: the edge's cap, the iteration cap and the budget); anything but the Fix edge
// for a selection, or but the commit for a dismissal, is refused and the request stays held. The
// completion, the facts and the decision are written with the consumption (consumeDecisionResolution's
// settlement); a selection also clears the current results of delivery and its descendants, so a fresh
// delivery and last review follow the Fix.
//
// The continuation (continueTriage, from continueWith; replayed by the pickup: replayTriage): while
// the job is still at its stop, the review attempt the cause names proved again first; the
// decision applied under decision:<resolution ID>, then a selection's Fix (its attempt begun;
// TurnsPart.fix from the stop, over the limits the evaluator already admitted; a Fix already applied
// for the iteration is not sent again; a Fix the final budget admission refuses starts nothing: the
// budget's stop published at the hold under budget:after:decision:<resolution ID>, resumed after a
// cut with its saved reason, admittedOrHeld, and the continuation and its request closed, the Fix's
// edge use and iteration kept counted) or a dismissal's MR preparation resumed (prepare_mr, the request
// carried out, then MR preparation from its first step not settled: the draft validated again, and the
// MR text's gate begins the commit's attempt and applies its guards; dismissedToCommit). The commit's
// attempt is never begun before that gate: a pickup that finds the job preparing_mr with the cursor at
// the unbegun commit goes on with MR preparation (WorkflowRecovery's replay), where an active commit
// attempt would be taken for an interrupted delivery. Then the request is carried out.
//
// No hook runs on the step: its answer completes it with the decision, so workflow validation refuses
// hooks on last_review_triage (src/workflow-graph.ts, hookProblems).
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

// The native stop a triage request replaces, and the handlers it offers.
export const LAST_REVIEW_COMMENTS = 'last_review_comments';
export const TRIAGE_HANDLERS: readonly string[] = ['select_comments', 'dismiss_comments'];
export type TriageCause = Extract<DecisionCause, { kind: 'last_review_comments' }>;

// The verified review: its comments, its cause and the iteration it reviewed; or what is missing.
export type VerifiedReview = { comments: TriageComment[]; cause: TriageCause; iteration: number };
export type TriageRead = VerifiedReview | { missing: string };

// The ID of the first step of the frozen workflow whose action has the handler.
export const stepWithHandler = (workflow: EffectiveWorkflow, handler: string): string | undefined =>
  place(workflow.flow).map((placed) => placed.node).find((node) => !isGroup(node) && stepHandler(workflow, node.id) === handler)?.id;

// A dismissal's decision applied and its commit not begun yet: the last decision an answer's at the triage (an empty
// review passes there by its gate's own decision), the cursor at the commit it routes to (whose attempt the MR text's
// gate begins once the replayed MR preparation reaches it), and no commit attempt since the triage's. After one, the
// commit is a Retry's, which repeats the commit alone. The attempts stand in the order they began.
export function dismissedToCommit(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): boolean {
  const last = checkpoint.decisions.last;
  const { stepId } = checkpoint.position;
  if (last === null || !last.id.startsWith('decision:') || stepHandler(workflow, last.decision.source.stepId) !== 'last_review_triage' || stepHandler(workflow, stepId) !== 'commit') {
    return false;
  }
  const attempts = Object.entries(checkpoint.attempts);
  return !attempts.slice(attempts.findIndex(([id]) => id === last.decision.source.attempt) + 1).some(([, attempt]) => attempt.stepId === stepId);
}

// The cursor at the commit, its attempt never begun: a dismissal's, a failed commit's or hand-over's put back by a Retry
// (putPreparationBack), or a cut right before it. The replayed MR text's gate begins it.
export const commitDue = (workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): boolean =>
  checkpoint.position.attempt === null && stepHandler(workflow, checkpoint.position.stepId) === 'commit';

// The current last review's result with its completed attempt and bound reference, when it passed
// and its bound result is the last review's own (its adapter attempt that result's).
function boundReview(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1) {
  const stepId = stepWithHandler(workflow, 'last_review');
  const result = stepId === undefined ? undefined : checkpoint.results[stepId];
  const record = result === undefined ? undefined : checkpoint.attempts[result.attempt];
  const ref = record?.resultRef;
  return result?.status !== 'pass' || record?.disposition !== 'completed' || ref?.step !== 'last_review' || record.adapterAttempt !== ref.attempt || record.stepId !== stepId ? undefined : { result, ref };
}

// last_review_triage_due (the file's header): the frozen workflow binds last_review_comments, and the
// current delivery's last review passed with its result bound. Omitted binding, a skipped or failed
// review: false.
export function lastReviewTriageDue(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): boolean {
  return decisionBinding(workflow, 'last_review_comments') !== undefined && boundReview(workflow, checkpoint) !== undefined;
}

// The verified review of the job's run (the file's header): the current delivery's last review, of
// the job's iteration; or what is missing. Never throws.
export async function verifiedReview(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, digest: string, workflow: EffectiveWorkflow): Promise<TriageRead> {
  const bound = boundReview(workflow, checkpoint);
  if (bound === undefined || bound.ref.iteration !== job.iteration) {
    return { missing: 'no passing last review of this iteration is bound' };
  }
  return provedAttempt(ports, job, checkpoint, digest, workflow, bound.result.attempt);
}

// The review a checkpoint attempt of the last review proves (the file's header's chain, from that
// attempt: the current one, or the one a request's cause names, which a Fix's cleared results keep).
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
  const comments = read.result.findings.map((finding, index): TriageComment => ({ id: `C${index + 1}`, text: finding.text, path: finding.path, line: finding.line }));
  return { comments, iteration: ref.iteration, cause: { kind: 'last_review_comments', review_attempt: attempt, path: ref.path, sha256: read.sha256 } };
}

// The budget's stop that took over an unconsumed triage request (an answer refused past the budget,
// settleTriageAtStop's): the run's staged decision (a cut before its application) or else its last one,
// a budget stop (budget:…, needs_human on cost_cap or usage_incomplete) whose source is the request's
// origin (its step, attempt and iterations). Its ID, source and saved reason; undefined otherwise.
// The budget only grows, so that stop stands for the run.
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

// Whether the budget's stop took over the triage request (budgetStopOver): no hold and no pending answer.
export const budgetTookOver = (checkpoint: WorkflowCheckpointV1, entry: DecisionRequestEntry): boolean => budgetStopOver(checkpoint, entry) !== undefined;

// The triage work the runner's pickup still has (replayTriage's), so sf serve starts the runner of a
// job no runner owns (src/execution/workflow-continuations.ts's unreconciled, its records): a
// consumed answer not carried out, the job at its stop; and an answer-time budget stop that took over
// a request, its publication unfinished (heldStopPublished). Their keys (decision:<resolution ID>, the
// stop's budget:<key>); none on a run pinned to classic.
export async function triageOutstanding(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1 | undefined): Promise<string[]> {
  if (checkpoint === undefined || checkpoint.superseded !== undefined || job.state !== 'needs_human') {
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

// A triage request still proved (the file's header): the review attempt its cause names proved again,
// its path, SHA-256 and comment IDs the request's own, and the request of this run and snapshot. The
// review, or undefined.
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

// The verified review read for the guarded builtin (its narrow handler): of the job's iteration only.
async function readTriage(ports: WorkflowPorts, job: Job, iteration: number): Promise<TriageRead> {
  if (iteration !== job.iteration) {
    return { missing: 'the triage was asked for another iteration' };
  }
  const { snapshot, checkpoint } = await validateRecovery(ports, job).catch(() => ({ snapshot: undefined, checkpoint: undefined }));
  return snapshot === undefined || checkpoint === undefined ? { missing: 'the recovery data does not verify' } : verifiedReview(ports, job, checkpoint, snapshot.digest, snapshot.payload.workflow);
}

// The step's outcome when the gate reaches it (the file's header): pass (an empty review), a stop
// (missing proof, a refusal of its builtin), or hold: the verified review whose comments the request takes.
export async function triageStep(ports: WorkflowPorts, job: Job): Promise<{ status: 'pass' | 'needs_human'; classic?: { code: string; message: string }; hold?: VerifiedReview }> {
  const outcome = await runLiveBuiltin(ports, job, 'last_review_triage', { last_review_triage: (current, iteration) => readTriage(ports, current, iteration) }, { iteration: job.iteration });
  if (outcome.kind === 'refused') {
    return { status: 'needs_human', classic: await builtinStop(ports, job, outcome) };
  }
  const read: TriageRead = outcome.kind === 'done' ? (outcome.value as TriageRead) : { missing: outcome.kind === 'classic' ? 'the run is not on the workflow engine' : 'the triage\'s attempt is no longer current' };
  if ('missing' in read) {
    const message = `The last review of iteration ${job.iteration} cannot be verified (${read.missing}), so nothing is committed. Retry runs the last review again with the MR preparation.`;
    return { status: 'needs_human', classic: { code: 'last_review_failed', message } };
  }
  return read.comments.length === 0 ? { status: 'pass' } : { status: 'needs_human', hold: read };
}

// The comments' request staged (decisionRequestFor with the proved cause, its evidence the result's
// file) and the job held at decision_requested from preparing_mr; the triage's attempt stays active.
// stage: decisionRequestFor (passed in: workflow-decisions.ts reads this module).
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
  // Core implements the job store port; the call keeps the form the transitions test finds.
  const core = ports.store;
  // from: preparing_mr (the MR text's gate reached the triage)
  return core.transition(job, 'needs_human', 'mr_turn_end', staged ?? error);
}

// What an answer settles: the step's result, the facts and the decision, the results it clears, and
// a selection's Fix text.
export interface TriageSettlement {
  result: WorkflowResult;
  facts: Record<string, boolean>;
  decision: WorkflowDecision;
  clear: string[];
  fix?: string;
}

// An answer's settlement (the file's header), from the triage's active attempt at the request's
// origin; refused (invalid_state) when the cursor moved or the evaluator does not take the answer's
// route, and (invalid_content) for a selection whose Fix is over a user's message. budget: the run's
// frozen caps (src/workflow-checkpoint-budget.ts's budgetOf), which the evaluator's cost stops read.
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
  const context = contextOf(checkpoint, Date.now(), budget);
  const decision = evaluateSequential(workflow, position, result, { ...context, facts: { ...context.facts, ...facts } });
  const routed = decision.kind === 'needs_human' || decision.kind === 'wait' ? undefined : decision.to === null ? 'end' : stepHandler(workflow, decision.to);
  if (select ? decision.kind !== 'back' || routed !== 'fix' : routed !== 'commit') {
    const why = decision.kind === 'needs_human' ? ` (${decision.reason.code})` : '';
    throw new FactoryError('invalid_state', select ? `The workflow takes no further triage Fix here${why}: the request stays held; dismiss the comments or abort the job.` : `The workflow does not go on to the commit here${why}.`);
  }
  // A selection's Fix edge: the current results of delivery (the last review's top group) and its descendants cleared, for a fresh delivery and last review.
  const delivery = place(workflow.flow).find((placed) => placed.node.id === stepWithHandler(workflow, 'last_review'))?.ancestors[1];
  const clear = !select || delivery === undefined ? [] : place(workflow.flow).filter((placed) => placed.ancestors.includes(delivery)).map((placed) => placed.node.id);
  return { result, facts, decision, clear, ...(fix?.ok === true ? { fix: fix.text } : {}) };
}

// A dismissal is only the user's (decision_authority_required for the arbiter).
function checkDismissal(handler: string, actor: string): void {
  if (handler === 'dismiss_comments' && actor !== 'user') {
    throw new FactoryError('decision_authority_required', 'Only the user dismisses the last review\'s comments.');
  }
}

// An answer's settlement checked before anything is recorded (settleTriageAtStop's, a sibling's, a
// confirmed batch's): a dismissal only the user's, the request still proved (invalid_state), then
// triageSettlement's own checks.
export async function settleTriageAnswer(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, handler: string, payload: DecisionPayload, actor: string, budget?: EffectiveCaps): Promise<TriageSettlement> {
  checkDismissal(handler, actor);
  const review = await requestProved(ports, job, request);
  if (review === undefined) {
    throw new FactoryError('invalid_state', 'The evidence the decision request was made on has changed.');
  }
  return triageSettlement(workflow, checkpoint, request, handler, payload, review, budget);
}

// The user's or the arbiter's answer at the triage's stop (resolveDecision's): the shared budget guard
// runs before the settlement (refuseWorkPastBudget: the frozen fuse's cap or the workflow's absolute
// cost cap, with the active attempts' pending charges). When the budget refuses, either answer
// publishes the budget's own stop at the hold (Stop-only when bound, else the native stop) and is
// refused with nothing of it recorded: no resolution, no settlement, the cursor where it was. Under
// the budget, settleTriageAnswer's checks (at the iteration limit alone a selection is still refused
// and a dismissal goes on). A request whose budget stop is published already (budgetStopOver: an
// answer again, after a cut or not) is refused at that stop: its missing publication finished from
// the saved refusal (refuseAtHeldStop), never a second budget stop whatever the usage since.
export async function settleTriageAtStop(ports: WorkflowPorts, job: Job, snapshot: VerifiedSnapshot, checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, handler: string, payload: DecisionPayload, actor: string): Promise<TriageSettlement> {
  checkDismissal(handler, actor);
  const entry = checkpoint.decision_requests?.[request.id];
  const over = entry === undefined ? undefined : budgetStopOver(checkpoint, entry);
  await (over === undefined ? undefined : refuseAtHeldStop(ports, job, over.id, over));
  await refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler);
  return settleTriageAnswer(ports, job, snapshot.payload.workflow, checkpoint, request, handler, payload, actor, budgetOf(snapshot));
}

// What carries a triage's answer out beside the workflow's ports: a selection's Fix (TurnsPart.fix
// from the stop) and a dismissal's MR preparation resumed (MrPart.replayPreparation).
export interface TriageContinuations {
  triageFix?(job: Job, content: string, byUser: boolean): Promise<unknown>;
  resumePrecommit?(job: Job): Promise<unknown>;
}

type Store = Awaited<ReturnType<typeof validateRecovery>>['store'];

// A consumed triage answer carried out (the file's header), once: the decision applied, the
// destination begun, its adapter run while the job is still at its stop, then the request carried out.
export async function continueTriage(ports: WorkflowPorts, continuations: TriageContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolution, handler: string): Promise<Job> {
  const key = `decision:${resolution.id}`;
  const current = await ports.store.job(job.workspace, job.ticket);
  const atStop = current.state === 'needs_human' && current.error?.code === DECISION_REQUESTED;
  // While the job is at its stop (a live answer or a replay), the review attempt the cause names is proved again before anything moves.
  const review = atStop ? await requestProved(ports, current, request) : undefined;
  const chosen = review?.comments.filter((each) => handler === 'select_comments' && (resolution.payload as string[]).includes(each.id)) ?? [];
  if (atStop && (review === undefined || (handler === 'select_comments' && chosen.length === 0))) {
    throw new FactoryError('invalid_state', 'The evidence the decision request was made on has changed.');
  }
  let checkpoint = (await store.applyDecision(key));
  const workflow = (await store.snapshot())!.payload.workflow;
  // A selection's Fix begun here; a dismissal's commit is begun by the MR text's gate of the replayed MR preparation, so a cut
  // before that gate leaves no active commit attempt (which a pickup takes for an interrupted delivery): it goes on as MR preparation.
  if (checkpoint.position.attempt === null && handler === 'select_comments') {
    const fixAt = checkpoint;
    const begun = await admittedOrHeld(ports, current, fixAt, key, () => store.beginAttempt(positionOf(fixAt), now(), usageKeysOf(workflow, fixAt.position.stepId)));
    if (begun === undefined) {
      // The budget refused the Fix (its edge use and iteration stay counted): its stop is the job's; the
      // continuation and its consumed request closed, so no later pickup carries the Fix on.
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
    // A Fix already applied for this iteration (a replay after its launch) is not sent again.
    if (current.last_applied_fix?.n !== current.iteration) {
      await continuations.triageFix(current, formatLastReviewTriageFix(review!.iteration, chosen), resolution.actor === 'user');
    }
  }
  if (atStop && handler === 'dismiss_comments') {
    if (continuations.resumePrecommit === undefined) {
      throw new FactoryError('invalid_state', 'The commit after a dismissal is not available here.');
    }
    // Core implements the job store port; the call keeps the form the transitions test finds.
    const core = ports.store;
    // from: needs_human (the triage's decision stop)
    const preparing = await core.transition(current, 'preparing_mr', 'prepare_mr');
    // Carried out before MR preparation goes on: its gates route only once no decision is open.
    await carriedOut(store, key, request.id);
    await continuations.resumePrecommit(preparing);
  }
  await carriedOut(store, key, request.id);
  return (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
}

// The continuation and its request marked carried out (each once).
async function carriedOut(store: Store, key: string, requestId: string): Promise<void> {
  const checkpoint = await store.load();
  if (checkpoint?.continuations?.[key]?.continued_at === null) {
    await store.markContinuation(key, now());
  }
  if (checkpoint?.decision_requests?.[requestId]?.continued !== true) {
    await store.markDecisionContinued(requestId);
  }
}

// The pickup's replay of a consumed triage answer a cut left before it was carried out (before any
// other continuation is reconciled): carried on from its saved resolution, under the lock; and an
// answer-time budget stop that took over a request (budgetStopOver), its publication a cut left
// unfinished, finished from its saved ID and reason (finishHeldBudgetStop). A failure is logged and
// leaves it for the next pickup. The checkpoint as the replay left it (the given one when it does not
// read), which the pickup reconciles the other continuations against.
export async function replayTriage(ports: WorkflowPorts, continuations: TriageContinuations, job: Job, checkpoint: WorkflowCheckpointV1): Promise<WorkflowCheckpointV1> {
  for (const entry of Object.values(checkpoint.decision_requests ?? {})) {
    const over = checkpoint.superseded === undefined ? budgetStopOver(checkpoint, entry) : undefined;
    if (over !== undefined) {
      await ports.locks.locked(async () => finishHeldBudgetStop(ports, await ports.store.job(job.workspace, job.ticket), over.id, over)).catch((error: unknown) => console.error(error));
      continue;
    }
    const resolution = entry.consumed === null || entry.continued ? undefined : entry.resolutions.find((each) => each.id === entry.consumed);
    const handler = resolution === undefined ? undefined : entry.request.offers.find((offer) => offer.action === resolution.action)?.handler;
    if (resolution === undefined || handler === undefined || !TRIAGE_HANDLERS.includes(handler) || checkpoint.superseded !== undefined) {
      continue;
    }
    await ports.locks.locked(async () => {
      const current = await ports.store.job(job.workspace, job.ticket);
      await continueTriage(ports, continuations, current, (await validateRecovery(ports, current)).store, entry.request, resolution, handler);
    }).catch((error: unknown) => console.error(error));
  }
  return (await (await checkpointStore(ports, job)).load().catch(() => undefined)) ?? checkpoint;
}
