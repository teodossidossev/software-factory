// Carries out decision answers and resumes journaled answers after an interruption.
// Check the frozen workflow's route before recording an answer. Save the journal at consumption
// so pickup can resume from the saved resolution. Triage has its own replay.
// A Stop is carried out immediately, on its own.
// Other answers wait for all siblings. A native command or triage leads the group if there is one.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import { SANDBOX_UNAVAILABLE } from '../session-wrapper.js';
import { recordSettle } from '../user-actions.js';
import { positionOf } from '../workflow-checkpoint.js';
import { budgetIn, budgetOf, BudgetRefusal } from '../workflow-checkpoint-budget.js';
import type { ContinuationAction, ContinuationRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { SettleItem } from '../workflow-decision-policy.js';
import { confirmedMemberKey, type DecisionRequestEntry, headConflict, pendingRequests, type ResolutionInput, settleItems, type WorkflowDecisionRequestV1, type WorkflowDecisionResolution } from '../workflow-decision-records.js';
import { evaluateCommand, type WorkflowDecision } from '../workflow-evaluator.js';
import { canonicalSha256, type VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { checkContinuation, unapplied } from './workflow-confirmation.js';
import { journaledJobWrite, journaledLedger, journalOf, savedEffect, withJournal } from './continuation-journal.js';
import { effectId } from '../workflow-continuation-journal.js';
import { atOriginalStop, BUDGET_STOPS, settleJournal } from './continuation-effects.js';
import type { AnswerRoute } from './workflow-dispatch-pickup.js';
import { contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { ReplayContinuation } from './workflow-continuations.js';
import { type CommandRoute, workflowStop } from './workflow-dispatch.js';
import { commandRouted, comparisonRetryFrom } from './workflow-dispatch-adapters.js';
import { isGuardedCause } from './workflow-guarded-decisions.js';
import type { CommandKind } from '../workflow-graph.js';
import { continueTriage, settleTriageAnswer, TRIAGE_HANDLERS, type TriageSettlement } from './workflow-last-review-triage.js';
import { budgetStopNow, refuseWorkPastBudget } from './workflow-budget.js';
import { settleActive } from './workflow-sessions.js';
import { admitResolution, disputeRoutes, isSettlement, resolutionPlan, type SettlementContinuations, takesSettlement } from './workflow-dispute-settlement.js';
import { carrySettlement, resumeSettledRound } from './workflow-settlement-handoff.js';
import { againDecision, enterAgain, runsAgain, startAgain } from './workflow-escalation-settlement.js';
import { carryingDecisions, CLASSIC_ROUTES, causeCode, DECISION_REQUESTED, type DecisionContinuations, decisionMessage, decisionRequestFor, recheck, type Resolved } from './workflow-decisions.js';

const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);
const handlerOf = (request: WorkflowDecisionRequestV1, action: string): string | undefined => request.offers.find((offer) => offer.action === action)?.handler;
const isDispute = ({ cause }: WorkflowDecisionRequestV1): boolean => cause.kind === 'dispute';
const noteOf = (resolutionId: string): string => `Settled by workflow decision ${resolutionId}.`;

export const goingOn = (handler: string): 'settle' | 'review' | undefined => (handler === 'settle_findings' ? 'settle' : handler === 'rerun_review' ? 'review' : undefined);

type Store = Awaited<ReturnType<typeof validateRecovery>>['store'];

function declaredEdge(payload: VerifiedSnapshot['payload'], checkpoint: WorkflowCheckpointV1, going: 'settle' | 'review'): WorkflowDecision | undefined {
  const evaluated = evaluateCommand(payload.workflow, positionOf(checkpoint), going, contextOf(checkpoint, Date.now(), budgetOf({ payload })));
  return evaluated.kind === 'decision' ? evaluated.decision : undefined;
}

// A follow-up answers a different stop and cannot use the dispute's fallback rerun.
const roundAgain = (snapshot: Pick<VerifiedSnapshot, 'payload'>, checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1): WorkflowDecision | undefined =>
  (isDispute(request) ? againDecision({ snapshot, checkpoint }) : undefined);

// Save the continuation and stage its decision atomically with consumption.
// The same resolution can be consumed again safely. A confirmed batch member applied in place
// has no journal.
export async function consumeAnswer(job: Job, store: Store, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, handler: string, resolution: string,
  journaled: boolean, inPlace: readonly InPlace[] = []): Promise<WorkflowDecision | undefined> {
  const going = goingOn(handler);
  const evaluated = going === undefined ? undefined : evaluateCommand(workflow, positionOf(checkpoint), going, contextOf(checkpoint, Date.now(), await budgetIn(store)));
  // Only a journaled answer can use the fallback rerun.
  const again = going === 'review' && evaluated?.kind !== 'decision' && journaled;
  const decided = evaluated?.kind === 'decision' ? evaluated.decision : again ? roundAgain((await store.snapshot())!, checkpoint, request) : undefined;
  const original_stop = { code: request.stop_code, message: request.stop_message ?? decisionMessage(job) };
  const kept = { action: handler as ContinuationAction, original_stop, continued_at: null, ...(journaled ? { intent: { iteration: job.iteration, effects: [] } } : {}) };
  const record: ContinuationRecord = handler === 'stop' ? { ...kept, route: 'stop' }
    : decided !== undefined ? { ...kept, route: 'workflow', decision: decided, destination_attempt: null } : { ...kept, route: 'classic' };
  await store.consumeDecisionResolution(request.id, resolution, decided, record, undefined, inPlace);
  return decided;
}

export type InPlace = { request: string; resolution: string };

// Save the triage completion, facts and decision with consumption so replay can finish it.
// Selecting comments also clears the delivery results in that write.
export async function consumeTriage(job: Job, store: Store, request: WorkflowDecisionRequestV1, handler: string, resolution: string, triage: TriageSettlement, inPlace: readonly InPlace[] = []): Promise<void> {
  const original_stop = { code: request.stop_code, message: request.stop_message ?? decisionMessage(job) };
  await store.consumeDecisionResolution(request.id, resolution, triage.decision, { action: handler as ContinuationAction, original_stop, continued_at: null, route: 'workflow', decision: triage.decision, destination_attempt: null }, triage, inPlace);
}

const ANSWER_NAMES: Readonly<Record<string, string>> = { accept: 'Accept', skip: 'Skip', simplify: 'Simplify', retry: 'Retry', settle_findings: 'this settlement', rerun_review: 'a new review' };

export const noAnswerRoute = ({ workspace, ticket }: Pick<Job, 'workspace' | 'ticket'>, handler: string): FactoryError => new FactoryError('invalid_state',
  `The workflow engine has no route for ${ANSWER_NAMES[handler] ?? handler} here. Nothing was changed. Choose another answer, or start again with the files: sf abort ${workspace} ${ticket}, then sf restart ${workspace} ${ticket} --keep-files.`);

// Check before recording the answer. Guarded and sandbox-hold retries can bypass edge matching.
// For a settlement, carried means admitResolution allows it, possibly pending a sibling answer.
export async function checkAnswerRoute(ports: WorkflowPorts, job: Job, payload: VerifiedSnapshot['payload'], checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, handler: string, carried = false): Promise<void> {
  const route = CLASSIC_ROUTES[handler];
  const going = goingOn(handler);
  if ((route === undefined && going === undefined) || (handler === 'retry' && (isGuardedCause(request.cause) || request.stop_code === SANDBOX_UNAVAILABLE))) {
    return;
  }
  const routed = route !== undefined
    ? commandRouted(payload, checkpoint, route.kind, request.stop_code, contextOf(checkpoint, Date.now(), budgetOf({ payload })),
      await comparisonRetryFrom(ports.store.jobs.dir(job.workspace, job.ticket), job, checkpoint, payload.workflow, route.kind, request.stop_code))
    : carried || declaredEdge(payload, checkpoint, going!) !== undefined || (going === 'review' && roundAgain({ payload }, checkpoint, request) !== undefined);
  if (!routed) {
    throw noAnswerRoute(job, handler);
  }
}

type Sibling = { entry: DecisionRequestEntry; resolution: WorkflowDecisionResolution; handler: string };

// When hold is true, record the answer and leave its request open until all siblings are answered.
// Otherwise lead names the sibling to carry out, or is omitted if this answer leads.
export type SiblingPlan = { hold: boolean; inPlace: Sibling[]; lead?: Sibling & { triage?: TriageSettlement } };

// After a partial settlement, accept the same action and payload against the current head or
// as an exact receipt of that head. Recheck only unapplied items so a retry can finish the
// settlement without leaving ledger changes with no matching answer.
export async function appliedHead(ports: WorkflowPorts, job: Job, store: Store, entry: DecisionRequestEntry, input: ResolutionInput, payload: unknown): Promise<{ applied?: WorkflowDecisionResolution; left: unknown }> {
  const repeated = input.actor === 'user' ? await store.findReceipt(input) : undefined;
  if (input.actor === 'user' && (repeated === undefined || !confirmedMemberKey((await store.load())!, `decision:${repeated.id}`))) {
    direct.add(entry);
  }
  const head = entry.resolutions.find((each) => each.id === entry.head);
  if (head === undefined) {
    return { left: payload };
  }
  const left = unapplied(await ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []), head);
  if (canonicalSha256(left) === canonicalSha256(head.payload)) {
    return { left: payload };
  }
  if (input.priorHead !== entry.head && (await store.findReceipt(input))?.id !== head.id) {
    throw headConflict();
  }
  if (input.action !== head.action || canonicalSha256(payload) !== canonicalSha256(head.payload)) {
    throw refused('This request\'s answer is already applied in the ledger by a carry-out that was cut off: give the same answer again to finish it.');
  }
  return { applied: head, left };
}

// Keep confirmed batch answers out of the direct settlement path even when the user repeats one.
const direct = new WeakSet<DecisionRequestEntry>();

// Keep the original ledger if the projected settlement is refused.
function settledOn(ledger: LedgerEntry[], items: SettleItem[], note: string, at: string): LedgerEntry[] {
  const outcome = settleItems(ledger, items, note, at);
  return typeof outcome === 'string' ? ledger : outcome.ledger;
}
const settledBeside = (ledger: LedgerEntry[], { handler, resolution }: Sibling): LedgerEntry[] =>
  (handler === 'settle_findings' ? settledOn(ledger, resolution.payload as SettleItem[], noteOf(resolution.id), resolution.at) : ledger);

// Before recording the final answer, check settlements against the projected ledger in order
// so two siblings cannot settle the same entry. While an answer waits for siblings, check its
// own route. Otherwise check the lead's route.
export async function planSiblings(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, snapshot: VerifiedSnapshot, checkpoint: WorkflowCheckpointV1, entry: DecisionRequestEntry, handler: string, payload: unknown): Promise<SiblingPlan> {
  const { digest, payload: frozen } = snapshot;
  const { workflow } = frozen;
  const siblings = handler === 'stop' ? [] : pendingRequests(checkpoint.decision_requests).filter((each) => each.request.id !== entry.request.id);
  const answered = siblings.filter((each) => each.head !== null).map((each): Sibling => {
    const resolution = each.resolutions.find((candidate) => candidate.id === each.head)!;
    return { entry: each, resolution, handler: handlerOf(each.request, resolution.action)! };
  });
  const leads = answered.filter((each) => goingOn(each.handler) === undefined);
  const own = handler === 'settle_findings' && isDispute(entry.request) && direct.has(entry) && takesSettlement(continuations, frozen);
  const hold = answered.length < siblings.length;
  const admitted = (before: LedgerEntry[]): Promise<boolean> => admitResolution(ports, continuations, job, settledOn(before, payload as SettleItem[], 'checked', now()), hold);
  if (hold) {
    await refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler);
    const carried = own && await admitted(answered.reduce(settledBeside, await ports.store.jobs.readLedger(job.workspace, job.ticket)));
    await checkAnswerRoute(ports, job, frozen, checkpoint, entry.request, handler, carried);
    return { hold, inPlace: [] };
  }
  const kinds = [...answered.map((each) => goingOn(each.handler)), goingOn(handler)];
  if (kinds.filter((each) => each === undefined).length > 1) {
    throw refused('More than one of the answers at this stop runs its own command (a native command, a Stop or the last review\'s triage): change one of them to a settlement or a rerun first.');
  }
  // The group's one continuation must run the review for every rerun answer.
  if (kinds.includes('review') && kinds.some((each) => each !== 'review')) {
    throw refused('A rerun of the review goes with other reruns only: beside a settlement or a command at this stop it would not run. Change it, or the other answers, first.');
  }
  let ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket);
  for (const sibling of answered) {
    await recheck(ports, job, digest, workflow, sibling.entry.request, sibling.resolution.action);
    // A retry must leave out items this resolution already settled.
    await checkContinuation(ports, job, sibling.handler, unapplied(ledger, sibling.resolution), ledger);
    ledger = settledBeside(ledger, sibling);
  }
  await checkContinuation(ports, job, handler, payload, ledger);
  const lead = leads[0];
  const carried = own && lead === undefined && await admitted(ledger);
  const triage = lead !== undefined && TRIAGE_HANDLERS.includes(lead.handler)
    ? await settleTriageAnswer(ports, job, workflow, checkpoint, lead.entry.request, lead.handler, lead.resolution.payload, lead.resolution.actor, budgetOf(snapshot)) : undefined;
  await refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler);
  await checkAnswerRoute(ports, job, frozen, checkpoint, (lead?.entry ?? entry).request, lead?.handler ?? handler, carried);
  return { hold, inPlace: answered.filter((each) => each !== lead), ...(lead === undefined ? {} : { lead: { ...lead, ...(triage === undefined ? {} : { triage }) } }) };
}

