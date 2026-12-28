// Route commands on the job's frozen workflow while the caller holds the job lock.
// Say without a matching edge can enter an Implementer step on the same workflow.
// Its continuation binds the message for replay. Entry charges no counters.
import { FactoryError } from '../errors.js';
import type { Job, JobState } from '../jobs.js';
import { heldSay, owedSays, retireSay, type RunnerRequest, sayDelivered } from '../runner.js';
import { canonicalStop, UNAVAILABLE_CHECKS } from '../stops.js';
import { positionOf, readBoundResult, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import type { AcceptRecord, ContinuationAction, ContinuationRecord, Usage, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { stepEligible } from '../workflow-conditions.js';
import { type CommandKind, evaluateCommand, isCommandEdge, type WorkflowDecision } from '../workflow-evaluator.js';
import { withdrawStateChanges } from '../workflow-continuation-journal.js';
import { place } from '../workflow-graph.js';
import { readersAfter } from '../workflow-readers.js';
import { isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { checkLastReviewSend } from '../last-review-choices.js';
import { settleJournal } from './continuation-effects.js';
import { comparisonAccept, OPTED_RETRY_REFUSAL, optedRetryAt, STANDALONE_RETRY_REFUSAL } from './e2e-baseline.js';
import { checkAcceptable } from './test-step.js';
import { refuseOverBudget } from './workflow-budget.js';
import type { CommandRoute } from './workflow-dispatch.js';
import { authorizedAccept, commandFacts, comparisonRetryFrom, continuationAction, floorRetry, floorRetryAsked, isDeliveryStep, originalStop, stepHandler, stockEdge, verifiedUnavailable } from './workflow-dispatch-adapters.js';
import { journalPublishes } from './continuation-journal.js';
import { attemptProved, openContinuation, ownedRequest } from './workflow-continuations.js';
import { contextOf, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { settleNative, type SettlementContinuations } from './workflow-dispute-settlement.js';
import { againDecision } from './workflow-escalation-settlement.js';
import { stepWithHandler } from './workflow-last-review-triage.js';
import { settleActive } from './workflow-sessions.js';

type Command = Exclude<RunnerRequest, { kind: 'turn' }>;

export interface CommandSite {
  ports: WorkflowPorts;
  guard: (job: Job, request: Command) => void;
  publish: (job: Job, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision) => Promise<Job>;
  continuations: () => SettlementContinuations;
}

// Hold the job lock. requestId identifies the held runner request for Say.
// Stage a stock edge and its continuation together. The handler applies it at its first change.
// Resume an applied continuation at the same stop, or for Say, with the same held request.
export async function routeCommand(site: CommandSite, scope: { workspace: string; ticket: string }, request: Command, kind: CommandKind, requestId?: string): Promise<CommandRoute> {
  const { ports } = site;
  const { jobs } = ports.store;
  const current = await ports.store.job(scope.workspace, scope.ticket);
  const recovery = await validateRecovery(ports, current);
  const { snapshot, store, checkpoint } = recovery;
  const workflow = snapshot.payload.workflow;
  const declared = checkpoint !== undefined && (workflow.transitions ?? []).some((transition) => isCommandEdge(transition, kind));
  // Check the current job before routing so a refused command leaves its state intact.
  site.guard(current, request);
  // A hold at an after hook blocks Say when the held step cannot run again.
  if (kind === 'say') {
    await (await import('./workflow-guarded-retry.js')).refuseHeldHook(ports, current);
  }
  // Send last-review comments only if the job is waiting for the user at the reviewed iteration.
  await (request.kind === 'say' ? checkLastReviewSend(jobs, current, request.message) : undefined);
  await checkUnavailableAccept(ports, current, kind);
  const floor = floorRetryAsked(current, kind, declared && checkpoint !== undefined);
  // Retry at e2e_unavailable with comparison enabled needs a declared route to keep its target.
  const optedRetry = await optedRetryAt(ports, current, kind, checkpoint, declared);
  // The frozen budget refusal takes precedence when a command has no route.
  const fallback = async (): Promise<{ kind: 'fallback' }> => (await refuseOverBudget(jobs, current, snapshot, checkpoint), { kind: 'fallback' } as const);
  const settled = !declared && checkpoint !== undefined && request.kind === 'settle' ? await settleNative(ports, site.continuations(), current, { snapshot, store, checkpoint }, request) : undefined;
  if (settled !== undefined) return settled;
  if (checkpoint === undefined || (!declared && kind !== 'say' && kind !== 'review')) {
    return fallback();
  }
  const missed = async (): Promise<CommandRoute> => (request.kind === 'say' || request.kind === 'quick_fix' ? await enter(site, current, request.message, { ...recovery, checkpoint }, requestId)
    : request.kind === 'review' ? await again(site, current, { ...recovery, checkpoint }) : undefined) ?? fallback();
  const stop = originalStop(current, checkpoint);
  const open = await openContinuation(ports, current, checkpoint, kind, stop, requestId);
  if (open !== undefined) {
    return { kind: 'continue', key: open };
  }
  if (!declared) {
    return missed();
  }
  const position = positionOf(checkpoint);
  // Verify the bound result on disk before evaluating a declared edge.
  const bound = position.attempt === null ? undefined : checkpoint.attempts[position.attempt]?.resultRef;
  const dir = jobs.dir(current.workspace, current.ticket);
  if (bound !== undefined && (await readBoundResult(dir, bound)) === undefined) {
    return refuseUnproved(ports, current);
  }
  const context = contextOf(checkpoint, Date.now(), budgetOf(snapshot));
  const facts = snapshot.payload.template_id === 'classic' ? commandFacts(checkpoint, workflow, stop?.code) : {};
  // For Retry and Say, match an inconclusive E2E comparison as needs_human.
  // The failed result alone would match the wrong edges.
  const projected = floor ? undefined : await comparisonRetryFrom(dir, current, checkpoint, workflow, kind, stop?.code);
  const evaluated = floor ? await floorRetry(jobs, current, snapshot.payload, checkpoint, ports.settings, { ...context, facts: { ...context.facts, ...facts } }, (stepId) => stepHandler(workflow, stepId)) : evaluateCommand(workflow, position, kind, { ...context, facts: { ...context.facts, ...facts } }, projected);
  if (evaluated.kind !== 'decision' && ((kind === 'retry' && projected !== undefined) || optedRetry)) throw new FactoryError('invalid_state', OPTED_RETRY_REFUSAL);
  if (evaluated.kind !== 'decision') {
    return missed();
  }
  const id = commandKey(kind, position.attempt);
  const stock = evaluated.decision.kind === 'needs_human' ? undefined : stockEdge(snapshot.payload, evaluated.decision);
  const stopReason = evaluated.decision.kind === 'needs_human' ? evaluated.decision.reason.code : undefined;
  // An opted-in E2E Retry needs a stock edge. A budget stop can still be published.
  if (optedRetry && stock === undefined && stopReason !== 'cost_cap' && stopReason !== 'usage_incomplete') throw new FactoryError('invalid_state', STANDALONE_RETRY_REFUSAL);
  if (stock !== undefined && stop !== undefined) {
    if (!(await attemptProved(dir, checkpoint))) {
      return refuseUnproved(ports, current);
    }
    const accept = kind === 'accept' && (stop.code === 'tests_failed' || stop.code === 'e2e_failed') ? await authorizedAccept(ports, current, checkpoint, workflow, stop.code) : undefined;
    if (kind === 'retry' && !floor) {
      await verifiedUnavailable(jobs, current, checkpoint, workflow, stop.code);
    }
    const input = kind === 'say' ? await ownedRequest(dir, requestId) : undefined;
    if (kind === 'say' && input === undefined) {
      throw requestLost(); // Replay needs the held request to prove which message was delivered.
    }
    await stage(store, id, current, { action: continuationAction(kind, stock), stop, decision: evaluated.decision, input, accept });
    return { kind: 'continue', key: id };
  }
  // Record the Accept and the decision it authorizes in one checkpoint write.
  await store.stageDecision(id, evaluated.decision, kind === 'accept' ? await authorizedAccept(ports, current, checkpoint, workflow) : undefined);
  await store.applyDecision(id);
  const published = await site.publish(current, workflow, id, evaluated.decision);
  if (kind === 'say' && requestId !== undefined) {
    // This route owes no Implementer delivery. Retire the request so pickup cannot send it.
    await retireSay(dir, requestId);
  }
  return { kind: 'decided', result: { state: published.state, decision: id } };
}

const commandKey = (kind: CommandKind, attempt: string | null): string => `command:${kind}:${attempt ?? 'none'}`;

async function refuseUnproved(ports: WorkflowPorts, job: Job): Promise<never> {
  await stopInvalidRecovery(ports, job);
  throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
}

const requestLost = (): FactoryError => new FactoryError('invalid_state', 'The queued message is missing or changed, so it cannot be delivered. Send it again.');

async function stage(store: WorkflowCheckpointStore, key: string, job: Job, of: { action: ContinuationAction; stop: { code: string; message: string }; decision: WorkflowDecision; input?: { request_id: string; sha256: string } | undefined; accept?: AcceptRecord | undefined }): Promise<void> {
  const { action, stop, decision, input, accept } = of;
  const intent = { iteration: job.iteration, effects: input === undefined ? [] : [{ kind: 'say' as const, selector: input.request_id, input_sha256: input.sha256, done: false }] };
  await store.stageContinuation(key, { action, original_stop: stop, continued_at: null, route: 'workflow', decision, destination_attempt: null, ...(input !== undefined ? { input } : {}), intent }, accept);
}

// Check Accept here so an unavailable check can explain its refusal even without an Accept edge.
async function checkUnavailableAccept(ports: WorkflowPorts, job: Job, kind: CommandKind): Promise<void> {
  const code = canonicalStop(job.error?.code, job.error?.message, new Date());
  if (kind !== 'accept' || job.state !== 'needs_human' || !UNAVAILABLE_CHECKS.includes(code)) {
    return;
  }
  const check = code === 'e2e_unavailable' ? 'e2e' : 'tests';
  const record = await ports.store.jobs.readTests(job.workspace, job.ticket, job.iteration, check);
  checkAcceptable(record, check, job.iteration);
  comparisonAccept(check, record);
}

// Pickup matches the saved state and iteration to recognize the original stop.
const FINISHED: Readonly<Partial<Record<JobState, { code: string; message: string }>>> = {
  ready_for_human_review: { code: 'ready_for_human_review', message: 'The job was ready for the user\'s review.' },
  handed_over: { code: 'handed_over', message: 'The job was handed over to the user\'s checkout.' },
};

// Reopening starts the configured review limits again. Numeric caps keep their uses.
// Attempt records and their evidence survive even when delivery results are cleared.
async function reopening(workflow: EffectiveWorkflow): Promise<(checkpoint: WorkflowCheckpointV1) => WorkflowCheckpointV1> {
  const { enteringResults } = await import('./workflow-landing-recovery.js');
  const bySetting = (index: string): boolean => {
    const cap = workflow.transitions?.[Number(index)]?.cap ?? null;
    return cap !== null && typeof cap !== 'number';
  };
  return (checkpoint) => {
    const { context, counters } = checkpoint;
    const edgeUses = Object.fromEntries(Object.entries(counters.edgeUses).map(([index, uses]) => [index, bySetting(index) ? 0 : uses]));
    return { ...checkpoint, context: { ...context, facts: { ...context.facts, fix_due: true } }, results: enteringResults(workflow, checkpoint), counters: { ...counters, edgeUses } };
  };
}

// Read again because openContinuation may have withdrawn a staged entry.
// An ended delivery attempt with nothing outstanding can be reopened even if interrupted.
async function finishedSource(store: WorkflowCheckpointStore, workflow: EffectiveWorkflow): Promise<WorkflowCheckpointV1 | undefined> {
  const checkpoint = await store.load();
  const { nothingOutstanding } = await import('./workflow-landing-recovery.js');
  return checkpoint !== undefined && nothingOutstanding(checkpoint) && isDeliveryStep(workflow, checkpoint.position.stepId) ? checkpoint : undefined;
}

async function enter(site: CommandSite, job: Job, message: string, { snapshot, store, checkpoint: given }: Recovery & { checkpoint: WorkflowCheckpointV1 }, requestId: string | undefined): Promise<CommandRoute | undefined> {
  const { ports } = site;
  const { jobs } = ports.store;
  const finished = FINISHED[job.state];
  const stop = finished ?? (job.state === 'needs_human' ? job.error : undefined);
  if (stop === undefined) {
    return undefined;
  }
  const workflow = snapshot.payload.workflow;
  const checkpoint = finished === undefined ? given : await finishedSource(store, workflow);
  const attempt = checkpoint?.position.attempt ?? null;
  if (checkpoint === undefined || attempt === null) {
    return undefined;
  }
  // Import lazily because guarded Retry reads workflow-dispatch-recovery during loading.
  if ((await import('./workflow-guarded-retry.js')).atGuardedStop(job)) {
    return undefined;
  }
  const entered = finished === undefined ? checkpoint : (await reopening(workflow))(checkpoint);
  const to = entryStep(workflow, entered, job.iteration >= 1);
  if (to === undefined) {
    return undefined;
  }
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  const dir = jobs.dir(job.workspace, job.ticket);
  const held = requestId === undefined ? undefined : await heldSay(dir, requestId);
  if (held === undefined || held.message !== message) {
    throw requestLost();
  }
  if (!(await attemptProved(dir, checkpoint))) {
    return refuseUnproved(ports, job);
  }
  const key = commandKey('say', attempt);
  const decision: WorkflowDecision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'back', to, rule: { kind: 'entry' } };
  await stage(store, key, job, { action: 'say', stop: { code: stop.code, message: stop.message }, decision, input: { request_id: held.request_id, sha256: held.sha256 } });
  return { kind: 'continue', key };
}

// Retry review keeps the iteration. The new attempt cannot reuse either saved verdict.
async function again(site: CommandSite, job: Job, { snapshot, store, checkpoint }: Recovery & { checkpoint: WorkflowCheckpointV1 }): Promise<CommandRoute | undefined> {
  const { ports } = site;
  const { jobs } = ports.store;
  const { error: stop } = job;
  const decision = stop === undefined ? undefined : againDecision({ snapshot, checkpoint });
  if (stop === undefined || decision === undefined) {
    return undefined;
  }
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  if (!(await attemptProved(jobs.dir(job.workspace, job.ticket), checkpoint))) {
    return refuseUnproved(ports, job);
  }
  const key = commandKey('review', checkpoint.position.attempt);
  await stage(store, key, job, { action: 'rerun_review', stop: { code: stop.code, message: stop.message }, decision });
  return { kind: 'continue', key };
}

const NO_MOVE = 'The move onto the base needs a finished MR preparation and a step that runs Clean in the job\'s workflow.';

// Hold the job lock. Take back a handed-over part before moving it.
// The handler applies the move to Clean at its first change, with no charge to counters.
export async function movePart(site: CommandSite, scope: { workspace: string; ticket: string }): Promise<string> {
  const { ports } = site;
  const { jobs } = ports.store;
  const job = await ports.store.job(scope.workspace, scope.ticket);
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  site.guard(job, { kind: 'move' });
  if (job.state !== 'ready_for_human_review') {
    throw new FactoryError('invalid_state', `The move onto the base needs ready_for_human_review; ${job.workspace}/${job.ticket} is ${job.state}.`);
  }
  if (checkpoint === undefined) {
    throw new FactoryError('invalid_state', NO_MOVE);
  }
  const stop = FINISHED.ready_for_human_review!;
  const open = await openContinuation(ports, job, checkpoint, 'retry', stop, undefined);
  if (open !== undefined) {
    return open;
  }
  const { workflow } = snapshot.payload;
  const source = await finishedSource(store, workflow);
  const to = stepWithHandler(workflow, 'clean');
  if (source === undefined || to === undefined) {
    throw new FactoryError('invalid_state', NO_MOVE);
  }
  await refuseOverBudget(jobs, job, snapshot, source);
  if (!(await attemptProved(jobs.dir(job.workspace, job.ticket), source))) {
    return refuseUnproved(ports, job);
  }
  const key = commandKey('clean', source.position.attempt);
  await stage(store, key, job, { action: 'retry', stop, decision: { source: positionOf(source), findings: [], iterationDelta: 0, kind: 'back', to, rule: { kind: 'entry' } } });
  return key;
}

// Hold the job lock. An applied move has cleared the delivery results, so check the branch
// against its attempt records. Keep a journaled stop or Fix. Discard any unpublished preparing_mr
// write and go through Clean again so its gate rechecks the saved records and workspace.
export async function moveGoesOn(ports: WorkflowPorts, job: Job): Promise<boolean> {
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const [key, move] = Object.entries(checkpoint?.continuations ?? {}).find(([each, record]) => partMove(record) && record.continued_at === null && checkpoint!.decisions.applied.includes(each)) ?? [];
  if (checkpoint === undefined || key === undefined) {
    return false;
  }
  const { last } = checkpoint.decisions;
  const preparing = move?.intent?.effects.some(({ kind, selector, done }) => kind === 'job_write' && !done && selector.startsWith('transition/preparing_mr/')) === true;
  if (preparing || last === null || !(await journalPublishes(job, last.id))) {
    await store.amend((next) => withdrawStateChanges(next.continuations?.[key]));
    await (await import('./workflow-dispatch-pickup.js')).putPreparationBack(ports, job, snapshot.payload.workflow, store, checkpoint, true);
  }
  return true;
}

// For step eligibility, treat the incoming message as a reason to run Fix.
// Steps inside a parallel group cannot be entered directly.
// A message at a reader of a row ends the row, so it enters the Fix that the row stands before.
export function entryStep(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, published: boolean): string | undefined {
  const { row, readers, fix } = readersAfter(workflow);
  if (row && fix !== undefined && readers.some(({ step }) => step.id === checkpoint.position.stepId)) {
    return fix.id;
  }
  const { facts } = checkpoint.context;
  const steps = place(workflow.flow).filter(({ node, ancestors }) => !ancestors.some((each) => each !== node && isGroup(each) && each.kind === 'parallel'));
  for (const handler of published ? ['fix', 'implement'] : ['implement', 'fix']) {
    const conditions = { facts: handler === 'fix' ? { ...facts, fix_due: true } : facts, results: checkpoint.results };
    const eligible = steps.flatMap(({ node }) => (!isGroup(node) && stepHandler(workflow, node.id) === handler && stepEligible(node, conditions) ? [node.id] : []));
    const newest = Object.entries(checkpoint.attempts).filter(([, record]) => record.resultRef !== undefined && stepHandler(workflow, record.stepId) === handler)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).at(-1)?.[1].stepId;
    const step = [checkpoint.position.stepId, newest].find((each) => each !== undefined && eligible.includes(each)) ?? eligible[0];
    if (step !== undefined) {
      return step;
    }
  }
  return undefined;
}

export const messageEntry = (record: ContinuationRecord): boolean => record.route === 'workflow' && record.action === 'say' && record.decision.kind === 'back' && record.decision.rule.kind === 'entry';

// The saved ready_for_human_review stop distinguishes a move from a user's Retry.
export const partMove = (record: ContinuationRecord): boolean => record.route === 'workflow' && record.action === 'retry' && record.original_stop.code === 'ready_for_human_review';

// The prompt's own attempt must answer or park with proof before Say is settled.
// Even if the job is back at the same stop code, that message is spent.
// Hold the runner lock. Log settlement failures and return true once delivery is proved.
export async function settleAnsweredSay(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, key: string): Promise<boolean> {
  const record = checkpoint.continuations?.[key];
  if (!key.startsWith('command:') || record?.input === undefined || record.intent === undefined || record.continued_at !== null || !checkpoint.decisions.applied.includes(key)) {
    return false;
  }
  const { request_id: request, sha256 } = record.input;
  if (!(await sayDelivered(ports.store.jobs.dir(job.workspace, job.ticket), request, { sha256, continuation: key, journal: true }))) {
    return false;
  }
  await settleJournal(ports, job, store, checkpoint, key).catch((error: unknown) => console.error(error));
  return true;
}

// Hold the runner lock. Refuse replay without writing if an applied Say has neither its bound
// request nor delivery proof. Otherwise the turn could run without the user's instruction.
export async function refuseLostSay(jobDir: string, checkpoint: WorkflowCheckpointV1): Promise<void> {
  for (const [key, { action, route, input, intent, continued_at: ended }] of Object.entries(checkpoint.continuations ?? {})) {
    if (action !== 'say' || route !== 'workflow' || input === undefined || ended !== null || !checkpoint.decisions.applied.includes(key)) {
      continue;
    }
    const { request_id: request, sha256 } = input;
    if ((await heldSay(jobDir, request))?.sha256 !== sha256 && !(await sayDelivered(jobDir, request, { sha256, continuation: key, journal: intent !== undefined }))) {
      throw new FactoryError(RECOVERY_INVALID, `${RECOVERY_INVALID_MESSAGE} The message sent to the job is missing or changed, so its turn does not run without it. Abort or reset the job.`);
    }
  }
}

// Withdraw only before the continuation's decision is applied.
// If the same request returns with changed bytes, refuse it and keep the staging.
// For any other withdrawal, retire a changed request first so a later runner cannot deliver it.
export async function withdrawStaged(store: WorkflowCheckpointStore, jobDir: string, key: string, bound: ContinuationRecord['input'], requestId?: string): Promise<void> {
  if (bound !== undefined && (await heldSay(jobDir, bound.request_id))?.sha256 !== bound.sha256) {
    if (bound.request_id === requestId) {
      throw new FactoryError('invalid_state', 'The queued message changed after the run took it, so it cannot be delivered. Send it again.');
    }
    await retireSay(jobDir, bound.request_id);
    owedSays.delete(bound.request_id);
  }
  await store.dropContinuation(key);
}

// Hold the runner lock. Recheck the request and source proof before closing any attempt.
// Charge ended sessions before moving the cursor. Only the cursor's attempts may be active.
// For a finished job, clear its delivery results in the same write that applies the entry.
export async function retireSource(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, { decision, input, original_stop: stop }: Pick<Extract<ContinuationRecord, { route: 'workflow' }>, 'decision' | 'input' | 'original_stop'>): Promise<void> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  if (input === undefined || (await heldSay(dir, input.request_id))?.sha256 !== input.sha256) {
    throw requestLost();
  }
  const staged = await store.load();
  const source = decision.source;
  if (staged === undefined || staged.position.stepId !== source.stepId || staged.position.attempt !== source.attempt || !(await attemptProved(dir, staged))) {
    return refuseUnproved(ports, job);
  }
  if (Object.hasOwn(FINISHED, stop.code)) {
    await applyEntry(store, await reopening(workflow));
    return;
  }
  await settleActive(ports.store.jobs, job, store, workflow);
  await closeCursor(store);
}

// Hold the runner lock. Clear delivery results with the move since they describe the old base.
export async function applyMove(store: WorkflowCheckpointStore, workflow: EffectiveWorkflow): Promise<void> {
  const { enteringResults } = await import('./workflow-landing-recovery.js');
  await applyEntry(store, (checkpoint) => ({ ...checkpoint, results: enteringResults(workflow, checkpoint) }));
}

// Record the decision as applied in this write so a later applyDecision for its ID is a no-op.
async function applyEntry(store: WorkflowCheckpointStore, entered: (checkpoint: WorkflowCheckpointV1) => WorkflowCheckpointV1): Promise<void> {
  await store.amend((next) => {
    const entry = next.decisions.pending;
    if (entry?.decision.kind !== 'back' || entry.decision.rule.kind !== 'entry') {
      return false;
    }
    Object.assign(next, entered(next));
    next.position = { stepId: entry.decision.to, attempt: null };
    delete next.context.providerLimit;
    next.decisions = { pending: null, last: entry, applied: [...next.decisions.applied, entry.id] };
    return true;
  });
}

// Hold the runner lock and settle ended sessions first. Close children before their group.
// Interrupt only after proving none of the attempt's effects ran. Charged sessions add zero.
// Without a settled session, usage for the attempt's providers stays unknown.
export async function closeCursor(store: WorkflowCheckpointStore): Promise<void> {
  const checkpoint = await store.load();
  const cursor = checkpoint?.position.attempt;
  if (checkpoint === undefined || cursor === null || cursor === undefined) {
    return;
  }
  const childrenFirst = (attempt: string): string[] => [...Object.values(checkpoint.joins?.[attempt]?.childAttempts ?? {}).flatMap(childrenFirst), attempt];
  for (const attempt of childrenFirst(cursor)) {
    const record = checkpoint.attempts[attempt]!;
    if (record.disposition === 'active') {
      const charged: Usage = (record.settled_sessions ?? []).length > 0 ? Object.fromEntries(record.usageKeys.map((key) => [key, 0])) : {};
      await store.interruptAttempt(attempt, charged);
    }
  }
}
