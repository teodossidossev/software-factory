// The workflow arbiter's rules (ADR 0006, "Decision modes, batches and the arbiter", and the user's
// standing delegation of 2026-12-13): who may resolve a decision request without the user, what the
// arbiter may answer, the evidence it needs, what it is shown and what its reply must hold. Pure: the
// runner's arbitration (src/execution/workflow-arbiter.ts) gathers the facts, launches the session
// (src/execution/workflow-agent-launch.ts) and writes the records (src/workflow-decision-records.ts's
// arbitrations and notices, kept in the checkpoint).
//
// Authority, from the frozen bindings.decisions: an unbound category is inactive (no request is
// staged); human holds for the user; propose records the arbiter's answer as a proposal the user
// confirms; arbiter resolves, in the software-factory workspace only (any other workspace gets a
// proposal). An answer resolves its alias first (the local action to the handler the binding and
// the offer both name), then needs rule version v1, the action among the arbitration's actions and
// the arbiter's allowlist (ARBITER_HANDLERS: never Stop, which stays the user's), and the offer's
// exact payload; anything else is refused (decision_authority_required at the caller).
//
// The delegated Accept (review_churn, iteration_limit, gate_rounds, gate_budget) and the Skip of the
// simplification's suggestions: the latest Claude review clean or nit-only, no failed proof of the
// job's tests or configured e2e (the latest record of each kind across iterations, by ended_at:
// failed, or accepted_failing over a failed or unknown run, vetoes; none is no veto; the test command
// covers the build and the typecheck), and one strict assessment per waived finding: each a review
// finding (concern review) that is a nit or narrowing (a blocker or major edge case its caused_by,
// malformed input, unusual timing or a rare state supports, the main path unaffected); a contested,
// escalated or user_fix waiver is never the arbiter's. settle_findings is must_fix alone, over
// verified blocker or major entries still unsettled; rerun_review answers a contest (review_disputed)
// a fresh review can resolve; retry, a check that could not run (its classic route runs it again,
// fresh). Doubt is a decline: the request holds for the user.
//
// The last review's triage (version 2 of these rules; a binding still names rule_version v1): the
// arbiter may only select comments (select_comments; dismiss_comments stays the user's), from the
// verified, redacted comments of the accepted review, its seat the opposite vendor of that review's
// frozen executor (missing provenance holds), and only comments stored as [change] requests, whose
// Fix fits a user's message; a review with none of them holds before any launch.
import { z } from 'zod';
import { acceptFindings } from './accepted-findings.js';
import { FactoryError } from './errors.js';
import type { GateRecord } from './jobs.js';
import { entryItem, type LedgerEntry, nextNumber, sameText, userFixItems } from './ledger.js';
import { fixContent, type ReviewItem } from './review.js';
import { withoutDropped } from './stops.js';
import { commentKind, type TriageComment, triageFixText } from './last-review-choices.js';
import type { TestsRecord } from './test-command.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { checkPayload, type DecisionPayload, decisionBinding, type SettleItem } from './workflow-decision-policy.js';
import {
  ARBITER_VENDORS, type ArbiterReply, type ArbiterUsage, type ArbiterVendor, arbiterReplyShape, type ArbitrationAttemptV1, type ArbitrationRecordV1, CONCERNS, type DecisionRequestEntry,
  MAX_ARBITER_REASON, MAX_ARBITRATION_ATTEMPTS, NOTICE_CHANNELS, pendingRequests, URGENT_CATEGORIES, type WaiverAssessment, type WorkflowArbitrationNoticeV1, type WorkflowDecisionRequestV1,
} from './workflow-decision-records.js';
import { place } from './workflow-graph.js';
import { isGroup } from './workflow-schema.js';
import type { EffectiveWorkflow } from './workflow.js';
import { canonicalSha256 } from './workflow-snapshot.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

// The version of these rules a reply and its record are bound to.
export const ARBITER_RULES_VERSION = 2;
// The caps the delegated Accept answers.
export const ELIGIBLE_CAPS = ['review_churn', 'iteration_limit', 'gate_rounds', 'gate_budget'] as const;
// The arbiter's input, serialized as UTF-8, at most; a larger one holds at no cost.
export const MAX_ARBITER_INPUT_BYTES = 32 * 1024;
// One deadline for the sandbox's acknowledgement and the validated reply.
export const ARBITER_DEADLINE_MS = 120_000;
// The probe of `codex exec --help` for the flags the isolated session needs.
export const CODEX_PROBE_MS = 5_000;
// The ledger statuses a waiver may not have.
const NOT_WAIVABLE: readonly string[] = ['contested', 'escalated', 'user_fix'];
const OPPOSITE_VENDOR: Readonly<Record<ArbiterVendor, ArbiterVendor>> = { claude: 'codex', codex: 'claude' };

