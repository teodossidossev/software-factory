// Settle findings on the frozen stock review routes. A declared settle edge takes precedence.
// A single finding advances only at a dispute or escalation. A limit requires a batch to advance.
// Prove the stopped step before staging a handoff. Save the scrubbed ledger before applying it.
// Replay the handoff first. Resend Fix only if the turn records and scratch lease prove it unsent.
// Stop with workflow_recovery_invalid when a published Fix's launch cannot be determined.
// Recheck the reviewed tree and evidence before applying a saved round's outcome.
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
export const SETTLEMENT_STOPS: readonly string[] = [DISPUTED, ESCALATED, ...LIMIT_STOPS];
export const SETTLE_KEY = 'command:settle:';
export const FIX_STEP = 'fix';
const refused = (reason: string): FactoryError => new FactoryError('invalid_state', `The settlement cannot go on: ${reason}. Nothing was changed.`);

// A round that needs no new reviewer sessions.
export interface SavedRound {
  round: PreparedRound;
  // Returns the evidence paths for the decision row.
  record(round: PreparedRound, outcome: RoundOutcome): Promise<string[]>;
}

export interface RoundFix { counts: Partial<Pick<Job, 'gate_fixes' | 'gate_stalled'>>; note: DecisionNote }

export interface SettlementHandlers {
  // round is absent for a user's Fix, which bypasses review round limits.
  settleFix?: (job: Job, content: string, ledger: LedgerEntry[], round?: RoundFix) => Promise<unknown>;
  savedRound?: (job: Job) => Promise<SavedRound | undefined>;
  resumeRound?: (job: Job) => Promise<unknown>;
  sent?: () => void; // Skip generic replay after sending the Fix here.
}

export type SettlementAdapters = ReplayAdapters & SettlementHandlers;
export type SettlementContinuations = DecisionContinuations & SettlementHandlers;

// During recovery the runner starts the review round after pickup. Avoid starting it twice.
export function decisionContinuations(adapters: SettlementAdapters, publish: DecisionContinuations['publish'], recovering: boolean, sent: () => void): SettlementContinuations {
  const { triageFix, resumePrecommit, settleFix, savedRound, resumeRound } = adapters;
  return {
    sent, publish,
    ...(triageFix !== undefined ? { triageFix } : {}), ...(resumePrecommit !== undefined ? { resumePrecommit } : {}),
    ...(settleFix !== undefined ? { settleFix } : {}), ...(savedRound !== undefined ? { savedRound } : {}), ...(resumeRound !== undefined && !recovering ? { resumeRound } : {}),
  };
}

type Payload = Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>;
type Site = { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 };
export type WorkflowRecord = Extract<ContinuationRecord, { route: 'workflow' }>;

const ELIGIBLE: Readonly<Record<string, string>> = { claude_review: 'claude_review_eligible', codex_gate: 'gate_eligible' };

// Match the stock review routes in classic.yaml, including disabled reviewers.
// A declared settle edge takes precedence.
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

export function isSettlement(record: ContinuationRecord | undefined, payload: Payload): record is WorkflowRecord {
  return record?.action === 'settle_findings' && record.route === 'workflow' && SETTLEMENT_STOPS.includes(record.original_stop.code) && record.intent !== undefined && disputeRoutes(payload);
}

const publications = (record: ContinuationRecord): Array<{ selector: string; done: boolean }> =>
  (record.intent?.effects ?? []).filter((effect) => effect.kind === 'job_write' && (effect.selector.startsWith('transition/') || effect.selector === 'publish'));

// The tag on job.json proves publication even if the journal missed the write.
export function published(job: Job, record: ContinuationRecord, key: string): boolean {
  return publications(record).some((effect) => effect.done || (job.continuation_write?.continuation === key && job.continuation_write.effect === effectId('job_write', effect.selector)));
}

// A journal can start with the ledger alone and gain its publication effect during the handoff.
export const unpublishedSettlement = (record: ContinuationRecord | undefined, payload: Payload): boolean => isSettlement(record, payload) && publications(record).length === 0;

