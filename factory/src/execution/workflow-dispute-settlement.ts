// The user's settlement on the workflow engine (ADR 0006, an interrupted step): sf settle, the
// dashboard's Settle and a user's settle_findings resolution keep an unpinned run on its frozen
// workflow. At a review_disputed or an escalated stop, and for the stop card's batch at a limit
// (LIMIT_STOPS), the settlement goes on with the job, as below. One entry settled at any other stop, a
// limit included, starts nothing: its choice is recorded alone (settleNative). Classic runs, pinned
// runs, a snapshot without the stock review routes (disputeRoutes) and one that declares its own
// command_settle edge keep their own paths, and so does the user's Fix of a risk the arbiter accepted.
// A confirmed batch's member and the arbiter's resolution have a declared settle edge's route alone
// (workflow-decision-continue.ts's checkAnswerRoute).
//
// Admission (provedStop), before anything is written, a decision's answer included. At a dispute
// (disputeProof): the cursor at a completed review_round that ended needs_human, and that round's
// evidence (settled-round-evidence.ts's roundProof): its capture, review.json and gate.json with the
// SHA-256 the stop's decision row recorded, every reviewer result the capture cites read back and bound
// to the round's joined child, meta.json still giving the round what it judged. At an escalation, which
// no review of the iteration stands behind: the Implementer turn that asked, with its bound result
// (workflow-escalation-settlement.ts's escalationUnproved). At a limit, whose Fix reuses no review: the
// round that stopped, with its bound results (limitUnproved). A supported route without that proof is
// refused (invalid_state, the reason named).
//
// The route (planSettlement), decided on the ledger the settlement projects:
// - a fix the user decided: the frozen fix step by the entry rule with fix_due, one Fix with the
//   user's items (userFixItems with a batch's ticked ones), over the round limits, charging no edge;
// - every question of an escalation accepted: the iteration's review round, where the workflow goes
//   from a turn that passed (roundDecision; one that goes elsewhere has no route here). The job goes to
//   awaiting_review and the round is an ordinary one, started by the review's own entry point;
// - every finding of a dispute accepted: the verified saved round judged again by its own rules (roundOutcome) on
//   the settled ledger, with the blocking findings its reviewers' hooks returned (judgedAgain), only
//   while its tree is the worktree's and its verdicts are exactly those of the reviewers the capture
//   proved (else undefined: no route here). Clear, with no blocker or major entry left open: Clean by
//   sequential routing: the job goes back to awaiting_review and the review's own entry point
//   (ReviewsPart.startReview) applies the stored round: Clean, the simplification and MR preparation,
//   each through its gate. One left: the round's own Fix by review_fix, sent from the stop within the
//   handoff, under the round limits (judgedFix: the edge's counter holds the rounds without progress).
//   Another stop, another dispute among them: that stop.
//
// The handoff (src/execution/workflow-settlement-handoff.ts): a continuation (command:settle:<the stopped attempt>, another attempt's ID for one
// that ends in another dispute of the same round or answers a limit a settlement of it ended at, or decision:<the resolution>) staged with its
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
// own outcome can have changed it before. A settlement that leaves findings to settle, or that starts
// nothing, writes the ledger and its event only; an event missing at any needs_human stop is appended
// again from the ledger (repairSettles), and sf serve starts the runner for it (settlementOutstanding).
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
import { type Job, type JobStore, now } from '../jobs.js';
import { entryItem, type LedgerEntry, type FixItem, settle, unsettled, userFixItems } from '../ledger.js';
import { fixContent } from '../review.js';
import { safeText, type Scrub } from '../review-results.js';
import type { RoundOutcome } from '../round.js';
import type { RunnerRequest } from '../runner.js';
import { type BatchDeps, findingFacts, settleBatch, stopFindings } from '../stop-findings.js';
import { recordBatchSettles, recordSettle } from '../user-actions.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import type { ContinuationRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { effectId } from '../workflow-continuation-journal.js';
import { evaluateSequential, isCommandEdge, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { REVIEW_ROUND_CHILDREN, REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { isGroup } from '../workflow-schema.js';
import { canonical, type VerifiedSnapshot } from '../workflow-snapshot.js';
import { digestOf } from './continuation-journal.js';
import { type Admitted, admittedNow, type Captured, type Proof, roundProof, roundRecords } from './settled-round-evidence.js';
import type { PreparedRound } from './review-round.js';
import { worktreeProofTree } from './test-result-hooks.js';
import { reopensArbiterRisk } from './workflow-arbiter.js';
import { refuseOverBudget } from './workflow-budget.js';
import { answeredSettlement, settlesLoggedAt } from './workflow-decision-continue.js';
import { DECISION_REQUESTED, type DecisionContinuations } from './workflow-decisions.js';
import { originalStop, stepHandler } from './workflow-dispatch-adapters.js';
import type { ReplayAdapters } from './workflow-dispatch-pickup.js';
import { contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { workflowStop } from './workflow-dispatch.js';
import { escalationUnproved, limitUnproved, roundDecision } from './workflow-escalation-settlement.js';
import { judgedAgain, judgeRound, LIMIT_STOPS, openFindings, type RoundJudgement, stalledUses } from './workflow-settled-round.js';
import { againKey, carryNative, resumeSettledRound } from './workflow-settlement-handoff.js';
import { reviewLimits } from './workflow-step-model.js';

export const DISPUTED = 'review_disputed';
export const ESCALATED = 'escalated';
// The stops whose settlement goes on with the job on the frozen workflow (the limits': a batch's alone).
export const SETTLEMENT_STOPS: readonly string[] = [DISPUTED, ESCALATED, ...LIMIT_STOPS];
// The keys of the native settlements' continuations.
export const SETTLE_KEY = 'command:settle:';
export const FIX_STEP = 'fix';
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
// recovery built by hand) no settlement has a route here. settleFix: a Fix from the settled stop,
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
export type WorkflowRecord = Extract<ContinuationRecord, { route: 'workflow' }>;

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
export function published(job: Job, record: ContinuationRecord, key: string): boolean {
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
// round; undefined for a proved escalation (escalationUnproved), which no round stands behind, and for a
// proved limit (limitUnproved), whose Fix takes nothing of the round.
async function provedStop(jobs: JobStore, job: Job, { snapshot, checkpoint }: Site, scrub: Scrub): Promise<Captured | undefined> {
  const code = stopCode(job, checkpoint);
  if (code !== DISPUTED) {
    const dir = jobs.dir(job.workspace, job.ticket);
    const reason = code === ESCALATED ? await escalationUnproved(dir, snapshot.payload.workflow, checkpoint) : await limitUnproved(dir, checkpoint);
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
// answer is recorded: the stop's proof, and planSettlement's own. ledger: the one the answer and its
// siblings leave. Whether the workflow carries it: one with a route (planSettlement), and any on a run
// pinned to classic before. One that leaves findings to settle has none (resolutionPlan), but held
// beside an unanswered sibling it is taken: that sibling's answer may settle them. Nothing is written.
export async function admitResolution(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, ledger: LedgerEntry[], held: boolean): Promise<boolean> {
  const { snapshot, checkpoint, store } = await validateRecovery(ports, job);
  if (checkpoint === undefined || checkpoint.superseded !== undefined || !disputeRoutes(snapshot.payload)) {
    return true;
  }
  const site = { snapshot, checkpoint };
  const captured = await provedStop(ports.store.jobs, job, site, store.scrub);
  return unsettled(ledger).length > 0 ? held : (await planSettlement(ports, handlers, job, site, captured, ledger, store.scrub)) !== undefined;
}

// The user's Fix a settled ledger asks for, in the ledger's order: a batch's ticked findings (asked in
// this iteration's Fix by it) with userFixItems' (every fix decided one by one before it among them),
// each asked in this one. Undefined when the user decided none. code: the settled stop's, which its lead line names.
export function userFix(job: Job, code: string, ledger: LedgerEntry[]): { content: string; ledger: LedgerEntry[] } | undefined {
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
// none; no decision when the workflow enters its fix step otherwise (no route here). Refused with a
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

// The route of a settled ledger (the file's header); undefined without one. captured: a dispute's
// stopped round; none at an escalation or a limit. Nothing is written.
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
  if (outcome.kind === 'park') {
    return undefined;
  }
  if (outcome.kind === 'stop') {
    return { decision: { source, findings: [], iterationDelta: 0, kind: 'needs_human', at: REVIEW_ROUND_GROUP, reason: { code: 'result_needs_human' } }, admitted, ...(outcome.code === DISPUTED ? { again: true as const } : {}) };
  }
  const fix = outcome.kind === 'fix';
  const result: WorkflowResult = { stepId: REVIEW_ROUND_GROUP, attempt: source.attempt!, status: fix ? 'findings' : 'pass', findings: fix ? openFindings(outcome.ledger, scrub) : [] };
  // Evaluated with the round's number in its edges' counters, as its own gate would be; staged from the
  // position the checkpoint has, where the handoff writes that number before it applies the decision.
  const judged = await judgedFix(ports, job, reviewed.saved.round, outcome);
  const counted = judged === undefined ? source : { ...source, edgeUses: stalledUses(workflow, REVIEW_ROUND_GROUP, source.edgeUses, judged.uses) };
  const decision: WorkflowDecision = { ...evaluateSequential(workflow, counted, result, { ...context, facts: { ...context.facts, fix_due: fix } }), source };
  if (decision.kind === 'needs_human') {
    return { decision, admitted };
  }
  const handler = decision.kind === 'wait' || decision.to === null ? undefined : stepHandler(workflow, decision.to);
  return handler === (fix ? 'fix' : 'clean') ? { decision, admitted } : undefined;
}

// A settled round that asks for a Fix, judged against the limit of rounds without progress it started
// with; undefined for any other outcome.
export async function judgedFix(ports: WorkflowPorts, job: Job, { budget }: PreparedRound, outcome: RoundOutcome): Promise<RoundJudgement | undefined> {
  return outcome.kind !== 'fix' ? undefined : judgeRound(job, outcome.progress, (budget.limits ?? await reviewLimits(ports, job)).stalled_review_rounds);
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

// The entries settled one by one since the stopped attempt began (the run's latest one where the step it
// stopped at has none yet) whose settle event the job's log lacks at their settlement's time. The
// arbiter's are its own to record.
async function missingSettles(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string | null, ledger: LedgerEntry[]): Promise<string[]> {
  const since = attempt === null ? Object.values(checkpoint.attempts).map(({ startedAt }) => startedAt).sort().at(-1) : checkpoint.attempts[attempt]?.startedAt;
  const missing: string[] = [];
  for (const { id, settled } of since === undefined ? [] : ledger) {
    if (settled !== null && settled.batch === undefined && settled.by !== 'arbiter' && Date.parse(settled.at) >= Date.parse(since!) && !(await settlesLoggedAt(ports, job, settled.at)).has(id)) {
      missing.push(id);
    }
  }
  return missing;
}

// The missing settle events appended from the ledger, each once, and one per batch.
export async function repairSettles(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string | null, ledger: LedgerEntry[]): Promise<void> {
  const { jobs } = ports.store;
  for (const id of await missingSettles(ports, job, checkpoint, attempt, ledger)) {
    await recordSettle(jobs, job.workspace, job.ticket, job.iteration, ledger, id);
  }
  await recordBatchSettles(jobs, job.workspace, job.ticket, job.iteration, ledger);
}

// What a settlement at the job's stop left for its runner without an open continuation (sf serve's
// reason to start one): a settle event the log lacks (or a ledger or a log that cannot be read, which
// may lack one), at every stop, since one entry can be settled at each; or a stop answered and not carried out.
export async function settlementOutstanding(ports: WorkflowPorts, job: Job, site: { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 | undefined }): Promise<string[]> {
  const { checkpoint, snapshot } = site;
  if (checkpoint === undefined || checkpoint.superseded !== undefined || job.workflow_superseded !== undefined || job.state !== 'needs_human') {
    return [];
  }
  const answered = job.error?.code === DECISION_REQUESTED ? answeredSettlement(checkpoint, snapshot.payload) : undefined;
  const missing = await ports.store.jobs.readLedger(job.workspace, job.ticket).then((ledger) => missingSettles(ports, job, checkpoint, checkpoint.position.attempt, ledger))
    .catch((error: unknown) => (console.error(error), ['events.jsonl']));
  return [...missing, ...(answered === undefined ? [] : [answered.entry.request.id])];
}

// Whether the job stands at the stop a settlement answers (a decision request's hold included).
export const atDispute = (job: Job): boolean => job.state === 'needs_human' && [...SETTLEMENT_STOPS, DECISION_REQUESTED].includes(job.error?.code ?? '');

type SettleRequest = Extract<RunnerRequest, { kind: 'settle' }>;

// The projected ledger of a native request, as today's settlement computes it, with nothing written:
// one entry's (settle), or a batch's (settleBatch on the proved reviewers' records alone, at a limit on
// the stored ones, which its card was built from: provedRecords, its offer checked; a Fix saved before
// goes on as saved). Refused as today's, and at a dispute for an offer that shows a verdict of another reviewer.
async function projected(jobs: JobStore, job: Job, request: SettleRequest, before: LedgerEntry[], captured: Captured | undefined): Promise<LedgerEntry[]> {
  if (!('offer_id' in request)) {
    const ledger = settle(before, request.id, request.decision, request.note, now());
    if (typeof ledger === 'string') {
      throw new FactoryError('invalid_state', ledger);
    }
    return ledger;
  }
  let ledger = before;
  const proved = provedRecords(jobs, captured, (settled) => void (ledger = settled), LIMIT_STOPS.includes(job.error!.code));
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
// proved capture does not cite, so none at an escalation; at a limit (stored) every stored verdict; the
// ledger it would write goes to keep; and without a capture no event is appended (repairSettles records
// an earlier batch's missing one later).
const provedRecords = (jobs: JobStore, captured: Captured | undefined, keep: (ledger: LedgerEntry[]) => void, stored: boolean): BatchDeps['jobs'] => ({
  readLedger: (...of) => jobs.readLedger(...of), writeLedger: async (_workspace, _ticket, ledger) => keep(ledger), readLegacyFixIndex: (...of) => jobs.readLegacyFixIndex(...of), readFix: (...of) => jobs.readFix(...of),
  appendEvent: async (...of) => (captured === undefined ? undefined : jobs.appendEvent(...of)), dir: (...of) => jobs.dir(...of), eventsPath: (...of) => jobs.eventsPath(...of),
  readReview: async (...of) => (stored || captured?.citedPaths.claude_review !== undefined ? jobs.readReview(...of) : undefined),
  readGate: async (...of) => (stored || captured?.citedPaths.codex_gate !== undefined ? jobs.readGate(...of) : undefined),
});

// The user's native settlement (sf settle, the dashboard's Settle; the file's header): its reply, or
// undefined without a route here. Only in the runner, under the operation lock.
export async function settleNative(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, site: Site & { store: WorkflowCheckpointStore }, request: SettleRequest): Promise<{ kind: 'decided'; result: unknown } | undefined> {
  const { jobs } = ports.store;
  const { checkpoint, store, snapshot } = site;
  const batch = 'offer_id' in request;
  if (checkpoint.superseded !== undefined || job.state !== 'needs_human' || job.error === undefined || !takesSettlement(handlers, snapshot.payload)) {
    return undefined;
  }
  const { code } = job.error;
  if (batch && !SETTLEMENT_STOPS.includes(code)) {
    return undefined;
  }
  const before = await jobs.readLedger(job.workspace, job.ticket);
  if (!batch && reopensArbiterRisk(before, request.id, job.state)) {
    return undefined; // the user's Fix of a risk the arbiter accepted is its own path
  }
  // One entry settled where that starts nothing (review_churn, a limit, a failed check).
  const alone = !batch && code !== DISPUTED && code !== ESCALATED;
  const captured = alone ? undefined : await provedStop(jobs, job, site, store.scrub);
  const ledger = await projected(jobs, job, request, before, captured);
  const reply = (state: Job['state'], left: LedgerEntry[]): { kind: 'decided'; result: unknown } => ({
    kind: 'decided', result: batch ? { state } : { state, id: request.id, status: ledger.find((entry) => entry.id === request.id)!.status, waiting: unsettled(left).map((entry) => entry.id) },
  });
  if (alone) {
    // As settleInRunner records it: no proof, no continuation, no pin. An event a cut left out is the pickup's to repair (resumeSettlements).
    await jobs.writeLedger(job.workspace, job.ticket, ledger);
    await recordSettle(jobs, job.workspace, job.ticket, job.iteration, ledger, request.id);
    return reply(job.state, ledger);
  }
  if (unsettled(ledger).length > 0 && !(await hasStagedFix(jobs, job))) {
    await jobs.writeLedger(job.workspace, job.ticket, ledger);
    // The choice stands in the ledger: an event that cannot be recorded now is the pickup's to repair.
    await repairSettles(ports, job, checkpoint, checkpoint.position.attempt, ledger).catch((error: unknown) => console.error(error));
    return reply(job.state, ledger);
  }
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  const last = `${SETTLE_KEY}${checkpoint.position.attempt}`;
  // A dispute's settlement that ended at a limit took the round's own key: the Fix from that limit takes another.
  const taken = checkpoint.continuations?.[last] !== undefined;
  const plan = taken && !LIMIT_STOPS.includes(code) ? undefined : await planSettlement(ports, handlers, job, site, captured, ledger, store.scrub);
  const key = taken || plan?.again === true ? againKey(checkpoint) : last;
  if (plan === undefined || key === undefined) {
    return undefined;
  }
  await store.stageContinuation(key, await settlementRecord(jobs, job, { code, message: job.error.message }, plan, ledger, store.scrub));
  await carryNative(ports, handlers, job, key);
  await resumeSettledRound(ports, handlers, job, key);
  return reply((await ports.store.job(job.workspace, job.ticket)).state, await jobs.readLedger(job.workspace, job.ticket));
}

// A user's settle_findings resolution at a dispute's or an escalation's request (the lead of its
// siblings) as a handoff: what consumes it, or undefined without a route here. ledger: the settled one.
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