// The handlers the arbiter may answer, by category; stop is never among them.
export const ARBITER_HANDLERS: Readonly<Record<string, readonly string[]>> = {
  cap_reached: ['accept'],
  simplify_offered: ['skip'],
  reviewer_dispute: ['settle_findings', 'rerun_review'],
  infrastructure_error: ['retry'],
  last_review_comments: ['select_comments'],
};

// What the arbiter may do with a request: resolve it (the delegation), record a proposal the user
// confirms, or hold for the user; inactive: no binding (no request staged at all).
export type ArbiterAuthority = 'resolve' | 'propose' | 'hold' | 'inactive';

// The authority over a request (the file's header), before any action is named.
export function arbiterAuthority(workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, workspace: string): ArbiterAuthority {
  const bound = decisionBinding(workflow, request.category);
  if (bound === undefined) {
    return 'inactive';
  }
  const { binding } = bound;
  // A request staged in mode human (a corrected dispute's follow-up, whatever its category's binding) is the user's alone.
  if (bound.name !== request.binding || binding.mode === 'human' || request.mode === 'human' || binding.rule_version !== 'v1' || binding.arbitration === undefined || request.workspace !== workspace) {
    return 'hold';
  }
  return binding.mode === 'arbiter' && workspace === FACTORY_WORKSPACE ? 'resolve' : 'propose';
}

// The reply as the provider's output is validated: the strict shape, a nonempty reason, and a
// resolve that names its action (a decline names none).
export const arbiterReplySchema = arbiterReplyShape.refine((reply) => reply.reason.trim() !== '' && (reply.decision === 'decline') === (reply.action === null), 'A resolve names its action, a decline none, and both give a reason.');

// The reply's JSON Schema as both providers take it (strict: every property required, no others).
export const ARBITER_REPLY_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object', additionalProperties: false, required: ['decision', 'action', 'payload', 'reason', 'assessments'],
  properties: {
    decision: { type: 'string', enum: ['resolve', 'decline'] },
    action: { type: ['string', 'null'] },
    payload: {
      anyOf: [{ type: 'null' }, {
        type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'choice'], properties: { id: { type: 'string' }, choice: { type: 'string', enum: ['accept_risk', 'must_fix'] } } },
      }, { type: 'array', minItems: 1, items: { type: 'string' } }],
    },
    reason: { type: 'string', maxLength: MAX_ARBITER_REASON },
    assessments: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'narrowing', 'reason', 'concern'],
        properties: { id: { type: 'string' }, narrowing: { type: 'boolean' }, reason: { type: 'string', maxLength: MAX_ARBITER_REASON }, concern: { type: 'string', enum: [...CONCERNS] } },
      },
    },
  },
};

// A gate item's stable ID among the waived findings: gate:<iteration>:<the first 16 hex of the
// canonical SHA-256 of the item>.
export const gateItemId = (iteration: number, item: unknown): string => `gate:${iteration}:${canonicalSha256(item).slice(0, 16)}`;

// The findings the classic Accept of a review stop leaves unapplied (its gate override's unapplied
// list, ReviewsPart.acceptGateInRunner), by the stop's code, each by its ledger ID or, for a gate
// item, its gateItemId, in the override's order: at iteration_limit the open entries; at
// review_churn what acceptFindings settles and adds (src/accepted-findings.ts: the open entries,
// the disputed contests, the fixes the user decided and the gate's items the ledger did not drop);
// at the gate's stops every item of the gate's verdict.
export function acceptWaivedIds(ledger: readonly LedgerEntry[], code: string, gate: GateRecord | undefined, iteration: number): string[] {
  if (code === 'iteration_limit') {
    return ledger.filter((entry) => entry.status === 'open').map((entry) => entry.id);
  }
  const verdict = gate !== undefined && 'verdict' in gate ? gate : undefined;
  if (code === 'review_churn') {
    const accepted = acceptFindings({ ledger, code, iteration, gateItems: verdict === undefined ? [] : withoutDropped(verdict).items, at: '1970-01-01T00:00:00.000Z' });
    return accepted.unapplied.map((item) => item.id ?? gateItemId(iteration, item));
  }
  return verdict === undefined ? [] : verdict.items.map((item) => gateItemId(iteration, item));
}

// A waived finding as the arbiter is shown it and its assessment is checked: its ID (a ledger ID, or
// a gate item's gateItemId), severity, place, text, cause, ledger status (gate: an item no entry
// holds; at review_churn one the classic Accept would add) and reviewer.
export interface WaivedFinding {
  id: string;
  severity: 'blocker' | 'major' | 'nit';
  path: string;
  problem: string;
  expected: string;
  caused_by: string;
  status: string;
  reviewer: string;
}

// A record of a configured check as the veto reads it.
export type ProofRecord = Pick<TestsRecord, 'ended_at' | 'outcome' | 'accepted_from'>;

