// A consumed decision's continuation carried out (src/execution/workflow-decisions.ts's header: the
// stop, classic and workflow routes), and the pickup's resumption of one a cut left.
//
// A continuation kept with an intent runs in its journal (src/execution/continuation-journal.ts):
// the Abort's state change, the classic route's restored stop (job_write restore_stop) and, where the
// workflow routes its command by no edge, the native command run pinned (job_write pin), a settlement's ledger (ledger settle) and its events
// (event user_action/settle/<id>), a new round's removed verdicts (review_reset review and gate), the
// going on's restored stop and its publication. It is finalized
// (continued_at and the request's continued, in one write) once its saved branch reached
// publication and every effect has its proof. The pickup resumes it from the saved resolution
// (resumeDecisions), with no answer given again; a second pickup finds it finalized and adds nothing.
// One kept without intent goes on as before: replayed when the same answer is given again. The last
// review's triage (select_comments, dismiss_comments) is carried out by continueTriage
// (src/execution/workflow-last-review-triage.ts), its pickup replay replayTriage's.
//
// Sibling requests (several pending at one stop: an incompatible set frozen manual, a batch answered
// No): each answer is recorded by itself while another sibling is unanswered, nothing carried out (the
// job stays at its decision stop, every sibling answerable, nothing advanced or pinned). The answer
// that leaves none unanswered carries out the compatible continuation (planSiblings, carrySiblings):
// the one answer that runs a native command or a triage leads (else the answer just given), as its own
// resolution's actor (the workflow's edge for either; at a miss the user's pinned, the arbiter's refused); every other answered
// sibling's settlement is applied in place first, then the leading answer is consumed with its journal
// and every other one consumed and carried out in the same write. A cut before that write is finished
// by the same answer given again (a settlement already applied by its own resolution is not refused),
// one after it by the pickup. A user's settlement of a dispute or an escalation on the frozen workflow
// (src/execution/workflow-dispute-settlement.ts) leads otherwise: every sibling's settlement is in the
// ledger its handoff saves, nothing of them written before it, and a cut before the consumption is
// finished by the pickup too (resumeAnswered), from the answers recorded. A Stop is carried out at
// once, alone. Two answers that each lead, or a rerun beside anything but reruns (its review would not
// run), are incompatible: refused before anything is recorded, every answer still the user's to change.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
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
import type { ReplayAdapters } from './workflow-dispatch-pickup.js';
import { contextOf, pinClassic, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { ReplayContinuation } from './workflow-continuations.js';
import { type CommandRoute, workflowStop } from './workflow-dispatch.js';
import type { CommandKind } from '../workflow-graph.js';
import { continueTriage, settleTriageAnswer, TRIAGE_HANDLERS, type TriageSettlement } from './workflow-last-review-triage.js';
import { budgetStopNow, refuseWorkPastBudget } from './workflow-budget.js';
import { settleActive } from './workflow-sessions.js';
import { workflowRetryRequest } from './e2e-baseline.js';
import { admitResolution, disputeRoutes, isSettlement, resolutionPlan, type SettlementContinuations, takesSettlement } from './workflow-dispute-settlement.js';
import { carrySettlement, resumeSettledRound } from './workflow-settlement-handoff.js';
import { againDecision, enterAgain, runsAgain, startAgain } from './workflow-escalation-settlement.js';
import { carryingDecisions, CLASSIC_ROUTES, causeCode, DECISION_REQUESTED, type DecisionContinuations, decisionMessage, decisionRequestFor, recheck, type Resolved } from './workflow-decisions.js';

const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);
const handlerOf = (request: WorkflowDecisionRequestV1, action: string): string | undefined => request.offers.find((offer) => offer.action === action)?.handler;
// Whether a request is of a review_disputed or an escalated stop: the two codes of the cause dispute.
const isDispute = ({ cause }: WorkflowDecisionRequestV1): boolean => cause.kind === 'dispute';
// The ledger note of a resolution's settlement.
const noteOf = (resolutionId: string): string => `Settled by workflow decision ${resolutionId}.`;

// The user command a settlement or a rerun goes on as.
export const goingOn = (handler: string): 'settle' | 'review' | undefined => (handler === 'settle_findings' ? 'settle' : handler === 'rerun_review' ? 'review' : undefined);

type Store = Awaited<ReturnType<typeof validateRecovery>>['store'];

