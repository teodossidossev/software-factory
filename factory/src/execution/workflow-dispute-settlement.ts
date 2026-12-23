// The user's settlement of a review_disputed or an escalated stop (SETTLEMENT_STOPS) on the workflow
// engine (ADR 0006, an interrupted step): sf settle, the dashboard's Settle and a user's
// settle_findings resolution keep an unpinned run on its frozen workflow. Classic runs, pinned runs, a
// snapshot without the stock review routes (disputeRoutes), one that declares its own command_settle
// edge, a confirmed batch's member and the arbiter's resolution keep their own paths, the pin included.
//
// Admission (provedStop), before anything is written, a decision's answer included. At a dispute
// (disputeProof): the cursor at a completed review_round that ended needs_human, and that round's
// evidence (continuation-effects.ts's roundProof): its capture, review.json and gate.json with the
// SHA-256 the stop's decision row recorded, every reviewer result the capture cites read back and bound
// to the round's joined child, meta.json still giving the round what it judged. At an escalation, which
// no review of the iteration stands behind: the Implementer turn that asked, with its bound result
// (workflow-escalation-settlement.ts's escalationUnproved). A supported route without that proof is
// refused (invalid_state, the reason named).
//
// The route (planSettlement), decided on the ledger the settlement projects:
// - a fix the user decided: the frozen fix step by the entry rule with fix_due, one Fix with the
//   user's items (userFixItems with a batch's ticked ones), over the round limits, charging no edge;
// - every question of an escalation accepted: the iteration's review round, where the workflow goes
//   from a turn that passed (roundDecision; one that goes elsewhere keeps today's path). The job goes to
//   awaiting_review and the round is an ordinary one, started by the review's own entry point;
// - every finding of a dispute accepted: the verified saved round judged again by its own rules (roundOutcome) on
//   the settled ledger, with the blocking findings its reviewers' hooks returned (judgedAgain), only
//   while its tree is the worktree's and its verdicts are exactly those of the reviewers the capture
//   proved (else undefined: today's path). Clear, with no blocker or major entry left open: Clean by
//   sequential routing: the job goes back to awaiting_review and the review's own entry point
//   (ReviewsPart.startReview) applies the stored round: Clean, the simplification and MR preparation,
//   each through its gate. One left: the round's own Fix by review_fix, sent from the stop within the
//   handoff, under the round limits. Another stop, another dispute among them: that stop.
//
// The handoff: a continuation (command:settle:<the stopped attempt>, another attempt's ID for one
// that ends in another dispute of the same round, or decision:<the resolution>) staged with its
// decision and its journal (src/execution/continuation-journal.ts), whose first effect is the
// projected ledger, saved before the ledger or anything else is written, with the reviewed tree and a
// digest of the evidence an outcome of the round was decided on (Admitted). It is carried out
// (carrySettlement) in this order, each effect once: the ledger, the settle events, the decision and
// its destination's attempt, the publication (the Fix's or the round's state change, or the stop), and
// released once every effect has its proof. The round's evidence and its tree are checked against
// those again before its outcome is applied, and before the stored round goes on (standsOn): changed
// since, the job stops (workflow_recovery_invalid, the step named). A ledger that lost the
// settlement's write is written again from the saved one first; any other ledger is such a stop too
// (keptLedger), at an escalation until the round it started is captured (roundUnsettled): no round's
// own outcome can have changed it before. A settlement that leaves findings to settle writes the ledger
// and its event only; a missing event is appended again from the ledger (repairSettles), and sf serve starts the runner for
// it (settlementOutstanding).
//
// The pickup (resumeSettlements; a decision's: resumeDecisions) carries an unfinished handoff on from
// its saved input before any generic replay. A Fix published and provably never sent (fixTurn: its
// prompt recorded is no proof that it was) is sent as it was saved, by the frozen session policy, and
// the generic replay left out. One that may have run without a record of it, or whose records cannot
// be read, stops the job (workflow_recovery_invalid, the step named) with the ledger, the worktree and
// the run's engine kept, its change into working in the log first (provePublication).
import type { DecisionNote } from '../decision-records.js';
import { saveInput } from '../continuation-inputs.js';
import { FactoryError } from '../errors.js';
import { hasStagedFix, stagedFix } from '../fix-history.js';
import { type Job, type JobStore, now, TERMINAL_STATES } from '../jobs.js';
import { entryItem, type LedgerEntry, type FixItem, settle, unsettled, userFixItems } from '../ledger.js';
import { fixContent } from '../review.js';
import { safeText, type Scrub } from '../review-results.js';
import type { RoundOutcome } from '../round.js';
import type { RunnerRequest } from '../runner.js';
import { type BatchDeps, findingFacts, settleBatch, stopFindings } from '../stop-findings.js';
import { recordBatchSettles, recordSettle } from '../user-actions.js';
import { BudgetRefusal, budgetOf } from '../workflow-checkpoint-budget.js';
import type { ContinuationRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { effectId } from '../workflow-continuation-journal.js';
import { evaluateSequential, isCommandEdge, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { REVIEW_ROUND_CHILDREN, REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { isGroup } from '../workflow-schema.js';
import { canonical, type VerifiedSnapshot } from '../workflow-snapshot.js';
import { digestOf, journaledJobWrite, journaledLedger, reconcileJournal, withJournal } from './continuation-journal.js';
import { type Admitted, admittedNow, type Captured, fixTurn, keptLedger, launchProved, LEDGER_CHANGED, type Proof, roundProof, roundRecords, settleJournal } from './continuation-effects.js';
import type { PreparedRound } from './review-round.js';
import { worktreeProofTree } from './test-result-hooks.js';
import { reopensArbiterRisk } from './workflow-arbiter.js';
import { publishBudgetStop, refuseOverBudget } from './workflow-budget.js';
import { answeredSettlement, settlesLoggedAt } from './workflow-decision-continue.js';
import { DECISION_REQUESTED, type DecisionContinuations, decisionRequestFor } from './workflow-decisions.js';
import { applyContinuation, originalStop, stepHandler } from './workflow-dispatch-adapters.js';
import type { ReplayAdapters } from './workflow-dispatch-pickup.js';
import { contextOf, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, stopRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { workflowStop } from './workflow-dispatch.js';
import { escalationUnproved, roundDecision, roundUnsettled, startsRound } from './workflow-escalation-settlement.js';
import { fixCounts, judgedAgain, openFindings } from './workflow-settled-round.js';

export const DISPUTED = 'review_disputed';
const ESCALATED = 'escalated';
// The stops whose settlement stays on the frozen workflow.
export const SETTLEMENT_STOPS: readonly string[] = [DISPUTED, ESCALATED];
// The keys of the native settlements' continuations.
export const SETTLE_KEY = 'command:settle:';
const FIX_STEP = 'fix';
const SETTLED_BY: DecisionNote = { by: { command: 'settle', actor: 'user' } };
const refused = (reason: string): FactoryError => new FactoryError('invalid_state', `The settlement cannot go on: ${reason}. Nothing was changed.`);

// The iteration's saved round when every reviewer it needs has its verdict (ReviewsPart.savedRound),
// and its capture with an outcome.
export interface SavedRound {
  round: PreparedRound;
  // The paths of the capture and the results it cites, for the decision row.
  record(round: PreparedRound, outcome: RoundOutcome): Promise<string[]>;
}

// What the review's own Fix of a settled round carries: its counts and its decision row.
export interface RoundFix { counts: Partial<Pick<Job, 'gate_fixes' | 'gate_stalled'>>; note: DecisionNote }

// The classic entry points a settlement goes on with (src/execution.ts); without the first two (a
// recovery built by hand) every settlement keeps today's path. settleFix: a Fix from the settled stop,
// the user's (over the limits), or with round the review's own (under them). resumeRound: the stored
// round applied; absent while the runner recovers, whose own resume starts it. sent: a pickup sent the
// settlement's Fix itself, so the generic replay leaves the job alone.
export interface SettlementHandlers {
  settleFix?: (job: Job, content: string, ledger: LedgerEntry[], round?: RoundFix) => Promise<unknown>;
  savedRound?: (job: Job) => Promise<SavedRound | undefined>;
  resumeRound?: (job: Job) => Promise<unknown>;
  sent?: () => void;
}

export type SettlementAdapters = ReplayAdapters & SettlementHandlers;
export type SettlementContinuations = DecisionContinuations & SettlementHandlers;

// What a decision's continuation goes on with (WorkflowRecovery's): the classic going on, the
// publication, the triage's handlers and the settlement's. recovering: the runner's recovery runs.
export function decisionContinuations(adapters: SettlementAdapters, publish: DecisionContinuations['publish'], recovering: boolean, sent: () => void): SettlementContinuations {
  const { triageFix, resumePrecommit, settleFix, savedRound, resumeRound } = adapters;
  return {
    sent,
    goOn: adapters.goOn ?? (() => Promise.reject(new FactoryError('invalid_state', 'The classic going on after a decision is not available here.'))), publish,
    ...(triageFix !== undefined ? { triageFix } : {}), ...(resumePrecommit !== undefined ? { resumePrecommit } : {}),
    ...(settleFix !== undefined ? { settleFix } : {}), ...(savedRound !== undefined ? { savedRound } : {}), ...(resumeRound !== undefined && !recovering ? { resumeRound } : {}),
  };
}

type Payload = Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>;
type Site = { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 };
type WorkflowRecord = Extract<ContinuationRecord, { route: 'workflow' }>;

// The condition each reviewer of the stock round runs on.
const ELIGIBLE: Readonly<Record<string, string>> = { claude_review: 'claude_review_eligible', codex_gate: 'gate_eligible' };

// Whether a frozen workflow has the review routes a settlement takes: the classic template's parallel
// review_round of exactly the two stock reviewers (all_pass; each by its own handler, on its own
// eligibility; one turned off is still a child), its top-level fix and clean steps and the review_fix
// edge from the round's findings to the fix, on no other condition; and no command_settle edge of its
// own (an explicit one keeps its handling).
export function disputeRoutes({ template_id: template, workflow }: Payload): boolean {
  const transitions = workflow.transitions ?? [];
  const { children: top } = workflow.flow;
  const round = top.find((node) => node.id === REVIEW_ROUND_GROUP);
  const stock = round !== undefined && isGroup(round) && round.kind === 'parallel' && round.join === 'all_pass'
    && canonical(round.children.map((child) => child.id)) === canonical(REVIEW_ROUND_CHILDREN)
    && round.children.every((child) => !isGroup(child) && stepHandler(workflow, child.id) === child.id && canonical(child.when) === canonical({ fact: ELIGIBLE[child.id], equals: true }));
  const fixes = transitions.filter((edge) => edge.id === 'review_fix');
  return template === 'classic' && stock && top.some((node) => node.id === FIX_STEP) && stepHandler(workflow, FIX_STEP) === 'fix' && top.some((node) => stepHandler(workflow, node.id) === 'clean')
    && fixes.length === 1 && fixes[0]!.from.node === REVIEW_ROUND_GROUP && fixes[0]!.from.status === 'findings' && fixes[0]!.to === FIX_STEP && fixes[0]!.when === undefined
    && !transitions.some((edge) => isCommandEdge(edge, 'settle'));
}

// Whether a continuation is a settlement's handoff of this module.
export function isSettlement(record: ContinuationRecord | undefined, payload: Payload): record is WorkflowRecord {
  return record?.action === 'settle_findings' && record.route === 'workflow' && SETTLEMENT_STOPS.includes(record.original_stop.code) && record.intent !== undefined && disputeRoutes(payload);
}

// The publications of a handoff in its journal: the state change it makes, or the stop it writes.
const publications = (record: ContinuationRecord): Array<{ selector: string; done: boolean }> =>
  (record.intent?.effects ?? []).filter((effect) => effect.kind === 'job_write' && (effect.selector.startsWith('transition/') || effect.selector === 'publish'));

// Whether a settlement's publication was written: done in its journal, or on job.json with its tag.
function published(job: Job, record: ContinuationRecord, key: string): boolean {
  return publications(record).some((effect) => effect.done || (job.continuation_write?.continuation === key && job.continuation_write.effect === effectId('job_write', effect.selector)));
}

// Whether a settlement's journal has no publication yet: its recorded prefix is never the whole of it
// (settleJournal leaves it open).
export const unpublishedSettlement = (record: ContinuationRecord | undefined, payload: Payload): boolean => isSettlement(record, payload) && publications(record).length === 0;

// The settlement whose own handoff a review round's gate stands in: the one job.json was published
// with (workflow_decision), its state change to awaiting_review made and the cursor still at the
// attempt it began. The gate's barrier lets that one pass.
export function settlementHandoff(job: Job, checkpoint: WorkflowCheckpointV1, payload: Payload): string | undefined {
  const key = job.workflow_decision;
  const record = key === undefined ? undefined : checkpoint.continuations?.[key];
  return key !== undefined && isSettlement(record, payload) && record.destination_attempt !== null && record.destination_attempt === checkpoint.position.attempt && job.state === 'awaiting_review'
    && publications(record).some((effect) => effect.selector.startsWith('transition/awaiting_review/')) && published(job, record, key) ? key : undefined;
}

// The proof of the round the cursor stands at (the file's header), or why there is none.
async function disputeProof(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, scrub: Scrub): Promise<Proof> {
  const { attempt, stepId } = checkpoint.position;
  const result = checkpoint.results[REVIEW_ROUND_GROUP];
  if (stepId !== REVIEW_ROUND_GROUP || attempt === null || checkpoint.attempts[attempt]?.disposition !== 'completed' || result?.attempt !== attempt || result.status !== 'needs_human') {
    return { reason: 'the workflow does not stand at the review round that stopped' };
  }
  if (checkpoint.decisions.pending !== null) {
    return { reason: 'another decision of the workflow is not applied yet' };
  }
  return roundProof(jobs, job, checkpoint, attempt, scrub);
}

// The code of the stop the job is settled at: at a decision request's hold, the one behind it.
const stopCode = (job: Job, checkpoint: WorkflowCheckpointV1): string => originalStop(job, checkpoint)?.code ?? DISPUTED;

// The stop's proof, or the refusal (invalid_state) that names what is missing: a dispute's stopped
// round; undefined for a proved escalation (escalationUnproved), which no round stands behind.
async function provedStop(jobs: JobStore, job: Job, { snapshot, checkpoint }: Site, scrub: Scrub): Promise<Captured | undefined> {
  if (stopCode(job, checkpoint) === ESCALATED) {
    const reason = await escalationUnproved(jobs.dir(job.workspace, job.ticket), snapshot.payload.workflow, checkpoint);
    if (reason !== undefined) {
      throw refused(reason);
    }
    return undefined;
  }
  const proof = await disputeProof(jobs, job, checkpoint, scrub);
  if ('reason' in proof) {
    throw refused(proof.reason);
  }
  return proof.captured;
}

// Every refusal of a user's settle_findings answer at a dispute's or an escalation's request, before the
// answer is recorded: the stop's proof, and for a Fix the user decided its route (fixRoute). ledger: the
// one the answer and its siblings leave. Nothing on a run that keeps today's path.
export async function admitResolution(ports: WorkflowPorts, job: Job, ledger: LedgerEntry[]): Promise<void> {
  const { snapshot, checkpoint, store } = await validateRecovery(ports, job);
  if (checkpoint === undefined || checkpoint.superseded !== undefined || !disputeRoutes(snapshot.payload)) {
    return;
  }
  const captured = await provedStop(ports.store.jobs, job, { snapshot, checkpoint }, store.scrub);
  await (unsettled(ledger).length > 0 ? undefined : fixRoute(ports, job, { snapshot, checkpoint }, captured, ledger));
}

// The user's Fix a settled ledger asks for, in the ledger's order: a batch's ticked findings (asked in
// this iteration's Fix by it) with userFixItems' (every fix decided one by one before it among them),
// each asked in this one. Undefined when the user decided none. code: the settled stop's, which its lead line names.
function userFix(job: Job, code: string, ledger: LedgerEntry[]): { content: string; ledger: LedgerEntry[] } | undefined {
  const ticked = ledger.filter((entry) => entry.status === 'user_fix' && entry.settled?.batch !== undefined && entry.asked === job.iteration);
  const due = userFixItems(ledger, job.iteration);
  const found = new Map<string, FixItem>([...ticked.map((entry): FixItem => ({ id: entry.id, item: entryItem(entry), userNote: entry.settled!.note })), ...due.items].map((item) => [item.id, item]));
  const items = ledger.flatMap(({ id }) => found.get(id) ?? []);
  const decided = items.filter((item) => item.userNote !== undefined).map((item) => item.id).join(', ');
  return items.length === 0 ? undefined : { content: fixContent(`The user settled the stop (${code}): ${decided} to fix.`, items, 'the user'), ledger: due.ledger };
}

// A settlement's route; again: the saved round judged again disputes another finding; admitted: what
// one that stands on the reviewed round was decided on (none for the user's own Fix or a round to start).
export type SettlementPlan = { decision: WorkflowDecision; again?: true; admitted?: Admitted };

// The route of the Fix a settled ledger asks for by the user's decision: undefined when it asks for
// none; no decision when the workflow enters its fix step otherwise (today's path). Refused with a
// reviewer result of the stopped round (a dispute's) missing, and where the frozen workflow stops at its fix step.
async function fixRoute(ports: WorkflowPorts, job: Job, site: Site, captured: Captured | undefined, ledger: LedgerEntry[]): Promise<{ decision?: WorkflowDecision } | undefined> {
  if (userFix(job, stopCode(job, site.checkpoint), ledger) === undefined && !(await hasStagedFix(ports.store.jobs, job))) {
    return undefined;
  }
  if (captured !== undefined && !captured.complete) {
    throw refused('a reviewer result of the stopped round is missing');
  }
  const source = positionOf(site.checkpoint);
  const context = contextOf(site.checkpoint, Date.now(), budgetOf(site.snapshot));
  const entered = evaluateSequential(site.snapshot.payload.workflow, { ...source, stepId: FIX_STEP, attempt: null }, undefined, { ...context, facts: { ...context.facts, fix_due: true } });
  if (entered.kind === 'needs_human') {
    const stop = workflowStop(entered.reason, FIX_STEP);
    throw refused(stop.kind === 'stop' ? stop.error.message.replace(/\.$/, '') : 'the workflow admits no Fix now');
  }
  return entered.kind === 'advance' && entered.to === FIX_STEP ? { decision: { source, findings: [], iterationDelta: 0, kind: 'back', to: FIX_STEP, rule: { kind: 'entry' } } } : {};
}

// The route of a settled ledger (the file's header); undefined for today's path. captured: a dispute's
// stopped round; none at an escalation. Nothing is written but the gate level the review's own preparation records.
export async function planSettlement(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, site: Site, captured: Captured | undefined, ledger: LedgerEntry[], scrub: Scrub): Promise<SettlementPlan | undefined> {
  const { workflow } = site.snapshot.payload;
  const source = positionOf(site.checkpoint);
  const context = contextOf(site.checkpoint, Date.now(), budgetOf(site.snapshot));
  const asked = await fixRoute(ports, job, site, captured, ledger);
  if (asked !== undefined) {
    return asked.decision === undefined ? undefined : { decision: asked.decision };
  }
  if (captured === undefined) {
    const decision = roundDecision(site);
    return decision === undefined ? undefined : { decision };
  }
  const reviewed = await reviewedTree(ports, handlers, job, captured);
  if (reviewed === undefined) {
    return undefined;
  }
  const { admitted } = reviewed;
  const { outcome } = judgedAgain(reviewed.saved.round, site.checkpoint, source.attempt!, ledger);
  const stopped = (reason: Extract<WorkflowDecision, { kind: 'needs_human' }>['reason']): WorkflowDecision => ({ source, findings: [], iterationDelta: 0, kind: 'needs_human', at: REVIEW_ROUND_GROUP, reason });
  if (outcome.kind === 'park') {
    return undefined;
  }
  if (outcome.kind === 'stop') {
    return { decision: stopped({ code: 'result_needs_human' }), admitted, ...(outcome.code === DISPUTED ? { again: true as const } : {}) };
  }
  const fix = outcome.kind === 'fix';
  const result: WorkflowResult = { stepId: REVIEW_ROUND_GROUP, attempt: source.attempt!, status: fix ? 'findings' : 'pass', findings: fix ? openFindings(outcome.ledger, scrub) : [] };
  const decision = evaluateSequential(workflow, source, result, { ...context, facts: { ...context.facts, fix_due: fix } });
  if (decision.kind === 'needs_human') {
    return { decision, admitted };
  }
  const { max_iterations: cap, stalled_fixes: stalled } = captured.round.policy;
  if (decision.kind === 'back' && decision.rule.kind === 'edge' && cap !== null && stalled >= cap) {
    // The stalled-Fix limit the round was judged under, as the review's own join checks it.
    return { decision: stopped({ code: 'iteration_cap', cap, edgeId: decision.rule.edgeId, edgeIndex: decision.rule.edgeIndex }), admitted };
  }
  const handler = decision.kind === 'wait' || decision.to === null ? undefined : stepHandler(workflow, decision.to);
  return handler === (fix ? 'fix' : 'clean') ? { decision, admitted } : undefined;
}

// The saved round of a complete capture on its own tree, none of its reviewers held by the gate budget
// and exactly the capture's own judged in it (roundRecords), with what it stands on (admittedNow, read
// once the round is prepared); undefined otherwise.
async function reviewedTree(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, captured: Captured): Promise<{ saved: SavedRound; admitted: Admitted } | undefined> {
  const held = Object.values(captured.round.children).some((child) => child.eligibility === 'budget_held');
  const saved = !captured.complete || held ? undefined : await handlers.savedRound?.(job);
  const admitted = saved === undefined || !roundRecords(captured, saved.round) ? undefined : await admittedNow(ports.store.jobs, job, captured);
  return admitted !== undefined && (await worktreeProofTree(ports.locks, job, undefined)) === admitted.tree ? { saved: saved!, admitted } : undefined;
}

// Whether a decision is the user's own Fix, by the entry rule: it stands on neither the round's
// evidence nor its tree.
const usersFix = ({ decision }: WorkflowRecord): boolean => decision.kind !== 'needs_human' && decision.kind !== 'wait' && decision.rule.kind === 'entry';

// The reviewed round of a saved outcome, read and judged again, or why the outcome no longer stands on
// what it was decided on: the settled ledger (keptLedger; the round's own outcome of it too, which the
// stored round writes before it moves on), the round's evidence, and the tree and meta.json saved with
// the handoff (Admitted), never the ones there now alone; and that outcome still the decided one.
async function standsOn(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, checkpoint: WorkflowCheckpointV1, record: WorkflowRecord, scrub: Scrub): Promise<{ saved: SavedRound; round: PreparedRound; outcome: RoundOutcome } | { reason: string }> {
  const { jobs } = ports.store;
  const { decision } = record;
  const { settled, admitted, kept, now: current } = await keptLedger(jobs, job, record);
  if (current === null) {
    return { reason: LEDGER_CHANGED };
  }
  const proof = await roundProof(jobs, job, checkpoint, decision.source.attempt!, scrub);
  if ('reason' in proof) {
    return proof;
  }
  if (admitted === undefined || (await worktreeProofTree(ports.locks, job, undefined)) !== admitted.tree) {
    return { reason: 'the worktree is not the one the reviewers read' };
  }
  const saved = await handlers.savedRound?.(job);
  if (saved === undefined || !roundRecords(proof.captured, saved.round)) {
    return { reason: 'the round now needs the verdict of a reviewer that did not judge it' };
  }
  if (canonical(await admittedNow(jobs, job, proof.captured) ?? null) !== canonical(admitted)) {
    return { reason: 'the iteration\'s meta.json is not the one the reviewers read' };
  }
  const { round, outcome } = judgedAgain(saved.round, checkpoint, decision.source.attempt!, settled);
  if (!kept && (outcome.kind === 'park' || outcome.ledger === undefined || current !== digestOf(outcome.ledger))) {
    return { reason: LEDGER_CHANGED };
  }
  return decision.kind === 'needs_human' || outcome.kind === (decision.kind === 'back' ? 'fix' : 'clean') ? { saved, round, outcome } : { reason: 'judged again, it no longer comes to the saved decision' };
}

// The durable stop of a settlement that cannot go on by itself, from the stop it answers or the
// state it published; the ledger, the worktree and the run's engine stay.
async function stopSettlement(ports: WorkflowPorts, given: Job, message: string): Promise<Job> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const error = { code: RECOVERY_INVALID, message: `${RECOVERY_INVALID_MESSAGE} ${message}` };
  await (atDispute(job) ? ports.store.jobs.write({ ...job, error, updated_at: now() }) : stopRecovery(ports, job, error));
  return ports.store.job(job.workspace, job.ticket);
}

// A handoff's record: its stop, its decision and its journal, whose first effect is the projected
// ledger with what the route was admitted on, saved here before the record is staged.
async function settlementRecord(jobs: JobStore, job: Job, original_stop: WorkflowRecord['original_stop'], { decision, admitted }: SettlementPlan, ledger: LedgerEntry[], scrub: Scrub): Promise<WorkflowRecord> {
  const clean = (text: string): string => safeText(text, scrub);
  const kept = ledger.map((entry) => ({
    ...entry, problem: clean(entry.problem), expected: clean(entry.expected), response: clean(entry.response), evidence: clean(entry.evidence),
    ...(entry.dispute === null ? {} : { dispute: { ...entry.dispute, reason: clean(entry.dispute.reason) } }),
    ...(entry.settled === null ? {} : { settled: { ...entry.settled, note: clean(entry.settled.note), ...(entry.settled.reason === undefined ? {} : { reason: clean(entry.settled.reason) }) } }),
  }));
  const prior = digestOf(await jobs.readLedger(job.workspace, job.ticket));
  const input = await saveInput(jobs.dir(job.workspace, job.ticket), 'ledger', { prior_sha256: prior, ledger: kept, ...(admitted === undefined ? {} : { unapplied: [admitted] }) });
  return {
    action: 'settle_findings', original_stop, continued_at: null, route: 'workflow', decision, destination_attempt: null,
    intent: { iteration: job.iteration, effects: [{ kind: 'ledger', selector: 'settle', input_sha256: input, done: false }] },
  };
}

// The entries settled one by one since the stopped round (attempt) began whose settle event the job's
// log lacks at their settlement's time. The arbiter's are its own to record.
async function missingSettles(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string | null, ledger: LedgerEntry[]): Promise<string[]> {
  const since = checkpoint.attempts[attempt ?? '']?.startedAt;
  const missing: string[] = [];
  for (const { id, settled } of since === undefined ? [] : ledger) {
    if (settled !== null && settled.batch === undefined && settled.by !== 'arbiter' && Date.parse(settled.at) >= Date.parse(since!) && !(await settlesLoggedAt(ports, job, settled.at)).has(id)) {
      missing.push(id);
    }
  }
  return missing;
}

// The missing settle events appended from the ledger, each once, and one per batch.
async function repairSettles(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string | null, ledger: LedgerEntry[]): Promise<void> {
  const { jobs } = ports.store;
  for (const id of await missingSettles(ports, job, checkpoint, attempt, ledger)) {
    await recordSettle(jobs, job.workspace, job.ticket, job.iteration, ledger, id);
  }
  await recordBatchSettles(jobs, job.workspace, job.ticket, job.iteration, ledger);
}

// What a settlement at the job's stop left for its runner without an open continuation (sf serve's
// reason to start one): a settle event the log lacks (or a log that cannot be read, which may lack
// one), or a stop answered and not carried out.
export async function settlementOutstanding(ports: WorkflowPorts, job: Job, site: { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 | undefined }): Promise<string[]> {
  const { checkpoint, snapshot } = site;
  if (checkpoint === undefined || checkpoint.superseded !== undefined || job.workflow_superseded !== undefined || !atDispute(job)) {
    return [];
  }
  const answered = job.error?.code === DECISION_REQUESTED ? answeredSettlement(checkpoint, snapshot.payload) : undefined;
  const missing = await missingSettles(ports, job, checkpoint, checkpoint.position.attempt, await ports.store.jobs.readLedger(job.workspace, job.ticket)).catch((error: unknown) => (console.error(error), ['events.jsonl']));
  return [...missing, ...(answered === undefined ? [] : [answered.entry.request.id])];
}

// Whether the job stands at the stop a settlement answers (a decision request's hold included).
const atDispute = (job: Job): boolean => job.state === 'needs_human' && [...SETTLEMENT_STOPS, DECISION_REQUESTED].includes(job.error?.code ?? '');

type SettleRequest = Extract<RunnerRequest, { kind: 'settle' }>;

// The projected ledger of a native request, as today's settlement computes it, with nothing written:
// one entry's (settle), or a batch's (settleBatch on the proved reviewers' records alone,
// provedRecords, its offer checked; a Fix saved before goes on as saved). Refused as today's, and at a
// dispute for an offer that shows a verdict of another reviewer.
async function projected(jobs: JobStore, job: Job, request: SettleRequest, before: LedgerEntry[], captured: Captured | undefined): Promise<LedgerEntry[]> {
  if (!('offer_id' in request)) {
    const ledger = settle(before, request.id, request.decision, request.note, now());
    if (typeof ledger === 'string') {
      throw new FactoryError('invalid_state', ledger);
    }
    return ledger;
  }
  let ledger = before;
  const proved = provedRecords(jobs, captured, (settled) => void (ledger = settled));
  const at = new Date();
  const offers = async (records: BatchDeps['jobs']): Promise<boolean> => stopFindings(job, await findingFacts(records, job, 'workflow', at), at)?.offer_id === request.offer_id;
  if (captured !== undefined && (await offers(jobs)) && !(await offers(proved))) {
    throw refused('the offer shows a verdict (review.json or gate.json) of a reviewer that took no part in the stopped round; settle the findings one by one with sf settle');
  }
  await settleBatch({
    jobs: proved, job: async () => job, engine: () => 'workflow', turns: {
      resumeFix: async () => {
        const staged = await hasStagedFix(jobs, job);
        ledger = staged ? (await stagedFix(jobs, job))?.ledger ?? before : before;
        return staged;
      },
      fix: async (_job, _content, options) => void (ledger = options.ledger),
      goOn: async (_job, settled) => (ledger = settled, job.state),
    },
  }, request, at);
  return ledger;
}

// The job store as a batch is projected on: no verdict of a reviewer whose result the stopped round's
// proved capture does not cite, so none at an escalation; the ledger it would write goes to keep; and at
// an escalation no event is appended (repairSettles records an earlier batch's missing one later).
const provedRecords = (jobs: JobStore, captured: Captured | undefined, keep: (ledger: LedgerEntry[]) => void): BatchDeps['jobs'] => ({
  readLedger: (...of) => jobs.readLedger(...of), writeLedger: async (_workspace, _ticket, ledger) => keep(ledger), readLegacyFixIndex: (...of) => jobs.readLegacyFixIndex(...of), readFix: (...of) => jobs.readFix(...of),
  appendEvent: async (...of) => (captured === undefined ? undefined : jobs.appendEvent(...of)), dir: (...of) => jobs.dir(...of), eventsPath: (...of) => jobs.eventsPath(...of),
  readReview: async (...of) => (captured?.citedPaths.claude_review === undefined ? undefined : jobs.readReview(...of)),
  readGate: async (...of) => (captured?.citedPaths.codex_gate === undefined ? undefined : jobs.readGate(...of)),
});

// The user's native settlement (sf settle, the dashboard's Settle) at one of the two stops: its
// reply, or undefined when it keeps today's path. Only in the runner, under the operation lock.
export async function settleNative(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, site: Site & { store: WorkflowCheckpointStore }, request: SettleRequest): Promise<{ kind: 'decided'; result: unknown } | undefined> {
  const { jobs } = ports.store;
  const { checkpoint, store, snapshot } = site;
  if (checkpoint.superseded !== undefined || job.state !== 'needs_human' || job.error === undefined || !SETTLEMENT_STOPS.includes(job.error.code) || !takesSettlement(handlers, snapshot.payload)) {
    return undefined;
  }
  const before = await jobs.readLedger(job.workspace, job.ticket);
  if (!('offer_id' in request) && reopensArbiterRisk(before, request.id, job.state)) {
    return undefined; // the user's Fix of a risk the arbiter accepted is its own path
  }
  const captured = await provedStop(jobs, job, site, store.scrub);
  const ledger = await projected(jobs, job, request, before, captured);
  const reply = (state: Job['state'], left: LedgerEntry[]): { kind: 'decided'; result: unknown } => ({
    kind: 'decided', result: 'offer_id' in request ? { state } : { state, id: request.id, status: ledger.find((entry) => entry.id === request.id)!.status, waiting: unsettled(left).map((entry) => entry.id) },
  });
  if (unsettled(ledger).length > 0 && !(await hasStagedFix(jobs, job))) {
    await jobs.writeLedger(job.workspace, job.ticket, ledger);
    // The choice stands in the ledger: an event that cannot be recorded now is the pickup's to repair.
    await repairSettles(ports, job, checkpoint, checkpoint.position.attempt, ledger).catch((error: unknown) => console.error(error));
    return reply(job.state, ledger);
  }
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  const last = `${SETTLE_KEY}${checkpoint.position.attempt}`;
  const plan = checkpoint.continuations?.[last] !== undefined ? undefined : await planSettlement(ports, handlers, job, site, captured, ledger, store.scrub);
  const key = plan?.again === true ? againKey(checkpoint) : last;
  if (plan === undefined || key === undefined) {
    return undefined;
  }
  await store.stageContinuation(key, await settlementRecord(jobs, job, { code: job.error.code, message: job.error.message }, plan, ledger, store.scrub));
  await carryNative(ports, handlers, job, key);
  await resumeSettledRound(ports, handlers, job, key);
  return reply((await ports.store.job(job.workspace, job.ticket)).state, await jobs.readLedger(job.workspace, job.ticket));
}

// The key of a settlement after which the same round disputes another finding: the stopped attempt's
// own stays the last settlement's, so this one takes that of a reviewer's attempt of the round, or of
// any attempt no settlement was keyed with (a checkpoint's keys name its attempts).
function againKey(checkpoint: WorkflowCheckpointV1): string | undefined {
  const { attempt } = checkpoint.position;
  const attempts = [...Object.values(checkpoint.joins?.[attempt ?? '']?.childAttempts ?? {}), ...Object.keys(checkpoint.attempts)].filter((each) => each !== attempt);
  return attempts.map((each) => `${SETTLE_KEY}${each}`).find((key) => checkpoint.continuations?.[key] === undefined);
}

const carryNative = (ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, key: string): Promise<Job> =>
  withJournal(ports.store.jobs, ports.settings.config.stateDir, job, key, () => carrySettlement(ports, handlers, job, key));

// The settlements looked at in this process, by run and key: a launch made or judged here is never
// judged again from what a cut left.
const judged = new Set<string>();
const judgedKey = (job: Job, key: string): string => `${job.workspace}/${job.ticket}/${job.created_at}/${key}`;

// A handoff carried out from its saved input, or carried on after a cut (the file's header), in its
// journal; the job as it leaves it. Only in the runner, under the operation lock.
export async function carrySettlement(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, key: string): Promise<Job> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const { store, checkpoint } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record?.route !== 'workflow' || record.continued_at !== null) {
    return job;
  }
  const first = !judged.has(judgedKey(job, key));
  judged.add(judgedKey(job, key));
  if (checkpoint.superseded !== undefined || TERMINAL_STATES.includes(job.state) || (job.state === 'needs_human' && job.error?.code === RECOVERY_INVALID)) {
    await release(store, key);
    return job;
  }
  if (published(job, record, key)) {
    const uncertain = first ? await recoverLaunch(ports, handlers, job, store, checkpoint, record, key).catch((error: unknown) => {
      console.error(error);
      return uncertainFix(`could not be reconciled: ${(error as Error).message}`.slice(0, 500));
    }) : undefined;
    if (uncertain !== undefined) {
      await provePublication(ports, job, store, key).catch((error: unknown) => console.error(error));
      const stopped = await stopSettlement(ports, job, uncertain);
      await release(store, key);
      return stopped;
    }
    // The stop the settled round came to, published: the choices before it stay settled.
    if (first && record.decision.kind === 'needs_human' && atDispute(job) && !(await keptLedger(ports.store.jobs, job, record)).kept) {
      const stopped = await stopSettlement(ports, job, staleRound(LEDGER_CHANGED));
      await release(store, key);
      return stopped;
    }
    await settleJournal(ports, job, store, (await store.load())!, key);
    return job;
  }
  if (!atDispute(job)) {
    return job; // held by another stop published over it: left open, its guard kept
  }
  try {
    const changed = await handOff(ports, handlers, job, store, record, key);
    if (changed !== undefined) {
      const stopped = await stopSettlement(ports, job, isEscalation(record) ? staleQuestions(changed) : staleRound(changed));
      await release(store, key);
      return stopped;
    }
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) {
      throw error;
    }
    // The destination refused by the frozen budget's final admission: its stop, published at this one.
    await publishBudgetStop(ports, job, error, undefined, { state: 'needs_human' });
    await release(store, key);
    return ports.store.job(job.workspace, job.ticket);
  }
  const moved = await ports.store.job(job.workspace, job.ticket);
  await settleJournal(ports, moved, store, (await store.load())!, key);
  return moved;
}