// Hold the operation lock. Consume all siblings with the lead in one checkpoint write.
// In-place settlements write the ledger first. A cut before consumption requires the same answer.
// For a settlement handoff, pickup can resume from recorded answers even before consumption.
export async function carrySiblings(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, store: Store, workflow: EffectiveWorkflow, plan: SiblingPlan,
  own: Sibling & { triage?: TriageSettlement }, result: Resolved['result']): Promise<Resolved> {
  const lead = plan.lead ?? own;
  const inPlace = plan.lead === undefined ? plan.inPlace : [...plan.inPlace, own];
  const { request } = lead.entry;
  const handoff = await userSettles(ports, continuations, job, lead)
    ? await resolutionPlan(ports, continuations, job, store, request.stop_message ?? decisionMessage(job), await settledBy(ports, job, [...inPlace, lead].map((each) => each.resolution))) : undefined;
  for (const sibling of handoff === undefined ? inPlace : []) {
    await (sibling.handler === 'settle_findings' ? settleMember(ports, job, sibling.resolution) : undefined);
  }
  const members = inPlace.map((each) => ({ request: each.entry.request.id, resolution: each.resolution.id }));
  await (handoff !== undefined ? store.consumeDecisionResolution(request.id, lead.resolution.id, handoff.decision, handoff, undefined, members)
    : lead.triage !== undefined ? consumeTriage(job, store, request, lead.handler, lead.resolution.id, lead.triage, members)
    : consumeAnswer(job, store, (await store.load())!, workflow, request, lead.handler, lead.resolution.id, true, members));
  const carried = await continueWith(ports, continuations, job, store, request, lead.resolution, { request_id: request.id, resolution_id: lead.resolution.id, state: job.state });
  return { result: { ...result, state: carried.result.state }, ...(carried.classic === undefined ? {} : { classic: { ...carried.classic, requestId: request.id } }) };
}