// An answer consumed under its resolution's ID (inert on a replay), in the same replacement as a
// declared settle's or rerun's decision staged as decision:<resolution ID>, or a classic-route or stop
// continuation kept under that key. Every consumed answer keeps its continuation, with the stop it
// answers as natively published: stop (Core's Abort), a classic-route action (its command, by
// answerRoute), a settlement or rerun the workflow takes (its decision staged under the same key: a
// declared edge's, or a rerun's new round, againDecision) or goes on classic (pinned). journaled: its journal (src/execution/continuation-journal.ts) persisted with
// the consumption, before it is applied; else (a confirmed batch's member applied in place) none.
// inPlace: sibling answers consumed and carried out in the same write (carrySiblings). The workflow
// decision it staged, if any.
export async function consumeAnswer(job: Job, store: Store, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, handler: string, resolution: string,
  journaled: boolean, inPlace: readonly InPlace[] = []): Promise<WorkflowDecision | undefined> {
  const going = goingOn(handler);
  // Under the frozen fuse's caps (budgetIn: the store's verified snapshot), as the evaluator applies them everywhere.
  const evaluated = going === undefined ? undefined : evaluateCommand(workflow, positionOf(checkpoint), going, contextOf(checkpoint, Date.now(), await budgetIn(store)));
  // A dispute's or an escalation's rerun that no declared edge takes: the round once more on the frozen workflow (againDecision). Never a
  // follow-up's, which answers another stop, nor a batch member's applied in place, which has no journal to run in.
  const again = going === 'review' && evaluated?.kind !== 'decision' && journaled && isDispute(request) && checkpoint.superseded === undefined;
  const decided = evaluated?.kind === 'decision' ? evaluated.decision : again ? againDecision({ snapshot: (await store.snapshot())!, checkpoint }) : undefined;
  const original_stop = { code: request.stop_code, message: request.stop_message ?? decisionMessage(job) };
  const kept = { action: handler as ContinuationAction, original_stop, continued_at: null, ...(journaled ? { intent: { iteration: job.iteration, effects: [] } } : {}) };
  const record: ContinuationRecord = handler === 'stop' ? { ...kept, route: 'stop' }
    : decided !== undefined ? { ...kept, route: 'workflow', decision: decided, destination_attempt: null } : { ...kept, route: 'classic' };
  await store.consumeDecisionResolution(request.id, resolution, decided, record, undefined, inPlace);
  return decided;
}

// A sibling answer carried out in place with another's consumption: its request and head resolution.
export type InPlace = { request: string; resolution: string };

// A triage's answer consumed: its step completed, its facts and decision staged (a selection's cleared
// results too), with the consumption (and inPlace's siblings), in one write; carried out by
// continueTriage (a cut: replayTriage).
export async function consumeTriage(job: Job, store: Store, request: WorkflowDecisionRequestV1, handler: string, resolution: string, triage: TriageSettlement, inPlace: readonly InPlace[] = []): Promise<void> {
  const original_stop = { code: request.stop_code, message: request.stop_message ?? decisionMessage(job) };
  await store.consumeDecisionResolution(request.id, resolution, triage.decision, { action: handler as ContinuationAction, original_stop, continued_at: null, route: 'workflow', decision: triage.decision, destination_attempt: null }, triage, inPlace);
}

// An answered sibling: its request, its head resolution and that answer's handler.
type Sibling = { entry: DecisionRequestEntry; resolution: WorkflowDecisionResolution; handler: string };

// What an answer goes with among its siblings (the file's header): hold, recorded alone; else the
// answered siblings applied in place and the sibling that leads (none: the answer itself leads), with
// a leading triage's settlement.
export type SiblingPlan = { hold: boolean; inPlace: Sibling[]; lead?: Sibling & { triage?: TriageSettlement } };

// The request's head whose settlement a cut left applied in place (carrySiblings: its ledger written,
// the runner ended before the write that consumes it), checked before anything is written: applied,
// that head, and left, what of its payload the ledger still lacks; with no head, or none of it
// applied, applied is undefined and left is the answer's own payload. Only that head's action and
// payload given again finish it, as that head (nothing recorded), checked then only on what it has not
// applied, and only when the answer names the request's current head or exactly repeats the applied
// resolution itself (store.findReceipt on the input that would record the answer: its request, actor,
// prior head, action, payload and reason, under resolveRequest's receipt rules). Any other head is
// stale (resolveRequest's decision_head_conflict), whatever the action; any other action or payload is
// refused, as the ledger would keep a settlement no answer stands for. An answer of the user's own is
// noted for planSiblings (direct): a confirmed batch's member, given again to be carried out, is none.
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

// The requests, by their entries as read for the answer being checked, whose answer is the user's own:
// the user's settlement of a dispute or an escalation has checks of its own before it is recorded
// (planSiblings), whatever its request's mode.
const direct = new WeakSet<DecisionRequestEntry>();