// The published state change of a Fix that stops instead of being sent, reconciled before that stop: a
// cut right after its job.json write left its state event to the journal. The launch and the saved
// Fix are left as they are (an unreadable launch input keeps no event back).
async function provePublication(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, key: string): Promise<void> {
  const checkpoint = (await store.load())!;
  const record = checkpoint.continuations![key] as WorkflowRecord;
  const effects = record.intent!.effects.filter(({ kind }) => kind === 'job_write' || kind === 'event');
  await reconcileJournal(ports.store.jobs, job, store, { ...checkpoint, continuations: { [key]: { ...record, intent: { ...record.intent!, effects } } } }, key);
}

// Why a settlement stops: its stored round changed, an escalation's settled questions did, or its
// published Fix cannot be sent.
const staleRound = (reason: string): string => `The settled review round (step ${REVIEW_ROUND_GROUP}) changed before its outcome was applied: ${reason}. Nothing went on.`;
const staleQuestions = (reason: string): string => `The settled questions changed before the job went on: ${reason}. Nothing went on.`;
const uncertainFix = (what: string): string => `The Fix turn of the settlement (step ${FIX_STEP}) ${what}`;
const isEscalation = (record: WorkflowRecord): boolean => record.original_stop.code === ESCALATED;

// The guard of a handoff released at a durable stop: the continuation and its request carried out, in
// one write (one without the other would never be picked up again). A decision never applied goes with
// its continuation, so nothing applies it later.
async function release(store: WorkflowCheckpointStore, key: string): Promise<void> {
  await store.amend((next) => {
    if (next.decisions.pending?.id === key) {
      next.decisions.pending = null;
      delete next.continuations![key];
    } else {
      next.continuations![key]!.continued_at ??= now();
    }
    const request = Object.values(next.decision_requests ?? {}).find((entry) => entry.consumed !== null && `decision:${entry.consumed}` === key);
    if (request !== undefined) {
      request.continued = true;
    }
    return true;
  });
}