// Let the review gate through its own settlement's barrier only after publication
// and while the cursor is on the attempt that settlement began.
export function settlementHandoff(job: Job, checkpoint: WorkflowCheckpointV1, payload: Payload): string | undefined {
  const key = job.workflow_decision;
  const record = key === undefined ? undefined : checkpoint.continuations?.[key];
  return key !== undefined && isSettlement(record, payload) && record.destination_attempt !== null && record.destination_attempt === checkpoint.position.attempt && job.state === 'awaiting_review'
    && publications(record).some((effect) => effect.selector.startsWith('transition/awaiting_review/')) && published(job, record, key) ? key : undefined;
}

// The stop's decision row binds the saved round and participating verdicts.
// Later verdicts may drop findings only when the ledger records those risks as accepted.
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

// Use the original stop behind a decision request's hold.
const stopCode = (job: Job, checkpoint: WorkflowCheckpointV1): string => originalStop(job, checkpoint)?.code ?? DISPUTED;

// Undefined means a proved escalation or limit. Neither reuses a saved round.
// Missing proof throws invalid_state with the reason.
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

// Check proof and routing before recording the answer. Planning writes nothing.
// An answer may leave findings open while another request in the same group awaits an answer.
export async function admitResolution(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, ledger: LedgerEntry[], held: boolean): Promise<boolean> {
  const { snapshot, checkpoint, store } = await validateRecovery(ports, job);
  if (checkpoint === undefined || !disputeRoutes(snapshot.payload)) {
    return true;
  }
  const site = { snapshot, checkpoint };
  const captured = await provedStop(ports.store.jobs, job, site, store.scrub);
  return unsettled(ledger).length > 0 ? held : (await planSettlement(ports, handlers, job, site, captured, ledger, store.scrub)) !== undefined;
}

// Preserve ledger order. Include batch picks already marked for this iteration and pending fixes.
export function userFix(job: Job, code: string, ledger: LedgerEntry[]): { content: string; ledger: LedgerEntry[] } | undefined {
  const ticked = ledger.filter((entry) => entry.status === 'user_fix' && entry.settled?.batch !== undefined && entry.asked === job.iteration);
  const due = userFixItems(ledger, job.iteration);
  const found = new Map<string, FixItem>([...ticked.map((entry): FixItem => ({ id: entry.id, item: entryItem(entry), userNote: entry.settled!.note })), ...due.items].map((item) => [item.id, item]));
  const items = ledger.flatMap(({ id }) => found.get(id) ?? []);
  const decided = items.filter((item) => item.userNote !== undefined).map((item) => item.id).join(', ');
  return items.length === 0 ? undefined : { content: fixContent(`The user settled the stop (${code}): ${decided} to fix.`, items, 'the user'), ledger: due.ledger };
}

// again means the round found another dispute. admitted binds a reused round to its evidence.
export type SettlementPlan = { decision: WorkflowDecision; again?: true; admitted?: Admitted };

// Undefined lets the round choose the route. An empty object means the user Fix has no route.
// Refuse a Fix when its dispute capture is incomplete or the workflow stops at Fix entry.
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

// A user Fix takes precedence over judging the saved round again. Planning writes nothing.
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
  // Evaluate with the stalled-round count, but stage against the saved position.
  // The handoff writes the count before applying the decision.
  const judged = await judgedFix(ports, job, reviewed.saved.round, outcome);
  const counted = judged === undefined ? source : { ...source, edgeUses: stalledUses(workflow, REVIEW_ROUND_GROUP, source.edgeUses, judged.uses) };
  const decision: WorkflowDecision = { ...evaluateSequential(workflow, counted, result, { ...context, facts: { ...context.facts, fix_due: fix } }), source };
  if (decision.kind === 'needs_human') {
    return { decision, admitted };
  }
  const handler = decision.kind === 'wait' || decision.to === null ? undefined : stepHandler(workflow, decision.to);
  return handler === (fix ? 'fix' : 'clean') ? { decision, admitted } : undefined;
}