// The facts of the job the runner gathered for a request, each verified where it reads a record.
export interface ArbiterFacts {
  // The request's entry as the checkpoint holds it now.
  entry: DecisionRequestEntry;
  // Each waived ID's finding; undefined for one that could not be found (incomplete: hold).
  waived: Array<WaivedFinding | undefined>;
  // The latest Claude review of the job: clean or nit-only (its result verified), else not.
  claude: 'clean' | 'findings' | 'unavailable';
  // The job's tests records across iterations, and its e2e records when e2e is configured.
  tests: readonly ProofRecord[];
  e2e: readonly ProofRecord[] | undefined;
  // The ledger as it is now.
  ledger: readonly LedgerEntry[];
  // The offered classic-route handlers whose command the workflow routes by no edge it declares at
  // this stop (an Accept, Skip or Retry the arbiter may not carry out without leaving the workflow).
  unrouted?: readonly string[];
  // The last review's triage: the verified, redacted comments of the accepted review (C1 onward) and its iteration.
  triage?: { iteration: number; comments: readonly TriageComment[] };
}

// Why the triage's request is not the arbiter's to answer before anything is launched, or undefined:
// no verified comments, or none stored as a [change] request (only those it may select).
export function triageProblem(facts: ArbiterFacts): string | undefined {
  if (facts.triage === undefined) {
    return 'The last review\'s comments could not be verified.';
  }
  return facts.triage.comments.some((each) => commentKind(each.text) === 'change') ? undefined : 'No comment of the last review is a change request: the choice is the user\'s.';
}

// The waived findings of a request: each found in the ledger by its ID, or among the iteration's gate
// items (and, at review_churn, the entries the classic Accept would add for them) by its gateItemId.
export function findWaived(request: WorkflowDecisionRequestV1, ledger: readonly LedgerEntry[], gate: GateRecord | undefined, iteration: number): Array<WaivedFinding | undefined> {
  const items = gate !== undefined && 'verdict' in gate ? withoutDropped(gate).items : [];
  const added = request.cause.kind === 'cap' && request.cause.code === 'review_churn'
    ? acceptFindings({ ledger, code: 'review_churn', iteration, gateItems: items, at: '1970-01-01T00:00:00.000Z' }).ledger.filter((entry) => !ledger.some((each) => each.id === entry.id))
    : [];
  return waivedIdsOf(request).map((id) => {
    const entry = ledger.find((each) => each.id === id) ?? added.find((each) => each.id === id);
    if (entry !== undefined) {
      return { id, severity: entry.severity, path: entry.path, problem: entry.problem, expected: entry.expected, caused_by: entry.caused_by, status: ledger.includes(entry) ? entry.status : 'gate', reviewer: entry.reviewer };
    }
    const item = (gate !== undefined && 'verdict' in gate ? gate.items : []).find((each) => gateItemId(iteration, each) === id);
    // A gate item takes the status of the entry its waiver would settle (affectedEntry): a contested,
    // escalated or user_fix one stays the user's.
    const affected = item === undefined ? undefined : affectedEntry(item, ledger);
    return item === undefined ? undefined
      : { id, severity: item.severity, path: item.path, problem: item.problem, expected: item.expected ?? '', caused_by: item.caused_by ?? '', status: affected?.status ?? 'gate', reviewer: 'codex' };
  });
}

// The ledger entry a gate item's waiver settles: the one its reopens names, else an accepted risk
// that says the same (sameText); undefined when none (the waiver adds an entry).
export function affectedEntry(item: ReviewItem, ledger: readonly LedgerEntry[]): LedgerEntry | undefined {
  const reopens = item.reopens?.trim() ?? '';
  return (reopens === '' ? undefined : ledger.find((each) => each.id === reopens)) ?? ledger.find((each) => each.status === 'accepted_risk' && sameText(each, item));
}

// Whether the latest record of a kind (across iterations, by ended_at) vetoes a delegated Accept or
// Skip: failed, or accepted_failing over a failed or unknown run. None is no veto.
export function proofVeto(records: readonly ProofRecord[]): boolean {
  const latest = records.filter((record) => Number.isFinite(Date.parse(record.ended_at))).sort((a, b) => Date.parse(a.ended_at) - Date.parse(b.ended_at)).at(-1);
  return latest !== undefined && (latest.outcome === 'failed' || (latest.outcome === 'accepted_failing' && latest.accepted_from !== 'unavailable'));
}