// The plan of an answer (entry, handler, payload) at the job's decision stop, every check run before
// anything is recorded: each answered sibling's own checks again (recheck; checkContinuation on the
// ledger as the settlements before it leave it, so two settling one entry are refused; a leading
// triage's settlement), then the answer's on what they leave (payload: what it has not applied yet).
// invalid_state when two answers lead, or a rerun is among answers that are not all reruns.
export async function planSiblings(ports: WorkflowPorts, job: Job, digest: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, entry: DecisionRequestEntry, handler: string, payload: unknown): Promise<SiblingPlan> {
  const siblings = handler === 'stop' ? [] : pendingRequests(checkpoint.decision_requests).filter((each) => each.request.id !== entry.request.id);
  const answered = siblings.filter((each) => each.head !== null).map((each): Sibling => {
    const resolution = each.resolutions.find((candidate) => candidate.id === each.head)!;
    return { entry: each, resolution, handler: handlerOf(each.request, resolution.action)! };
  });
  const leads = answered.filter((each) => goingOn(each.handler) === undefined);
  // The user's settlement of a dispute or an escalation the frozen workflow carries: its route's own refusals (admitResolution) run here, before the answer is recorded.
  const own = leads.length === 0 && handler === 'settle_findings' && isDispute(entry.request) && direct.has(entry);
  if (answered.length < siblings.length) {
    await (own ? admitResolution(ports, job, await ports.store.jobs.readLedger(job.workspace, job.ticket)) : undefined); // recorded alone: the stop's proof
    return { hold: true, inPlace: [] };
  }
  const kinds = [...answered.map((each) => goingOn(each.handler)), goingOn(handler)];
  if (kinds.filter((each) => each === undefined).length > 1) {
    throw refused('More than one of the answers at this stop runs its own command (a native command, a Stop or the last review\'s triage): change one of them to a settlement or a rerun first.');
  }
  // A rerun is carried out only by a rerun (the one that goes on runs the review once for them all):
  // beside a settlement or a command, whichever went on, the review asked for would not run.
  if (kinds.includes('review') && kinds.some((each) => each !== 'review')) {
    throw refused('A rerun of the review goes with other reruns only: beside a settlement or a command at this stop it would not run. Change it, or the other answers, first.');
  }
  let ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket);
  for (const sibling of answered) {
    await recheck(ports, job, digest, workflow, sibling.entry.request, sibling.resolution.action);
    // Its items a cut left applied in place (settleMember wrote them, its note and time) are not refused by its own write.
    await checkContinuation(ports, job, sibling.handler, unapplied(ledger, sibling.resolution), ledger);
    const outcome = sibling.handler === 'settle_findings' ? settleItems(ledger, sibling.resolution.payload as SettleItem[], noteOf(sibling.resolution.id), sibling.resolution.at) : undefined;
    ledger = outcome === undefined || typeof outcome === 'string' ? ledger : outcome.ledger;
  }
  await checkContinuation(ports, job, handler, payload, ledger);
  const lead = leads[0];
  if (own) {
    const settled = settleItems(ledger, payload as SettleItem[], 'checked', now());
    await admitResolution(ports, job, typeof settled === 'string' ? ledger : settled.ledger);
  }
  const triage = lead !== undefined && TRIAGE_HANDLERS.includes(lead.handler)
    ? await settleTriageAnswer(ports, job, workflow, checkpoint, lead.entry.request, lead.handler, lead.resolution.payload, lead.resolution.actor, budgetOf((await validateRecovery(ports, job)).snapshot)) : undefined;
  return { hold: false, inPlace: answered.filter((each) => each !== lead), ...(lead === undefined ? {} : { lead: { ...lead, ...(triage === undefined ? {} : { triage }) } }) };
}

// The compatible continuation of a plan not held, once the answer (own, with its triage's settlement)
// is recorded as its request's head. The leading answer is the plan's sibling, else own; every other
// one is applied in place: first each settlement's ledger and events (settleMember: a repeat after a
// cut finds its ledger written and records only the events missing), then, in one checkpoint write,
// the leading answer consumed with its journal and every other one consumed and carried out with no
// continuation of its own (consumeInPlace). A cut before that write leaves every answer unconsumed
// and the job at its decision stop: the same answer given again finishes it (planSiblings and
// resolveDecision check only what a settlement has not applied); a cut after it leaves the leading
// answer's journal, which the pickup resumes (resumeDecisions). Led by a user's settlement of a dispute
// or an escalation the frozen workflow carries (resolutionPlan), nothing is applied before that write: its handoff saves
// the ledger every one of them leaves, and writes it and all their events. Then the leading answer is
// carried out as an individual answer is, returned with its request (its classic route's native command
// is the dispatch's to run, by its own resolution's actor). Only under the operation lock.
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