// Use the stalled-round limit saved when the round started, when available.
export async function judgedFix(ports: WorkflowPorts, job: Job, { budget }: PreparedRound, outcome: RoundOutcome): Promise<RoundJudgement | undefined> {
  return outcome.kind !== 'fix' ? undefined : judgeRound(job, outcome.progress, (budget.limits ?? await reviewLimits(ports, job)).stalled_review_rounds);
}

// Reuse a round only if the capture proves its reviewers and the worktree matches its tree.
async function reviewedTree(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, captured: Captured): Promise<{ saved: SavedRound; admitted: Admitted } | undefined> {
  const held = Object.values(captured.round.children).some((child) => child.eligibility === 'budget_held');
  const saved = !captured.complete || held ? undefined : await handlers.savedRound?.(job);
  const admitted = saved === undefined || !roundRecords(captured, saved.round) ? undefined : await admittedNow(ports.store.jobs, job, captured);
  return admitted !== undefined && (await worktreeProofTree(ports.locks, job, undefined)) === admitted.tree ? { saved: saved!, admitted } : undefined;
}

// Save the scrubbed ledger and its proof before staging the journal that names them.
// Keep the prior ledger digest so replay can restore a lost write without overwriting later work.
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

// Skip arbiter and batch entries. With no cursor attempt, start at the latest attempt's time.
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

// Recover settle events from the written ledger when a crash fell between the two writes.
export async function repairSettles(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string | null, ledger: LedgerEntry[]): Promise<void> {
  const { jobs } = ports.store;
  for (const id of await missingSettles(ports, job, checkpoint, attempt, ledger)) {
    await recordSettle(jobs, job.workspace, job.ticket, job.iteration, ledger, id);
  }
  await recordBatchSettles(jobs, job.workspace, job.ticket, job.iteration, ledger);
}

// An unreadable ledger or event log is outstanding so serve can start a runner for repair.
export async function settlementOutstanding(ports: WorkflowPorts, job: Job, site: { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 | undefined }): Promise<string[]> {
  const { checkpoint, snapshot } = site;
  if (checkpoint === undefined || job.state !== 'needs_human') {
    return [];
  }
  const answered = job.error?.code === DECISION_REQUESTED ? answeredSettlement(checkpoint, snapshot.payload) : undefined;
  const missing = await ports.store.jobs.readLedger(job.workspace, job.ticket).then((ledger) => missingSettles(ports, job, checkpoint, checkpoint.position.attempt, ledger))
    .catch((error: unknown) => (console.error(error), ['events.jsonl']));
  return [...missing, ...(answered === undefined ? [] : [answered.entry.request.id])];
}

export const atDispute = (job: Job): boolean => job.state === 'needs_human' && [...SETTLEMENT_STOPS, DECISION_REQUESTED].includes(job.error?.code ?? '');

type SettleRequest = Extract<RunnerRequest, { kind: 'settle' }>;