// The handoff's effects in order (the file's header), each from the journal's saved input. Why its
// outcome was not applied, when the round it stands on changed since (standsOn) or, judged again, no
// longer comes to the saved decision.
async function handOff(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, store: WorkflowCheckpointStore, record: WorkflowRecord, key: string): Promise<string | undefined> {
  const { jobs } = ports.store;
  const { decision } = record;
  const { settled: ledger, kept } = await keptLedger(jobs, job, record);
  if (!kept && (usersFix(record) || startsRound(decision) || !record.intent!.effects[0]!.done)) {
    return LEDGER_CHANGED; // a stored round's own outcome of it may be there instead: judged below (standsOn)
  }
  await journaledLedger(jobs, job, 'settle', () => ({ ledger }));
  const checkpoint = (await store.load())!;
  await repairSettles(ports, job, checkpoint, decision.source.attempt, ledger);
  const marked: Job = { ...job, workflow_decision: key };
  if (handlers.settleFix === undefined) {
    throw new FactoryError('invalid_state', 'The settlement\'s Fix is not available here.');
  }
  if (usersFix(record)) {
    await applyContinuation(ports, job, key);
    // A Fix saved before (a cut one included) goes on as saved, whatever content is given.
    const fix = userFix(job, record.original_stop.code, ledger) ?? { content: '', ledger };
    await handlers.settleFix(marked, fix.content, fix.ledger);
    return undefined;
  }
  if (startsRound(decision)) {
    await applyContinuation(ports, job, key);
    // from: needs_human (atDispute)
    await ports.store.transition(marked, 'awaiting_review', 'go_on', undefined, undefined, SETTLED_BY);
    return undefined;
  }
  const stands = await standsOn(ports, handlers, job, checkpoint, checkpoint.continuations![key] as WorkflowRecord, store.scrub);
  if ('reason' in stands) {
    return stands.reason;
  }
  const { saved, round, outcome } = stands;
  await applyContinuation(ports, job, key);
  if (decision.kind === 'needs_human') {
    await saved.record(round, outcome);
    await publishStop(ports, marked, decision, outcome);
  } else if (outcome.kind === 'fix') {
    const { stored, storedGate } = round;
    const results = await hasStagedFix(jobs, job) ? [] : await saved.record(round, outcome); // one saved before the cut carries its own row
    const note: DecisionNote = { by: 'rule', results, iterationResults: [...(stored === undefined ? [] : ['review.json']), ...(storedGate === undefined ? [] : ['gate.json'])] };
    await handlers.settleFix(marked, outcome.content, outcome.ledger, { counts: fixCounts(job, outcome), note }).catch((error: unknown) => {
      if (!(error instanceof FactoryError) || error.code !== 'iteration_limit') {
        throw error;
      }
      console.error(error); // refused at SF_MAX_ITERATIONS: the Fix published that stop, as an ordinary round's does
    });
  } else {
    // from: needs_human (atDispute)
    await ports.store.transition(marked, 'awaiting_review', 'go_on', undefined, undefined, SETTLED_BY);
  }
  return undefined;
}