// Why the waivers may not be the arbiter's, or undefined: every waived finding found, none
// contested, escalated or user_fix, one assessment per waived ID exactly, each a review concern that
// is a nit or narrowing.
export function waiverProblem(waived: ReadonlyArray<WaivedFinding | undefined>, assessments: readonly WaiverAssessment[]): string | undefined {
  if (waived.some((finding) => finding === undefined)) {
    return 'A waived finding could not be found: the findings are incomplete.';
  }
  const findings = waived as WaivedFinding[];
  const ids = assessments.map((each) => each.id);
  if (new Set(ids).size !== ids.length || ids.length !== findings.length || !findings.every((finding) => ids.includes(finding.id))) {
    return 'The reply must assess each waived finding once, and nothing else.';
  }
  for (const finding of findings) {
    const assessment = assessments.find((each) => each.id === finding.id)!;
    if (NOT_WAIVABLE.includes(finding.status)) {
      return `${finding.id} is ${finding.status}: only the user waives it.`;
    }
    if (assessment.concern !== 'review' || (finding.severity !== 'nit' && !assessment.narrowing)) {
      return `${finding.id} is not a review nit or a narrowing finding.`;
    }
  }
  return undefined;
}

// Why the facts bar a delegated Accept or Skip before anything is launched, or undefined: the
// latest Claude review not clean or nit-only, a failed proof, a waived finding missing or never the
// arbiter's (the assessments come later, with the reply).
export function delegationProblem(facts: ArbiterFacts): string | undefined {
  if (facts.claude !== 'clean') {
    return 'The latest Claude review is not clean or nit-only.';
  }
  if (proofVeto(facts.tests) || (facts.e2e !== undefined && proofVeto(facts.e2e))) {
    return 'The latest tests or e2e run failed: only the user accepts a failing build or test.';
  }
  if (facts.waived.some((finding) => finding === undefined)) {
    return 'A waived finding could not be found: the findings are incomplete.';
  }
  const barred = (facts.waived as WaivedFinding[]).find((finding) => NOT_WAIVABLE.includes(finding.status));
  return barred === undefined ? undefined : `${barred.id} is ${barred.status}: only the user waives it.`;
}

type Checked = { ok: true; handler: string; payload: DecisionPayload } | { ok: false; reason: string };

// A reply checked against the request and the facts (the file's header): the handler and the
// payload as kept, or why it is refused.
export function checkCandidate(workflow: EffectiveWorkflow, facts: ArbiterFacts, reply: ArbiterReply): Checked {
  const { request } = facts.entry;
  const no = (why: string): Checked => ({ ok: false, reason: why });
  if (reply.decision !== 'resolve' || reply.action === null) {
    return no('The arbiter declined.');
  }
  const bound = decisionBinding(workflow, request.category);
  const offer = request.offers.find((each) => each.action === reply.action);
  const handler = offer?.handler;
  if (bound === undefined || bound.name !== request.binding || handler === undefined || bound.binding.actions[reply.action] !== handler) {
    return no('The action is not one the request offers.');
  }
  if (bound.binding.rule_version !== 'v1' || !(bound.binding.arbitration?.actions ?? []).includes(reply.action) || !(ARBITER_HANDLERS[request.category] ?? []).includes(handler)) {
    return no('The action is not on the arbiter\'s allowlist.');
  }
  const checked = checkPayload(offer!.payload, reply.payload);
  if (!checked.ok) {
    return no(checked.reason);
  }
  if ((facts.unrouted ?? []).includes(handler)) {
    return no('The workflow declares no edge for the arbiter\'s answer at this stop: it is left to the user.');
  }
  const ok: Checked = { ok: true, handler, payload: checked.payload };
  const cause = request.cause;
  if (handler === 'accept' || handler === 'skip') {
    const eligible = handler === 'skip' ? cause.kind === 'simplify' : cause.kind === 'cap' && (ELIGIBLE_CAPS as readonly string[]).includes(cause.code);
    const problem = !eligible ? 'Only the four review caps and the simplification\'s offer take the delegated Accept.' : delegationProblem(facts) ?? waiverProblem(facts.waived, reply.assessments);
    return problem === undefined ? ok : no(problem);
  }
  if (reply.assessments.length > 0) {
    return no('Only an Accept or a Skip assesses waived findings.');
  }
  if (handler === 'select_comments') {
    // Only verified comments stored as [change] requests, whose Fix fits a user's message (an oversized one is discarded: the request holds).
    const chosen = (facts.triage?.comments ?? []).filter((each) => (checked.payload as string[]).includes(each.id));
    const problem = triageProblem(facts) ?? (chosen.length !== (checked.payload as string[]).length || chosen.some((each) => commentKind(each.text) !== 'change') ? 'The arbiter selects only the review\'s change requests.' : undefined)
      ?? (triageFixText(facts.triage!.iteration, chosen).ok ? undefined : 'The chosen comments make a Fix over a message\'s limit.');
    return problem === undefined ? ok : no(problem);
  }
  if (handler === 'settle_findings') {
    return settlementVerified(checked.payload, facts.ledger) ? ok : no('The arbiter settles a dispute only as must_fix of a verified blocker or major finding.');
  }
  if (handler === 'rerun_review') {
    return cause.kind === 'dispute' && cause.code === 'review_disputed' ? ok : no('Only a contest a fresh review can resolve is reviewed again.');
  }
  if (handler === 'retry') {
    // A workflow agent's sandbox refusal is the user's to retry, though its Retry runs the held step
    // again on the workflow (WorkflowSide.heldStep): the arbiter answers none. A guarded command's or
    // builtin's prelaunch refusal, proved (gatherFacts), is retried fresh by the guarded Retry.
    const guarded = cause.kind === 'infrastructure' && 'phase' in cause && cause.phase === 'prelaunch';
    return cause.kind === 'infrastructure' && (cause.code === 'tests_unavailable' || cause.code === 'e2e_unavailable' || guarded) ? ok : no('Only a check that could not run is retried.');
  }
  return ok;
}

