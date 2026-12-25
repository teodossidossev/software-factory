// A command on a workflow run. A user's (WorkflowRecovery.command calls routeCommand under the job's
// lock): its classic guards, the evaluation of the frozen workflow's command edges, and the staging of
// what they decide.
//
// The entry: a message at a stop that no declared Say edge takes keeps the run on its frozen workflow.
// It enters an Implementer step (entryStep) through the continuation a declared Say has: the held
// request, its journal and its pickup are the same, and its decision's rule is entry (messageEntry). It
// charges no counter. A stop with a rule of its own keeps its route (enter).
//
// A finished job (ready for the user's review, or handed over) whose user asks for a change is entered
// the same way while its run has nothing outstanding at a completed delivery step. The finished delivery
// gives way with the entry (reopening): its results are not the next one's, and the review rounds start
// their count again, as the job's own limits do.
//
// The move of a part onto its base, once the ticket it builds on is merged, is the factory's own command on a
// finished job (movePart): one decision back to the step that runs Clean, with an entry's rule. It is staged
// before anything changes, applied with the job's first change, charges nothing, and the finished delivery's
// results give way in the write that applies it (applyMove). A move is told by its record alone (partMove).
//
// The source: as an entry is applied, what the stop left running is closed first (retireSource), since
// only the cursor's attempts may be active.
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
import { isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { checkLastReviewSend } from '../last-review-choices.js';
import { settleJournal } from './continuation-effects.js';
import { comparisonAccept, OPTED_RETRY_REFUSAL, optedRetryAt, STANDALONE_RETRY_REFUSAL } from './e2e-baseline.js';
import { checkAcceptable } from './test-step.js';
import { refuseOverBudget } from './workflow-budget.js';
import { type CommandRoute, type EngineSelector, runEngine } from './workflow-dispatch.js';
import { authorizedAccept, commandFacts, comparisonRetryFrom, continuationAction, floorRetry, floorRetryAsked, isDeliveryStep, originalStop, stepHandler, stockEdge, verifiedUnavailable } from './workflow-dispatch-adapters.js';
import { journalPublishes } from './continuation-journal.js';
import { attemptProved, openContinuation, ownedRequest } from './workflow-continuations.js';
import { contextOf, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { settleNative, type SettlementContinuations } from './workflow-dispute-settlement.js';
import { againDecision } from './workflow-escalation-settlement.js';
import { stepWithHandler } from './workflow-last-review-triage.js';
import { settleActive } from './workflow-sessions.js';

type Command = Exclude<RunnerRequest, { kind: 'turn' }>;

// What the routing uses of WorkflowRecovery: the engine's selector, the classic guards, the
// publication of a decision and a settlement's continuations.
export interface CommandSite {
  ports: WorkflowPorts;
  select: EngineSelector;
  guard: (job: Job, request: Command) => void;
  publish: (job: Job, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision) => Promise<Job>;
  continuations: () => SettlementContinuations;
}

// A user's command (src/workflow-evaluator.ts's evaluateCommand) at the checkpoint's position, its
// classic guards rechecked first. A classic run's command is evaluated with the facts commandFacts
// derives from the original stop. A stock edge's dispatching decision (classic.yaml's command edges) is
// staged with its continuation under command:<kind>:<attempt> in one write, after its proof is
// verified, and handed back (continue): the dispatch runs the classic handler as its adapter, the
// decision applied at the handler's first change (Core.continueOnFirstChange). An unfinished
// continuation of the same command at the stop it answered (or owning the same Say request) is carried
// on, never staged again. Any other decision is staged and applied once under command:<kind>:<attempt>,
// and published (a stop with its row's error, a move between phases with its transition, the
// decision's ID on job.json). A miss (undeclared, no current result, no edge that matches) is, for a
// message at a stop or to a finished job, the entry (enter), and for Retry review the round once more
// (again); every other miss has no route (fallback: its caller refuses it). requestId: the runner
// request's ID (a Say's owned request). Only under the job's lock.
export async function routeCommand(site: CommandSite, scope: { workspace: string; ticket: string }, request: Command, kind: CommandKind, requestId?: string): Promise<CommandRoute> {
  const { ports } = site;
  const { jobs } = ports.store;
  const current = await ports.store.job(scope.workspace, scope.ticket);
  const recovery = await validateRecovery(ports, current);
  const { snapshot, store, checkpoint } = recovery;
  const workflow = snapshot.payload.workflow;
  const declared = checkpoint !== undefined && checkpoint.superseded === undefined && (workflow.transitions ?? []).some((transition) => isCommandEdge(transition, kind));
  // The owner rechecks the classic command's guards (the stop rows' preconditions with them) on the job as it is now, before a declared command is evaluated and before a missed one
  // enters or has no route: a refused command changes nothing. The Retry at the quality floor's stop is routed by floorRetry below, or refused.
  site.guard(current, request);
  // A message at an after hook's hold of a step that cannot run again is refused before any Say transition is
  // evaluated, staged or applied, and before a missed Say enters or has no route (workflow-guarded-retry.ts's refuseHeldHook).
  if (kind === 'say') {
    await (await import('./workflow-guarded-retry.js')).refuseHeldHook(ports, current);
  }
  // A Say that is the last review's Send goes only while the job still waits at the Send's iteration (checkLastReviewSend), before anything is evaluated.
  await (request.kind === 'say' ? checkLastReviewSend(jobs, current, request.message) : undefined);
  await checkUnavailableAccept(ports, current, kind);
  const floor = floorRetryAsked(current, kind, declared && checkpoint !== undefined);
  // An opted-in e2e step's Retry at e2e_unavailable runs on a declared Retry route only (optedRetryAt refuses it undeclared, never a fallback).
  const optedRetry = await optedRetryAt(ports, current, kind, checkpoint, declared);
  // No route; past the frozen budget, that refusal comes first, the cost stop Stop-only (refuseOverBudget).
  const fallback = async (): Promise<{ kind: 'fallback' }> => (await refuseOverBudget(jobs, current, snapshot, checkpoint), { kind: 'fallback' } as const);
  // A settlement stays on the frozen workflow (settleNative: its reply, or undefined where it has no route).
  const settled = !declared && checkpoint !== undefined && request.kind === 'settle' ? await settleNative(ports, site.continuations(), current, { snapshot, store, checkpoint }, request) : undefined;
  if (settled !== undefined) return settled;
  if (checkpoint === undefined || checkpoint.superseded !== undefined || (!declared && kind !== 'say' && kind !== 'review')) {
    return fallback(); // the workflow does not declare the command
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
  // The cursor's bound result is read back and verified before it routes anything.
  const bound = position.attempt === null ? undefined : checkpoint.attempts[position.attempt]?.resultRef;
  const dir = jobs.dir(current.workspace, current.ticket);
  if (bound !== undefined && (await readBoundResult(dir, bound)) === undefined) {
    return refuseUnproved(ports, current);
  }
  const context = contextOf(checkpoint, Date.now(), budgetOf(snapshot));
  const facts = snapshot.payload.template_id === 'classic' ? commandFacts(checkpoint, workflow, stop?.code) : {};
  // An inconclusive E2E comparison's stop: Retry and Say matched on the failed result projected as needs_human (comparisonRetryFrom, as the arbiter's admission).
  const projected = floor ? undefined : await comparisonRetryFrom(dir, current, checkpoint, workflow, kind, stop?.code);
  const evaluated = floor ? await floorRetry(jobs, current, snapshot.payload, checkpoint, ports.settings, { ...context, facts: { ...context.facts, ...facts } }, (stepId) => stepHandler(workflow, stepId)) : evaluateCommand(workflow, position, kind, { ...context, facts: { ...context.facts, ...facts } }, projected);
  if (evaluated.kind !== 'decision' && ((kind === 'retry' && projected !== undefined) || optedRetry)) throw new FactoryError('invalid_state', OPTED_RETRY_REFUSAL);
  if (evaluated.kind !== 'decision') {
    return missed();
  }
  const id = commandKey(kind, position.attempt);
  const stock = evaluated.decision.kind === 'needs_human' ? undefined : stockEdge(snapshot.payload, evaluated.decision);
  const stopReason = evaluated.decision.kind === 'needs_human' ? evaluated.decision.reason.code : undefined;
  // An opted-in e2e step's own declared Retry (no stock edge) is not carried out live: refused before anything is staged.
  // A budget stop (cost_cap, usage_incomplete) has no stock edge either: it is staged and published below, not refused here.
  if (optedRetry && stock === undefined && stopReason !== 'cost_cap' && stopReason !== 'usage_incomplete') throw new FactoryError('invalid_state', STANDALONE_RETRY_REFUSAL);
  if (stock !== undefined && stop !== undefined) {
    if (!(await attemptProved(dir, checkpoint))) {
      return refuseUnproved(ports, current);
    }
    // The proof the edge's command needs, checked before anything is written: a check's Accept
    // over its proved failure, a Retry over a run that could not happen (the quality floor's: floorRetry's); a Say's owned request.
    const accept = kind === 'accept' && (stop.code === 'tests_failed' || stop.code === 'e2e_failed') ? await authorizedAccept(ports, current, checkpoint, workflow, stop.code) : undefined;
    if (kind === 'retry' && !floor) {
      await verifiedUnavailable(jobs, current, checkpoint, workflow, stop.code);
    }
    const input = kind === 'say' ? await ownedRequest(dir, requestId) : undefined;
    if (kind === 'say' && input === undefined) {
      throw requestLost(); // not a held queued request: nothing could prove its one delivery
    }
    await stage(store, id, current, { action: continuationAction(kind, stock), stop, decision: evaluated.decision, input, accept });
    return { kind: 'continue', key: id };
  }
  // A declared Accept is recorded with the routing it authorizes, in the same change.
  await store.stageDecision(id, evaluated.decision, kind === 'accept' ? await authorizedAccept(ports, current, checkpoint, workflow) : undefined);
  await store.applyDecision(id);
  const published = await site.publish(current, workflow, id, evaluated.decision);
  if (kind === 'say' && requestId !== undefined) {
    // Answered by the workflow without the classic Say: no delivery is owed, the held request retired.
    await retireSay(dir, requestId);
  }
  return { kind: 'decided', result: { state: published.state, decision: id } };
}

// The key of a command's decision at the attempt it leaves.
const commandKey = (kind: CommandKind, attempt: string | null): string => `command:${kind}:${attempt ?? 'none'}`;

// Refuses a command whose bound results do not read back: the recovery stop, as invalid recovery data.
async function refuseUnproved(ports: WorkflowPorts, job: Job): Promise<never> {
  await stopInvalidRecovery(ports, job);
  throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
}

// The refusal of an entry whose held request is gone, or no longer the message it was given.
const requestLost = (): FactoryError => new FactoryError('invalid_state', 'The queued message is missing or changed, so it cannot be delivered. Send it again.');

// A command's continuation staged with its decision, and its journal
// (src/execution/continuation-journal.ts) with the inputs known now: a Say's request.
async function stage(store: WorkflowCheckpointStore, key: string, job: Job, of: { action: ContinuationAction; stop: { code: string; message: string }; decision: WorkflowDecision; input?: { request_id: string; sha256: string } | undefined; accept?: AcceptRecord | undefined }): Promise<void> {
  const { action, stop, decision, input, accept } = of;
  const intent = { iteration: job.iteration, effects: input === undefined ? [] : [{ kind: 'say' as const, selector: input.request_id, input_sha256: input.sha256, done: false }] };
  await store.stageContinuation(key, { action, original_stop: stop, continued_at: null, route: 'workflow', decision, destination_attempt: null, ...(input !== undefined ? { input } : {}), intent }, accept);
}

// A workflow job's Accept at a check that could not run is refused (invalid_state, test-step.ts's
// checkAcceptable) before anything is written, with what the check needs instead of noRoute's advice.
async function checkUnavailableAccept(ports: WorkflowPorts, job: Job, kind: CommandKind): Promise<void> {
  const code = canonicalStop(job.error?.code, job.error?.message, new Date());
  if (kind !== 'accept' || job.state !== 'needs_human' || !UNAVAILABLE_CHECKS.includes(code)) {
    return;
  }
  const check = code === 'e2e_unavailable' ? 'e2e' : 'tests';
  const record = await ports.store.jobs.readTests(job.workspace, job.ticket, job.iteration, check);
  checkAcceptable(record, check, job.iteration, true);
  comparisonAccept(check, record); // an inconclusive E2E comparison's stop: refused
}

// The states of a finished job a message enters from, each with its continuation's stop: its code is the
// state, which the pickup compares with the staged iteration (atOriginalStop).
const FINISHED: Readonly<Partial<Record<JobState, { code: string; message: string }>>> = {
  ready_for_human_review: { code: 'ready_for_human_review', message: 'The job was ready for the user\'s review.' },
  handed_over: { code: 'handed_over', message: 'The job was handed over to the user\'s checkout.' },
};

// What a finished job's checkpoint becomes as the entry of a change is applied: fix_due set, the current
// results of the finished delivery gone (enteringResults), and no use of an edge that a setting caps
// (the review rounds, whose own limits the message starts again). An edge capped by a number keeps its
// uses; every attempt keeps its bound result and evidence.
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

// A finished job's checkpoint as its entry finds it, when its run may be entered: nothing outstanding,
// the cursor at a delivery step's completed attempt, whatever its result. Else undefined. Read again: a
// staged entry withdrawn just before (openContinuation) no longer counts.
async function finishedSource(store: WorkflowCheckpointStore, workflow: EffectiveWorkflow): Promise<WorkflowCheckpointV1 | undefined> {
  const checkpoint = await store.load();
  const { nothingOutstanding } = await import('./workflow-landing-recovery.js');
  return checkpoint !== undefined && nothingOutstanding(checkpoint) && isDeliveryStep(workflow, checkpoint.position.stepId) ? checkpoint : undefined;
}

// The entry of a message at a stop that no Say edge takes, or to a finished job (FINISHED), staged;
// undefined where the message has no route: in any other state, on a run the selector gives to
// the classic engine, at a position that names no attempt, at a guarded stop (its own Retry is the
// workflow's), on a finished job's run that may not be entered (finishedSource), and with no Implementer
// step to enter. Go on at an agent's hold never comes here: it runs the held step again
// (WorkflowSide.heldStep). The stop keeps the job's own error code (a finished job's: its state), which its
// pickup compares (atOriginalStop). Refused before anything is staged: past the frozen budget; a message
// that is not the held request's, or whose request is gone (invalid_state: nothing could prove its one
// delivery); a bound result of the source that does not read back.
async function enter(site: CommandSite, job: Job, message: string, { snapshot, store, checkpoint: given }: Recovery & { checkpoint: WorkflowCheckpointV1 }, requestId: string | undefined): Promise<CommandRoute | undefined> {
  const { ports } = site;
  const { jobs } = ports.store;
  const finished = FINISHED[job.state];
  const stop = finished ?? (job.state === 'needs_human' ? job.error : undefined);
  if (stop === undefined || runEngine(site.select, job) !== 'workflow') {
    return undefined;
  }
  const workflow = snapshot.payload.workflow;
  const checkpoint = finished === undefined ? given : await finishedSource(store, workflow);
  const attempt = checkpoint?.position.attempt ?? null;
  if (checkpoint === undefined || attempt === null) {
    return undefined;
  }
  // Loaded when asked: the module reads workflow-dispatch-recovery.ts as it loads.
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

// Retry review that no declared review edge takes (its guard proved the review_failed stop): the
// iteration's round once more in a new attempt (againDecision), staged; the classic handler is its
// adapter and removes both stored verdicts. Undefined on a run the selector gives to the classic engine,
// and where againDecision has none. Refused before anything is
// staged: past the frozen budget, and with a bound result of the source that does not read back.
async function again(site: CommandSite, job: Job, { snapshot, store, checkpoint }: Recovery & { checkpoint: WorkflowCheckpointV1 }): Promise<CommandRoute | undefined> {
  const { ports } = site;
  const { jobs } = ports.store;
  const { error: stop } = job;
  const decision = stop === undefined || runEngine(site.select, job) !== 'workflow' ? undefined : againDecision({ snapshot, checkpoint });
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

// The refusal of a move whose run has no finished delivery to leave or no step to enter.
const NO_MOVE = 'The move onto the base needs a finished MR preparation and a step that runs Clean in the job\'s workflow.';

// The move of a finished part onto its base (the file's header): the key of the continuation its classic handler
// (MrPart.moveInRunner) runs as the adapter of. The move's own state check is asked again first. One applied and
// not finished is carried on, one staged and never applied is withdrawn (openContinuation). Then a new one is
// staged at the finished delivery (finishedSource), back to the step that runs Clean. Refused before anything is
// staged (invalid_state): a job that is not ready in its own worktree (a handed-over part is taken back first),
// a run without that delivery or that step (NO_MOVE), and one past the frozen budget; a bound result of the
// delivery that does not read back stops the job as invalid recovery data. Only under the job's lock.
export async function movePart(site: CommandSite, scope: { workspace: string; ticket: string }): Promise<string> {
  const { ports } = site;
  const { jobs } = ports.store;
  const job = await ports.store.job(scope.workspace, scope.ticket);
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  site.guard(job, { kind: 'move' });
  if (job.state !== 'ready_for_human_review') {
    throw new FactoryError('invalid_state', `The move onto the base needs ready_for_human_review on the workflow engine; ${job.workspace}/${job.ticket} is ${job.state}.`);
  }
  if (checkpoint === undefined || checkpoint.superseded !== undefined) {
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

// Whether the job's run has a move applied and not finished, which then goes on: its proof of the finished delivery
// went with that delivery's results, so its branch is checked without them (checkBranchCommit's moving). The part
// has not moved yet, so its position is put back at Clean from wherever a cut left it (putPreparationBack; Clean's
// active attempt stays): a preparation begun does not tell whether its gate has settled the checks that need no
// run (a missing test command, a pass or an Accept that still counts), nor whether the workspace still has the
// commands that gate saw, and a new gate settles them again from the records and the workspace. So does the replay of a
// gate that had ended with its change to preparing_mr saved in the move's journal: the job was not written (the
// move's own state check has passed), so that change is withdrawn first, or it would be made with the old checks or,
// at a stop in its place, keep the journal open. The position stays only where the journal holds the change of another
// decision of the gate, a stop or a Fix: the replay publishes that very one. Only under the job's lock, in the
// move's journal.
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

// The Implementer step a message enters, by its action's handler: fix once the run published an
// iteration, implement before, the other handler when that one has no eligible step. Of a handler's
// eligible steps (fix_due true for fix: the message is what the Fix is due for): the cursor's, else the
// one of its newest attempt with a bound result, else the first of the flow. A step inside a parallel
// group is no destination: the cursor stands at the group. Undefined when there is none.
export function entryStep(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, published: boolean): string | undefined {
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

// Whether a continuation is a message's entry (enter's), not a declared Say edge's.
export const messageEntry = (record: ContinuationRecord): boolean => record.route === 'workflow' && record.action === 'say' && record.decision.kind === 'back' && record.decision.rule.kind === 'entry';

// Whether a continuation is a part's move onto its base (movePart's): the Retry that answers the finished job's
// state. The user's Retry answers a stop of a job in needs_human, and no other command of a finished job is one.
export const partMove = (record: ContinuationRecord): boolean => record.route === 'workflow' && record.action === 'retry' && record.original_stop.code === 'ready_for_human_review';

// Whether an applied Say's message (an entry's or a declared edge's) is proved delivered by its journal's
// own evidence (sayDelivered's journal: the attempt of its prompt answered, or parked), and that continuation settled if
// so (settleJournal). Its turn may have failed after it answered, at a stop with the code of the one the
// message answered (turn_failed twice): that stop is the user's to answer, never by the same message
// again. A settlement that fails is logged and leaves the continuation open. Only in the runner, as the
// lock's owner.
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

// Refuses (workflow_recovery_invalid) the replay of a working job's interrupted turn while an applied
// Say (an entry's or a declared edge's) still owes a message nobody can send: not proved delivered
// (sayDelivered, by the evidence its continuation is held to), and its held request gone or no longer
// the bytes bound. The turn would run without the user's instruction. Nothing is written: the
// continuation stays open and its destination's attempt as it is. Only in the runner, as the lock's owner.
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

// A staged continuation whose decision was never applied, withdrawn. A Say's binds its request by the
// bytes it was staged with: the command that brings that request with other bytes (requestId) is refused
// and the staging kept, so changed bytes never take the message's place; withdrawn for any other reason,
// its changed request is retired first, since no later runner may take it for a message of its own.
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

// The attempts a staged entry leaves (its source), closed before its decision moves the cursor: their
// ended sessions charged once (settleActive), then each one still active interrupted, the cursor's group
// after its children. A completed attempt keeps its record and evidence. An attempt whose sessions were
// charged adds nothing more; one without any leaves its providers' totals incomplete (unknown). An effect
// that may have run refuses the interruption (the store's checkpoint_conflict). Inert for what an earlier
// call closed. Refused before anything is closed (each may have changed since the staging): a held
// request that is gone or no longer has the bytes the entry bound (invalid_state: nothing could prove its
// delivery; settleContinuation then withdraws the staging); and, as invalid recovery data, a cursor no
// longer at the source, or a bound result of it that does not read back. A finished job's source has
// nothing to close: its delivery gives way (reopening) in the very write that applies the decision, so a
// cut leaves either the finished delivery's checkpoint, which a replay refused then keeps, or the
// entered one. Only in the runner, as the lock's owner.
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

// A staged move's decision applied, and in the same write the current results of the finished delivery gone
// (enteringResults): its checks, MR text and reviews say nothing about the change on its base. Facts and the edges'
// uses stay as they are. Only in the runner, as the lock's owner.
export async function applyMove(store: WorkflowCheckpointStore, workflow: EffectiveWorkflow): Promise<void> {
  const { enteringResults } = await import('./workflow-landing-recovery.js');
  await applyEntry(store, (checkpoint) => ({ ...checkpoint, results: enteringResults(workflow, checkpoint) }));
}

// The staged entry applied in one write with what it makes of a finished job's checkpoint (entered): applyDecision's
// change for an entry, which charges nothing, so the caller's applyDecision finds it done. Without a staged entry
// nothing is written, and that applyDecision refuses.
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

// What the cursor still has active interrupted, its group after its children, before a decision moves it
// (an entry's source, a new round's or a settlement's: applyContinuation, a Guard Fix's: workflow-guard-fix.ts), once the caller has charged the ended
// sessions (settleActive). A completed attempt keeps its record and evidence. An attempt whose sessions
// were charged adds nothing more; one without any leaves its providers' totals incomplete (unknown). An
// effect that may have run refuses the interruption (the store's checkpoint_conflict). Inert for what an
// earlier call closed. Only in the runner, as the lock's owner.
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
