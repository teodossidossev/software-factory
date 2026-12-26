// Arbiter policy (ADR 0006, "Decision modes, batches and the arbiter").
// Only software-factory delegates resolution. Other workspaces can get proposals.
// The offer, frozen binding and allowlist must agree before the arbiter can answer.
// Doubt leaves the request with the user. The arbiter runs in an isolated session.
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

// Bindings use rule_version v1. Replies and records use the rules version below.
export const ARBITER_RULES_VERSION = 2;
export const ELIGIBLE_CAPS = ['review_churn', 'iteration_limit', 'gate_rounds', 'gate_budget'] as const;
// UTF-8 bytes. Oversize input is refused without launching the arbiter.
export const MAX_ARBITER_INPUT_BYTES = 32 * 1024;
// Milliseconds shared by sandbox acknowledgement and reply validation.
export const ARBITER_DEADLINE_MS = 120_000;
// Milliseconds for the isolated session's Codex flag probe.
export const CODEX_PROBE_MS = 5_000;
const NOT_WAIVABLE: readonly string[] = ['contested', 'escalated', 'user_fix'];
const OPPOSITE_VENDOR: Readonly<Record<ArbiterVendor, ArbiterVendor>> = { claude: 'codex', codex: 'claude' };

// Stop and dismissal of last-review comments are reserved for the user.
export const ARBITER_HANDLERS: Readonly<Record<string, readonly string[]>> = {
  cap_reached: ['accept'],
  simplify_offered: ['skip'],
  reviewer_dispute: ['settle_findings', 'rerun_review'],
  infrastructure_error: ['retry'],
  last_review_comments: ['select_comments'],
};

// Inactive means the category has no binding and stages no request.
export type ArbiterAuthority = 'resolve' | 'propose' | 'hold' | 'inactive';

export function arbiterAuthority(workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, workspace: string): ArbiterAuthority {
  const bound = decisionBinding(workflow, request.category);
  if (bound === undefined) {
    return 'inactive';
  }
  const { binding } = bound;
  // A corrected dispute's follow-up can require the user even in an arbiter category.
  if (bound.name !== request.binding || binding.mode === 'human' || request.mode === 'human' || binding.rule_version !== 'v1' || binding.arbitration === undefined || request.workspace !== workspace) {
    return 'hold';
  }
  return binding.mode === 'arbiter' && workspace === FACTORY_WORKSPACE ? 'resolve' : 'propose';
}

export const arbiterReplySchema = arbiterReplyShape.refine((reply) => reply.reason.trim() !== '' && (reply.decision === 'decline') === (reply.action === null), 'A resolve names its action, a decline none, and both give a reason.');

// Both providers require every property in the reply schema.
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

export const gateItemId = (iteration: number, item: unknown): string => `gate:${iteration}:${canonicalSha256(item).slice(0, 16)}`;

// Use the findings Accept would leave unapplied. Keep their order so the request names
// the same entries as the resulting override.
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

// Status gate means the finding has no existing entry for Accept to settle.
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

export type ProofRecord = Pick<TestsRecord, 'ended_at' | 'outcome' | 'accepted_from'>;

// Use verified records to supply facts for arbitration.
export interface ArbiterFacts {
  entry: DecisionRequestEntry;
  // An unresolved waived ID holds the request.
  waived: Array<WaivedFinding | undefined>;
  // Clean includes a verified nit-only review.
  claude: 'clean' | 'findings' | 'unavailable';
  tests: readonly ProofRecord[];
  e2e: readonly ProofRecord[] | undefined;
  ledger: readonly LedgerEntry[];
  // Without a declared workflow edge for these handlers, the answer is the user's.
  unrouted?: readonly string[];
  // Verified, redacted comments from the accepted last review.
  triage?: { iteration: number; comments: readonly TriageComment[] };
}