async function userSettles(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, answer: Sibling): Promise<boolean> {
  if (answer.handler !== 'settle_findings' || answer.resolution.actor !== 'user' || !isDispute(answer.entry.request)) {
    return false;
  }
  const { snapshot, checkpoint } = await validateRecovery(ports, job);
  return checkpoint !== undefined && !confirmedMemberKey(checkpoint, `decision:${answer.resolution.id}`) && takesSettlement(continuations, snapshot.payload);
}

async function settledBy(ports: WorkflowPorts, job: Job, resolutions: readonly WorkflowDecisionResolution[]): Promise<LedgerEntry[]> {
  let ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket);
  for (const resolution of resolutions) {
    const outcome = settleItems(ledger, resolution.payload as SettleItem[], noteOf(resolution.id), resolution.at);
    if (typeof outcome === 'string') {
      throw refused(outcome);
    }
    ledger = outcome.ledger;
  }
  return ledger;
}

// Once all effects are proved, finalize the journal and its request in one write.
async function finish(ports: WorkflowPorts, job: Job, store: Store, key: string, staged: ContinuationRecord | undefined, requestId: string): Promise<void> {
  if (staged?.intent !== undefined) {
    const checkpoint = await store.load();
    await settleJournal(ports, (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, store, checkpoint!, key);
    return;
  }
  if (staged !== undefined) {
    await store.markContinuation(key, now());
  }
  await store.markDecisionContinued(requestId);
}

export async function continueWith(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolution, result: Resolved['result']): Promise<Resolved> {
  const key = `decision:${resolution.id}`;
  const carried = await withJournal(ports.store.jobs, ports.settings.config.stateDir, job, key, () => carryOut(ports, continuations, job, store, request, resolution, result));
  const record = (await store.load())?.continuations?.[key];
  const payload = record?.action === 'settle_findings' || record?.action === 'rerun_review' ? (await store.snapshot())?.payload : undefined;
  const again = payload !== undefined && runsAgain(record, payload.workflow);
  if (payload === undefined || (!again && !isSettlement(record, payload))) {
    return carried;
  }
  // Start the review outside the journal. An immediate review stop belongs to the new round.
  await (again ? startAgain(ports, continuations.resumeRound, job, key) : resumeSettledRound(ports, continuations, job, key));
  return { ...carried, result: { ...carried.result, state: (await ports.store.job(job.workspace, job.ticket)).state } };
}

async function carryOut(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolution, result: Resolved['result']): Promise<Resolved> {
  const handler = handlerOf(request, resolution.action)!;
  const key = `decision:${resolution.id}`;
  const staged = (await store.load())?.continuations?.[key];
  const payload = handler === 'settle_findings' ? (await store.snapshot())?.payload : undefined;
  if (payload !== undefined && isSettlement(staged, payload)) {
    return { result: { ...result, state: (await carrySettlement(ports, continuations, job, key)).state } };
  }
  const journal = journalOf(job);
  if (handler === 'stop') {
    // Replay a saved abort write so the transition can repair its missing state event.
    const saved = journal === undefined ? undefined : await savedEffect(journal, 'job_write', 'transition/aborted/1');
    const aborted = job.state === 'aborted' && saved === undefined ? job : await ports.store.transition(job, 'aborted', 'abort');
    await finish(ports, job, store, key, staged, request.id);
    return { result: { ...result, state: aborted.state } };
  }
  if (TRIAGE_HANDLERS.includes(handler)) {
    return { result: { ...result, state: (await continueTriage(ports, continuations, job, store, request, resolution, handler)).state } };
  }
  const going = goingOn(handler);
  if (going === undefined) {
    // Restore the saved stop so the native command can run its usual checks.
    const { kind } = CLASSIC_ROUTES[handler]!;
    const current = await ports.store.job(job.workspace, job.ticket);
    const issued = issuedDecision((await store.load())!, request, kind);
    if (issued !== undefined && current.workflow_decision === issued.id) {
      await finish(ports, job, store, key, staged, request.id);
      return { result: { ...result, state: current.state } };
    }
    const saved = journal === undefined ? undefined : await savedEffect(journal, 'job_write', 'restore_stop');
    // An unfinished restore may already be on disk. Replay it through the journal for proof.
    if ((current.state === 'needs_human' && current.error?.code === DECISION_REQUESTED) || saved?.entry.done === false) {
      const restored: Job = { ...current, error: { code: request.stop_code, message: staged?.original_stop.message ?? decisionMessage(current) } };
      // If the command put the hold back, restore the stop even with a finished journal entry.
      await (saved?.entry.done === true ? ports.store.jobs.write(restored) : journaledJobWrite(ports.store.jobs, 'restore_stop', restored));
    }
    if (issued !== undefined) {
      // Publish the saved decision after a cut. The command might miss if evaluated at its
      // destination.
      await store.applyDecision(issued.id);
      const published = await continuations.publish(await ports.store.job(job.workspace, job.ticket), (await store.snapshot())!.payload.workflow, issued.id, issued.decision);
      await finish(ports, job, store, key, staged, request.id);
      return { result: { ...result, state: published.state } };
    }
    return { result, classic: { key, kind } };
  }
  // A saved answer without a continuation record can use its staged decision or declared edge.
  const checkpoint = (await store.load())!;
  const { pending, last } = checkpoint.decisions;
  const decision = staged !== undefined ? (staged.route === 'workflow' ? staged.decision : undefined)
    : [pending, last].find((each) => each?.id === key)?.decision ?? declaredEdge((await store.snapshot())!.payload, checkpoint, going);
  if (decision === undefined) {
    await classicRouteEnded(ports, job, request.id);
    throw noAnswerRoute(job, handler);
  }
  if (handler === 'settle_findings') {
    let ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket);
    const note = `Settled by workflow decision ${resolution.id}.`;
    let changed: string[] = [];
    const written = await journaledLedger(ports.store.jobs, job, 'settle', () => {
      const outcome = settleItems(ledger, resolution.payload as SettleItem[], note, resolution.at);
      if (typeof outcome === 'string') {
        throw refused(outcome);
      }
      changed = outcome.changed;
      return { ledger: outcome.changed.length > 0 ? outcome.ledger : ledger };
    });
    ledger = written.ledger;
    // On replay, recover the settled IDs from the saved ledger and resolution time.
    const ids = journal !== undefined && changed.length === 0
      ? (resolution.payload as SettleItem[]).map((item) => item.id).filter((id) => ledger.find((entry) => entry.id === id)?.settled?.at === resolution.at) : changed;
    // A cut after an in-place settlement may have left these events in the log already.
    const logged = await settlesLoggedAt(ports, job, resolution.at);
    for (const id of ids.filter((each) => !logged.has(each))) {
      await recordSettle(ports.store.jobs, job.workspace, job.ticket, job.iteration, ledger, id);
    }
  }
  await goOn(ports, continuations, job, store, decision, causeCode(request.cause), key);
  await finish(ports, job, store, key, staged, request.id);
  return { result: { ...result, state: (await ports.store.jobs.read(job.workspace, job.ticket))?.state ?? job.state } };
}