// The arbiter's settlement rule (checkCandidate's, and the shown batch's stale check in
// src/workflow-confirmation.ts): every item must_fix of a ledger entry that is a blocker or major
// finding still open, contested or escalated.
export const settlementVerified = (payload: unknown, ledger: readonly LedgerEntry[]): boolean => Array.isArray(payload)
  && (payload as SettleItem[]).every((item) => item.choice === 'must_fix' && ledger.some((entry) => entry.id === item.id && entry.severity !== 'nit' && ['open', 'contested', 'escalated'].includes(entry.status)));

// The IDs a request's answer waives: a cap's or a simplification's waived_ids.
export const waivedIdsOf = (request: WorkflowDecisionRequestV1): string[] => (request.cause.kind === 'cap' || request.cause.kind === 'simplify' ? [...request.cause.waived_ids] : []);

// The vendor of an agent action of the workflow (its executor's handler), undefined for any other.
function vendorOf(workflow: EffectiveWorkflow, name: string): string | undefined {
  const actions = workflow.bindings.actions ?? {};
  const executors = workflow.bindings.executors ?? {};
  const action = Object.hasOwn(actions, name) ? actions[name]! : undefined;
  const executor = action === undefined || !Object.hasOwn(executors, action.executor) ? undefined : executors[action.executor]!;
  return executor?.kind === 'agent' ? executor.handler : undefined;
}

// The arbiter's vendor and the action binding it runs as: the opposite of the Implementer's frozen
// executor (implement and fix of one agent vendor, the one the Implementer's verified result was
// bound to; ambiguous, mixed or unknown: none), through the arbitration's disputed_vendors; with that
// action's settings (its model and effort, by setting name). reviewStep: the last review's triage,
// whose disputed vendor is that step's frozen executor instead (the accepted review's provenance).
export function arbiterSeat(workflow: EffectiveWorkflow, category: WorkflowDecisionRequestV1['category'], implementerVendor: string | undefined, reviewStep?: string): { vendor: ArbiterVendor; action: string; settings: Readonly<Record<string, string>> } | undefined {
  const bound = decisionBinding(workflow, category);
  const actions = workflow.bindings.actions ?? {};
  const frozen = new Set(reviewStep !== undefined ? [stepVendor(workflow, reviewStep)] : ['implement', 'fix'].filter((name) => Object.hasOwn(actions, name)).map((name) => vendorOf(workflow, name)));
  const disputed = frozen.size === 1 ? [...frozen][0] : undefined;
  if (bound?.binding.arbitration === undefined || disputed === undefined || disputed !== implementerVendor || !(ARBITER_VENDORS as readonly string[]).includes(disputed)) {
    return undefined;
  }
  const action = bound.binding.arbitration.disputed_vendors[disputed as ArbiterVendor];
  const vendor = vendorOf(workflow, action);
  return vendor === OPPOSITE_VENDOR[disputed as ArbiterVendor] ? { vendor: vendor as ArbiterVendor, action, settings: { ...(actions[action]!.settings ?? {}) } } : undefined;
}

// The rules the arbiter is given, in its prompt before the input.
export const ARBITER_RULES = [
  'You are the workflow arbiter of a software factory: a fresh, independent reviewer from the other vendor.',
  'You decide one decision request by the written rules below, or decline. Never invent an action or a payload.',
  'Rules:',
  '- Answer with exactly one action the request offers and its exact payload (null, the settlement it asks for, or for select_comments a nonempty array of comment ids), or decline with action null and payload null.',
  '- Accept (a review cap) and Skip (the simplification\'s suggestions) waive findings: assess every waived finding once, by its id, with narrowing (true only for a blocker or major edge case that its caused_by, malformed input, unusual timing or a rare state supports, the main path unaffected), a reason and its concern (review, floor, tests, build, security, data_loss, push or unknown).',
  '- Waive only review nits and narrowing findings. A failing build or test, a security, data-loss, push or quality-floor concern, and any doubt: decline.',
  '- settle_findings: must_fix only, for each finding that is a verified blocker or major. rerun_review: only when a fresh review can resolve the contest.',
  '- retry: only for a check that could not run.',
  '- Last review comments: select only verified, clear, in-scope change requests (comments whose text starts with [change]), with at most one triage Fix per job followed by a fresh last review. Never dismiss comments and never select questions or follow-ups: those are the user\'s. If no comment qualifies, decline.',
  '- Each reason is plain text of at most 1,000 characters. Nothing you write runs as a command.',
].join('\n');