// Whether an answer is the user's own settlement of a dispute's or an escalation's request that the
// frozen workflow carries (src/execution/workflow-dispute-settlement.ts): the arbiter's and a confirmed
// batch member's keep their own route.
async function userSettles(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, answer: Sibling): Promise<boolean> {
  if (answer.handler !== 'settle_findings' || answer.resolution.actor !== 'user' || !isDispute(answer.entry.request)) {
    return false;
  }
  const { snapshot, checkpoint } = await validateRecovery(ports, job);
  return checkpoint !== undefined && checkpoint.superseded === undefined && !confirmedMemberKey(checkpoint, `decision:${answer.resolution.id}`) && takesSettlement(continuations, snapshot.payload);
}

// The ledger the settlements of resolutions leave, in order, nothing written; refused when an entry
// of one is settled otherwise since.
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

// The continuation carried out once it ran: a journaled one reconciled and finalized when every
// effect has its proof (else left open for the pickup); one without intent marked, with its request.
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

// The consumed resolution's continuation (the file's header), marked continued once it ran.
export async function continueWith(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolution, result: Resolved['result']): Promise<Resolved> {
  const key = `decision:${resolution.id}`;
  const carried = await withJournal(ports.store.jobs, ports.settings.config.stateDir, job, key, () => carryOut(ports, continuations, job, store, request, resolution, result));
  const record = (await store.load())?.continuations?.[key];
  const payload = record?.action === 'settle_findings' || record?.action === 'rerun_review' ? (await store.snapshot())?.payload : undefined;
  const again = payload !== undefined && runsAgain(record, payload.workflow);
  if (payload === undefined || (!again && !isSettlement(record, payload))) {
    return carried;
  }
  // The round a rerun entered, or the one a settlement went to (a dispute's stored one, or an escalation's to start), outside its journal.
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
    // Core's Abort (the worktree kept), from needs_human (the decision's stop); a replay after the
    // abort was written aborts nothing and only carries the continuation out (a journaled one's
    // missing state event appended by Core.transition from its saved write).
    const saved = journal === undefined ? undefined : await savedEffect(journal, 'job_write', 'transition/aborted/1');
    const aborted = job.state === 'aborted' && saved === undefined ? job : await ports.store.transition(job, 'aborted', 'abort');
    await finish(ports, job, store, key, staged, request.id);
    return { result: { ...result, state: aborted.state } };
  }
  if (TRIAGE_HANDLERS.includes(handler)) {
    // The last review's triage, never a classic route (CLASSIC_ROUTES has none for it): settled with
    // its consumption, its decision applied and carried out here (continueTriage: a selection's Fix, a dismissal's commit).
    return { result: { ...result, state: (await continueTriage(ports, continuations, job, store, request, resolution, handler)).state } };
  }
  const going = goingOn(handler);
  if (going === undefined) {
    // The classic route: the job back at the stop the request saved (no state event), and the command
    // handed to the dispatch, which runs it by its route (answerRoute) and then carries the continuation out.
    const { kind } = CLASSIC_ROUTES[handler]!;
    const current = await ports.store.job(job.workspace, job.ticket);
    const issued = issuedDecision((await store.load())!, request, kind);
    if (issued !== undefined && current.workflow_decision === issued.id) {
      // Its command's declared decision is published: only the continuation is left to finalize.
      await finish(ports, job, store, key, staged, request.id);
      return { result: { ...result, state: current.state } };
    }
    const saved = journal === undefined ? undefined : await savedEffect(journal, 'job_write', 'restore_stop');
    // At the hold: restored; a restore recorded and not proved (a cut after its write): proved by its tag, or made again.
    if ((current.state === 'needs_human' && current.error?.code === DECISION_REQUESTED) || saved?.entry.done === false) {
      const restored: Job = { ...current, error: { code: request.stop_code, message: staged?.original_stop.message ?? decisionMessage(current) } };
      // A native command that refused put the hold back (classicRouteEnded): the restore, done before, is made again.
      await (saved?.entry.done === true ? ports.store.jobs.write(restored) : journaledJobWrite(ports.store.jobs, 'restore_stop', restored));
    }
    if (issued !== undefined) {
      // Its command's declared decision, staged or applied and cut before its publication: that decision published, never evaluated
      // again (the cursor may have moved to its destination, where the command misses).
      await store.applyDecision(issued.id);
      const published = await continuations.publish(await ports.store.job(job.workspace, job.ticket), (await store.snapshot())!.payload.workflow, issued.id, issued.decision);
      await finish(ports, job, store, key, staged, request.id);
      return { result: { ...result, state: published.state } };
    }
    // A miss is taken as the resolution's actor's (the pickup's rule too: resumeDecisions), whoever gave the answer that carried it.
    // native: the native command wrote in this journal before a cut (its pin, a waiver), so the same journal goes on with it.
    const native = staged?.intent?.effects.some((effect) => effect.kind !== 'job_write' || effect.selector !== 'restore_stop') === true;
    return { result, classic: { key, kind, ...(resolution.actor === 'arbiter' ? { arbiter: true } : {}), ...(native ? { native: true } : {}) } };
  }
  // A settlement in one ledger write (replayed as applied once written; in a journal, the saved
  // ledger), then the job goes on as the user's settle command would; a rerun goes on with the ledger
  // as it is.
  let ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket);
  if (handler === 'settle_findings') {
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
    // A replay's settled entries: the resolution's own, settled at its time in the saved ledger.
    const ids = journal !== undefined && changed.length === 0
      ? (resolution.payload as SettleItem[]).map((item) => item.id).filter((id) => ledger.find((entry) => entry.id === id)?.settled?.at === resolution.at) : changed;
    // An entry whose settle event the log holds already (its settlement applied in place before a cut, settleMember's) is not recorded again.
    const logged = await settlesLoggedAt(ports, job, resolution.at);
    for (const id of ids.filter((each) => !logged.has(each))) {
      await recordSettle(ports.store.jobs, job.workspace, job.ticket, job.iteration, ledger, id);
    }
  }
  await goOn(ports, continuations, job, store, ledger, going, causeCode(request.cause), resolution.id);
  // Carried out once published (a replay finds the job gone on and only marks it).
  await finish(ports, job, store, key, staged, request.id);
  return { result: { ...result, state: (await ports.store.jobs.read(job.workspace, job.ticket))?.state ?? job.state } };
}