// Missing log means no events. An unreadable log throws because guessing could duplicate
// a settlement event. An invalid line proves nothing.
export async function settlesLoggedAt(ports: WorkflowPorts, job: Job, at: string): Promise<Set<string>> {
  const text = await readFile(join(ports.store.jobs.dir(job.workspace, job.ticket), 'events.jsonl'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return '';
  });
  const ids = new Set<string>();
  for (const line of text.split('\n').filter((each) => each.includes('"settle"'))) {
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.type === 'user_action' && record.action === 'settle' && record.ts === at && typeof record.id === 'string') {
        ids.add(record.id);
      }
    } catch { // invalid JSON or a null record proves no event
    }
  }
  return ids;
}

// Write the ledger before logging events. After a cut, fill in missing events for entries
// with this resolution's note and timestamp.
export async function settleMember(ports: WorkflowPorts, job: Job, resolution: WorkflowDecisionResolution): Promise<void> {
  const note = noteOf(resolution.id);
  const items = resolution.payload as SettleItem[];
  const outcome = settleItems(await ports.store.jobs.readLedger(job.workspace, job.ticket), items, note, resolution.at);
  if (typeof outcome === 'string') {
    throw refused(outcome);
  }
  await (outcome.changed.length === 0 ? undefined : ports.store.jobs.writeLedger(job.workspace, job.ticket, outcome.ledger));
  const logged = await settlesLoggedAt(ports, job, resolution.at);
  for (const { id } of items) {
    const settled = outcome.ledger.find((each) => each.id === id)?.settled;
    await (settled?.note !== note || settled.at !== resolution.at || logged.has(id) ? undefined : recordSettle(ports.store.jobs, job.workspace, job.ticket, job.iteration, outcome.ledger, id));
  }
}