// An unverified review or one without change requests holds before the arbiter launches.
export function triageProblem(facts: ArbiterFacts): string | undefined {
  if (facts.triage === undefined) {
    return 'The last review\'s comments could not be verified.';
  }
  return facts.triage.comments.some((each) => commentKind(each.text) === 'change') ? undefined : 'No comment of the last review is a change request: the choice is the user\'s.';
}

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
    // Check the affected entry's status so a gate item cannot bypass a user-only waiver.
    const affected = item === undefined ? undefined : affectedEntry(item, ledger);
    return item === undefined ? undefined
      : { id, severity: item.severity, path: item.path, problem: item.problem, expected: item.expected ?? '', caused_by: item.caused_by ?? '', status: affected?.status ?? 'gate', reviewer: 'codex' };
  });
}

// Undefined means the waiver would add a ledger entry.
export function affectedEntry(item: ReviewItem, ledger: readonly LedgerEntry[]): LedgerEntry | undefined {
  const reopens = item.reopens?.trim() ?? '';
  return (reopens === '' ? undefined : ledger.find((each) => each.id === reopens)) ?? ledger.find((each) => each.status === 'accepted_risk' && sameText(each, item));
}

// Only the latest dated record across iterations can veto Accept or Skip.
// A waiver over a failed or unknown run vetoes. A waiver over an unavailable run is allowed.
export function proofVeto(records: readonly ProofRecord[]): boolean {
  const latest = records.filter((record) => Number.isFinite(Date.parse(record.ended_at))).sort((a, b) => Date.parse(a.ended_at) - Date.parse(b.ended_at)).at(-1);
  return latest !== undefined && (latest.outcome === 'failed' || (latest.outcome === 'accepted_failing' && latest.accepted_from !== 'unavailable'));
}

// A narrowing finding concerns an edge case and leaves the main path unaffected.
// The assessment supplies that judgment. This check enforces the review concern and coverage.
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

// Check the evidence before launch. The assessments are checked after the reply.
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

// The caller must check arbiterAuthority separately.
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
    // Refuse the entire selection if its Fix exceeds the user message limit.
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
    // The user retries an agent's sandbox refusal. A guarded prelaunch refusal needs proof
    // before the arbiter may retry it fresh.
    const guarded = cause.kind === 'infrastructure' && 'phase' in cause && cause.phase === 'prelaunch';
    return cause.kind === 'infrastructure' && (cause.code === 'tests_unavailable' || cause.code === 'e2e_unavailable' || guarded) ? ok : no('Only a check that could not run is retried.');
  }
  return ok;
}

// Confirmation rechecks this rule so a batch cannot settle a finding that ceased to qualify.
export const settlementVerified = (payload: unknown, ledger: readonly LedgerEntry[]): boolean => Array.isArray(payload)
  && (payload as SettleItem[]).every((item) => item.choice === 'must_fix' && ledger.some((entry) => entry.id === item.id && entry.severity !== 'nit' && ['open', 'contested', 'escalated'].includes(entry.status)));

export const waivedIdsOf = (request: WorkflowDecisionRequestV1): string[] => (request.cause.kind === 'cap' || request.cause.kind === 'simplify' ? [...request.cause.waived_ids] : []);

function vendorOf(workflow: EffectiveWorkflow, name: string): string | undefined {
  const actions = workflow.bindings.actions ?? {};
  const executors = workflow.bindings.executors ?? {};
  const action = Object.hasOwn(actions, name) ? actions[name]! : undefined;
  const executor = action === undefined || !Object.hasOwn(executors, action.executor) ? undefined : executors[action.executor]!;
  return executor?.kind === 'agent' ? executor.handler : undefined;
}

// Use the other vendor from the frozen bindings only if verified provenance agrees.
// For triage, pass the accepted review's step and vendor instead of the Implementer's.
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

// The byte count includes UTF-8 encoding and governs admission.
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
    ...(facts.triage !== undefined ? { comments: facts.triage.comments.map(({ id, text, path, line }) => ({ id, text, path, line })) } : {}),
  };
  const text = JSON.stringify(input);
  return { text, bytes: Buffer.byteLength(text, 'utf8') };
}

export const arbiterPrompt = (inputText: string): string => `${ARBITER_RULES}\n\nThe decision request (JSON):\n${inputText}\n`;