// The stop the settled round comes to instead, its outcome captured: the ledger it leaves, then the
// stop written at the job's stop, with the decision request the decision itself gives, as an ordinary
// round's gate publishes it (WorkflowSteps' stop).
async function publishStop(ports: WorkflowPorts, job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, outcome: RoundOutcome): Promise<void> {
  if (outcome.kind !== 'park' && outcome.ledger !== undefined) {
    const left = outcome.ledger;
    await journaledLedger(ports.store.jobs, job, 'fix', () => ({ ledger: left }));
  }
  const stop = workflowStop(decision.reason, decision.at, outcome.kind === 'stop' ? { code: outcome.code, message: outcome.message } : undefined);
  const native = stop.kind === 'stop' ? stop.error : { code: 'workflow_result_needs_human', message: 'A workflow result needs your decision.' };
  const error = (await decisionRequestFor(ports, job, decision, native)) ?? native;
  await journaledJobWrite(ports.store.jobs, 'publish', { ...job, error, updated_at: now() });
}

// A published Fix (the user's or the round's) whose launch has no proof recorded yet, looked at first
// by the pickup of a cut: proved by what its turn left (fixTurn), its launch is done; provably never
// sent, its prompt recorded or not, it is sent now by the Fix's own handler replayed in its journal
// (its saved command and content, the frozen session policy); else the message of its stop. Throws
// when a record it judges by cannot be read, or the Fix cannot be sent as it was saved.
async function recoverLaunch(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, record: WorkflowRecord, key: string): Promise<string | undefined> {
  const { jobs } = ports.store;
  const launch = record.intent!.effects.find((effect) => effect.kind === 'launch' && effect.selector === 'fix');
  if (job.state !== 'working' || launch === undefined || launch.done) {
    return undefined;
  }
  const binding = record.destination_attempt;
  if (binding === null || handlers.settleFix === undefined) {
    throw new FactoryError('invalid_state', 'The settlement\'s Fix has no step to be sent at.');
  }
  if (await launchProved(jobs, job, checkpoint, key, 'fix', { binding })) {
    await store.markContinuationEffect(key, 'launch', 'fix');
    return undefined;
  }
  if ((await fixTurn(jobs, job, checkpoint, key, binding)) !== 'unsent') {
    return uncertainFix('may have run already and left no record of its launch; nothing was sent again.');
  }
  if (!(await keptLedger(jobs, job, record)).kept) { // no turn of it ran: no Report changed the ledger
    return isEscalation(record) ? staleQuestions(LEDGER_CHANGED) : uncertainFix(`was not sent again: ${LEDGER_CHANGED}.`);
  }
  // The job as the handler found it: at the stop it answered, the Fix saved and not applied. Its state
  // change is in the journal, so the replay goes on from job.json as it is.
  const { last_applied_fix: _applied, ...rest } = job;
  await handlers.settleFix({ ...rest, state: 'needs_human', error: record.original_stop }, '', await jobs.readLedger(job.workspace, job.ticket));
  handlers.sent?.();
  return undefined;
}