// Hold the operation lock. Pass key on success to finish the continuation. On refusal, omit it
// to restore decision_requested at either saved stop and let the user repeat the answer.
export async function classicRouteEnded(ports: WorkflowPorts, given: Job, requestId: string, key?: string): Promise<void> {
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  const { store, checkpoint } = await validateRecovery(ports, job);
  const entry = checkpoint?.decision_requests?.[requestId];
  if (key !== undefined) {
    await finish(ports, job, store, key, checkpoint?.continuations?.[key], requestId);
    return;
  }
  if (entry !== undefined && job.state === 'needs_human' && [entry.request.stop_code, causeCode(entry.request.cause)].includes(job.error?.code ?? '')) {
    await ports.store.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: decisionMessage(job, entry.request) } });
  }
}

// Resume from either the decision hold or the restored stop. If publication has moved the job
// past both, leave it there.
async function goOn(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, store: Store, decision: WorkflowDecision, code: string, id: string): Promise<void> {
  const current = await ports.store.job(job.workspace, job.ticket);
  if (current.state !== 'needs_human' || (current.error?.code !== DECISION_REQUESTED && current.error?.code !== code)) {
    return;
  }
  const restored: Job = { ...current, error: { code, message: decisionMessage(current) } };
  await journaledJobWrite(ports.store.jobs, 'restore_stop', restored);
  const { snapshot, checkpoint } = await validateRecovery(ports, restored);
  if (runsAgain(checkpoint!.continuations?.[id], snapshot.payload.workflow)) {
    await enterAgain(ports, restored, id);
    return;
  }
  await store.stageDecision(id, decision);
  await store.applyDecision(id);
  await continuations.publish(restored, snapshot.payload.workflow, id, decision);
}