// The input the arbiter is shown (the request, its offers, the waived and disputed findings and the
// facts), as JSON, and its UTF-8 size, which decides whether it is launched (MAX_ARBITER_INPUT_BYTES).
export function arbiterInput(facts: ArbiterFacts, ticket: string): { text: string; bytes: number } {
  const { request } = facts.entry;
  const disputed = request.cause.kind === 'dispute' ? request.cause.ledger_ids : [];
  const input = {
    rules_version: ARBITER_RULES_VERSION, ticket, category: request.category, stop: request.stop_code, cause: request.cause,
    offers: request.offers.map((offer) => ({ action: offer.action, handler: offer.handler, payload: offer.payload })),
    waived: facts.waived, claude_review: facts.claude,
    tests: proofVeto(facts.tests) ? 'failed' : 'not failed', e2e: facts.e2e === undefined ? 'not configured' : proofVeto(facts.e2e) ? 'failed' : 'not failed',
    disputed: facts.ledger.filter((entry) => disputed.includes(entry.id))
      .map((entry) => ({ id: entry.id, severity: entry.severity, path: entry.path, problem: entry.problem, response: entry.response, evidence: entry.evidence, status: entry.status, caused_by: entry.caused_by })),
    // The last review's verified, redacted comments (a triage request's only).
    ...(facts.triage !== undefined ? { comments: facts.triage.comments.map(({ id, text, path, line }) => ({ id, text, path, line })) } : {}),
  };
  const text = JSON.stringify(input);
  return { text, bytes: Buffer.byteLength(text, 'utf8') };
}

// The prompt of one arbitration: the rules, then the input.
export const arbiterPrompt = (inputText: string): string => `${ARBITER_RULES}\n\nThe decision request (JSON):\n${inputText}\n`;

// One line of sf decision list for the arbiter's proposal of a request's current head.
export const proposalLine = (requestIdValue: string, head: string | null, action: string, payload: DecisionPayload, why: string): string =>
  `proposal ${requestIdValue} ${head ?? 'none'} ${action} ${JSON.stringify(payload)} ${JSON.stringify(why)}`;

// The requests the arbiter takes in turn: the run's pending urgent requests (URGENT_CATEGORIES), then
// the others, each in request-ID order; one it may resolve only first in that order (nothing is carried
// out past another unanswered request), one it may propose for anywhere (the siblings' proposals frozen
// together: src/execution/workflow-confirmation.ts), each only while it has no answer (an answer held
// for its siblings, src/execution/workflow-decision-continue.ts, is never superseded or arbitrated by
// the arbiter); any other authority none.
export function arbitrationQueue(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>, workflow: EffectiveWorkflow, workspace: string): DecisionRequestEntry[] {
  const pending = pendingRequests(checkpoint.decision_requests).sort((a, b) => (a.request.id < b.request.id ? -1 : a.request.id > b.request.id ? 1 : 0));
  const urgent = (entry: DecisionRequestEntry): boolean => URGENT_CATEGORIES.includes(entry.request.category);
  return [...pending.filter(urgent), ...pending.filter((entry) => !urgent(entry))].filter((entry, index) => {
    const authority = arbiterAuthority(workflow, entry.request, workspace);
    return entry.head === null && (authority === 'propose' || (authority === 'resolve' && index === 0));
  });
}

// The pending requests (pendingRequests: held heads included, consumed requests and retired
// follow-ups not) whose last attempt is running with no session of this process on it (inFlight:
// the runner's requests in flight; none at sf serve's start): left by a runner that ended.
export function abandonedAttempts(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests' | 'arbitrations'>, inFlight: ReadonlySet<string> = new Set()): string[] {
  return pendingRequests(checkpoint.decision_requests).map((entry) => entry.request.id)
    .filter((id) => checkpoint.arbitrations?.[id]?.attempts.at(-1)?.outcome === 'running' && !inFlight.has(id));
}

// The arbiter's current proposal of a request: the last attempt's, proposed for the request while it
// has no answer (a held head is the user's: no proposal) and is not consumed; undefined otherwise.
export function currentProposal(entry: DecisionRequestEntry, record: ArbitrationRecordV1 | undefined): { action: string; payload: DecisionPayload; reason: string } | undefined {
  const last = record?.attempts.at(-1);
  const candidate = last?.outcome === 'proposed' && entry.head === null && last.receipt.head === entry.head && entry.consumed === null ? last.candidate : null;
  return candidate === null || candidate === undefined || candidate.action === null ? undefined : { action: candidate.action, payload: candidate.payload, reason: candidate.reason };
}