export const proposalLine = (requestIdValue: string, head: string | null, action: string, payload: DecisionPayload, why: string): string =>
  `proposal ${requestIdValue} ${head ?? 'none'} ${action} ${JSON.stringify(payload)} ${JSON.stringify(why)}`;

// Pick the first pending request before checking authority so resolution cannot overtake it.
// Later requests can get proposals. Skip any request with an answer waiting on its siblings.
export function arbitrationQueue(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>, workflow: EffectiveWorkflow, workspace: string): DecisionRequestEntry[] {
  const pending = pendingRequests(checkpoint.decision_requests).sort((a, b) => (a.request.id < b.request.id ? -1 : a.request.id > b.request.id ? 1 : 0));
  const urgent = (entry: DecisionRequestEntry): boolean => URGENT_CATEGORIES.includes(entry.request.category);
  return [...pending.filter(urgent), ...pending.filter((entry) => !urgent(entry))].filter((entry, index) => {
    const authority = arbiterAuthority(workflow, entry.request, workspace);
    return entry.head === null && (authority === 'propose' || (authority === 'resolve' && index === 0));
  });
}

// Ignore requests in flight so recovery only takes over running records left by another runner.
export function abandonedAttempts(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests' | 'arbitrations'>, inFlight: ReadonlySet<string> = new Set()): string[] {
  return pendingRequests(checkpoint.decision_requests).map((entry) => entry.request.id)
    .filter((id) => checkpoint.arbitrations?.[id]?.attempts.at(-1)?.outcome === 'running' && !inFlight.has(id));
}

// A head waiting on siblings takes precedence over any proposal.
export function currentProposal(entry: DecisionRequestEntry, record: ArbitrationRecordV1 | undefined): { action: string; payload: DecisionPayload; reason: string } | undefined {
  const last = record?.attempts.at(-1);
  const candidate = last?.outcome === 'proposed' && entry.head === null && last.receipt.head === entry.head && entry.consumed === null ? last.candidate : null;
  return candidate === null || candidate === undefined || candidate.action === null ? undefined : { action: candidate.action, payload: candidate.payload, reason: candidate.reason };
}

// Unknown usage prevents a relaunch even with cost caps off.
export function mayLaunch(record: ArbitrationRecordV1 | undefined): boolean {
  const attempts = record?.attempts ?? [];
  return attempts.length < MAX_ARBITRATION_ATTEMPTS && attempts.every((attempt) => attempt.outcome === 'interrupted' && attempt.usage !== null);
}

// Recover a saved candidate without launching the arbiter again.
export function savedCandidate(record: ArbitrationRecordV1 | undefined): ArbitrationAttemptV1 | undefined {
  const last = record?.attempts.at(-1);
  return last?.outcome === 'candidate' && last.candidate !== null ? last : undefined;
}

// Replay a consumed arbiter resolution if its continuation did not finish.
export function arbiterReplay(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests' | 'arbitrations'>): { entry: DecisionRequestEntry; attempt: ArbitrationAttemptV1 | undefined } | undefined {
  const entry = Object.values(checkpoint.decision_requests ?? {}).find((each) => each.consumed !== null && !each.continued && each.resolutions.some((resolution) => resolution.id === each.consumed && resolution.actor === 'arbiter'));
  return entry === undefined ? undefined : { entry, attempt: checkpoint.arbitrations?.[entry.request.id]?.attempts.find((each) => each.resolution === entry.consumed && each.outcome === 'resolved') };
}

// Before Accept finishes, set written to attribute only saved risks with this Accept's note.
// After it finishes, missing entries may be added. Replaying a resolution is idempotent.
// ids maps waived IDs to ledger IDs.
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

// Save the notice with the resolution so recovery can finish publishing it after a crash.
export function arbitrationNotice(request: WorkflowDecisionRequestV1, resolution: { id: string; action: string; at: string }, why: string, iteration: number): WorkflowArbitrationNoticeV1 {
  return {
    schema_version: 1, resolution_id: resolution.id, request_id: request.id, workspace: request.workspace, ticket: request.ticket, category: request.category, action: resolution.action,
    waived_ids: waivedIdsOf(request), reason: why.slice(0, MAX_ARBITER_REASON), at: resolution.at, iteration, event: 'pending', channels: { desktop: 'pending', ntfy: 'pending' },
  };
}