// Reuse the ledger saved with a staged Fix so a retried batch keeps the original choices.
// At a dispute, refuse an offer that relies on a verdict from outside the proved round.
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
  const offers = async (records: BatchDeps['jobs']): Promise<boolean> => stopFindings(job, await findingFacts(records, job, at), at)?.offer_id === request.offer_id;
  if (captured !== undefined && (await offers(jobs)) && !(await offers(proved))) {
    throw refused('the offer shows a verdict (review.json or gate.json) of a reviewer that took no part in the stopped round; settle the findings one by one with sf settle');
  }
  await settleBatch({
    jobs: proved, job: async () => job, turns: {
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

// A batch at a limit uses stored verdicts. Else only verdicts cited in the proved capture count.
// Without a capture, defer event repair until the ledger is written.
const provedRecords = (jobs: JobStore, captured: Captured | undefined, keep: (ledger: LedgerEntry[]) => void, stored: boolean): BatchDeps['jobs'] => ({
  readLedger: (...of) => jobs.readLedger(...of), writeLedger: async (_workspace, _ticket, ledger) => keep(ledger), readLegacyFixIndex: (...of) => jobs.readLegacyFixIndex(...of), readFix: (...of) => jobs.readFix(...of),
  appendEvent: async (...of) => (captured === undefined ? undefined : jobs.appendEvent(...of)), dir: (...of) => jobs.dir(...of), eventsPath: (...of) => jobs.eventsPath(...of),
  readReview: async (...of) => (stored || captured?.citedPaths.claude_review !== undefined ? jobs.readReview(...of) : undefined),
  readGate: async (...of) => (stored || captured?.citedPaths.codex_gate !== undefined ? jobs.readGate(...of) : undefined),
});

// Call in the runner under the operation lock. Undefined lets the caller try another route.
export async function settleNative(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, site: Site & { store: WorkflowCheckpointStore }, request: SettleRequest): Promise<{ kind: 'decided'; result: unknown } | undefined> {
  const { jobs } = ports.store;
  const { checkpoint, store, snapshot } = site;
  const batch = 'offer_id' in request;
  if (job.state !== 'needs_human' || job.error === undefined || !takesSettlement(handlers, snapshot.payload)) {
    return undefined;
  }
  const { code } = job.error;
  if (batch && !SETTLEMENT_STOPS.includes(code)) {
    return undefined;
  }
  const before = await jobs.readLedger(job.workspace, job.ticket);
  if (!batch && reopensArbiterRisk(before, request.id, job.state)) {
    return undefined; // Reopening an arbiter's accepted risk takes its own route.
  }
  const alone = !batch && code !== DISPUTED && code !== ESCALATED;
  const captured = alone ? undefined : await provedStop(jobs, job, site, store.scrub);
  const ledger = await projected(jobs, job, request, before, captured);
  const reply = (state: Job['state'], left: LedgerEntry[]): { kind: 'decided'; result: unknown } => ({
    kind: 'decided', result: batch ? { state } : { state, id: request.id, status: ledger.find((entry) => entry.id === request.id)!.status, waiting: unsettled(left).map((entry) => entry.id) },
  });
  if (alone) {
    // Write the choice first so pickup can recover its event after a crash.
    await jobs.writeLedger(job.workspace, job.ticket, ledger);
    await recordSettle(jobs, job.workspace, job.ticket, job.iteration, ledger, request.id);
    return reply(job.state, ledger);
  }
  if (unsettled(ledger).length > 0 && !(await hasStagedFix(jobs, job))) {
    await jobs.writeLedger(job.workspace, job.ticket, ledger);
    // The durable ledger lets pickup repair a failed event write.
    await repairSettles(ports, job, checkpoint, checkpoint.position.attempt, ledger).catch((error: unknown) => console.error(error));
    return reply(job.state, ledger);
  }
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  const last = `${SETTLE_KEY}${checkpoint.position.attempt}`;
  // If a settlement used the round's key before stopping at a limit, its Fix needs another key.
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

// Build the handoff for the lead answer using the ledger left by all sibling answers.
export async function resolutionPlan(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, store: WorkflowCheckpointStore, message: string, ledger: LedgerEntry[]): Promise<WorkflowRecord | undefined> {
  const { snapshot, checkpoint } = await validateRecovery(ports, job);
  if (checkpoint === undefined || !takesSettlement(handlers, snapshot.payload) || unsettled(ledger).length > 0) {
    return undefined;
  }
  const site = { snapshot, checkpoint };
  const plan = await planSettlement(ports, handlers, job, site, await provedStop(ports.store.jobs, job, site, store.scrub), ledger, store.scrub);
  return plan === undefined ? undefined : settlementRecord(ports.store.jobs, job, { code: stopCode(job, checkpoint), message }, plan, ledger, store.scrub);
}

export const takesSettlement = (handlers: SettlementHandlers, payload: Payload): boolean => handlers.settleFix !== undefined && handlers.savedRound !== undefined && disputeRoutes(payload);