type Command = (job: Job, request: { kind: 'accept' | 'simplify' | 'retry' }, kind: CommandKind) => Promise<CommandRoute>;

// User and arbiter answers follow the same command routing and checks.
export function answerRoute(command: Command, adapter: ReplayContinuation): AnswerRoute {
  return async (job, _key, kind) => {
    const routed = await command(job, { kind }, kind);
    if (routed.kind === 'decided') {
      return routed.result;
    }
    if (routed.kind === 'continue') {
      return adapter(job, routed.key, { kind });
    }
    throw noAnswerRoute(job, CLASSIC_ROUTES.skip!.stops.includes(job.error?.code ?? '') && kind === 'accept' ? 'skip' : kind);
  };
}

// A child's request can be answered by a command at its enclosing join.
function commandIds(checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, kind: CommandKind): string[] {
  const { attempt } = request.origin;
  const joined = Object.entries(checkpoint.joins ?? {}).filter(([, join]) => Object.values(join.childAttempts).some((child) => child === attempt)).map(([group]) => group);
  return [attempt ?? 'none', ...joined].map((at) => `command:${kind}:${at}`);
}

// Only a command decision without its own continuation can be published here directly.
function issuedDecision(checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, kind: CommandKind): { id: string; decision: WorkflowDecision } | undefined {
  const found = checkpoint.decisions.pending ?? checkpoint.decisions.last;
  return found !== null && commandIds(checkpoint, request, kind).includes(found.id) && checkpoint.continuations?.[found.id] === undefined ? found : undefined;
}

// A native budget stop can overwrite the restored stop before the command runs. Its journal
// still needs protection if the restore is unproved or its write tag is still on the job.
// A published command decision takes precedence over that inference.
function refusedAtBudget(job: Job, checkpoint: WorkflowCheckpointV1): string[] {
  if (job.state !== 'needs_human' || !BUDGET_STOPS.includes(job.error?.code ?? '')) {
    return [];
  }
  return Object.values(checkpoint.decision_requests ?? {}).flatMap((entry) => {
    const key = `decision:${entry.consumed}`;
    const record = entry.continued ? undefined : checkpoint.continuations?.[key];
    const route = record?.route === 'classic' ? CLASSIC_ROUTES[record.action] : undefined;
    if (record?.intent === undefined || route === undefined) {
      return [];
    }
    const restore = record.intent.effects.find((effect) => effect.kind === 'job_write' && effect.selector === 'restore_stop');
    const last = job.continuation_write?.continuation === key && job.continuation_write.effect === effectId('job_write', 'restore_stop');
    if ((restore?.done === true && !last) || commandIds(checkpoint, entry.request, route.kind).includes(job.workflow_decision ?? '')) {
      return [];
    }
    return [key, ...issuedCommands(checkpoint, record)];
  });
}