// The settle events the job's log holds at a time: the IDs of its complete user_action settle lines
// stamped at it (a torn line proves nothing); none without a log. Throws when the log is there and
// cannot be read: an event would be recorded twice, so its repair waits for the next pickup.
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
    } catch { // a torn line records nothing
    }
  }
  return ids;
}

// A confirmed batch member's settlement (src/execution/workflow-confirmation.ts), applied in place
// without a journal: its ledger in one write (settleItems: a replay finds it applied and writes
// nothing), then a settle event for each of its entries the ledger holds settled by it (its note, at
// its time) that the log does not hold at that time yet: a cut between the write and the events, or
// among the events, leaves each missing one recorded once by the replay.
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

// A classic-route continuation once its native command ended (the dispatch's; only under the lock).
// key given: it ran, so it and its request are carried out (a consumption from before continuations
// were kept has none to mark; a journaled one is finalized once every effect has its proof). key
// absent: it refused; a job still at the stop the request saved, on a run its handler did not pin,
// goes back to decision_requested (no state event), so the consumed answer can be repeated; a pinned
// run is the classic engine's, at its native stop.
export async function classicRouteEnded(ports: WorkflowPorts, given: Job, requestId: string, key?: string): Promise<void> {
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  const { store, checkpoint } = await validateRecovery(ports, job);
  const entry = checkpoint?.decision_requests?.[requestId];
  if (key !== undefined) {
    await finish(ports, job, store, key, checkpoint?.continuations?.[key], requestId);
    return;
  }
  if (entry !== undefined && checkpoint!.superseded === undefined && job.workflow_superseded === undefined && job.state === 'needs_human' && job.error?.code === entry.request.stop_code) {
    await ports.store.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: decisionMessage(job, entry.request) } });
  }
}

// The job going on after a settlement or for the round again: a declared command's decision
// (staged with the consumption under decision:<resolution ID>, applied and published once); a rerun's
// new round on the frozen workflow (staged so too: enterAgain; continueWith starts it); else the
// classic going on (TurnsPart.goOn) with the run's pin. Only once: a job no longer at its
// decision stop (nor at the stop's own code, restored by a going on that was cut off) went on
// already.
async function goOn(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, store: Store, ledger: LedgerEntry[], kind: 'settle' | 'review', code: string, resolutionId: string): Promise<void> {
  const current = await ports.store.job(job.workspace, job.ticket);
  if (current.state !== 'needs_human' || (current.error?.code !== DECISION_REQUESTED && current.error?.code !== code)) {
    return;
  }
  const restored: Job = { ...current, error: { code, message: decisionMessage(current) } };
  await journaledJobWrite(ports.store.jobs, 'restore_stop', restored);
  const { snapshot, checkpoint } = await validateRecovery(ports, restored);
  const id = `decision:${resolutionId}`;
  const { pending, last } = checkpoint!.decisions;
  let decision = pending?.id === id ? pending.decision : last?.id === id ? last.decision : undefined;
  const evaluated = decision === undefined ? evaluateCommand(snapshot.payload.workflow, positionOf(checkpoint!), kind, contextOf(checkpoint!, Date.now(), budgetOf(snapshot))) : undefined;
  if (evaluated?.kind === 'decision') {
    decision = evaluated.decision;
    await store.stageDecision(id, decision);
  }
  if (runsAgain(checkpoint!.continuations?.[id], snapshot.payload.workflow)) {
    await enterAgain(ports, restored, id);
  } else if (decision !== undefined) {
    await store.applyDecision(id);
    await continuations.publish(restored, snapshot.payload.workflow, id, decision);
  } else {
    // Every miss of the workflow (evaluateCommand's fallback) is the classic going on, pinned.
    await continuations.goOn(await pinClassic(ports, restored, 'command'), ledger);
  }
}