// The round a settlement went to, applied (a dispute's stored one) or started (an escalation's) through
// the review's own entry point once the handoff is published: outside its journal, as the round's
// effects are its own steps'. Checked first: a stored round's evidence, tree and ledger (standsOn), and
// for a round to start the settled ledger alone (roundUnsettled): changed, the job stops. The runner's
// recovery has no resumeRound: checked here, the round is its own resume's to start. A failure is
// logged (a stop it published stands; the runner's pickup starts the round again). Only under the lock.
export async function resumeSettledRound(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, key: string): Promise<void> {
  const job = await ports.store.job(given.workspace, given.ticket);
  if (job.state !== 'awaiting_review' || job.workflow_decision !== key) {
    return;
  }
  judged.add(roundKey(job, key));
  const { snapshot, checkpoint, store } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  const waiting = isSettlement(record, snapshot.payload) && record.intent!.iteration === job.iteration && !usersFix(record) && checkpoint!.superseded === undefined && record.destination_attempt !== null && record.destination_attempt === checkpoint!.position.attempt && checkpoint!.attempts[record.destination_attempt]?.disposition === 'active';
  const starts = waiting && startsRound(record.decision);
  // A round that cannot be checked is neither applied nor started: it stops as a changed one.
  const stands = waiting ? await (starts ? roundUnsettled(ports.store.jobs, job, checkpoint!, record) : standsOn(ports, handlers, job, checkpoint!, record, store.scrub)).catch((error: unknown) => (console.error(error), { reason: `its records cannot be read (${(error as Error).message})` })) : undefined;
  if (stands !== undefined && 'reason' in stands) {
    // A cut right after the publication left its state event to its journal: made before the stop.
    const closed = record!.continued_at !== null || (await settleJournal(ports, job, store, checkpoint!, key).catch((error: unknown) => (console.error(error), false)));
    await stopSettlement(ports, job, starts ? staleQuestions(stands.reason) : staleRound(stands.reason));
    await (closed ? undefined : release(store, key));
    return;
  }
  await handlers.resumeRound?.(job).catch((error: unknown) => console.error(error));
}
const roundKey = (job: Job, key: string): string => `${judgedKey(job, key)}/round`;