const issuedCommands = (checkpoint: WorkflowCheckpointV1, answer: ContinuationRecord): string[] => Object.entries(checkpoint.continuations ?? {})
  .filter(([id, each]) => answer.route === 'classic' && id.startsWith('command:') && each.action === answer.action
    && each.original_stop.code === answer.original_stop.code && each.intent?.iteration === answer.intent?.iteration).map(([id]) => id);

// Filter the view used for pickup and finalization so refused journals stay on disk.
export function withoutRefused(job: Job, checkpoint: WorkflowCheckpointV1): WorkflowCheckpointV1 {
  const refusedKeys = refusedAtBudget(job, checkpoint);
  return refusedKeys.length === 0 ? checkpoint
    : { ...checkpoint, continuations: Object.fromEntries(Object.entries(checkpoint.continuations ?? {}).filter(([key]) => !refusedKeys.includes(key))) };
}

// Restore the answer's saved stop before replaying its command under the existing key.
// Past the frozen budget, drop an unapplied command and leave an applied one open.
export function restoredReplay(ports: WorkflowPorts, continuations: SettlementContinuations, replay: ReplayContinuation): ReplayContinuation {
  return async (job, key, request) => {
    const ready = await ports.locks.locked(async (): Promise<{ at: Job; issuer?: { request: string; key: string } } | undefined> => {
      const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
      const { snapshot, store, checkpoint } = await validateRecovery(ports, current);
      const entry = Object.values(checkpoint?.decision_requests ?? {}).find((each) => !each.continued && carryingDecisions.has(`decision:${each.consumed}`));
      if (checkpoint === undefined || entry === undefined) {
        return { at: job };
      }
      if ((await budgetStopNow(ports.store.jobs, current, snapshot, checkpoint)) !== undefined) {
        await (checkpoint.decisions.applied.includes(key) ? undefined : store.dropContinuation(key));
        return undefined;
      }
      const resolution = entry.resolutions.find((each) => each.id === entry.consumed)!;
      await continueWith(ports, continuations, current, store, entry.request, resolution, { request_id: entry.request.id, resolution_id: resolution.id, state: current.state });
      return { at: await ports.store.job(job.workspace, job.ticket), issuer: { request: entry.request.id, key: `decision:${resolution.id}` } };
    });
    if (ready === undefined) {
      return undefined;
    }
    const answered = await replay(ready.at, key, request);
    const { issuer } = ready;
    await (issuer === undefined ? undefined : ports.locks.locked(() => classicRouteEnded(ports, ready.at, issuer.request, issuer.key)));
    return answered;
  };
}

async function refusedPastBudget(ports: WorkflowPorts, job: Job, held: (job: Job) => boolean, request: WorkflowDecisionRequestV1, handler: string | undefined, key: string): Promise<boolean> {
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  if (checkpoint !== undefined && refusedAtBudget(job, checkpoint).includes(key)) {
    return true;
  }
  if (!held(job) || handler === undefined || handler === 'stop') {
    return false;
  }
  const route = CLASSIC_ROUTES[handler];
  const issued = checkpoint === undefined || route === undefined ? undefined : issuedDecision(checkpoint, request, route.kind);
  if (issued !== undefined && job.workflow_decision === issued.id) {
    return false;
  }
  if (checkpoint !== undefined && checkpoint.decisions.pending !== null && [key, issued?.id].includes(checkpoint.decisions.pending.id)) {
    return refusedStaged(ports, job, snapshot, store);
  }
  return refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler).then(() => false, (error: unknown) => {
    if (error instanceof FactoryError && error.code === 'invalid_state') {
      return true;
    }
    throw error;
  });
}

// Charge settled sessions first. Write the budget stop to job.json without staging a second
// decision over the pending one. Keep the pending decision and journal for recovery.
async function refusedStaged(ports: WorkflowPorts, job: Job, snapshot: VerifiedSnapshot, store: Store): Promise<boolean> {
  await settleActive(ports.store.jobs, job, store, snapshot.payload.workflow);
  const checkpoint = (await store.load())!;
  const reason = await budgetStopNow(ports.store.jobs, job, snapshot, checkpoint);
  if (reason === undefined) {
    return false;
  }
  const decision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0 as const, kind: 'needs_human' as const, at: checkpoint.position.stepId, reason };
  const stop = workflowStop(reason, decision.at);
  const refusal = new BudgetRefusal(reason);
  const error = stop.kind === 'stop' ? (await decisionRequestFor(ports, job, decision, stop.error)) ?? stop.error : { code: refusal.code, message: refusal.message };
  await ports.store.jobs.write({ ...((await ports.store.jobs.read(job.workspace, job.ticket)) ?? job), error });
  return true;
}