// Whether another attempt may be launched for a request: fewer than MAX_ARBITRATION_ATTEMPTS, every
// earlier one an interruption whose usage is known (a null usage bars another even with the cost
// caps off; any other outcome is final).
export function mayLaunch(record: ArbitrationRecordV1 | undefined): boolean {
  const attempts = record?.attempts ?? [];
  return attempts.length < MAX_ARBITRATION_ATTEMPTS && attempts.every((attempt) => attempt.outcome === 'interrupted' && attempt.usage !== null);
}

// The candidate an attempt saved and nobody published yet (recovered without a relaunch).
export function savedCandidate(record: ArbitrationRecordV1 | undefined): ArbitrationAttemptV1 | undefined {
  const last = record?.attempts.at(-1);
  return last?.outcome === 'candidate' && last.candidate !== null ? last : undefined;
}

// The arbiter's own answer consumed and not carried out (a runner that ended before its continuation
// finished), with the attempt that resolved it, if any: what a runner repeats.
export function arbiterReplay(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests' | 'arbitrations'>): { entry: DecisionRequestEntry; attempt: ArbitrationAttemptV1 | undefined } | undefined {
  const entry = Object.values(checkpoint.decision_requests ?? {}).find((each) => each.consumed !== null && !each.continued && each.resolutions.some((resolution) => resolution.id === each.consumed && resolution.actor === 'arbiter'));
  return entry === undefined ? undefined : { entry, attempt: checkpoint.arbitrations?.[entry.request.id]?.attempts.find((each) => each.resolution === entry.consumed && each.outcome === 'resolved') };
}

// The ledger with exactly the waived findings recorded as risks the arbiter accepted: each found by
// its ledger ID, or for a gate item (its gateItemId) the entry its waiver settles (affectedEntry),
// else a new accepted entry; settled by the arbiter with the note the classic Accept gives, the
// assessment's reason and the resolution. A contested, escalated or user_fix entry stays as it is
// (never the arbiter's to waive). written: only the risks the classic Accept has already written
// (accepted_risk under that note) are attributed, and nothing is added: the Accept's continuation has
// not finished yet. Run again with the same arguments, it changes nothing; ids maps each waived ID to
// its entry.
export function arbiterRisks(input: {
  ledger: readonly LedgerEntry[]; waivedIds: readonly string[]; gateItems: readonly ReviewItem[]; iteration: number; reasons: ReadonlyMap<string, string>; resolution: string; note: string; at: string;
  written?: boolean;
}): { ledger: LedgerEntry[]; ids: Map<string, string> } {
  const ledger = input.ledger.map((entry) => ({ ...entry }));
  const ids = new Map<string, string>();
  const takes = (entry: LedgerEntry): boolean => !NOT_WAIVABLE.includes(entry.status) && (input.written !== true || (entry.status === 'accepted_risk' && entry.settled?.note === input.note));
  for (const waived of input.waivedIds) {
    let entry = ledger.find((each) => each.id === waived);
    if (entry === undefined) {
      const item = input.gateItems.find((each) => gateItemId(input.iteration, each) === waived);
      if (item === undefined) {
        continue;
      }
      entry = affectedEntry(item, ledger);
      if (entry === undefined && input.written === true) {
        continue;
      }
      if (entry === undefined) {
        entry = {
          id: `R${nextNumber(ledger)}`, iteration: input.iteration, reviewer: 'codex', severity: item.severity, path: item.path, problem: item.problem, expected: item.expected ?? '',
          status: 'accepted_risk', response: '', evidence: '', reopened: 0, asked: input.iteration, caused_by: '', dispute: null, settled: { decision: 'accept', note: input.note, at: input.at },
        };
        ledger.push(entry);
      }
    }
    ids.set(waived, entry.id);
    if (takes(entry) && !(entry.settled?.by === 'arbiter' && entry.settled.resolution === input.resolution)) {
      entry.status = 'accepted_risk';
      entry.dispute = null;
      entry.settled = { decision: 'accept', note: input.note, at: input.at, by: 'arbiter', reason: input.reasons.get(waived) ?? '', resolution: input.resolution };
    }
  }
  return { ledger, ids };
}

// The notice of an arbiter's resolution as committed with it, made in the job's iteration: its event
// and channels pending.
export function arbitrationNotice(request: WorkflowDecisionRequestV1, resolution: { id: string; action: string; at: string }, why: string, iteration: number): WorkflowArbitrationNoticeV1 {
  return {
    schema_version: 1, resolution_id: resolution.id, request_id: request.id, workspace: request.workspace, ticket: request.ticket, category: request.category, action: resolution.action,
    waived_ids: waivedIdsOf(request), reason: why.slice(0, MAX_ARBITER_REASON), at: resolution.at, iteration, event: 'pending', channels: { desktop: 'pending', ntfy: 'pending' },
  };
}