type ClassicRoute = NonNullable<ReplayAdapters['replayClassic']>;
type Command = (job: Job, request: { kind: 'accept' | 'simplify' | 'retry' }, kind: CommandKind) => Promise<CommandRoute>;

// A consumed classic-route answer carried by the workflow's own route for its command, the same for
// either actor, live (WorkflowDispatch's #carryOut) and at the pickup (resumeDecisions): command
// (WorkflowRecovery.command, with its checks) at the restored stop; a declared decision it published
// is the outcome; a stock edge's native handler runs as its continuation's adapter (adapter), never
// pinned. A command the workflow routes by no edge goes to native (the user's: the native command,
// pinned, in the answer's journal); without one (the arbiter's, and any Retry of an opted-in e2e
// step's e2e_unavailable request) it is refused. A refusal of command's own checks is the answer's.
export function answerRoute(command: Command, adapter: ReplayContinuation, native?: ClassicRoute): ClassicRoute {
  return async (job, key, kind) => {
    const routed = await command(job, { kind }, kind);
    if (routed.kind === 'decided') {
      return routed.result;
    }
    if (routed.kind === 'continue') {
      return adapter(job, routed.key, { kind });
    }
    if (native === undefined) {
      throw refused('The workflow declares no edge for the arbiter\'s answer at this stop: it is left to the user.');
    }
    return native(job, key, kind);
  };
}

// The arbiter's: a miss is refused, left to the user.
export function arbiterRoute(command: Command, replay: ReplayContinuation): ClassicRoute {
  return answerRoute(command, replay);
}

// The keys a classic-route answer's command is decided under, command:<kind>:<attempt>, from the position
// its request holds: the attempt the request originates from, or the join's whose child that is.
function commandIds(checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, kind: CommandKind): string[] {
  const { attempt } = request.origin;
  const joined = Object.entries(checkpoint.joins ?? {}).filter(([, join]) => Object.values(join.childAttempts).some((child) => child === attempt)).map(([group]) => group);
  return [attempt ?? 'none', ...joined].map((at) => `command:${kind}:${at}`);
}

// The declared decision (no continuation of its own) that a classic-route answer's command staged under
// one of its keys (commandIds). Undefined when that is not the last decision.
function issuedDecision(checkpoint: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, kind: CommandKind): { id: string; decision: WorkflowDecision } | undefined {
  const found = checkpoint.decisions.pending ?? checkpoint.decisions.last;
  return found !== null && commandIds(checkpoint, request, kind).includes(found.id) && checkpoint.continuations?.[found.id] === undefined ? found : undefined;
}

// The open journals of the classic-route answers that the native budget stop (BUDGET_STOPS: cap_reached
// unbound) on job.json refused: the answer's own, and the stock command's it issued. The stop replaced
// the one they answer in place, so atOriginalStop no longer finds the job there, though neither was
// carried out. An answer was not while its restored stop is still the job's last journaled write (a
// state change, or a write of its command's journal, replaces that tag), or was never proved written,
// and its command's declared decision is not published. None on a run pinned to classic.
function refusedAtBudget(job: Job, checkpoint: WorkflowCheckpointV1): string[] {
  if (job.state !== 'needs_human' || !BUDGET_STOPS.includes(job.error?.code ?? '') || job.workflow_superseded !== undefined || checkpoint.superseded !== undefined) {
    return [];
  }
  const continuations = Object.entries(checkpoint.continuations ?? {});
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
    // The stock command's, matched as carriedReplay matches it to its answer.
    const issued = continuations.filter(([id, each]) => id.startsWith('command:') && each.continued_at === null && each.action === record.action
      && each.original_stop.code === record.original_stop.code && each.intent?.iteration === record.intent!.iteration);
    return [key, ...issued.map(([id]) => id)];
  });
}

// The checkpoint without the journals the native budget stop refused (refusedAtBudget), as the pickup
// of the stock continuations and the runner's finalization read it: neither replays, drops nor finalizes them.
export function withoutRefused(job: Job, checkpoint: WorkflowCheckpointV1): WorkflowCheckpointV1 {
  const refusedKeys = refusedAtBudget(job, checkpoint);
  return refusedKeys.length === 0 ? checkpoint
    : { ...checkpoint, continuations: Object.fromEntries(Object.entries(checkpoint.continuations ?? {}).filter(([key]) => !refusedKeys.includes(key))) };
}