// Recover a settlement interrupted between recording the answers and consuming them.
// Every pending request must have a settlement answer. The latest one must be the user's own
// dispute or escalation settlement. Confirmed batches have their own replay.
export function answeredSettlement(checkpoint: WorkflowCheckpointV1, payload: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>): { entry: DecisionRequestEntry; resolution: WorkflowDecisionResolution } | undefined {
  const answers: Array<{ entry: DecisionRequestEntry; resolution: WorkflowDecisionResolution }> = [];
  for (const entry of disputeRoutes(payload) ? pendingRequests(checkpoint.decision_requests) : []) {
    const resolution = entry.resolutions.find((each) => each.id === entry.head);
    if (resolution === undefined || handlerOf(entry.request, resolution.action) !== 'settle_findings' || confirmedMemberKey(checkpoint, `decision:${resolution.id}`)) {
      return undefined;
    }
    answers.push({ entry, resolution });
  }
  const last = answers.sort((a, b) => Date.parse(a.resolution.at) - Date.parse(b.resolution.at)).at(-1);
  return last !== undefined && last.resolution.actor === 'user' && isDispute(last.entry.request) ? last : undefined;
}

async function resumeAnswered(ports: WorkflowPorts, continuations: SettlementContinuations, given: Job): Promise<void> {
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  if (job.state !== 'needs_human' || job.error?.code !== DECISION_REQUESTED) {
    return;
  }
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const answered = checkpoint === undefined ? undefined : answeredSettlement(checkpoint, snapshot.payload);
  if (checkpoint === undefined || answered === undefined) {
    return;
  }
  const { entry, resolution } = answered;
  const { workflow } = snapshot.payload;
  const handler = 'settle_findings';
  direct.add(entry);
  const left = unapplied(await ports.store.jobs.readLedger(job.workspace, job.ticket), resolution);
  await recheck(ports, job, snapshot.digest, workflow, entry.request, resolution.action);
  await checkContinuation(ports, job, handler, left);
  const plan = await planSiblings(ports, continuations, job, snapshot, checkpoint, entry, handler, left);
  await carrySiblings(ports, continuations, job, store, workflow, plan, { entry, resolution, handler }, { request_id: entry.request.id, resolution_id: resolution.id, state: job.state });
}

// Resume journaled answers from saved resolutions, including on an aborted job.
// A native command saved without a journal can be replayed by repeating its answer.
// Run native commands outside the operation lock. Each checkpoint or job repair takes the lock.
// A failure leaves the answer for pickup or an explicit retry.
export async function resumeDecisions(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, checkpoint: WorkflowCheckpointV1, route?: AnswerRoute): Promise<void> {
  await ports.locks.locked(() => resumeAnswered(ports, continuations, job)).catch((error: unknown) => console.error(error));
  for (const entry of Object.values(checkpoint.decision_requests ?? {})) {
    const resolution = entry.consumed === null || entry.continued ? undefined : entry.resolutions.find((each) => each.id === entry.consumed);
    const key = `decision:${resolution?.id}`;
    const record = resolution === undefined ? undefined : checkpoint.continuations?.[key];
    if (resolution === undefined || record?.intent === undefined) {
      continue;
    }
    const read = async (): Promise<Job> => (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    const atStop = (current: Job): boolean => atOriginalStop(current, checkpoint, record, key);
    const carry = (): Promise<Resolved> => ports.locks.locked(async () => {
      const current = await read();
      return continueWith(ports, continuations, current, (await validateRecovery(ports, current)).store, entry.request, resolution, { request_id: entry.request.id, resolution_id: resolution.id, state: current.state });
    });
    try {
      if (await ports.locks.locked(async () => refusedPastBudget(ports, await read(), atStop, entry.request, handlerOf(entry.request, resolution.action), key))) {
        continue;
      }
      if (CLASSIC_ROUTES[handlerOf(entry.request, resolution.action) ?? ''] === undefined) {
        await carry();
        continue;
      }
      if (atStop(await read())) {
        if (route === undefined) {
          continue;
        }
        const classic = (await carry()).classic;
        if (classic === undefined) {
          continue;
        }
        // Let the native command pass the unfinished-request check while it runs this answer.
        carryingDecisions.add(key);
        await route(await read(), key, classic.kind).catch(async (error: unknown) => {
          await ports.locks.locked(async () => classicRouteEnded(ports, await read(), entry.request.id));
          throw error;
        }).finally(() => carryingDecisions.delete(key));
      }
      await ports.locks.locked(async () => classicRouteEnded(ports, await read(), entry.request.id, key));
    } catch (error) {
      console.error(error);
    }
  }
}