// Whether sf settle reopens a risk the arbiter accepted (the entry accepted_risk, settled by the
// arbiter): taken at needs_human and at ready_for_human_review. Any other settlement needs
// needs_human (invalid_state otherwise).
export function reopensArbiterRisk(ledger: readonly LedgerEntry[], id: string, state: string): boolean {
  const reopened = ledger.some((entry) => entry.id === id && entry.status === 'accepted_risk' && entry.settled?.by === 'arbiter');
  if (!reopened && state !== 'needs_human') {
    throw new FactoryError('invalid_state', `${id} is no risk the arbiter accepted: sf settle needs needs_human; the job is ${state}.`);
  }
  return reopened;
}

// What the user's sf settle fix of a risk the arbiter accepted says: the summary of its Fix
// (reopenedFix), and the message it is sent as on the workflow engine (ReviewsPart.settle).
export const reopenedMessage = (id: string): string => `The user reopened ${id}, a risk the arbiter accepted, to fix.`;

// The Fix of a risk the arbiter accepted, reopened by the user's sf settle fix (the ledger written
// with it as user_fix): the other entries a Fix carries (userFixItems) and the reopened one always,
// though a Fix of this iteration listed it already; the ledger with each of them asked now.
export function reopenedFix(ledger: LedgerEntry[], iteration: number, id: string): { content: string; ledger: LedgerEntry[] } {
  const pending = userFixItems(ledger, iteration);
  const reopened = ledger.find((entry) => entry.id === id)!;
  const items = pending.items.some((item) => item.id === id) ? pending.items : [...pending.items, { id, item: entryItem(reopened), userNote: reopened.settled?.note ?? '' }];
  const asked = pending.ledger.map((entry) => (entry.id === id ? { ...entry, asked: iteration } : entry));
  return { content: fixContent(reopenedMessage(id), items, 'the user'), ledger: asked };
}

// The vendor of a step of the frozen workflow (its executor's handler when an agent's).
export function stepVendor(workflow: EffectiveWorkflow, stepId: string): string | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const executors = workflow.bindings.executors ?? {};
  const executor = node === undefined || isGroup(node) || !Object.hasOwn(executors, node.executor) ? undefined : executors[node.executor]!;
  return executor?.kind === 'agent' ? executor.handler : undefined;
}

// A reply's reasons redacted and cut.
export const redactedReply = (reply: ArbiterReply, scrub: (text: string) => string): ArbiterReply => ({
  ...reply, reason: scrub(reply.reason).slice(0, MAX_ARBITER_REASON), assessments: reply.assessments.map((each) => ({ ...each, reason: scrub(each.reason).slice(0, MAX_ARBITER_REASON) })),
});

// The usage of an attempt charged to the checkpoint's totals: added, or the total incomplete when unknown.
export function charge(next: WorkflowCheckpointV1, vendor: ArbiterVendor, usage: ArbiterUsage): void {
  const total = next.usage[vendor === 'claude' ? 'claude_usd' : 'codex_tokens'];
  if (usage === null) {
    total.complete = false;
  } else {
    total.total += 'claude_usd' in usage ? usage.claude_usd : usage.codex_tokens;
  }
}

// Whether a checkpoint's notices have work left: one outstanding whose resolution is consumed (its
// Accept may have written risks), and for its event and channels its continuation carried out.
export const noticeDue = (checkpoint: WorkflowCheckpointV1 | undefined): boolean => Object.values(checkpoint?.arbitration_notices ?? {}).some((notice) => {
  const entry = checkpoint?.decision_requests?.[notice.request_id];
  return noticeOutstanding(notice) && entry?.consumed === notice.resolution_id && (entry.continued || (notice.event === 'pending' && notice.waived_ids.length > 0));
});

// The items of an iteration's gate record (none without a verdict).
export const gateItemsOf = (gate: GateRecord | undefined): ReviewItem[] => (gate !== undefined && 'verdict' in gate ? [...gate.items] : []);

// Whether a notice still has something to do: its event, or a channel pending or failed.
export const noticeOutstanding = (notice: WorkflowArbitrationNoticeV1): boolean => notice.event === 'pending' || NOTICE_CHANNELS.some((channel) => notice.channels[channel] === 'pending' || notice.channels[channel] === 'failed');

// The reply as a strict object (z's parse), or why it is not one.
export function parseReply(value: unknown): { ok: true; reply: ArbiterReply } | { ok: false; message: string } {
  const parsed = arbiterReplySchema.safeParse(value);
  return parsed.success ? { ok: true, reply: parsed.data as ArbiterReply } : { ok: false, message: `The arbiter returned an invalid reply: ${z.prettifyError(parsed.error).replace(/\s+/g, ' ').slice(0, 300)}` };
}