// Callers allow reopening an arbiter risk in needs_human or ready_for_human_review.
// Other settlements require needs_human.
export function reopensArbiterRisk(ledger: readonly LedgerEntry[], id: string, state: string): boolean {
  const reopened = ledger.some((entry) => entry.id === id && entry.status === 'accepted_risk' && entry.settled?.by === 'arbiter');
  if (!reopened && state !== 'needs_human') {
    throw new FactoryError('invalid_state', `${id} is no risk the arbiter accepted: sf settle needs needs_human; the job is ${state}.`);
  }
  return reopened;
}

export const reopenedMessage = (id: string): string => `The user reopened ${id}, a risk the arbiter accepted, to fix.`;

// Include the reopened entry even if a Fix already asked for it in this iteration.
export function reopenedFix(ledger: LedgerEntry[], iteration: number, id: string): { content: string; ledger: LedgerEntry[] } {
  const pending = userFixItems(ledger, iteration);
  const reopened = ledger.find((entry) => entry.id === id)!;
  const items = pending.items.some((item) => item.id === id) ? pending.items : [...pending.items, { id, item: entryItem(reopened), userNote: reopened.settled?.note ?? '' }];
  const asked = pending.ledger.map((entry) => (entry.id === id ? { ...entry, asked: iteration } : entry));
  return { content: fixContent(reopenedMessage(id), items, 'the user'), ledger: asked };
}

export function stepVendor(workflow: EffectiveWorkflow, stepId: string): string | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const executors = workflow.bindings.executors ?? {};
  const executor = node === undefined || isGroup(node) || !Object.hasOwn(executors, node.executor) ? undefined : executors[node.executor]!;
  return executor?.kind === 'agent' ? executor.handler : undefined;
}

export const redactedReply = (reply: ArbiterReply, scrub: (text: string) => string): ArbiterReply => ({
  ...reply, reason: scrub(reply.reason).slice(0, MAX_ARBITER_REASON), assessments: reply.assessments.map((each) => ({ ...each, reason: scrub(each.reason).slice(0, MAX_ARBITER_REASON) })),
});

export function charge(next: WorkflowCheckpointV1, vendor: ArbiterVendor, usage: ArbiterUsage): void {
  const total = next.usage[vendor === 'claude' ? 'claude_usd' : 'codex_tokens'];
  if (usage === null) {
    total.complete = false;
  } else {
    total.total += 'claude_usd' in usage ? usage.claude_usd : usage.codex_tokens;
  }
}

// A consumed Accept can attribute written risks before its continuation finishes.
// The event and notification channels wait for the continuation.
export const noticeDue = (checkpoint: WorkflowCheckpointV1 | undefined): boolean => Object.values(checkpoint?.arbitration_notices ?? {}).some((notice) => {
  const entry = checkpoint?.decision_requests?.[notice.request_id];
  return noticeOutstanding(notice) && entry?.consumed === notice.resolution_id && (entry.continued || (notice.event === 'pending' && notice.waived_ids.length > 0));
});

export const gateItemsOf = (gate: GateRecord | undefined): ReviewItem[] => (gate !== undefined && 'verdict' in gate ? [...gate.items] : []);

export const noticeOutstanding = (notice: WorkflowArbitrationNoticeV1): boolean => notice.event === 'pending' || NOTICE_CHANNELS.some((channel) => notice.channels[channel] === 'pending' || notice.channels[channel] === 'failed');

export function parseReply(value: unknown): { ok: true; reply: ArbiterReply } | { ok: false; message: string } {
  const parsed = arbiterReplySchema.safeParse(value);
  return parsed.success ? { ok: true, reply: parsed.data as ArbiterReply } : { ok: false, message: `The arbiter returned an invalid reply: ${z.prettifyError(parsed.error).replace(/\s+/g, ' ').slice(0, 300)}` };
}