// The pickup's replay of a stock command's open continuation that a consumed answer issued
// (carriedReplay, which counts that answer as carried out meanwhile: carryingDecisions): the hold sf
// serve put back is replaced by the saved stop its handler answers, then the handler runs again under
// the same key and the answer is carried out. Past the frozen budget nothing runs: a command never
// applied is dropped, an applied one stays open, and resumeDecisions publishes the budget's stop. A
// command no answer issued is replayed as it is.
export function restoredReplay(ports: WorkflowPorts, continuations: SettlementContinuations, replay: ReplayContinuation): ReplayContinuation {
  return async (job, key, request) => {
    const ready = await ports.locks.locked(async (): Promise<{ at: Job; issuer?: { request: string; key: string } } | undefined> => {
      const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
      const { snapshot, store, checkpoint } = await validateRecovery(ports, current);
      const entry = Object.values(checkpoint?.decision_requests ?? {}).find((each) => !each.continued && carryingDecisions.has(`decision:${each.consumed}`));
      if (checkpoint === undefined || entry === undefined) {
        return { at: job };
      }
      if (checkpoint.superseded === undefined && (await budgetStopNow(ports.store.jobs, current, snapshot, checkpoint)) !== undefined) {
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

// Whether a consumed continuation of handler, its job still held at the stop it answers (held:
// atOriginalStop, a follow-up's restored stop included), is refused by the frozen budget (its budget
// stop then published at the stop); a Stop never is, nor an answer whose command's declared decision
// is published. One whose own decision is still staged (a going on cut after its restore: under key; its
// command's declared one) keeps it: the stop is published over it in place (refusedStaged). One the
// native budget stop on job.json refused already (refusedAtBudget) stays refused, nothing published again.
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
  if (checkpoint !== undefined && checkpoint.superseded === undefined && checkpoint.decisions.pending !== null && [key, issued?.id].includes(checkpoint.decisions.pending.id)) {
    return refusedStaged(ports, job, snapshot, store);
  }
  return refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler).then(() => false, (error: unknown) => {
    if (error instanceof FactoryError && error.code === 'invalid_state') {
      return true;
    }
    throw error;
  });
}

// The frozen budget's stop (budgetStopNow, after the active attempts' settled sessions are charged:
// settleActive) at a held job whose consumed continuation's decision is staged: published on job.json
// as publishBudgetStop's held write leaves it (the Stop-only cap_reached request when bound, else the
// native stop), with no budget decision staged over the continuation's (checkpoint_conflict), so its
// decision and journal stay for the rerun, unfinished. True when the budget stops dispatch.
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

// The user's settlement answers of a stop recorded for every pending request and consumed by none (a
// runner that ended between the two writes): the last one, which leads them, when the frozen workflow
// carries it (a dispute's or an escalation's, the user's own); a confirmed batch's are its own replay's.
export function answeredSettlement(checkpoint: WorkflowCheckpointV1, payload: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>): { entry: DecisionRequestEntry; resolution: WorkflowDecisionResolution } | undefined {
  const answers: Array<{ entry: DecisionRequestEntry; resolution: WorkflowDecisionResolution }> = [];
  for (const entry of checkpoint.superseded !== undefined || !disputeRoutes(payload) ? [] : pendingRequests(checkpoint.decision_requests)) {
    const resolution = entry.resolutions.find((each) => each.id === entry.head);
    if (resolution === undefined || handlerOf(entry.request, resolution.action) !== 'settle_findings' || confirmedMemberKey(checkpoint, `decision:${resolution.id}`)) {
      return undefined;
    }
    answers.push({ entry, resolution });
  }
  const last = answers.sort((a, b) => Date.parse(a.resolution.at) - Date.parse(b.resolution.at)).at(-1);
  return last !== undefined && last.resolution.actor === 'user' && isDispute(last.entry.request) ? last : undefined;
}

// The pickup of a stop whose every request the user answered and whose answers a cut left unconsumed
// (answeredSettlement: a settlement on the frozen workflow, its siblings with it): the last
// answer checked again as it was before it was recorded, then carried out (carrySiblings), nothing
// answered again. A refusal is logged and leaves the answers as they are, the user's to give again.
async function resumeAnswered(ports: WorkflowPorts, continuations: SettlementContinuations, given: Job): Promise<void> {
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  if (job.state !== 'needs_human' || job.error?.code !== DECISION_REQUESTED || job.workflow_superseded !== undefined) {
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
  direct.add(entry); // answeredSettlement's is the user's own
  const left = unapplied(await ports.store.jobs.readLedger(job.workspace, job.ticket), resolution);
  await recheck(ports, job, snapshot.digest, workflow, entry.request, resolution.action);
  await checkContinuation(ports, job, handler, left);
  const plan = await planSiblings(ports, job, snapshot.digest, workflow, checkpoint, entry, handler, left);
  await refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler);
  await carrySiblings(ports, continuations, job, store, workflow, plan, { entry, resolution, handler }, { request_id: entry.request.id, resolution_id: resolution.id, state: job.state });
}

// The pickup's resumption of the consumed decisions whose journaled continuation a cut left, nothing
// answered again (after an answered stop's, resumeAnswered), on a run pinned to classic or an aborted job too: a stop or workflow route carried on
// from its saved resolution (one whose effects all have their proof only finalized); a classic route
// held at the stop it restored (or at the hold) has its command carried, outside the lock, by the
// workflow's own edge as the live dispatch carries it (answerRoute: never pinned, its gates and floor
// holding delivery); one it routes by no edge is the user's native command, pinned in the answer's
// journal (userRoute; without one, replayClassic alone), or the arbiter's refusal (arbiterRoute: any
// Retry of an opted-in e2e step's e2e_unavailable request too, workflowRetryRequest). A native command
// that wrote in the journal before the cut goes on in it (replayClassic). Then the answer is finalized,
// or put back at the hold when the command refuses; one the job has left is finalized. A failure is
// logged and leaves it, guarded, for the next pickup. In the runner; takes the operation lock for each
// step that changes the job.
export async function resumeDecisions(ports: WorkflowPorts, continuations: SettlementContinuations, job: Job, checkpoint: WorkflowCheckpointV1, replayClassic?: ClassicRoute,
  arbiterRoute?: ClassicRoute, userRoute: ClassicRoute | undefined = replayClassic): Promise<void> {
  await ports.locks.locked(() => resumeAnswered(ports, continuations, job)).catch((error: unknown) => console.error(error));
  for (const entry of Object.values(checkpoint.decision_requests ?? {})) {
    const resolution = entry.consumed === null || entry.continued ? undefined : entry.resolutions.find((each) => each.id === entry.consumed);
    const key = `decision:${resolution?.id}`;
    const record = resolution === undefined ? undefined : checkpoint.continuations?.[key];
    if (resolution === undefined || record?.intent === undefined) {
      continue;
    }
    const read = async (): Promise<Job> => (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    // Still at the stop it answers (the hold, or a follow-up's restored stop): atOriginalStop.
    const atStop = (current: Job): boolean => atOriginalStop(current, checkpoint, record, key);
    const carry = (): Promise<Resolved> => ports.locks.locked(async () => {
      const current = await read();
      return continueWith(ports, continuations, current, (await validateRecovery(ports, current)).store, entry.request, resolution, { request_id: entry.request.id, resolution_id: resolution.id, state: current.state });
    });
    try {
      // A continuation that dispatches work, its job still at the stop it answers, past the frozen budget:
      // not carried out; the budget stop published there instead (refuseWorkPastBudget), and it is left.
      if (await ports.locks.locked(async () => refusedPastBudget(ports, await read(), atStop, entry.request, handlerOf(entry.request, resolution.action), key))) {
        continue;
      }
      // A native command's route (Accept, Skip, Simplify, Retry); any other (a settlement or a rerun going on classic, a stop) is carried on here.
      if (CLASSIC_ROUTES[handlerOf(entry.request, resolution.action) ?? ''] === undefined) {
        await carry();
        continue;
      }
      const current = await read();
      const held = atStop(current);
      // A miss is refused for the arbiter's answer and for a Retry of an opted-in e2e step's e2e_unavailable request (workflowRetryRequest).
      const opted = handlerOf(entry.request, resolution.action) === 'retry' && (await workflowRetryRequest(ports, current, entry.request));
      const route = opted || resolution.actor === 'arbiter' ? arbiterRoute : userRoute;
      if (held && route !== undefined) {
        // The stop restored (its journaled write), then the command as the dispatch runs it, the decision counted as carried out meanwhile.
        const classic = (await carry()).classic;
        if (classic === undefined) {
          continue;
        }
        carryingDecisions.add(key);
        await (classic.native === true && !opted ? replayClassic ?? route : route)(await read(), key, classic.kind).catch(async (error: unknown) => {
          await ports.locks.locked(async () => classicRouteEnded(ports, await read(), entry.request.id));
          throw error;
        }).finally(() => carryingDecisions.delete(key));
      }
      if (held && route === undefined) {
        continue;
      }
      await ports.locks.locked(async () => classicRouteEnded(ports, await read(), entry.request.id, key));
    } catch (error) {
      console.error(error);
    }
  }
}