// The pickup of the native settlements, before the generic continuations: at a stop they answer
// the settle events a cut left out (an open continuation's are its journal's own effects), then each
// open handoff carried on (a failure logged, left open for the next pickup), then the round a finished
// one, a decision's too, went back to before the cut (resumeSettledRound). In the runner; takes the
// operation lock. The checkpoint as it is then.
export async function resumeSettlements(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, checkpoint: WorkflowCheckpointV1): Promise<WorkflowCheckpointV1> {
  const open = Object.entries(checkpoint.continuations ?? {}).filter(([key, record]) => key.startsWith(SETTLE_KEY) && record.action === 'settle_findings' && record.continued_at === null).map(([key]) => key);
  const back = given.state === 'awaiting_review' && checkpoint.continuations?.[given.workflow_decision ?? '']?.action === 'settle_findings' && !judged.has(roundKey(given, given.workflow_decision!)) ? given.workflow_decision : undefined;
  if (open.length === 0 && back === undefined && (!atDispute(given) || given.workflow_superseded !== undefined || checkpoint.superseded !== undefined)) {
    return checkpoint;
  }
  return ports.locks.locked(async () => {
    const job = await ports.store.job(given.workspace, given.ticket);
    const current = (await validateRecovery(ports, job)).checkpoint;
    if (current !== undefined && atDispute(job) && Object.values(current.continuations ?? {}).every((record) => record.continued_at !== null)) {
      await ports.store.jobs.readLedger(job.workspace, job.ticket).then((ledger) => repairSettles(ports, job, current, current.position.attempt, ledger)).catch((error: unknown) => console.error(error));
    }
    for (const key of open) {
      try {
        await carryNative(ports, handlers, job, key);
        await resumeSettledRound(ports, handlers, job, key);
      } catch (error) {
        console.error(error);
      }
    }
    await (back === undefined || open.includes(back) ? undefined : resumeSettledRound(ports, handlers, job, back));
    return (await (await validateRecovery(ports, await ports.store.job(job.workspace, job.ticket))).store.load())!;
  });
}

// A user's settle_findings resolution at a dispute's or an escalation's request (the lead of its
// siblings) as a handoff: what consumes it, or undefined for today's path. ledger: the settled one.
export async function resolutionPlan(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, store: WorkflowCheckpointStore, message: string, ledger: LedgerEntry[]): Promise<WorkflowRecord | undefined> {
  const { snapshot, checkpoint } = await validateRecovery(ports, job);
  if (checkpoint === undefined || !takesSettlement(handlers, snapshot.payload) || unsettled(ledger).length > 0) {
    return undefined;
  }
  const site = { snapshot, checkpoint };
  const plan = await planSettlement(ports, handlers, job, site, await provedStop(ports.store.jobs, job, site, store.scrub), ledger, store.scrub);
  return plan === undefined ? undefined : settlementRecord(ports.store.jobs, job, { code: stopCode(job, checkpoint), message }, plan, ledger, store.scrub);
}

// Whether a run's settlements go through this module: its handlers here and its frozen routes.
export const takesSettlement = (handlers: SettlementHandlers, payload: Payload): boolean => handlers.settleFix !== undefined && handlers.savedRound !== undefined && disputeRoutes(payload);
