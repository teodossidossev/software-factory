// The workflow arbiter (src/workflow-arbiter.ts's rules, src/execution/workflow-arbiter.ts's runner
// path) with fixture sessions: the authority of each mode and workspace, the allowlist and the exact
// payload, the delegated Accept's facts (the latest Claude review, the latest passing or failing
// proofs, each waiver's assessment), the vendor opposite the Implementer's, the attempts (reserved,
// saved once with their usage, two at most, only an interruption of known cost replaced, a run cut off
// interrupted, a saved candidate published without a relaunch), the user's answer winning a race, a
// forged actor refused, and the notice finished once: the ledger's per-finding risks, the event and
// the channels still due.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { Execution } from '../src/execution.js';
import { Core } from '../src/execution/core.js';
import { acceptNote } from '../src/accepted-findings.js';
import { arbitrationOutstanding, finishNotices, type NoticeSender, recoverArbitrationNotices, type ArbiterResolve, type ArbiterSession, WorkflowArbiter } from '../src/execution/workflow-arbiter.js';
import { ReviewsPart, type ReviewsPeers } from '../src/execution/reviews.js';
import type { SessionOutcome } from '../src/execution/workflow-agent-launch.js';
import { freezeDecisionBatches } from '../src/execution/workflow-confirmation.js';
import { consumeAnswer, continueWith } from '../src/execution/workflow-decision-continue.js';
import { classicRouteEnded, DECISION_REQUESTED, resolveDecision, stagedHooks } from '../src/execution/workflow-decisions.js';
import { WorkflowDispatch, type WorkflowSide } from '../src/execution/workflow-dispatch.js';
import { checkpointStore, WorkflowRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { questionResult, recordImplementerResult } from '../src/implementer-results.js';
import { type Job, JobStore } from '../src/jobs.js';
import { eventsOf, exists, gateEnv, until } from './support/gate.js';
import { call, codexScript, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, waitFor } from './support/harness.js';
import { type LedgerEntry, settle } from '../src/ledger.js';
import { Redactor } from '../src/redact.js';
import { canonicalResultPath, writeResultAt } from '../src/review-result-store.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { saveRegistry, type Workspace } from '../src/registry.js';
import type { ReviewItem } from '../src/review.js';
import { attemptId, metricsOf, verdictResult } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import {
  acceptWaivedIds, ARBITER_RULES_VERSION, arbiterAuthority, arbiterInput, arbiterRisks, arbiterSeat, arbitrationNotice, checkCandidate, currentProposal, findWaived, gateItemId, mayLaunch, MAX_ARBITER_INPUT_BYTES, parseReply, proofVeto,
  arbitrationQueue, proposalLine, reopensArbiterRisk, waiverProblem, type ArbiterFacts, type WaivedFinding,
} from '../src/workflow-arbiter.js';
import { offersFor } from '../src/workflow-decision-policy.js';
import { type ArbiterReply, type ArbitrationAttemptV1, type ArbitrationRecordV1, type DecisionCause, pendingRequests, requestId, type WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import type { DecisionBinding } from '../src/workflow-schema.js';
import { canonicalSha256, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import type { FrozenBudgetFuse } from '../src/workflow-budget.js';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const STARTED = '2026-12-12T10:00:00.000Z';
const FACTORY = 'software-factory';
const arbitration = (actions: string[]) => ({ actions, disputed_vendors: { claude: 'codex_arbiter', codex: 'claude_arbiter' } });
const decisions = (mode = 'arbiter') => ({
  caps: { category_handler: 'cap_reached', mode, rule_version: 'v1', actions: { stop: 'stop', accept: 'accept' }, arbitration: arbitration(['stop', 'accept']) },
  simplify: { category_handler: 'simplify_offered', mode, rule_version: 'v1', actions: { skip: 'skip', simplify: 'simplify' }, arbitration: arbitration(['skip', 'simplify']) },
  disputes: { category_handler: 'reviewer_dispute', mode, rule_version: 'v1', actions: { settle_findings: 'settle_findings', rerun_review: 'rerun_review' }, arbitration: arbitration(['settle_findings', 'rerun_review']) },
  infra: { category_handler: 'infrastructure_error', mode, rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' }, arbitration: arbitration(['retry', 'stop']) },
});

// The arbiter's template: implement and fix on Claude (or fix on fixVendor), an arbiter action per
// vendor, every category bound in mode.
function template(mode = 'arbiter', fixVendor = 'claude', limits: Record<string, number | null> = {}): Record<string, unknown> {
  return {
    schema_version: 1, id: 'arb', limits: { iterations: null, cost_usd: null, codex_tokens: null, ...limits },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } },
      actions: {
        implement: { executor: 'claude', handler: 'implement' }, fix: { executor: fixVendor, handler: 'fix' },
        claude_arbiter: { executor: 'claude', handler: 'arbiter', settings: { model: 'SF_REVIEW_MODEL', effort: 'SF_REVIEW_EFFORT' } },
        codex_arbiter: { executor: 'codex', handler: 'arbiter', settings: { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' } },
      },
      decisions: decisions(mode),
    },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', executor: 'claude', action: 'implement' }, { id: 'fix', executor: fixVendor, action: 'fix' }] },
  };
}

const workflowOf = (mode = 'arbiter', fixVendor = 'claude'): EffectiveWorkflow => buildWorkflow('arb', JSON.stringify(template(mode, fixVendor))).workflow;

const ledgerEntry = (id: string, status: LedgerEntry['status'], severity: LedgerEntry['severity'] = 'major', extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id, iteration: 1, reviewer: 'codex', severity, path: 'src/a.ts', problem: `Problem ${id}.`, expected: `Expected ${id}.`, status, response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
});

// A request of the run (a fixture: the cause, the offers its binding makes, no evidence).
function requestOf(workspace: string, category: WorkflowDecisionRequestV1['category'], binding: keyof ReturnType<typeof decisions>, cause: DecisionCause, allowed: string[], required: string[] = [], digest = 'd'.repeat(64), attempt: string | null = 'a1', evidence: WorkflowDecisionRequestV1['evidence'] = []): WorkflowDecisionRequestV1 {
  const fields = { workspace, ticket: 'T-1', created_at: STARTED, snapshot_digest: digest, origin: { step_id: 'implement', attempt, iterations: 0 }, cause };
  return {
    schema_version: 1, id: requestId(fields), ...fields, category, binding, mode: 'arbiter', offers: offersFor(decisions()[binding] as DecisionBinding, allowed, required), evidence,
    requested_at: STARTED, stop_code: cause.kind === 'simplify' ? 'simplify_offered' : cause.kind === 'last_review_comments' || cause.kind === 'follow_up' ? cause.kind : cause.code,
  };
}

const entryOf = (request: WorkflowDecisionRequestV1) => ({ request, head: null, consumed: null, resolutions: [], continued: false });
const finding = (id: string, severity: WaivedFinding['severity'] = 'major', status = 'open'): WaivedFinding => ({ id, severity, path: 'src/a.ts', problem: 'p', expected: 'e', caused_by: '', status, reviewer: 'codex' });
const facts = (request: WorkflowDecisionRequestV1, extra: Partial<ArbiterFacts> = {}): ArbiterFacts => ({ entry: entryOf(request), waived: [], claude: 'clean', tests: [], e2e: undefined, ledger: [], ...extra });
const reply = (action: string | null, payload: ArbiterReply['payload'] = null, assessments: ArbiterReply['assessments'] = []): ArbiterReply => ({ decision: action === null ? 'decline' : 'resolve', action, payload, reason: 'Because.', assessments });
const narrowing = (id: string, extra: Partial<ArbiterReply['assessments'][number]> = {}) => ({ id, narrowing: true, reason: 'A rare state only.', concern: 'review' as const, ...extra });
const churn = (ids: string[]): DecisionCause => ({ kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: ids });

test('authority: unbound inactive, human holds, propose proposes, arbiter resolves in software-factory only; another binding, rule version or workspace holds', () => {
  const request = requestOf(FACTORY, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  assert.equal(arbiterAuthority(workflowOf('arbiter'), request, FACTORY), 'resolve');
  assert.equal(arbiterAuthority(workflowOf('propose'), request, FACTORY), 'propose');
  const product = { ...request, workspace: 'app' };
  assert.equal(arbiterAuthority(workflowOf('arbiter'), product, 'app'), 'propose');
  assert.equal(arbiterAuthority(workflowOf('arbiter'), request, 'app'), 'hold');
  assert.equal(arbiterAuthority(workflowOf('arbiter'), { ...request, binding: 'caps' }, FACTORY), 'hold');
  const human = buildWorkflow('arb', JSON.stringify({ ...template(), bindings: { ...(template().bindings as object), decisions: { disputes: { category_handler: 'reviewer_dispute', mode: 'human', rule_version: 'v1', actions: { rerun_review: 'rerun_review' } } } } })).workflow;
  assert.equal(arbiterAuthority(human, request, FACTORY), 'hold');
  const unbound = buildWorkflow('arb', JSON.stringify({ ...template(), bindings: { ...(template().bindings as object), decisions: {} } })).workflow;
  assert.equal(arbiterAuthority(unbound, request, FACTORY), 'inactive');
});

test('a reply resolves its alias, then needs the allowlist and the offer\'s exact payload; Stop and an unoffered action are refused; a decline holds', () => {
  const workflow = workflowOf();
  const dispute = requestOf(FACTORY, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1', 'R2'] }, ['settle_findings', 'rerun_review'], ['R1', 'R2']);
  const ledger = [ledgerEntry('R1', 'contested'), ledgerEntry('R2', 'contested')];
  const base = facts(dispute, { ledger });
  assert.deepEqual(checkCandidate(workflow, base, reply('rerun_review')), { ok: true, handler: 'rerun_review', payload: null });
  assert.equal(checkCandidate(workflow, base, reply(null)).ok, false);
  assert.equal(checkCandidate(workflow, base, reply('accept')).ok, false);
  // The payload exactly as offered: every required ID once, normalized to the offer's order.
  const settled = checkCandidate(workflow, base, reply('settle_findings', [{ id: 'R2', choice: 'must_fix' }, { id: 'R1', choice: 'must_fix' }]));
  assert.deepEqual(settled, { ok: true, handler: 'settle_findings', payload: [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }] });
  assert.equal(checkCandidate(workflow, base, reply('settle_findings', [{ id: 'R1', choice: 'must_fix' }])).ok, false);
  assert.equal(checkCandidate(workflow, base, reply('rerun_review', [{ id: 'R1', choice: 'must_fix' }])).ok, false);
  // settle_findings is must_fix alone, of verified blocker or major entries still unsettled.
  assert.equal(checkCandidate(workflow, base, reply('settle_findings', [{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'must_fix' }])).ok, false);
  assert.equal(checkCandidate(workflow, facts(dispute, { ledger: [ledgerEntry('R1', 'contested', 'nit'), ledgerEntry('R2', 'contested')] }), reply('settle_findings', [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }])).ok, false);
  // rerun_review answers only a contest a fresh review can resolve, not an escalation.
  const escalated = requestOf(FACTORY, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  assert.equal(checkCandidate(workflow, facts(escalated, { ledger }), reply('rerun_review')).ok, false);
  // Stop stays the user's though the arbitration lists it.
  const infra = requestOf(FACTORY, 'infrastructure_error', 'infra', { kind: 'infrastructure', code: 'tests_unavailable' }, ['retry', 'stop']);
  assert.equal(checkCandidate(workflow, facts(infra), reply('stop')).ok, false);
  assert.deepEqual(checkCandidate(workflow, facts(infra), reply('retry')), { ok: true, handler: 'retry', payload: null });
  // An action the arbitration does not list is not the arbiter's.
  const narrow = buildWorkflow('arb', JSON.stringify({ ...template(), bindings: { ...(template().bindings as object), decisions: { ...decisions(), disputes: { ...decisions().disputes, arbitration: arbitration(['settle_findings']) } } } })).workflow;
  assert.equal(checkCandidate(narrow, base, reply('rerun_review')).ok, false);
  // Assessments belong to an Accept or a Skip only.
  assert.equal(checkCandidate(workflow, base, reply('rerun_review', null, [narrowing('R1')])).ok, false);
});

test('the delegated Accept: an eligible cap, the latest Claude review clean, no failed proof, and one review assessment per waiver, each a nit or narrowing', () => {
  const workflow = workflowOf();
  const request = requestOf(FACTORY, 'cap_reached', 'caps', churn(['R1', 'R2']), ['stop', 'accept']);
  const waived = [finding('R1', 'nit'), finding('R2', 'major')];
  const ok = facts(request, { waived });
  const assessed = [narrowing('R1', { narrowing: false }), narrowing('R2')];
  assert.deepEqual(checkCandidate(workflow, ok, reply('accept', null, assessed)), { ok: true, handler: 'accept', payload: null });
  // Each waiver assessed once exactly.
  assert.equal(checkCandidate(workflow, ok, reply('accept', null, [narrowing('R2')])).ok, false);
  assert.equal(checkCandidate(workflow, ok, reply('accept', null, [...assessed, narrowing('R9')])).ok, false);
  assert.equal(checkCandidate(workflow, ok, reply('accept', null, [...assessed, narrowing('R2')])).ok, false);
  // A blocker or major that is not narrowing, or any concern but review, holds.
  assert.equal(checkCandidate(workflow, ok, reply('accept', null, [narrowing('R1'), narrowing('R2', { narrowing: false })])).ok, false);
  for (const concern of ['floor', 'tests', 'build', 'security', 'data_loss', 'push', 'unknown'] as const) {
    assert.equal(checkCandidate(workflow, ok, reply('accept', null, [narrowing('R1'), narrowing('R2', { concern })])).ok, false, concern);
  }
  // A contested, escalated or user_fix waiver, or one that could not be found, is never the arbiter's.
  for (const status of ['contested', 'escalated', 'user_fix']) {
    assert.equal(checkCandidate(workflow, facts(request, { waived: [finding('R1', 'nit'), finding('R2', 'major', status)] }), reply('accept', null, assessed)).ok, false, status);
  }
  assert.equal(checkCandidate(workflow, facts(request, { waived: [finding('R1', 'nit'), undefined] }), reply('accept', null, assessed)).ok, false);
  // The latest Claude review not clean or nit-only holds.
  assert.equal(checkCandidate(workflow, { ...ok, claude: 'findings' }, reply('accept', null, assessed)).ok, false);
  assert.equal(checkCandidate(workflow, { ...ok, claude: 'unavailable' }, reply('accept', null, assessed)).ok, false);
  // Only the four review caps: an evaluator's cap is never accepted by the arbiter.
  for (const code of ['iteration_limit', 'gate_rounds', 'gate_budget'] as const) {
    const each = requestOf(FACTORY, 'cap_reached', 'caps', { kind: 'cap', code, limit: 3, used: 3, waived_ids: ['R1', 'R2'] }, ['stop', 'accept']);
    assert.equal(checkCandidate(workflow, facts(each, { waived }), reply('accept', null, assessed)).ok, true, code);
  }
  const cost = requestOf(FACTORY, 'cap_reached', 'caps', { kind: 'cap', code: 'cost_cap', limit: 1, used: 1, waived_ids: [] }, ['stop', 'accept']);
  assert.equal(checkCandidate(workflow, facts(cost), reply('accept')).ok, false);
  // The Skip of the simplification's suggestions under the same facts.
  const simplify = requestOf(FACTORY, 'simplify_offered', 'simplify', { kind: 'simplify', attempt: 'a1', suggestions: 1, suggestions_sha256: 'e'.repeat(64), waived_ids: [] }, ['skip', 'simplify']);
  assert.equal(checkCandidate(workflow, facts(simplify), reply('skip')).ok, true);
  assert.equal(checkCandidate(workflow, facts(simplify, { claude: 'findings' }), reply('skip')).ok, false);
  // Simplify is not delegated: the arbiter only Skips.
  assert.equal(checkCandidate(workflow, facts(simplify), reply('simplify')).ok, false);
});

test('the proofs: the latest record of each kind across iterations by ended_at; failed or accepted over a failed or unknown run vetoes; none, a pass, or an Accept over an unavailable run does not', () => {
  const at = (minute: number): string => `2026-12-12T10:${String(minute).padStart(2, '0')}:00.000Z`;
  assert.equal(proofVeto([]), false);
  assert.equal(proofVeto([{ ended_at: at(1), outcome: 'failed' }]), true);
  assert.equal(proofVeto([{ ended_at: at(1), outcome: 'failed' }, { ended_at: at(2), outcome: 'passed' }]), false);
  assert.equal(proofVeto([{ ended_at: at(3), outcome: 'failed' }, { ended_at: at(2), outcome: 'passed' }]), true);
  assert.equal(proofVeto([{ ended_at: at(1), outcome: 'accepted_failing', accepted_from: 'failed' }]), true);
  assert.equal(proofVeto([{ ended_at: at(1), outcome: 'accepted_failing' }]), true);
  assert.equal(proofVeto([{ ended_at: at(1), outcome: 'accepted_failing', accepted_from: 'unavailable' }]), false);
  assert.equal(proofVeto([{ ended_at: at(1), outcome: 'unavailable' }]), false);
  // An unreadable time never counts as the latest.
  assert.equal(proofVeto([{ ended_at: at(2), outcome: 'passed' }, { ended_at: 'later', outcome: 'failed' }]), false);
  const workflow = workflowOf();
  const request = requestOf(FACTORY, 'cap_reached', 'caps', churn(['R1']), ['stop', 'accept']);
  const vetoed = facts(request, { waived: [finding('R1', 'nit')], e2e: [{ ended_at: at(1), outcome: 'failed' }] });
  assert.equal(checkCandidate(workflow, vetoed, reply('accept', null, [narrowing('R1')])).ok, false);
  assert.equal(checkCandidate(workflow, { ...vetoed, e2e: undefined, tests: [{ ended_at: at(1), outcome: 'failed' }] }, reply('accept', null, [narrowing('R1')])).ok, false);
  assert.equal(checkCandidate(workflow, { ...vetoed, e2e: [] }, reply('accept', null, [narrowing('R1')])).ok, true);
  assert.equal(waiverProblem([], []), undefined);
});

test('the seat: the vendor opposite the Implementer\'s frozen executor; mixed, ambiguous or unknown provenance has none', () => {
  const seat = arbiterSeat(workflowOf(), 'reviewer_dispute', 'claude');
  assert.deepEqual(seat, { vendor: 'codex', action: 'codex_arbiter', settings: { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' } });
  // The result's own vendor must be the frozen executor's.
  assert.equal(arbiterSeat(workflowOf(), 'reviewer_dispute', 'codex'), undefined);
  assert.equal(arbiterSeat(workflowOf(), 'reviewer_dispute', undefined), undefined);
  // implement on Claude and fix on Codex: mixed.
  assert.equal(arbiterSeat(workflowOf('arbiter', 'codex'), 'reviewer_dispute', 'claude'), undefined);
});

test('the input is the request and its facts as JSON, measured in UTF-8 bytes; a reply is strict', () => {
  const request = requestOf(FACTORY, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  const wide = 'ж'.repeat(MAX_ARBITER_INPUT_BYTES / 2);
  const input = arbiterInput(facts(request, { ledger: [ledgerEntry('R1', 'contested', 'major', { problem: wide })] }), 'T-1');
  assert.equal(input.bytes, Buffer.byteLength(input.text, 'utf8'));
  assert.ok(input.bytes > MAX_ARBITER_INPUT_BYTES && input.text.length < MAX_ARBITER_INPUT_BYTES + 2000);
  assert.equal(JSON.parse(input.text).disputed[0].id, 'R1');
  assert.equal(parseReply({ decision: 'resolve', action: 'rerun_review', payload: null, reason: 'r', assessments: [] }).ok, true);
  // A waiver's assessment gives its own reason: one with it passes; empty or whitespace only is refused.
  const assessed = (reason: string) => ({ decision: 'resolve', action: 'accept', payload: null, reason: 'r', assessments: [{ id: 'R1', narrowing: true, reason, concern: 'review' }] });
  assert.equal(parseReply(assessed('Only on an empty list.')).ok, true);
  for (const blank of ['', ' ', ' \n\t ']) {
    const parsed = parseReply(assessed(blank));
    assert.equal(parsed.ok, false, JSON.stringify(blank));
    assert.match(parsed.ok ? '' : parsed.message, /Each assessment gives a reason/);
  }
  for (const bad of [
    { decision: 'resolve', action: null, payload: null, reason: 'r', assessments: [] },
    { decision: 'decline', action: 'rerun_review', payload: null, reason: 'r', assessments: [] },
    { decision: 'resolve', action: 'rerun_review', payload: null, reason: 'x'.repeat(1001), assessments: [] },
    { decision: 'resolve', action: 'rerun_review', payload: null, reason: '  ', assessments: [] },
    { decision: 'resolve', action: 'rerun_review', payload: null, reason: 'r', assessments: [], extra: 1 },
    { decision: 'resolve', action: 'accept', payload: null, reason: 'r', assessments: [{ id: 'R1', narrowing: true, reason: 'r', concern: 'style' }] },
  ]) {
    assert.equal(parseReply(bad).ok, false, JSON.stringify(bad).slice(0, 80));
  }
});

test('attempts: two at most; only an interruption whose usage is known is replaced; a saved candidate and the current proposal', () => {
  const attempt = (outcome: ArbitrationRecordV1['attempts'][number]['outcome'], usage: ArbitrationRecordV1['attempts'][number]['usage'] = { codex_tokens: 5 }) => ({
    n: 1, version: 1, receipt: { created_at: STARTED, request_id: 'a'.repeat(64), snapshot_digest: 'd'.repeat(64), head: null, vendor: 'codex' as const }, model: null, effort: null,
    started_at: STARTED, ended_at: STARTED, outcome, candidate: reply('rerun_review'), reason: '', usage, resolution: null,
  });
  const record = (...attempts: ReturnType<typeof attempt>[]): ArbitrationRecordV1 => ({ schema_version: 1, request_id: 'a'.repeat(64), attempts });
  assert.equal(mayLaunch(undefined), true);
  assert.equal(mayLaunch(record(attempt('interrupted'))), true);
  assert.equal(mayLaunch(record(attempt('interrupted', null))), false);
  for (const outcome of ['timeout', 'refused', 'invalid', 'declined', 'held', 'stale', 'proposed'] as const) {
    assert.equal(mayLaunch(record(attempt(outcome))), false, outcome);
  }
  assert.equal(mayLaunch(record(attempt('interrupted'), attempt('interrupted'))), false);
  const request = requestOf(FACTORY, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  assert.deepEqual(currentProposal(entryOf(request), record(attempt('proposed'))), { action: 'rerun_review', payload: null, reason: 'Because.' });
  assert.equal(currentProposal({ ...entryOf(request), head: 'b'.repeat(64) }, record(attempt('proposed'))), undefined);
  assert.equal(currentProposal(entryOf(request), record(attempt('declined'))), undefined);
  assert.equal(proposalLine('a'.repeat(64), null, 'rerun_review', null, 'Say "why".'), `proposal ${'a'.repeat(64)} none rerun_review null "Say \\"why\\"."`);
});

test('the ledger\'s risks: exactly the waived findings, a gate item mapped to its entry or a new one, each with its reason and resolution; again changes nothing; a fix the user decided stays; sf settle fix reopens one', () => {
  const gate: ReviewItem[] = [
    { path: 'src/b.ts', problem: 'New gate item.', expected: 'x', severity: 'major' },
    { path: 'src/a.ts', problem: 'Problem R1.', expected: 'x', severity: 'major' },
    { path: 'src/c.ts', problem: 'A nit.', expected: 'x', severity: 'nit' },
  ];
  const ledger = [ledgerEntry('R1', 'open'), ledgerEntry('R2', 'open'), ledgerEntry('R3', 'user_fix')];
  const waived = ['R1', gateItemId(2, gate[0]), gateItemId(2, gate[2]), 'R3'];
  const reasons = new Map(waived.map((id) => [id, `Why ${id}.`]));
  const input = { ledger, waivedIds: waived, gateItems: gate, iteration: 2, reasons, resolution: 'f'.repeat(64), note: 'Accepted over review_churn in iteration 2.', at: STARTED };
  const { ledger: marked, ids } = arbiterRisks(input);
  assert.deepEqual([...ids.entries()], [['R1', 'R1'], [waived[1], 'R4'], [waived[2], 'R5'], ['R3', 'R3']]);
  assert.deepEqual(marked.find((each) => each.id === 'R1')!.settled, { decision: 'accept', note: input.note, at: STARTED, by: 'arbiter', reason: 'Why R1.', resolution: input.resolution });
  assert.equal(marked.find((each) => each.id === 'R2')!.status, 'open');
  assert.equal(marked.find((each) => each.id === 'R3')!.status, 'user_fix');
  assert.deepEqual(marked.filter((each) => each.id === 'R4' || each.id === 'R5').map((each) => [each.status, each.severity, each.settled?.by]), [['accepted_risk', 'major', 'arbiter'], ['accepted_risk', 'nit', 'arbiter']]);
  assert.deepEqual(arbiterRisks({ ...input, ledger: marked }).ledger, marked);
  // The user reopens an arbiter's risk with fix, from needs_human or ready_for_human_review; accept
  // of it, and any settlement of a user's own risk outside needs_human, is refused.
  assert.equal(reopensArbiterRisk(marked, 'R1', 'ready_for_human_review'), true);
  assert.equal(reopensArbiterRisk(marked, 'R2', 'needs_human'), false);
  assert.throws(() => reopensArbiterRisk(marked, 'R2', 'ready_for_human_review'), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state');
  const reopened = settle(marked, 'R1', 'fix', 'Fix it after all.', STARTED);
  assert.ok(typeof reopened !== 'string');
  assert.deepEqual([reopened.find((each) => each.id === 'R1')!.status, reopened.find((each) => each.id === 'R1')!.settled], ['user_fix', { decision: 'fix', note: 'Fix it after all.', at: STARTED }]);
  assert.equal(typeof settle(marked, 'R1', 'accept', '', STARTED), 'string');
  assert.equal(typeof settle([ledgerEntry('R1', 'accepted_risk', 'major', { settled: { decision: 'accept', note: '', at: STARTED } })], 'R1', 'fix', '', STARTED), 'string');
  // The classic list of an Accept's waivers is the arbiter's too.
  assert.deepEqual(acceptWaivedIds(ledger, 'iteration_limit', undefined, 2), ['R1', 'R2']);
});

// ---------- The runner's path, on Core's ports with fixture sessions ----------

type World = { core: Core; job: Job; dir: string; ports: WorkflowPorts; request: WorkflowDecisionRequestV1 };

async function asRunner<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  const held: HeldLock = taken.held;
  try {
    return await work();
  } finally {
    await held.release();
  }
}

// The workflow's edges for commands at the Implementer's stop, each to the Fix: the route of the command's answer.
const edges = (commands: readonly string[]): Record<string, unknown> => ({
  facts: commands.map((command) => `command_${command}`),
  transitions: commands.map((command) => ({ id: command, from: { node: 'implement', status: 'needs_human' }, to: 'fix', when: { fact: `command_${command}`, equals: true }, cap: 2 })),
});

// A workflow job of the workspace at decision_requested: its snapshot of template(mode, fixVendor)
// with the edges of the commands routed (a settlement's, a new review's and Simplify's by default),
// the Implementer's verified result bound to the implement step's attempt, completed at its stop, the
// ledger given, and a staged contest of R1 and R2 (review_disputed) offering Settle and Rerun.
async function world(workspace = FACTORY, options: {
  mode?: string; fixVendor?: string; limits?: Record<string, number | null>; ledger?: LedgerEntry[]; routed?: string[];
  // Another request to stage, made from the snapshot's digest, the attempt and its evidence.
  request?: (digest: string, attempt: string, evidence: WorkflowDecisionRequestV1['evidence']) => WorkflowDecisionRequestV1;
  // A frozen budget fuse: the snapshot opted in with it (src/workflow-budget.ts).
  fuse?: FrozenBudgetFuse;
} = {}): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-arbiter-'));
  roots.push(root);
  const config = {
    stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true, codexPath: '/opt/codex' }, maxIterations: 3, gateMaxRounds: 5,
    claudePath: undefined, model: undefined, reviewModel: 'claude-x', reviewEffort: 'high', codexModel: 'gpt-x', codexEffort: 'medium',
  } as unknown as Config;
  const core = new Core(config, async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  }, () => undefined, '', {});
  const created = {
    workspace, ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'awaiting_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(created);
  const dir = core.jobs.dir(workspace, 'T-1');
  const built = buildWorkflow('arb', JSON.stringify({ ...template(options.mode, options.fixVendor, options.limits), ...edges(options.routed ?? ['settle', 'review', 'simplify']) })).workflow;
  const payload: WorkflowSnapshotV1 = {
    schema_version: 1, template_id: 'arb', workflow: options.fuse === undefined ? built : { ...built, limits: { ...built.limits, calibrated_budget: true } }, required_check_ids: [], floor_gaps: [], command_fingerprints: {},
    ...(options.fuse === undefined ? {} : { budget_fuse: options.fuse }),
  };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest, payload }, null, 2)}\n`));
  await core.jobs.writeLedger(workspace, 'T-1', options.ledger ?? [ledgerEntry('R1', 'contested'), ledgerEntry('R2', 'contested')]);
  const ports = { store: core, locks: core, settings: core };
  const request = await asRunner(dir, async () => {
    const store = await checkpointStore(ports, created);
    await store.initialize({ stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    const begun = (await store.beginAttempt({ stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} }, STARTED, ['claude'])).position.attempt!;
    const id = attemptId(STARTED);
    const written = await recordImplementerResult(dir, questionResult(id, 1, STARTED, null));
    const ref = { attempt: id, path: written.path, step: 'implementer' as const, iteration: 1, sha256: written.sha256 };
    await store.bindResult(begun, { adapterAttempt: id, resultRef: ref });
    await store.completeAttempt({ stepId: 'implement', attempt: begun, status: 'needs_human', findings: [] }, {});
    const evidence = [{ path: ref.path, sha256: ref.sha256 }];
    const made = options.request?.(digest, begun, evidence)
      ?? requestOf(workspace, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1', 'R2'] }, ['settle_findings', 'rerun_review'], ['R1', 'R2'], digest, begun, evidence);
    await store.stageDecisionRequest(made);
    return made;
  });
  const job = await core.transition(created, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: `Waiting for a decision: sf decision list ${workspace} T-1` });
  return { core, job, dir, ports, request };
}

const MUST_FIX: ArbiterReply = { decision: 'resolve', action: 'settle_findings', payload: [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }], reason: 'Both are real defects.', assessments: [] };
const answered = (reply: ArbiterReply, usage: SessionOutcome['usage'] = { codex_tokens: 1200 }): SessionOutcome => ({ ok: true, reply, usage, model: 'gpt-x', startedAt: STARTED, endedAt: STARTED });
const failed = (code: Extract<SessionOutcome, { ok: false }>['code'], usage: SessionOutcome['usage'] = null): SessionOutcome => ({ ok: false, code, message: code, usage, model: null, startedAt: STARTED, endedAt: STARTED });
// The user's continuations: an edge's decision published on the job under its ID, as the runner's side marks it; never the classic going on.
const continuationsOf = (current: World) => ({
  goOn: async (): Promise<never> => assert.fail('the run is not pinned to classic'),
  publish: async (job: Job, _workflow: unknown, id: string): Promise<Job> => {
    const next: Job = { ...job, workflow_decision: id };
    await current.core.jobs.write(next);
    return next;
  },
});

// The resolution as the dispatch makes it (under the operation lock), with the user's continuations.
const resolveWith = (current: World): ArbiterResolve => (answer, grant) => current.ports.locks.locked(() => resolveDecision(current.ports, continuationsOf(current), current.job, answer, grant));

// A fixture session: the outcomes in turn (each call takes the next), the calls counted.
function sessions(...outcomes: Array<SessionOutcome | ((input: Parameters<ArbiterSession>[1]) => Promise<SessionOutcome>)>): ArbiterSession & { calls: Array<Parameters<ArbiterSession>[1]> } {
  const calls: Array<Parameters<ArbiterSession>[1]> = [];
  const session = async (_prompt: string, input: Parameters<ArbiterSession>[1]): Promise<SessionOutcome> => {
    calls.push(input);
    const next = outcomes.shift();
    assert.ok(next !== undefined, 'no more sessions expected');
    return typeof next === 'function' ? next(input) : next;
  };
  return Object.assign(session, { calls });
}

const loaded = async (current: World) => (await (await checkpointStore(current.ports, current.job)).load())!;
const sent: Array<Record<string, string>> = [];
// No registered workspace (the registry is the host's otherwise).
const noCheckouts = async (): Promise<string[]> => [];
const sender = async (notice: { channels: Record<string, string> }) => {
  sent.push(notice.channels);
  return { desktop: 'sent' as const, ntfy: 'off' as const };
};

test('in software-factory the arbiter resolves as the arbiter: a version 2 record, its attempt resolved with its usage charged, the continuation carried out and the notice finished once', async () => {
  const current = await world();
  const session = sessions(answered(MUST_FIX));
  const arbiter = new WorkflowArbiter(current.ports, { session, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: async () => ['/srv/other-checkout', '/usr/local/src/app'], env: { PATH: '/usr/bin', SF_SECRET: 'x' } });
  assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(current.job, resolveWith(current))), 'resolved');
  // The session ran as Codex (the Implementer is Claude), with the configured model and effort, the job's records hidden.
  assert.deepEqual([session.calls[0]!.vendor, session.calls[0]!.model, session.calls[0]!.effort, session.calls[0]!.executable], ['codex', 'gpt-x', 'medium', '/opt/codex']);
  assert.ok(session.calls[0]!.hide.includes(current.dir.split('/jobs/')[0]!));
  // Every registered checkout is handed to the launch to hide, not only the job's own folders.
  assert.ok(session.calls[0]!.hide.includes('/srv/other-checkout') && session.calls[0]!.hide.includes('/usr/local/src/app'));
  const checkpoint = await loaded(current);
  const entry = checkpoint.decision_requests![current.request.id]!;
  const resolution = entry.resolutions[0]!;
  assert.deepEqual([resolution.actor, 'schema_version' in resolution ? resolution.schema_version : 1, entry.consumed, entry.continued], ['arbiter', 2, resolution.id, true]);
  // Carried out by the workflow's settle edge, the run not pinned to classic.
  assert.deepEqual([checkpoint.position.stepId, checkpoint.superseded, (await current.core.jobs.read(FACTORY, 'T-1'))!.workflow_superseded], ['fix', undefined, undefined]);
  const attempt = checkpoint.arbitrations![current.request.id]!.attempts[0]!;
  assert.deepEqual([attempt.n, attempt.outcome, attempt.resolution, attempt.usage, attempt.receipt.vendor, attempt.receipt.head], [1, 'resolved', resolution.id, { codex_tokens: 1200 }, 'codex', null]);
  assert.deepEqual(checkpoint.usage.codex_tokens, { total: 1200, complete: true });
  assert.deepEqual((await current.core.jobs.readLedger(FACTORY, 'T-1')).map((each) => each.status), ['user_fix', 'user_fix']);
  // The notice: committed with the resolution, then finished once (event, channels).
  sent.length = 0;
  await asRunner(current.dir, () => finishNotices(current.ports, current.job, sender));
  await asRunner(current.dir, () => finishNotices(current.ports, current.job, sender));
  const notice = (await loaded(current)).arbitration_notices![resolution.id]!;
  assert.deepEqual([notice.event, notice.channels, notice.action, notice.category], ['appended', { desktop: 'sent', ntfy: 'off' }, 'settle_findings', 'reviewer_dispute']);
  assert.equal(sent.length, 1);
  const events = (await readFile(current.core.jobs.eventsPath(FACTORY, 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"type":"workflow_arbitration"'));
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0]!).resolution_id, resolution.id);
});

const arbitrationEvents = async (current: World): Promise<string[]> => (await readFile(current.core.jobs.eventsPath(FACTORY, 'T-1'), 'utf8').catch(() => '')).split('\n').filter((line) => line.includes('"type":"workflow_arbitration"'));
const fixtureClassic = { apply: async () => ({}), resume: async () => undefined, recover: async () => undefined, stop: async () => undefined, idle: true };
// The workflow's side of a dispatch for the fixtures: resolveDecision with the user's continuations, the rest given.
const sideOf = (current: World, rest: Partial<WorkflowSide> = {}): WorkflowSide => ({ resolveDecision: (job: Job, answer: Parameters<WorkflowSide['resolveDecision']>[1], grant?: Parameters<WorkflowSide['resolveDecision']>[2]) => current.ports.locks.locked(() => resolveDecision(current.ports, continuationsOf(current), job, answer, grant)), ...rest }) as unknown as WorkflowSide;

// Two compatible disputes at one stop in software-factory (R1 and R2; R3): the arbiter's real
// settlement of the first in request-ID order, held for the other by its kick, settled; the dispatch
// (its arbiter that one, sending by send) and the user's answer to the other.
async function heldArbiterAnswer(send: NoticeSender) {
  const current = await world(FACTORY, { ledger: [ledgerEntry('R1', 'contested'), ledgerEntry('R2', 'contested'), ledgerEntry('R3', 'contested')] });
  const other = requestOf(FACTORY, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R3'] }, ['settle_findings', 'rerun_review'], ['R3'], current.request.snapshot_digest, current.request.origin.attempt, current.request.evidence);
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).stageDecisionRequest(other));
  const [first, second] = [current.request, other].sort((a, b) => (a.id < b.id ? -1 : 1));
  const mustFix = (request: WorkflowDecisionRequestV1) => (request.cause as Extract<DecisionCause, { kind: 'dispute' }>).ledger_ids.map((id) => ({ id, choice: 'must_fix' as const }));
  const session = sessions(answered({ ...MUST_FIX, payload: mustFix(first!) }));
  const arbiter = new WorkflowArbiter(current.ports, { session, send, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  const jobOf = () => current.core.jobs.read(FACTORY, 'T-1');
  await asRunner(current.dir, async () => {
    arbiter.kick(jobOf, resolveWith(current));
    await arbiter.settled();
  });
  const entry = (await loaded(current)).decision_requests![first!.id]!;
  assert.deepEqual([entry.resolutions.map((each) => each.actor), entry.consumed, session.calls.length], [['arbiter'], null, 1]);
  const dispatch = new WorkflowDispatch(fixtureClassic, sideOf(current), () => 'workflow', jobOf, undefined, undefined, arbiter);
  const answer = { kind: 'resolve_decision' as const, request: second!.id, head: null, action: 'settle_findings', payload: mustFix(second!), reason: 'Mine.', actor: 'user' as const };
  return { current, arbiter, dispatch, jobOf, first: first!, second: second!, resolution: entry.head!, answer };
}

test('in software-factory the arbiter\'s settlement held for a sibling is carried out by the user\'s answer through the dispatch, which finishes its notice: one event and one notification before any recovery, none again on a later pass', async () => {
  const { current, arbiter, dispatch, first, second, resolution, answer } = await heldArbiterAnswer(sender);
  sent.length = 0;
  const result = await asRunner(current.dir, () => dispatch.apply(answer));
  assert.equal((result as { request_id: string }).request_id, second.id);
  const checkpoint = await loaded(current);
  const entry = checkpoint.decision_requests![first.id]!;
  assert.deepEqual([entry.consumed, entry.continued, checkpoint.arbitration_notices![resolution]!.event, checkpoint.arbitration_notices![resolution]!.channels], [resolution, true, 'appended', { desktop: 'sent', ntfy: 'off' }]);
  assert.deepEqual([checkpoint.position.stepId, checkpoint.superseded, (await current.core.jobs.read(FACTORY, 'T-1'))!.workflow_superseded], ['fix', undefined, undefined]);
  assert.deepEqual([(await arbitrationEvents(current)).length, sent.length], [1, 1]);
  assert.equal(JSON.parse((await arbitrationEvents(current))[0]!).resolution_id, resolution);
  await asRunner(current.dir, () => arbiter.finishNotices(current.job));
  await recoverArbitrationNotices(current.ports, current.job, sender);
  assert.deepEqual([(await arbitrationEvents(current)).length, sent.length], [1, 1]);
});

test('a notice pass that fails after the user\'s answer is logged and keeps the answer\'s own outcome, carried out or refused before its carry-out; a later kick sends the notice still due without a second event', async () => {
  let failing = true;
  let calls = 0;
  const flaky: NoticeSender = async () => {
    calls += 1;
    if (failing) {
      throw new Error('The channel is down.');
    }
    return { desktop: 'sent', ntfy: 'off' };
  };
  const { current, arbiter, dispatch, jobOf, second, resolution, answer } = await heldArbiterAnswer(flaky);
  const refusal = new FactoryError('invalid_state', 'Refused before any carry-out.');
  const refusing = new WorkflowDispatch(fixtureClassic, sideOf(current, { resolveDecision: async () => Promise.reject(refusal) }), () => 'workflow', jobOf, undefined, undefined, arbiter);
  const errors: unknown[] = [];
  const logged = console.error;
  console.error = (...args: unknown[]) => void errors.push(args[0]);
  let result: unknown;
  try {
    result = await asRunner(current.dir, () => dispatch.apply(answer));
    await assert.rejects(asRunner(current.dir, () => refusing.apply(answer)), (error: unknown) => error === refusal);
  } finally {
    console.error = logged;
  }
  // Each pass ran and failed (logged); the carried-out answer's result stands, the refusal is the refusal.
  assert.equal((result as { request_id: string }).request_id, second.id);
  assert.deepEqual([calls, errors.map((each) => (each as Error).message)], [2, ['The channel is down.', 'The channel is down.']]);
  let notice = (await loaded(current)).arbitration_notices![resolution]!;
  assert.deepEqual([notice.event, notice.channels, (await arbitrationEvents(current)).length], ['appended', { desktop: 'pending', ntfy: 'pending' }, 1]);
  failing = false;
  await asRunner(current.dir, async () => {
    arbiter.kick(jobOf, resolveWith(current));
    await arbiter.settled();
  });
  notice = (await loaded(current)).arbitration_notices![resolution]!;
  assert.deepEqual([notice.channels, calls, (await arbitrationEvents(current)).length], [{ desktop: 'sent', ntfy: 'off' }, 3, 1]);
});

// An attempt of the current rules as a runner left it for a request's head: running, or proposing MUST_FIX.
const attemptFor = (request: WorkflowDecisionRequestV1, head: string | null, outcome: 'running' | 'proposed'): ArbitrationAttemptV1 => ({
  n: 1, version: ARBITER_RULES_VERSION, receipt: { created_at: STARTED, request_id: request.id, snapshot_digest: request.snapshot_digest, head, vendor: 'codex' }, model: null, effort: null,
  started_at: STARTED, ended_at: outcome === 'running' ? null : STARTED, outcome, candidate: outcome === 'running' ? null : MUST_FIX, reason: outcome === 'running' ? '' : MUST_FIX.reason,
  usage: outcome === 'running' ? null : { codex_tokens: 7 }, resolution: null,
});
const recordOf = (attempt: ArbitrationAttemptV1): ArbitrationRecordV1 => ({ schema_version: 1, request_id: attempt.receipt.request_id, attempts: [attempt] });

// A second dispute of R1 and R2 staged beside the world's (its origin another iteration count), and
// the user's Rerun of the first of the two in request-ID order, held for the other: that request, its
// head and the unanswered sibling.
async function heldBeside(current: World): Promise<{ held: WorkflowDecisionRequestV1; head: string; sibling: WorkflowDecisionRequestV1 }> {
  const second = await asRunner(current.dir, async () => {
    const fields = { ...current.request, origin: { ...current.request.origin, iterations: 1 } };
    const request: WorkflowDecisionRequestV1 = { ...fields, id: requestId({ workspace: fields.workspace, ticket: fields.ticket, created_at: fields.created_at, snapshot_digest: fields.snapshot_digest, origin: fields.origin, cause: fields.cause }) };
    await (await checkpointStore(current.ports, current.job)).stageDecisionRequest(request);
    return request;
  });
  const [held, sibling] = [current.request, second].sort((a, b) => (a.id < b.id ? -1 : 1));
  await asRunner(current.dir, () => current.ports.locks.locked(() => resolveDecision(current.ports, continuationsOf(current), current.job, { request: held!.id, head: null, action: 'rerun_review', payload: null, reason: 'Mine.', actor: 'user' })));
  const entry = (await loaded(current)).decision_requests![held!.id]!;
  assert.deepEqual([entry.head === null, entry.consumed], [false, null]);
  return { held: held!, head: entry.head!, sibling: sibling! };
}

const batchMembers = async (current: World) => Object.values((await loaded(current)).decision_batches ?? {}).map((batch) => [batch.manual, batch.members.map((member) => member.request_id)]);

test('outside software-factory, and in propose mode, the arbiter only proposes; sf decision list shows the proposal for the current head; a request the user answered first is neither arbitrated nor proposed', async () => {
  for (const [workspace, mode] of [['app', 'arbiter'], [FACTORY, 'propose']] as const) {
    const current = await world(workspace, { mode });
    const arbiter = new WorkflowArbiter(current.ports, { session: sessions(answered(MUST_FIX)), send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
    assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(current.job, resolveWith(current))), 'proposed', workspace);
    const checkpoint = await loaded(current);
    const entry = checkpoint.decision_requests![current.request.id]!;
    assert.deepEqual([entry.resolutions, entry.consumed], [[], null]);
    assert.deepEqual(currentProposal(entry, checkpoint.arbitrations![current.request.id]), { action: 'settle_findings', payload: MUST_FIX.payload, reason: MUST_FIX.reason });
  }
  for (const [workspace, mode] of [['app', 'arbiter'], [FACTORY, 'propose']] as const) {
    const current = await world(workspace, { mode });
    const { held, head, sibling } = await heldBeside(current);
    // With the user's answer held and no attempt before it, only the unanswered sibling launches.
    const session = sessions(answered(MUST_FIX));
    const arbiter = new WorkflowArbiter(current.ports, { session, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
    assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(current.job, resolveWith(current))), 'proposed', workspace);
    assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(current.job, resolveWith(current))), 'held', workspace);
    assert.deepEqual([session.calls.length, Object.keys((await loaded(current)).arbitrations ?? {})], [1, [sibling.id]], workspace);
    // An otherwise valid proposal saved for the held head is no proposal: the frozen batch leaves that request out.
    await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => {
      next.arbitrations = { ...next.arbitrations, [held.id]: recordOf(attemptFor(held, head, 'proposed')) };
      return true;
    }));
    const seeded = await loaded(current);
    assert.equal(currentProposal(seeded.decision_requests![held.id]!, seeded.arbitrations![held.id]), undefined, workspace);
    await asRunner(current.dir, async () => freezeDecisionBatches(current.ports, (await current.core.jobs.read(workspace, 'T-1'))!));
    assert.deepEqual((await batchMembers(current)).map(([, members]) => members), [[sibling.id]], workspace);
  }
});

test('a forged arbiter answer without the runner\'s grant is refused before anything is written; the user\'s answer during the session wins and the reply is stale', async () => {
  const current = await world();
  const before = await readFile(join(current.dir, 'workflow.checkpoint.json'));
  await assert.rejects(asRunner(current.dir, () => current.ports.locks.locked(() => resolveDecision(current.ports, continuationsOf(current), current.job, { request: current.request.id, head: null, action: 'rerun_review', payload: null, reason: 'x', actor: 'arbiter' }))),
    (error: unknown) => error instanceof FactoryError && error.code === 'decision_authority_required');
  assert.deepEqual(await readFile(join(current.dir, 'workflow.checkpoint.json')), before);
  // The user answers while the arbiter's session runs (the lock is released meanwhile).
  const racing = sessions(async () => {
    await current.ports.locks.locked(() => resolveDecision(current.ports, continuationsOf(current), current.job, { request: current.request.id, head: null, action: 'rerun_review', payload: null, reason: 'Mine.', actor: 'user' }));
    return answered(MUST_FIX);
  });
  const arbiter = new WorkflowArbiter(current.ports, { session: racing, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(current.job, resolveWith(current))), 'stale');
  const checkpoint = await loaded(current);
  const entry = checkpoint.decision_requests![current.request.id]!;
  assert.deepEqual(entry.resolutions.map((each) => [each.actor, each.action]), [['user', 'rerun_review']]);
  assert.deepEqual(checkpoint.arbitrations![current.request.id]!.attempts.map((each) => [each.outcome, each.usage]), [['stale', { codex_tokens: 1200 }]]);
  assert.deepEqual(checkpoint.arbitration_notices, undefined);
});

test('two attempts at most: a timeout is final; an interruption of known cost is replaced after a fresh admission; an unknown cost bars another and leaves the total incomplete', async () => {
  const timed = await world();
  const once = sessions(failed('timeout', { codex_tokens: 40 }));
  const arbiter = new WorkflowArbiter(timed.ports, { session: once, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(timed.dir, () => arbiter.arbitrate(timed.job, resolveWith(timed))), 'timeout');
  assert.equal(await asRunner(timed.dir, () => arbiter.arbitrate(timed.job, resolveWith(timed))), 'held');
  assert.equal(once.calls.length, 1);
  assert.deepEqual((await loaded(timed)).usage.codex_tokens, { total: 40, complete: true });
  const replaced = await world();
  const twice = sessions(failed('cancelled', { codex_tokens: 0 }), answered(MUST_FIX));
  const again = new WorkflowArbiter(replaced.ports, { session: twice, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(replaced.dir, () => again.arbitrate(replaced.job, resolveWith(replaced))), 'interrupted');
  assert.equal(await asRunner(replaced.dir, () => again.arbitrate(replaced.job, resolveWith(replaced))), 'resolved');
  assert.deepEqual((await loaded(replaced)).arbitrations![replaced.request.id]!.attempts.map((each) => [each.n, each.outcome]), [[1, 'interrupted'], [2, 'resolved']]);
  const unknown = await world();
  const blind = sessions(failed('cancelled', null));
  const barred = new WorkflowArbiter(unknown.ports, { session: blind, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(unknown.dir, () => barred.arbitrate(unknown.job, resolveWith(unknown))), 'interrupted');
  assert.equal(await asRunner(unknown.dir, () => barred.arbitrate(unknown.job, resolveWith(unknown))), 'held');
  assert.deepEqual((await loaded(unknown)).usage.codex_tokens, { total: 0, complete: false });
});

test('the arbiter never supersedes an answer the user gave and the job holds for its sibling: the answered request leaves the queue; at pickup a candidate a runner saved for that answer\'s head is not published, no session runs, and the user\'s answer stays the head, unconsumed', async () => {
  const current = await world();
  // A second dispute staged beside the first (its origin another iteration count).
  const second = await asRunner(current.dir, async () => {
    const fields = { ...current.request, origin: { ...current.request.origin, iterations: 1 } };
    const request: WorkflowDecisionRequestV1 = { ...fields, id: requestId({ workspace: fields.workspace, ticket: fields.ticket, created_at: fields.created_at, snapshot_digest: fields.snapshot_digest, origin: fields.origin, cause: fields.cause }) };
    await (await checkpointStore(current.ports, current.job)).stageDecisionRequest(request);
    return request;
  });
  const workflow = workflowOf();
  const [first] = arbitrationQueue(await loaded(current), workflow, FACTORY);
  // The user answers the request first in turn: held for its unanswered sibling.
  await asRunner(current.dir, () => current.ports.locks.locked(() => resolveDecision(current.ports, continuationsOf(current), current.job, { request: first!.request.id, head: null, action: 'rerun_review', payload: null, reason: 'Mine.', actor: 'user' })));
  const answeredEntry = (await loaded(current)).decision_requests![first!.request.id]!;
  assert.deepEqual([answeredEntry.head !== null, answeredEntry.consumed], [true, null]);
  assert.deepEqual(arbitrationQueue(await loaded(current), workflow, FACTORY).map((entry) => entry.request.id), []);
  // A runner's saved candidate on the user's head (admitted after the answer, before this fix): left alone at pickup.
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => {
    next.arbitrations = { [first!.request.id]: { schema_version: 1, request_id: first!.request.id, attempts: [{
      n: 1, version: 1, receipt: { created_at: STARTED, request_id: first!.request.id, snapshot_digest: first!.request.snapshot_digest, head: answeredEntry.head, vendor: 'codex' }, model: null, effort: null,
      started_at: STARTED, ended_at: STARTED, outcome: 'candidate', candidate: MUST_FIX, reason: '', usage: { codex_tokens: 7 }, resolution: null,
    }] } };
    return true;
  }));
  const none = sessions();
  const arbiter = new WorkflowArbiter(current.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(current.job, resolveWith(current))), 'held');
  const after = (await loaded(current)).decision_requests!;
  assert.deepEqual([none.calls.length, after[first!.request.id]!.head, after[first!.request.id]!.consumed, after[first!.request.id]!.resolutions.map((each) => each.actor)], [0, answeredEntry.head, null, ['user']]);
  // The sibling (whichever of the two came second in request-ID order) still unanswered.
  const sibling = first!.request.id === second.id ? current.request : second;
  assert.deepEqual([after[sibling.id]!.head, after[sibling.id]!.consumed], [null, null]);
});

test('a runner cut off mid-session leaves its attempt interrupted at unknown cost; a saved candidate is published without a relaunch; cancellation interrupts the session', async () => {
  const cut = await world();
  // The record a runner left: an attempt still running, or its candidate saved and not published.
  const left = (request: WorkflowDecisionRequestV1, outcome: 'running' | 'candidate') => (next: Awaited<ReturnType<typeof loaded>>): boolean => {
    next.arbitrations = { [request.id]: { schema_version: 1, request_id: request.id, attempts: [{
      n: 1, version: 1, receipt: { created_at: STARTED, request_id: request.id, snapshot_digest: request.snapshot_digest, head: null, vendor: 'codex' }, model: null, effort: null,
      started_at: STARTED, ended_at: outcome === 'running' ? null : STARTED, outcome, candidate: outcome === 'running' ? null : MUST_FIX, reason: '', usage: outcome === 'running' ? null : { codex_tokens: 7 }, resolution: null,
    }] } };
    return true;
  };
  await asRunner(cut.dir, async () => (await checkpointStore(cut.ports, cut.job)).amend(left(cut.request, 'running')));
  const none = sessions();
  const fresh = new WorkflowArbiter(cut.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(cut.dir, () => fresh.arbitrate(cut.job, resolveWith(cut))), 'held');
  const after = await loaded(cut);
  assert.deepEqual([after.arbitrations![cut.request.id]!.attempts[0]!.outcome, after.arbitrations![cut.request.id]!.attempts[0]!.usage, after.usage.codex_tokens.complete], ['interrupted', null, false]);
  assert.equal(none.calls.length, 0);
  const saved = await world();
  await asRunner(saved.dir, async () => (await checkpointStore(saved.ports, saved.job)).amend(left(saved.request, 'candidate')));
  const recovered = new WorkflowArbiter(saved.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(saved.dir, () => recovered.arbitrate(saved.job, resolveWith(saved))), 'resolved');
  assert.equal(none.calls.length, 0);
  assert.equal((await loaded(saved)).decision_requests![saved.request.id]!.resolutions[0]!.actor, 'arbiter');
  // Cancellation (the runner's stop): the session's signal aborts and the attempt ends interrupted.
  const stopped = await world();
  let cancelled: WorkflowArbiter | undefined;
  const waiting = sessions(async (input) => {
    cancelled!.cancel();
    assert.equal(input.signal.aborted, true);
    assert.equal(input.current(), false);
    return failed('cancelled', { codex_tokens: 3 });
  });
  cancelled = new WorkflowArbiter(stopped.ports, { session: waiting, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  assert.equal(await asRunner(stopped.dir, () => cancelled!.arbitrate(stopped.job, resolveWith(stopped))), 'interrupted');
  // The user's answer held, its attempt a runner left running, beside a sibling with an eligible saved proposal.
  const heldCut = await world(FACTORY, { mode: 'propose' });
  const { held, head, sibling } = await heldBeside(heldCut);
  await asRunner(heldCut.dir, async () => (await checkpointStore(heldCut.ports, heldCut.job)).amend((next) => {
    next.arbitrations = { [held.id]: recordOf(attemptFor(held, head, 'running')), [sibling.id]: recordOf(attemptFor(sibling, null, 'proposed')) };
    return true;
  }));
  // sf serve's start finds the abandoned work; meanwhile the running attempt blocks the freeze.
  const job = (await heldCut.core.jobs.read(FACTORY, 'T-1'))!;
  assert.equal(await arbitrationOutstanding(heldCut.ports, job), true);
  await asRunner(heldCut.dir, () => freezeDecisionBatches(heldCut.ports, job));
  assert.deepEqual(await batchMembers(heldCut), []);
  // The pickup's kick, settled: interrupted at unknown cost, the user's head kept, no session, the sibling's batch frozen manual alone.
  const pickup = new WorkflowArbiter(heldCut.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  await asRunner(heldCut.dir, async () => {
    pickup.kick(() => heldCut.core.jobs.read(FACTORY, 'T-1'), resolveWith(heldCut));
    await pickup.settled();
  });
  const picked = await loaded(heldCut);
  const entry = picked.decision_requests![held.id]!;
  assert.deepEqual(picked.arbitrations![held.id]!.attempts.map((each) => [each.outcome, each.usage, typeof each.ended_at]), [['interrupted', null, 'string']]);
  assert.deepEqual([entry.head, entry.consumed, entry.resolutions.map((each) => each.actor), picked.usage.codex_tokens.complete, none.calls.length], [head, null, ['user'], false, 0]);
  assert.deepEqual(await batchMembers(heldCut), [[true, [sibling.id]]]);
});

test('in the runner: a recovery and a staged request kick the arbiter; the runner is not idle while it works; the runner\'s stop cancels the session and waits for its record', async () => {
  const current = await world();
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const waits = sessions(async (input) => {
    started();
    await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve(), { once: true }));
    return failed('cancelled', { codex_tokens: 0 });
  });
  const arbiter = new WorkflowArbiter(current.ports, { session: waits, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts, jobDir: current.dir });
  const classic = { apply: async () => ({}), resume: async () => undefined, recover: async () => undefined, stop: async () => undefined, idle: true };
  const side = { recover: async () => undefined } as unknown as WorkflowSide;
  const dispatch = new WorkflowDispatch(classic, side, () => 'workflow', async () => current.core.jobs.read(FACTORY, 'T-1'), undefined, undefined, arbiter);
  assert.equal(typeof stagedHooks.get(current.dir), 'function');
  await asRunner(current.dir, async () => {
    assert.equal(dispatch.idle, true);
    await dispatch.recover();
    await running;
    assert.equal(dispatch.idle, false);
    // A request staged meanwhile only asks the arbiter to look again once it is done.
    stagedHooks.get(current.dir)!();
    await dispatch.stop();
    assert.equal(dispatch.idle, true);
  });
  assert.deepEqual((await loaded(current)).arbitrations![current.request.id]!.attempts.map((each) => [each.outcome, each.usage]), [['interrupted', { codex_tokens: 0 }]]);
  assert.equal(waits.calls.length, 1);
});

test('what holds before any launch: oversize input refused at no cost, a cost cap reached, mixed provenance; a decline and a reply the rules refuse hold too', async () => {
  const big = await world(FACTORY, { ledger: [ledgerEntry('R1', 'contested', 'major', { problem: 'x'.repeat(MAX_ARBITER_INPUT_BYTES) }), ledgerEntry('R2', 'contested')] });
  const none = sessions();
  assert.equal(await asRunner(big.dir, () => new WorkflowArbiter(big.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(big.job, resolveWith(big))), 'refused');
  assert.deepEqual((await loaded(big)).arbitrations![big.request.id]!.attempts.map((each) => [each.outcome, each.usage]), [['refused', { codex_tokens: 0 }]]);
  const capped = await world(FACTORY, { limits: { codex_tokens: 100 } });
  await asRunner(capped.dir, async () => (await checkpointStore(capped.ports, capped.job)).amend((next) => Boolean((next.usage.codex_tokens.total = 100))));
  assert.equal(await asRunner(capped.dir, () => new WorkflowArbiter(capped.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(capped.job, resolveWith(capped))), 'held');
  assert.equal((await loaded(capped)).arbitrations, undefined);
  // A frozen fuse's calibrated Codex stop (median 30: 90) holds the same way, at exactly 90.
  const coverage = { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false };
  const fuse: FrozenBudgetFuse = {
    window_start: '2026-09-13T09:00:00.000Z', window_end: STARTED, coverage,
    providers: { claude: { median: null, warning: null, stop: null, reason: 'insufficient_samples', measured: 0 }, codex: { median: 30, warning: 60, stop: 90, reason: null, measured: 5 } },
  };
  const fused = await world(FACTORY, { fuse });
  await asRunner(fused.dir, async () => (await checkpointStore(fused.ports, fused.job)).amend((next) => Boolean((next.usage.codex_tokens.total = 90))));
  assert.equal(await asRunner(fused.dir, () => new WorkflowArbiter(fused.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(fused.job, resolveWith(fused))), 'held');
  assert.equal((await loaded(fused)).arbitrations, undefined);
  // The reservation's own admission: a settlement that lands after the admission read, before the
  // reservation's write (here while the checkouts are read), holds it with nothing reserved.
  const raced = await world(FACTORY, { fuse });
  const settleMeanwhile = async (): Promise<string[]> => {
    await (await checkpointStore(raced.ports, raced.job)).amend((next) => Boolean((next.usage.codex_tokens.total = 95)));
    return [];
  };
  assert.equal(await asRunner(raced.dir, () => new WorkflowArbiter(raced.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: settleMeanwhile }).arbitrate(raced.job, resolveWith(raced))), 'held');
  assert.deepEqual([(await loaded(raced)).arbitrations, (await loaded(raced)).usage.codex_tokens.total], [undefined, 95]);
  const mixed = await world(FACTORY, { fixVendor: 'codex' });
  assert.equal(await asRunner(mixed.dir, () => new WorkflowArbiter(mixed.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(mixed.job, resolveWith(mixed))), 'held');
  assert.equal(none.calls.length, 0);
  const declined = await world();
  assert.equal(await asRunner(declined.dir, () => new WorkflowArbiter(declined.ports, { session: sessions(answered(reply(null))), send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(declined.job, resolveWith(declined))), 'declined');
  const refused = await world();
  const risky: ArbiterReply = { ...MUST_FIX, payload: [{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'must_fix' }] };
  assert.equal(await asRunner(refused.dir, () => new WorkflowArbiter(refused.ports, { session: sessions(answered(risky)), send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(refused.job, resolveWith(refused))), 'held');
  for (const each of [declined, refused]) {
    const checkpoint = await loaded(each);
    assert.deepEqual([checkpoint.decision_requests![each.request.id]!.resolutions, (await each.core.jobs.read(each.job.workspace, 'T-1'))!.error?.code], [[], DECISION_REQUESTED]);
  }
});

test('an arbiter\'s Accept records exactly its waived findings as its risks, with each reason; the notice\'s channels are sent selectively and its recovery by sf serve takes the runner lock', async () => {
  const current = await world(FACTORY, { ledger: [ledgerEntry('R1', 'open', 'nit'), ledgerEntry('R2', 'open'), ledgerEntry('R3', 'escalated')] });
  const store = await checkpointStore(current.ports, current.job);
  // A cap request at iteration_limit, resolved by the arbiter with its notice, consumed and carried out (fixtures).
  const cap = requestOf(FACTORY, 'cap_reached', 'caps', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R1', 'R2'] }, ['stop', 'accept'], [], current.request.snapshot_digest, current.request.origin.attempt);
  const candidate: ArbiterReply = { decision: 'resolve', action: 'accept', payload: null, reason: 'Only a nit and a rare edge remain.', assessments: [narrowing('R1', { narrowing: false, reason: 'A nit.' }), narrowing('R2', { reason: 'Only on an empty list.' })] };
  const resolution = await asRunner(current.dir, async () => {
    await store.stageDecisionRequest(cap);
    await store.amend((next) => {
      next.arbitrations = { [cap.id]: { schema_version: 1, request_id: cap.id, attempts: [{
        n: 1, version: 1, receipt: { created_at: STARTED, request_id: cap.id, snapshot_digest: cap.snapshot_digest, head: null, vendor: 'codex' }, model: null, effort: null,
        started_at: STARTED, ended_at: STARTED, outcome: 'candidate', candidate, reason: '', usage: { codex_tokens: 9 }, resolution: null,
      }] } };
      return true;
    });
    const { resolution: made } = await store.resolveDecisionRequest({ requestId: cap.id, priorHead: null, action: 'accept', payload: null, actor: 'arbiter', at: STARTED, reason: candidate.reason }, (next, recorded) => {
      Object.assign(next.arbitrations![cap.id]!.attempts[0]!, { outcome: 'resolved', resolution: recorded.id });
      next.arbitration_notices = { [recorded.id]: arbitrationNotice(cap, recorded, candidate.reason, 1) };
    });
    await store.consumeDecisionResolution(cap.id, made.id);
    await store.markDecisionContinued(cap.id);
    return made;
  });
  // sf serve's recovery while the runner lock is held elsewhere does nothing; without it, it finishes the notice.
  let failNtfy = true;
  const selective = async (notice: { channels: Record<string, string> }) => {
    sent.push({ ...notice.channels });
    return { desktop: 'sent' as const, ntfy: failNtfy ? 'failed' as const : 'sent' as const };
  };
  sent.length = 0;
  await asRunner(current.dir, () => recoverArbitrationNotices(current.ports, current.job, selective));
  assert.equal(sent.length, 0);
  await recoverArbitrationNotices(current.ports, current.job, selective);
  const ledger = await current.core.jobs.readLedger(FACTORY, 'T-1');
  assert.deepEqual(ledger.map((each) => [each.id, each.status, each.settled?.by, each.settled?.reason, each.settled?.resolution]), [
    ['R1', 'accepted_risk', 'arbiter', 'A nit.', resolution.id], ['R2', 'accepted_risk', 'arbiter', 'Only on an empty list.', resolution.id], ['R3', 'escalated', undefined, undefined, undefined],
  ]);
  let notice = (await loaded(current)).arbitration_notices![resolution.id]!;
  assert.deepEqual([notice.event, notice.channels], ['appended', { desktop: 'sent', ntfy: 'failed' }]);
  // The failed channel is retried alone; the sent one is not sent again.
  failNtfy = false;
  await recoverArbitrationNotices(current.ports, current.job, selective);
  notice = (await loaded(current)).arbitration_notices![resolution.id]!;
  assert.deepEqual(notice.channels, { desktop: 'sent', ntfy: 'sent' });
  assert.deepEqual(sent.map((each) => [each.desktop, each.ntfy]), [['pending', 'pending'], ['sent', 'failed']]);
  await recoverArbitrationNotices(current.ports, current.job, selective);
  assert.equal(sent.length, 2);
  const events = (await readFile(current.core.jobs.eventsPath(FACTORY, 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"type":"workflow_arbitration"'));
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!).waived_ids, ['R1', 'R2']);
});

// The job's iteration 1 reviewed clean by Claude, as the review round captured it: its verified
// result and the round's capture (latestRound reads both).
async function cleanRound(current: World): Promise<void> {
  const scrub = new Redactor({ cwd: '/work/app', env: {}, secrets: [] });
  const iterationDir = current.core.jobs.iterationDir(current.job.workspace, 'T-1', 1);
  await mkdir(iterationDir, { recursive: true });
  const attempt = attemptId(STARTED);
  const metrics = metricsOf({ startedAt: STARTED, endedAt: STARTED, costUsd: 0.1, role: 'joint' }, scrub);
  await writeResultAt(join(iterationDir, 'review.json'), verdictResult('claude_review', 1, { items: [] } as never, 'claude', metrics, scrub, attempt));
  const path = canonicalResultPath('claude_review', 1, attempt)!;
  const status = (JSON.parse(await readFile(join(current.dir, path), 'utf8')) as { status: string }).status;
  const child = (eligibility: string, ref: { id: string; path: string } | null, childStatus: string | null) => ({ eligibility, origin: ref === null ? null : 'fresh', result_attempt: ref, status: childStatus, gap: null, findings: [], dropped: [] });
  await writeFile(join(iterationDir, 'review-round-20261212T100000000Z-0123abcd.json'), JSON.stringify({
    schema_version: 1, job_created_at: STARTED, iteration: 1, captured_at: STARTED, group_attempt: '20261212T100000000Z-0123abcd', place: 'joint',
    children: { claude_review: child('eligible', { id: attempt, path }, status), codex_gate: child('disabled', null, null) },
    policy: {}, ledger: { before: [], proposed: null }, classic: { kind: 'simplify', code: null, step: null },
  }));
}

// The simplification's offer at iteration 1 (no saved suggestions), offering Skip and Simplify.
const skipRequest = (digest: string, attempt: string, evidence: WorkflowDecisionRequestV1['evidence']): WorkflowDecisionRequestV1 =>
  requestOf(FACTORY, 'simplify_offered', 'simplify', { kind: 'simplify', attempt: 'a1', suggestions: 0, suggestions_sha256: canonicalSha256([]), waived_ids: [] }, ['skip', 'simplify'], [], digest, attempt, evidence);

test('an arbiter\'s native answer the workflow routes by no edge is held before its resolution is recorded, never pinned: the request still pending at its decision stop, the arbiter never launched again; the user\'s same answer is refused with nothing changed, another offered one goes through by its edge', async () => {
  const current = await world(FACTORY, { request: skipRequest });
  await cleanRound(current);
  const session = sessions(answered({ decision: 'resolve', action: 'skip', payload: null, reason: 'Only nits; skip.', assessments: [] }));
  const arbiter = new WorkflowArbiter(current.ports, { session, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts, jobDir: current.dir });
  const applied: unknown[] = [];
  const pinned: unknown[] = [];
  const classic = { apply: async (request: unknown) => { applied.push(request); return {}; }, resume: async () => undefined, recover: async () => undefined, stop: async () => undefined, idle: true };
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: FACTORY, ticket: 'T-1' }), async () => undefined);
  // Core's own pinning and continuation: a pin would be recorded at the native handler's first change.
  const dispatch = new WorkflowDispatch(classic, side, current.core.engine, async () => current.core.jobs.read(FACTORY, 'T-1'), (job, kind, work) => {
    pinned.push(kind);
    return current.core.pinOnFirstChange(job, kind, work);
  }, (job, key, work) => current.core.continueOnFirstChange(job, key, work), arbiter);
  await asRunner(current.dir, async () => {
    await dispatch.recover();
    await arbiter.settled();
  });
  // The fixture workflow declares no Accept edge (a Skip's): the native handler never ran, nothing was pinned.
  assert.deepEqual([applied, pinned], [[], []]);
  const job = (await current.core.jobs.read(FACTORY, 'T-1'))!;
  assert.deepEqual([job.state, job.error?.code, job.workflow_superseded], ['needs_human', DECISION_REQUESTED, undefined]);
  const checkpoint = await loaded(current);
  const entry = checkpoint.decision_requests![current.request.id]!;
  const attempt = checkpoint.arbitrations![current.request.id]!.attempts[0]!;
  // Nothing recorded or consumed: the request stays the user's, pending as staged.
  assert.deepEqual([attempt.outcome, attempt.resolution, entry.resolutions, entry.consumed, entry.continued, checkpoint.superseded], ['held', null, [], null, false, undefined]);
  assert.match(attempt.reason, /declares no edge for the arbiter's answer/);
  assert.deepEqual(pendingRequests(checkpoint.decision_requests).map((each) => each.request.id), [current.request.id]);
  // Looked at again (a recovery, a new runner): held, no replay, no launch.
  await asRunner(current.dir, async () => {
    await dispatch.recover();
    await arbiter.settled();
  });
  assert.deepEqual([applied.length, pinned.length, session.calls.length], [0, 0, 1]);
  assert.equal(await asRunner(current.dir, () => new WorkflowArbiter(current.ports, { session: sessions(), send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(current.job, resolveWith(current))), 'held');
  // The user's Skip has no route either: refused, no file of the job changed.
  const answer = (action: string) => asRunner(current.dir, () => dispatch.apply({ kind: 'resolve_decision', request: current.request.id, head: null, action, payload: null, reason: 'Mine.', actor: 'user' }));
  const files = () => Promise.all(['workflow.checkpoint.json', 'ledger.json', 'job.json', 'events.jsonl'].map((name) => readFile(join(current.dir, name), 'utf8')));
  const before = await files();
  await assert.rejects(answer('skip'), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && error.message.startsWith('The workflow engine has no route for Skip here. Nothing was changed.'));
  assert.deepEqual(await files(), before);
  // Simplify, which the arbiter may never answer, is recorded as theirs and takes its edge, no native command run and no pin.
  await answer('simplify');
  const simplified = await loaded(current);
  assert.deepEqual(simplified.decision_requests![current.request.id]!.resolutions.map((each) => [each.actor, each.action]), [['user', 'simplify']]);
  assert.deepEqual([simplified.position.stepId, simplified.superseded, applied, pinned], ['fix', undefined, [], []]);
});

test('sf serve\'s start gives a runner to the arbiter\'s answer consumed and not carried out, at the hold or its own stop; the runner repeats it without a launch; a user\'s such answer is not the arbiter\'s', async () => {
  const current = await world();
  const store = await checkpointStore(current.ports, current.job);
  // A runner that ended after the arbiter's resolution was consumed, before its continuation ran.
  await asRunner(current.dir, async () => {
    await store.amend((next) => {
      next.arbitrations = { [current.request.id]: { schema_version: 1, request_id: current.request.id, attempts: [{
        n: 1, version: 1, receipt: { created_at: STARTED, request_id: current.request.id, snapshot_digest: current.request.snapshot_digest, head: null, vendor: 'codex' }, model: null, effort: null,
        started_at: STARTED, ended_at: STARTED, outcome: 'candidate', candidate: MUST_FIX, reason: '', usage: { codex_tokens: 5 }, resolution: null,
      }] } };
      return true;
    });
    const { resolution } = await store.resolveDecisionRequest({ requestId: current.request.id, priorHead: null, action: MUST_FIX.action!, payload: MUST_FIX.payload, actor: 'arbiter', at: STARTED, reason: MUST_FIX.reason }, (next, recorded) => {
      Object.assign(next.arbitrations![current.request.id]!.attempts[0]!, { outcome: 'resolved', resolution: recorded.id });
      next.arbitration_notices = { [recorded.id]: arbitrationNotice(current.request, recorded, MUST_FIX.reason, 1) };
    });
    await consumeAnswer(current.job, store, (await store.load())!, (await store.snapshot())!.payload.workflow, current.request, 'settle_findings', resolution.id, true);
  });
  assert.equal(pendingRequests((await loaded(current)).decision_requests).length, 0);
  assert.equal(await arbitrationOutstanding(current.ports, current.job), true);
  // At the request's own stop (a classic route's answer before the pickup restores the hold): still the arbiter's.
  const atStop = { ...current.job, error: { code: current.request.stop_code, message: 'x' } };
  assert.equal(await arbitrationOutstanding(current.ports, atStop), true);
  const none = sessions();
  assert.equal(await asRunner(current.dir, () => new WorkflowArbiter(current.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(current.job, resolveWith(current))), 'resolved');
  const entry = (await loaded(current)).decision_requests![current.request.id]!;
  assert.deepEqual([none.calls.length, entry.resolutions.length, entry.continued], [0, 1, true]);
  assert.equal(await arbitrationOutstanding(current.ports, current.job), false);
  // The user's answer consumed and not carried out is the user's pickup, never the arbiter's.
  const user = await world();
  const userStore = await checkpointStore(user.ports, user.job);
  await asRunner(user.dir, async () => {
    const { resolution } = await userStore.resolveDecisionRequest({ requestId: user.request.id, priorHead: null, action: 'rerun_review', payload: null, actor: 'user', at: STARTED, reason: 'Mine.' });
    await userStore.consumeDecisionResolution(user.request.id, resolution.id);
  });
  assert.equal(await arbitrationOutstanding(user.ports, user.job), false);
});

// The Fix round limit reached at iteration 1 with R1, an open nit, the only waiver.
const limitRequest = (digest: string, attempt: string, evidence: WorkflowDecisionRequestV1['evidence']): WorkflowDecisionRequestV1 =>
  requestOf(FACTORY, 'cap_reached', 'caps', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R1'] }, ['stop', 'accept'], [], digest, attempt, evidence);

test('a failed tests run, the latest, vetoes the arbiter\'s Accept before any launch: the request held', async () => {
  const vetoed = await world(FACTORY, { request: limitRequest, ledger: [ledgerEntry('R1', 'open', 'nit')] });
  await cleanRound(vetoed);
  await writeFile(join(vetoed.dir, 'tests-1.json'), JSON.stringify({ command: 'npm test', started_at: STARTED, ended_at: STARTED, duration_ms: 1, exit_code: 1, timed_out: false, outcome: 'failed', output: '', output_truncated: false }));
  const none = sessions();
  assert.equal(await asRunner(vetoed.dir, () => new WorkflowArbiter(vetoed.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(vetoed.job, resolveWith(vetoed))), 'held');
  assert.equal(none.calls.length, 0);
});

// The delivery floor's job, as the Fix round limit leaves it at its decision stop: the workspace's checkout on main
// (no test command), the job's worktree with the Implementer's change reviewed clean, the classic template's caps bound
// in arbiter mode, the limit's request staged.
async function floorJob(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  // The workspace's checkout on main and the job's worktree on its branch with the Implementer's change, as MR preparation reads them.
  const repo = join(root, 'repo');
  const worktree = join(root, 'worktrees', 'T-1');
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  const target = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', 'T-1-x', worktree, 'main');
  await writeFile(join(worktree, 'a.txt'), 'the change\n');
  const config = {
    stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true, codexPath: '/opt/codex' }, maxIterations: 3, gateMaxRounds: 5,
    claudePath: undefined, model: undefined, reviewModel: 'claude-x', reviewEffort: 'high', codexModel: 'gpt-x', codexEffort: 'medium', sensitivePaths: [],
  } as unknown as Config;
  // The workspace as the gate reads it: no test command.
  const resolveWorkspace = async (): Promise<Workspace> => ({ name: FACTORY, readCheckout: repo, workCheckout: repo }) as Workspace;
  const core = new Core(config, resolveWorkspace, () => undefined, '', {});
  const created = {
    workspace: FACTORY, ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: target, target_commit: target, worktree,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'awaiting_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(created);
  const dir = core.jobs.dir(FACTORY, 'T-1');
  // The classic template the factory runs, its cap decisions bound in arbiter mode (the Implementer
  // Claude's: Codex's gate action arbitrates).
  const classic = buildWorkflow('classic', await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8')).workflow;
  const caps = { category_handler: 'cap_reached', mode: 'arbiter', rule_version: 'v1', actions: { stop: 'stop', accept: 'accept' }, arbitration: { actions: ['accept'], disputed_vendors: { claude: 'codex_gate', codex: 'claude_review' } } };
  const workflow = { ...classic, bindings: { ...classic.bindings, decisions: { caps } } } as EffectiveWorkflow;
  const payload = { schema_version: 1, template_id: 'classic', workflow, required_check_ids: ['tests'], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } } as unknown as WorkflowSnapshotV1;
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest, payload }, null, 2)}\n`));
  await core.jobs.writeLedger(FACTORY, 'T-1', [ledgerEntry('R1', 'open', 'nit')]);
  const ports = { store: core, locks: core, settings: core };
  const current: World = { core, job: created, dir, ports, request: undefined as never };
  // Iteration 1 as the Implementer's turn published it (its change, a.txt), reviewed clean by Claude.
  await core.jobs.writeIteration(FACTORY, 'T-1', {
    report: 'Done.', patch: Buffer.from('diff --git a/a.txt b/a.txt\n'),
    meta: { iteration: 1, started_at: STARTED, ended_at: STARTED, denials: [], changed_files: [{ path: 'a.txt', added: 1, removed: 0 }], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null },
  });
  await cleanRound(current);
  // The checkpoint as the Fix round limit leaves it: the Implementer's verified result bound to
  // implement, the review round's attempt completed with findings (the cursor there), the request
  // staged at it.
  current.request = await asRunner(dir, async () => {
    const store = await checkpointStore(ports, created);
    const start = { stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} };
    // The facts the earlier gates recorded for this workspace (gateFacts): no test command, no e2e.
    const facts = { tests_configured: false, e2e_configured: false, review_enabled: true, claude_review_eligible: true, gate_eligible: true, simplify_due: false };
    await store.initialize(start, { facts, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    const implement = (await store.beginAttempt(start, STARTED, ['claude'])).position.attempt!;
    const id = attemptId(STARTED);
    const written = await recordImplementerResult(dir, questionResult(id, 1, STARTED, null));
    const ref = { attempt: id, path: written.path, step: 'implementer' as const, iteration: 1, sha256: written.sha256 };
    await store.bindResult(implement, { adapterAttempt: id, resultRef: ref });
    await store.completeAttempt({ stepId: 'implement', attempt: implement, status: 'pass', findings: [] }, {});
    await store.stageDecision('fixture:review', { source: { ...start, attempt: implement }, findings: [], iterationDelta: 0, kind: 'advance', to: 'review_round', rule: { kind: 'sequential' } } as never);
    await store.applyDecision('fixture:review');
    const review = (await store.beginAttempt({ stepId: 'review_round', attempt: null, iterations: 0, edgeUses: {} }, STARTED, [])).position.attempt!;
    await store.completeAttempt({ stepId: 'review_round', attempt: review, status: 'findings', findings: [{ severity: 'major', path: 'src/a.ts', line: 1, text: 'A finding the Fix rounds did not settle.', source: 'codex' }] }, {});
    const made = limitRequest(digest, review, [{ path: ref.path, sha256: ref.sha256 }]);
    await store.stageDecisionRequest(made);
    return made;
  });
  current.job = await core.transition(created, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: `Waiting for a decision: sf decision list ${FACTORY} T-1` });
  return { root, repo, worktree, git, target, config, resolveWorkspace, core, dir, current };
}

// What the floor leaves of an arbiter's Accept carried by the classic template's stock edge, never pinned: the edge's
// continuation carried out, the required tests check settled unavailable, the job never at preparing_mr, nothing
// committed or pushed.
async function heldAtFloor(floor: Awaited<ReturnType<typeof floorJob>>): Promise<void> {
  const { core, dir, current, git, worktree, repo, target } = floor;
  const checkpoint = await loaded(current);
  assert.deepEqual(Object.entries(checkpoint.continuations ?? {}).filter(([key]) => key.startsWith('command:accept:')).map(([, record]) => [record.route, typeof record.continued_at]), [['workflow', 'string']]);
  assert.equal(checkpoint.results.tests?.status, 'needs_human');
  const job = (await core.jobs.read(FACTORY, 'T-1'))!;
  assert.deepEqual([job.state, job.workflow_superseded, checkpoint.superseded], ['needs_human', undefined, undefined]);
  const states = (await readFile(core.jobs.eventsPath(FACTORY, 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"state":{')).map((line) => (JSON.parse(line) as { state: { to: string } }).state.to);
  assert.equal(states.includes('preparing_mr'), false);
  assert.deepEqual([checkpoint.results.mr_text, checkpoint.results.evidence, checkpoint.results.commit], [undefined, undefined, undefined]);
  assert.equal((await readdir(dir)).some((name) => name.startsWith('mr.result-')), false);
  assert.deepEqual([git(worktree, 'rev-parse', 'T-1-x'), job.prepared_commit, job.mr_attempts, job.mr, git(repo, 'remote')], [target, null, 0, null, '']);
}

test('the delivery floor refuses an arbiter\'s Accept on the path the factory runs: the runner\'s Execution takes the classic template\'s stock edge, never pinned, into its native Accept (control, acceptGateInRunner, prepareMr), whose prepare gate holds it at the required tests check (no test command): never preparing_mr, nothing committed or pushed', async () => {
  const { root, repo, worktree, git, target, config, resolveWorkspace, core, dir, current } = await floorJob('sf-arbiter-floor-');
  const session = sessions(answered({ decision: 'resolve', action: 'accept', payload: null, reason: 'A nit remains.', assessments: [narrowing('R1', { narrowing: false, reason: 'A nit.' })] }));
  // The job's runner as sf run builds it: the whole Execution (its dispatch, Core's pin and continuation, the
  // classic work control.apply hands the Accept to), on the workflow engine, the arbiter with the fixture session.
  const execution = new Execution(config, resolveWorkspace, () => undefined, '', {
    runner: { workspace: FACTORY, ticket: 'T-1' }, engine: () => 'workflow', arbiter: { session, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts },
  });
  const errors: unknown[] = [];
  const logged = console.error;
  const env = { config: process.env.SF_CONFIG_DIR, envFile: process.env.SF_ENV_FILE };
  // The guard's terms read from the test's own config folder, no auth.env.
  Object.assign(process.env, { SF_CONFIG_DIR: join(root, 'config'), SF_ENV_FILE: '' });
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    await asRunner(dir, async () => {
      await execution.recover();
      // The arbiter works in the runner (not idle) until its Accept and its continuation are done.
      for (const deadline = Date.now() + 30_000; !execution.idle; await new Promise((resolve) => setTimeout(resolve, 20))) {
        assert.ok(Date.now() < deadline, 'the arbiter did not finish');
      }
    });
  } finally {
    console.error = logged;
    for (const [key, value] of [['SF_CONFIG_DIR', env.config], ['SF_ENV_FILE', env.envFile]] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
  assert.deepEqual(errors, []);
  // The arbiter resolved; its Accept went through the classic template's stock edge into the native
  // Accept, never pinned: prepareMr passed its guard and target checks and recorded the Accept's
  // override (onAccepted, just before its prepare gate), and the floor's gate refused to go on.
  const checkpoint = await loaded(current);
  assert.equal(session.calls.length, 1);
  const override = await core.jobs.readGateOverride(FACTORY, 'T-1', 1);
  const unapplied = override === undefined || typeof override.unapplied === 'string' ? override?.unapplied : override.unapplied.map((item) => item.id);
  assert.deepEqual([override?.code, unapplied], ['iteration_limit', ['R1']]);
  const entry = checkpoint.decision_requests![current.request.id]!;
  assert.deepEqual([entry.resolutions[0]!.actor, entry.continued], ['arbiter', true]);
  assert.deepEqual(Object.entries(checkpoint.continuations ?? {}).filter(([key]) => key.startsWith('command:accept:')).map(([, record]) => [record.route, typeof record.continued_at]), [['workflow', 'string']]);
  // The stock edge took the cursor into MR preparation; the required tests check settled unavailable
  // there (no test command) and the join held: the job never entered preparing_mr, the run stays the workflow's.
  assert.equal(checkpoint.results.tests?.status, 'needs_human');
  const job = (await core.jobs.read(FACTORY, 'T-1'))!;
  assert.deepEqual([job.state, job.workflow_superseded, checkpoint.superseded], ['needs_human', undefined, undefined]);
  const states = (await readFile(core.jobs.eventsPath(FACTORY, 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"state":{')).map((line) => (JSON.parse(line) as { state: { to: string } }).state.to);
  assert.equal(states.includes('preparing_mr'), false);
  // Nothing past the floor began: no MR text, no evidence, no commit; no delivery result.
  assert.deepEqual([checkpoint.results.mr_text, checkpoint.results.evidence, checkpoint.results.commit], [undefined, undefined, undefined]);
  assert.equal(Object.values(checkpoint.attempts).some((attempt) => attempt.stepId === 'commit'), false);
  assert.equal((await readdir(dir)).some((name) => name.startsWith('mr.result-')), false);
  // Nothing committed or pushed: the branch still at the target, no prepared commit, no MR attempt, no remote.
  assert.deepEqual([git(worktree, 'rev-parse', 'T-1-x'), job.prepared_commit, job.mr_attempts, job.mr, git(repo, 'remote')], [target, null, 0, null, '']);
  await execution.stop();
});

test('an arbiter\'s Accept whose runner was cut after its stop was restored, before its workflow route began: the pickup resumes it through the classic template\'s stock edge and its checks (the floor holds it), never the native command pinned, with no new launch', async () => {
  const floor = await floorJob('sf-arbiter-resume-');
  const { config, resolveWorkspace, core, dir, current } = floor;
  const store = await checkpointStore(current.ports, current.job);
  const candidate = reply('accept', null, [narrowing('R1', { narrowing: false, reason: 'A nit.' })]);
  // The runner that ended: the arbiter's resolution recorded and consumed with its journaled classic-route
  // continuation, the continuation's stop restored in its journal; then the cut, before the route began.
  await asRunner(dir, async () => {
    await store.amend((next) => {
      next.arbitrations = { [current.request.id]: { schema_version: 1, request_id: current.request.id, attempts: [{
        n: 1, version: 1, receipt: { created_at: STARTED, request_id: current.request.id, snapshot_digest: current.request.snapshot_digest, head: null, vendor: 'codex' }, model: null, effort: null,
        started_at: STARTED, ended_at: STARTED, outcome: 'candidate', candidate, reason: '', usage: { codex_tokens: 5 }, resolution: null,
      }] } };
      return true;
    });
    const { resolution } = await store.resolveDecisionRequest({ requestId: current.request.id, priorHead: null, action: 'accept', payload: null, actor: 'arbiter', at: STARTED, reason: candidate.reason }, (next, recorded) => {
      Object.assign(next.arbitrations![current.request.id]!.attempts[0]!, { outcome: 'resolved', resolution: recorded.id });
      next.arbitration_notices = { [recorded.id]: arbitrationNotice(current.request, recorded, candidate.reason, 1) };
    });
    const original_stop = { code: current.request.stop_code, message: current.request.stop_message ?? 'The Fix round limit.' };
    await store.consumeDecisionResolution(current.request.id, resolution.id, undefined, { action: 'accept', original_stop, continued_at: null, intent: { iteration: 1, effects: [] }, route: 'classic' });
    const job = (await core.jobs.read(FACTORY, 'T-1'))!;
    const resolved = await current.ports.locks.locked(() => continueWith(current.ports, continuationsOf(current), job, store, current.request, resolution, { request_id: current.request.id, resolution_id: resolution.id, state: job.state }));
    assert.equal(resolved.classic?.kind, 'accept');
  });
  const cut = await loaded(current);
  assert.deepEqual(Object.keys(cut.continuations ?? {}).filter((key) => key.startsWith('command:')), []);
  assert.equal((await core.jobs.read(FACTORY, 'T-1'))!.error?.code, current.request.stop_code);
  // The pickup: a new runner's recovery, its arbiter's session never called.
  const none = sessions();
  const execution = new Execution(config, resolveWorkspace, () => undefined, '', {
    runner: { workspace: FACTORY, ticket: 'T-1' }, engine: () => 'workflow', arbiter: { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts },
  });
  const errors: unknown[] = [];
  const logged = console.error;
  const env = { config: process.env.SF_CONFIG_DIR, envFile: process.env.SF_ENV_FILE };
  Object.assign(process.env, { SF_CONFIG_DIR: join(floor.root, 'config'), SF_ENV_FILE: '' });
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    await asRunner(dir, async () => {
      await execution.recover();
      for (const deadline = Date.now() + 30_000; !execution.idle; await new Promise((resolve) => setTimeout(resolve, 20))) {
        assert.ok(Date.now() < deadline, 'the pickup did not finish');
      }
    });
  } finally {
    console.error = logged;
    for (const [key, value] of [['SF_CONFIG_DIR', env.config], ['SF_ENV_FILE', env.envFile]] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
  assert.deepEqual(errors, []);
  assert.equal(none.calls.length, 0);
  // Resumed through the workflow's stock edge (its continuation carried out) and held by the floor's check.
  await heldAtFloor(floor);
  const checkpoint = await loaded(current);
  const key = `decision:${checkpoint.decision_requests![current.request.id]!.consumed}`;
  assert.equal(checkpoint.decision_requests![current.request.id]!.continued, true);
  // The decision's journal holds only its restored stop: no pin, no native command run in it.
  assert.deepEqual(checkpoint.continuations![key]!.intent!.effects.map((effect) => `${effect.kind}:${effect.selector}`), ['job_write:restore_stop']);
  const override = await core.jobs.readGateOverride(FACTORY, 'T-1', 1);
  assert.equal(override?.code, 'iteration_limit');
  await execution.stop();
});

test('a registry that cannot be read launches nothing and reserves no attempt', async () => {
  const current = await world();
  const none = sessions();
  const arbiter = new WorkflowArbiter(current.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: async () => Promise.reject(new FactoryError('registry_invalid', 'The registry is not valid.')) });
  await assert.rejects(asRunner(current.dir, () => arbiter.arbitrate(current.job, resolveWith(current))), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid');
  assert.deepEqual([none.calls.length, (await loaded(current)).arbitrations], [0, undefined]);
});

test('a Skip is barred before any launch when the latest Claude review is not clean; the runner\'s stop before a launch starts the session cancelled', async () => {
  const unclean = await world(FACTORY, { request: skipRequest });
  const none = sessions();
  assert.equal(await asRunner(unclean.dir, () => new WorkflowArbiter(unclean.ports, { session: none, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts }).arbitrate(unclean.job, resolveWith(unclean))), 'held');
  assert.equal(none.calls.length, 0);
  const stopped = await world();
  const late = sessions(async (input) => {
    assert.equal(input.signal.aborted, true);
    return failed('cancelled', { codex_tokens: 0 });
  });
  const arbiter = new WorkflowArbiter(stopped.ports, { session: late, send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  arbiter.cancel();
  assert.equal(await asRunner(stopped.dir, () => arbiter.arbitrate(stopped.job, resolveWith(stopped))), 'interrupted');
  assert.equal(late.calls.length, 1);
});

test('a gate waiver takes the status of the entry it settles: one reopening a contested or escalated entry holds, and the ledger\'s risks never change such an entry', () => {
  const contested = ledgerEntry('R1', 'contested', 'major');
  const item: ReviewItem = { path: 'src/a.ts', problem: 'Again.', expected: 'x', severity: 'major', reopens: 'R1' };
  const id = gateItemId(1, item);
  const request = requestOf(FACTORY, 'cap_reached', 'caps', { kind: 'cap', code: 'gate_rounds', limit: 3, used: 3, waived_ids: [id] }, ['stop', 'accept']);
  const gate = { reviewer: 'codex', verdict: 'fix', items: [item], accepted_sensitive: [] } as unknown as Parameters<typeof findWaived>[2];
  for (const status of ['contested', 'escalated', 'user_fix'] as const) {
    const waived = findWaived(request, [{ ...contested, status }], gate, 1);
    assert.equal(waived[0]!.status, status);
    assert.equal(checkCandidate(workflowOf(), facts(request, { waived }), reply('accept', null, [narrowing(id)])).ok, false, status);
  }
  // Reopening an accepted risk, or naming none: the waiver may be the arbiter's.
  assert.equal(findWaived(request, [{ ...contested, status: 'accepted_risk' }], gate, 1)[0]!.status, 'accepted_risk');
  assert.equal(findWaived(request, [], gate, 1)[0]!.status, 'gate');
  const kept = arbiterRisks({ ledger: [contested], waivedIds: [id, 'R1'], gateItems: [item], iteration: 1, reasons: new Map(), resolution: 'f'.repeat(64), note: 'n', at: STARTED });
  assert.deepEqual(kept.ledger, [contested]);
  assert.deepEqual([...kept.ids.entries()], [[id, 'R1'], ['R1', 'R1']]);
});

test('an Accept\'s written risks are the arbiter\'s as soon as its resolution is consumed, though its continuation has not finished; the rest, the event with each ledger ID and the notification follow the continuation', async () => {
  const note = 'Accepted over review_churn in iteration 1.';
  const gateItem: ReviewItem = { path: 'src/g.ts', problem: 'A gate nit.', expected: 'x', severity: 'nit' };
  const gateId = gateItemId(1, gateItem);
  const current = await world(FACTORY, { ledger: [ledgerEntry('R1', 'accepted_risk', 'major', { settled: { decision: 'accept', note, at: STARTED } }), ledgerEntry('R2', 'open', 'nit')] });
  await mkdir(current.core.jobs.iterationDir(FACTORY, 'T-1', 1), { recursive: true });
  await current.core.jobs.writeGate(FACTORY, 'T-1', 1, { reviewer: 'codex', verdict: 'fix', summary: 's', items: [gateItem], accepted_sensitive: [] } as never);
  const store = await checkpointStore(current.ports, current.job);
  const cap = requestOf(FACTORY, 'cap_reached', 'caps', churn(['R1', 'R2', gateId]), ['stop', 'accept'], [], current.request.snapshot_digest, current.request.origin.attempt);
  const candidate: ArbiterReply = { decision: 'resolve', action: 'accept', payload: null, reason: 'Nits and a rare edge.', assessments: [narrowing('R1'), narrowing('R2'), narrowing(gateId)] };
  const resolution = await asRunner(current.dir, async () => {
    await store.stageDecisionRequest(cap);
    const { resolution: made } = await store.resolveDecisionRequest({ requestId: cap.id, priorHead: null, action: 'accept', payload: null, actor: 'arbiter', at: STARTED, reason: candidate.reason }, (next, recorded) => {
      next.arbitrations = { [cap.id]: { schema_version: 1, request_id: cap.id, attempts: [{
        n: 1, version: 1, receipt: { created_at: STARTED, request_id: cap.id, snapshot_digest: cap.snapshot_digest, head: null, vendor: 'codex' }, model: null, effort: null,
        started_at: STARTED, ended_at: STARTED, outcome: 'resolved', candidate, reason: '', usage: { codex_tokens: 9 }, resolution: recorded.id,
      }] } };
      next.arbitration_notices = { [recorded.id]: arbitrationNotice(cap, recorded, candidate.reason, 1) };
    });
    await store.consumeDecisionResolution(cap.id, made.id);
    return made;
  });
  // Consumed, its continuation cut off: only R1 (written by the classic Accept) is attributed; no event, no notification.
  sent.length = 0;
  await recoverArbitrationNotices(current.ports, current.job, sender);
  let ledger = await current.core.jobs.readLedger(FACTORY, 'T-1');
  assert.deepEqual(ledger.map((each) => [each.id, each.status, each.settled?.by]), [['R1', 'accepted_risk', 'arbiter'], ['R2', 'open', undefined]]);
  assert.deepEqual([(await loaded(current)).arbitration_notices![resolution.id]!.event, sent.length], ['pending', 0]);
  assert.equal((await readFile(current.core.jobs.eventsPath(FACTORY, 'T-1'), 'utf8').catch(() => '')).includes('workflow_arbitration'), false);
  // Carried out: every waived finding attributed, the gate nit as a new entry; the event and the notice name each ledger ID.
  await asRunner(current.dir, () => store.markDecisionContinued(cap.id));
  await recoverArbitrationNotices(current.ports, current.job, sender);
  ledger = await current.core.jobs.readLedger(FACTORY, 'T-1');
  assert.deepEqual(ledger.map((each) => [each.id, each.status, each.settled?.by]), [['R1', 'accepted_risk', 'arbiter'], ['R2', 'accepted_risk', 'arbiter'], ['R3', 'accepted_risk', 'arbiter']]);
  const notice = (await loaded(current)).arbitration_notices![resolution.id]!;
  assert.deepEqual([notice.event, notice.ledger_ids, sent.length], ['appended', { R1: 'R1', R2: 'R2', [gateId]: 'R3' }, 1]);
  const event = (await readFile(current.core.jobs.eventsPath(FACTORY, 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"type":"workflow_arbitration"')).map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(event.map((each) => each.ledger_ids), [{ R1: 'R1', R2: 'R2', [gateId]: 'R3' }]);
});

test('an arbiter\'s Accept held for a sibling, carried out by the user\'s answer, whose native Accept fails after writing a risk: the dispatch propagates the failure and attributes only that risk; the event and the notification wait', async () => {
  const capOf = (digest: string, attempt: string, evidence: WorkflowDecisionRequestV1['evidence']): WorkflowDecisionRequestV1 =>
    requestOf(FACTORY, 'cap_reached', 'caps', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R1', 'R2'] }, ['stop', 'accept'], [], digest, attempt, evidence);
  // The Accept, which leads, has its edge; the settlement beside it is applied in place and needs none.
  const current = await world(FACTORY, { request: capOf, routed: ['accept'], ledger: [ledgerEntry('R1', 'open', 'nit'), ledgerEntry('R2', 'open', 'nit'), ledgerEntry('R3', 'contested')] });
  const cap = current.request;
  const dispute = requestOf(FACTORY, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R3'] }, ['settle_findings', 'rerun_review'], ['R3'], cap.snapshot_digest, cap.origin.attempt, cap.evidence);
  const candidate: ArbiterReply = { decision: 'resolve', action: 'accept', payload: null, reason: 'Two nits.', assessments: [narrowing('R1', { narrowing: false, reason: 'A nit.' }), narrowing('R2', { narrowing: false, reason: 'Another nit.' })] };
  const store = await checkpointStore(current.ports, current.job);
  // The arbiter's Accept recorded with its notice, held for the dispute (unconsumed).
  const resolution = await asRunner(current.dir, async () => {
    await store.stageDecisionRequest(dispute);
    const { resolution: made } = await store.resolveDecisionRequest({ requestId: cap.id, priorHead: null, action: 'accept', payload: null, actor: 'arbiter', at: STARTED, reason: candidate.reason }, (next, recorded) => {
      next.arbitrations = { [cap.id]: recordOf({ ...attemptFor(cap, null, 'proposed'), outcome: 'resolved', candidate, resolution: recorded.id }) };
      next.arbitration_notices = { [recorded.id]: arbitrationNotice(cap, recorded, candidate.reason, 1) };
    });
    return made;
  });
  // The native Accept writes R1's risk as the classic Accept does, then fails.
  const failure = new Error('The Accept failed after its first write.');
  const classic = { ...fixtureClassic, apply: async () => {
    const ledger = await current.core.jobs.readLedger(FACTORY, 'T-1');
    await current.core.jobs.writeLedger(FACTORY, 'T-1', ledger.map((entry) => (entry.id === 'R1' ? { ...entry, status: 'accepted_risk' as const, settled: { decision: 'accept' as const, note: acceptNote('iteration_limit', 1), at: STARTED } } : entry)));
    throw failure;
  } };
  const side = sideOf(current, {
    command: async () => ({ kind: 'continue', key: 'fixture:accept' }),
    classicRefused: (job: Job, requestId: string) => current.ports.locks.locked(() => classicRouteEnded(current.ports, job, requestId)),
    classicContinued: async () => assert.fail('the Accept failed: nothing continued'),
  });
  const arbiter = new WorkflowArbiter(current.ports, { session: sessions(), send: sender, bwrapPath: '/usr/bin/bwrap', checkouts: noCheckouts });
  const dispatch = new WorkflowDispatch(classic, side, () => 'workflow', () => current.core.jobs.read(FACTORY, 'T-1'), undefined, undefined, arbiter);
  sent.length = 0;
  const answer = { kind: 'resolve_decision' as const, request: dispute.id, head: null, action: 'settle_findings', payload: [{ id: 'R3', choice: 'must_fix' }], reason: 'Mine.', actor: 'user' as const };
  await assert.rejects(asRunner(current.dir, () => dispatch.apply(answer)), (error: unknown) => error === failure);
  const checkpoint = await loaded(current);
  assert.deepEqual([checkpoint.decision_requests![cap.id]!.consumed, checkpoint.decision_requests![cap.id]!.continued], [resolution.id, false]);
  const ledger = await current.core.jobs.readLedger(FACTORY, 'T-1');
  assert.deepEqual(ledger.map((each) => [each.id, each.status, each.settled?.by, each.settled?.reason]), [['R1', 'accepted_risk', 'arbiter', 'A nit.'], ['R2', 'open', undefined, undefined], ['R3', 'user_fix', undefined, undefined]]);
  const notice = checkpoint.arbitration_notices![resolution.id]!;
  assert.deepEqual([notice.event, notice.channels, sent.length, (await arbitrationEvents(current)).length], ['pending', { desktop: 'pending', ntfy: 'pending' }, 0, 0]);
});

// The MR text a fake Implementer turn writes at MR preparation.
const mrText = (header: string): string => [
  header, '', '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');

test('sf settle fix reopens a risk the arbiter accepted at ready_for_human_review: the entry user_fix, its Fix runs at once, both settlements in the History; any other settlement there is refused', async () => {
  const env = await newEnv('arbiter-reopen', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'arbiter-reopen-repo', false);
  await putTask(env, repo, 'A-1', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/A-1.mr.md': mrText('feat(A-1): Greet the reader') }, text: 'prepared' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | The reader now. |' },
    { write: { '.software-factory/A-1.mr.md': mrText('feat(A-1): Greet the reader') }, text: 'prepared again' },
  ]);
  const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'A-1' });
    await waitFor(served, 'A-1', 'ready_for_human_review', 1);
    // A risk the arbiter accepted (as its notice's finishing writes it), and one the user accepted.
    const jobs = new JobStore(env.state);
    const by = { decision: 'accept' as const, note: 'Accepted over review_churn in iteration 1.', at: STARTED };
    await jobs.writeLedger('app', 'A-1', [
      ledgerEntry('R1', 'accepted_risk', 'major', { path: 'README.md', problem: 'It greets the world.', settled: { ...by, by: 'arbiter', reason: 'Only a rare edge.', resolution: 'f'.repeat(64) } }),
      ledgerEntry('R2', 'accepted_risk', 'major', { settled: by }),
    ]);
    await jobs.appendEvent('app', 'A-1', { ts: STARTED, iteration: 1, type: 'workflow_arbitration', resolution_id: 'f'.repeat(64), request_id: 'e'.repeat(64), category: 'cap_reached', action: 'accept', waived_ids: ['R1'], reason: 'Only a rare edge.' });
    const refused = await runCli(env, ['settle', 'app', 'A-1', 'R2', 'fix']);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr + refused.stdout, /R2 is no risk the arbiter accepted/);
    assert.notEqual((await runCli(env, ['settle', 'app', 'A-1', 'R1', 'accept'])).code, 0);
    const settled = await runCli(env, ['settle', 'app', 'A-1', 'R1', 'fix', 'Greet', 'the', 'reader.']);
    assert.equal(settled.code, 0, settled.stderr);
    await waitFor(served, 'A-1', 'ready_for_human_review', 2);
    const task = await readFile(join(repo, '.software-factory', 'A-1.md'), 'utf8');
    // R1 was asked in this iteration's Fix already (asked 1): the reopened entry is carried all the same.
    assert.match(task, /## Fix 1\n\nReview by the user: The user reopened R1, a risk the arbiter accepted, to fix\.\n\n1\. \[R1, major\] `README\.md`: It greets the world\..* The user decided: fix\. Greet the reader\./);
    const ledger = await jobs.readLedger('app', 'A-1');
    assert.deepEqual(ledger.map((each) => [each.id, each.status]), [['R1', 'fixed'], ['R2', 'accepted_risk']]);
    // The History keeps the arbiter's Accept and the user's reopening.
    const log = (await readFile(jobs.eventsPath('app', 'A-1'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(log.filter((each) => each.type === 'workflow_arbitration').map((each) => each.waived_ids), [['R1']]);
    assert.deepEqual(log.filter((each) => each.action === 'settle').map((each) => [each.id, each.decision]), [['R1', 'fix']]);
  } finally {
    await stop(served);
  }
});

// A review's or a gate's verdict with these findings, each [path, more], and an Implementer turn that writes README.md.
const found = (...items: Array<[string, Record<string, unknown>?]>) => ({
  output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items: items.map(([path, more]) => ({ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity: 'major', ...more })), accepted_sensitive: [] },
});
const turnOf = (greeting: string, ...rows: string[]) => ({ write: { 'README.md': `${greeting}\n` }, text: rows.map((row) => `| ${row} |`).join('\n') });
const drafted = (ticket: string) => ({ write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Greet the reader`) }, text: 'prepared' });

// A job claimed on the workflow engine, at its stop of the code or, without one, ready, with a risk
// the arbiter accepted in iteration 1 in the ledger (id) and its acceptance in the log.
async function acceptedOnWorkflow(name: string, ticket: string, id: string, options: { code?: string; turns: unknown[]; reviews: unknown[]; gates?: unknown[]; extra?: Record<string, string> }) {
  const env = await newEnv(name, { ...(options.gates === undefined ? { SF_REVIEW: 'on' } : gateEnv()), ...options.extra });
  const engines = join(env.state, 'workspace-engines');
  await mkdir(engines, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, ticket, 'Greet the reader');
  await script(env, options.turns);
  await reviewScript(env, options.reviews);
  await (options.gates === undefined ? undefined : codexScript(env, options.gates));
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket });
    const job = await waitFor(served, ticket, options.code === undefined ? 'ready_for_human_review' : 'needs_human');
    assert.equal(job.error?.code, options.code);
    await until('the runner to end', async () => !(await exists(lockPath(jobs.dir('app', ticket)))));
    const risk = ledgerEntry(id, 'accepted_risk', 'major', {
      path: 'README.md', problem: 'It greets the world.', settled: { decision: 'accept', note: 'Accepted over review_churn in iteration 1.', at: STARTED, by: 'arbiter', reason: 'Only a rare edge.', resolution: 'f'.repeat(64) },
    });
    await jobs.writeLedger('app', ticket, [...(await jobs.readLedger('app', ticket)).filter((entry) => entry.id !== id), risk]);
    await jobs.appendEvent('app', ticket, { ts: STARTED, iteration: 1, type: 'workflow_arbitration', resolution_id: 'f'.repeat(64), request_id: 'e'.repeat(64), category: 'cap_reached', action: 'accept', waived_ids: [id], reason: 'Only a rare edge.' });
    return { env, jobs, served, iteration: (await jobs.read('app', ticket))!.iteration };
  } catch (error) {
    await stop(served);
    throw error;
  }
}

// sf settle fix of the risk, taken with its answer; the prompt of the one message it became.
async function reopenedBy(current: Awaited<ReturnType<typeof acceptedOnWorkflow>>, ticket: string, id: string): Promise<string> {
  const settled = await runCli(current.env, ['settle', 'app', ticket, id, 'fix', 'Greet', 'the', 'reader.']);
  assert.equal(settled.code, 0, settled.stdout + settled.stderr);
  assert.match(settled.stdout, /state: working/);
  assert.match(settled.stdout, /status: user_fix/);
  await waitFor(current.served, ticket, 'ready_for_human_review', current.iteration + 1);
  const log = await eventsOf(current.env, ticket);
  // The arbiter's Accept, the user's settlement and the message, each once; the run stays on its workflow.
  assert.deepEqual(log.filter((each) => each.type === 'workflow_arbitration').map((each) => each.waived_ids), [[id]]);
  assert.deepEqual(log.filter((each) => each.type === 'user_action').map((each) => [each.action, each.id, each.decision]), [['settle', id, 'fix'], ['say', undefined, undefined]]);
  assert.equal((await current.jobs.read('app', ticket))!.workflow_superseded, undefined);
  const [prompt, ...others] = log.filter((each) => typeof each.prompt === 'string' && each.say !== undefined).map((each) => String(each.prompt));
  assert.deepEqual(others, []);
  return prompt!;
}

const reopenedPrompt = (id: string, iteration: number): string =>
  `The user reopened ${id}, a risk the arbiter accepted, to fix.\n\nFix this finding, and answer it in the Report's \`## Fix ${iteration} items\` table, as for a Fix section:\n- [${id}, major] \`README.md\`: It greets the world.`;

test('on the workflow engine, sf settle fix reopens a risk the arbiter accepted at ready_for_human_review as a message: its turn has the finding with the note, the Report answers it and the job gets ready again; a risk the user accepted is refused', async () => {
  const current = await acceptedOnWorkflow('reopen-ready', 'A-1', 'R1', { turns: [turnOf('hello world'), drafted('A-1'), turnOf('hello reader', 'R1 | fixed | The reader now.'), drafted('A-1')], reviews: [found(), found()] });
  const { env, jobs, served } = current;
  try {
    const own = ledgerEntry('R2', 'accepted_risk', 'major', { settled: { decision: 'accept', note: 'Mine.', at: STARTED } });
    await jobs.writeLedger('app', 'A-1', [...await jobs.readLedger('app', 'A-1'), own]);
    const refused = await runCli(env, ['settle', 'app', 'A-1', 'R2', 'fix']);
    assert.equal(refused.code, 1);
    assert.ok(refused.stderr.includes('R2 is no risk the arbiter accepted: sf settle needs needs_human; the job is ready_for_human_review.'), refused.stderr);
    const prompt = await reopenedBy(current, 'A-1', 'R1');
    assert.ok(prompt.startsWith(reopenedPrompt('R1', 1)), prompt);
    assert.match(prompt, /The user decided: fix\. Greet the reader\./);
    assert.deepEqual((await jobs.readLedger('app', 'A-1')).map((each) => [each.id, each.status, each.asked]), [['R1', 'fixed', 1], ['R2', 'accepted_risk', 1]]);
  } finally {
    await stop(served);
  }
});

test('on the workflow engine, sf settle fix reopens a risk the arbiter accepted at a review_churn stop: its turn has the finding with the note, the Report answers it and the job gets ready', async () => {
  // The gate's finding is contested, and the Fix is blamed for what the gate finds next.
  const current = await acceptedOnWorkflow('reopen-churn', 'A-1', 'R1', {
    code: 'review_churn', reviews: [found(), found(), found()], gates: [found(['README.md']), found(['b.txt', { problem: 'The Fix broke b.', caused_by: 'R1' }]), found()],
    turns: [turnOf('hello world'), turnOf('hello all', 'R1 | contested | The reader is checked at README.md:1'), turnOf('hello reader', 'R1 | fixed | The reader now.'), drafted('A-1')],
  });
  try {
    assert.equal(current.iteration, 2);
    const prompt = await reopenedBy(current, 'A-1', 'R1');
    assert.ok(prompt.startsWith(reopenedPrompt('R1', 2)), prompt);
    assert.match(prompt, /The user decided: fix\. Greet the reader\./);
    const reopened = (await current.jobs.readLedger('app', 'A-1')).find((entry) => entry.id === 'R1')!;
    assert.deepEqual([reopened.status, reopened.asked, reopened.response, reopened.settled?.by], ['fixed', 2, 'The reader now.', undefined]);
  } finally {
    await stop(current.served);
  }
});

test('on the workflow engine, sf settle fix of a risk the arbiter accepted at the Fix round limit: the turn has it once, among the findings the limit held back', async () => {
  const current = await acceptedOnWorkflow('reopen-limit', 'A-1', 'R9', {
    code: 'iteration_limit', reviews: [found(['README.md']), found(['a.txt']), found()], extra: { SF_MAX_ITERATIONS: '1' },
    turns: [turnOf('hello world'), turnOf('hello all', 'R1 | fixed | Done.'), turnOf('hello reader', 'R2 | fixed | Done.', 'R9 | fixed | The reader now.'), drafted('A-1')],
  });
  try {
    const prompt = await reopenedBy(current, 'A-1', 'R9');
    assert.ok(prompt.startsWith('The user reopened R9, a risk the arbiter accepted, to fix.\n\nThe factory held back Fix 2 at the Fix round limit.'), prompt);
    assert.deepEqual([...prompt.matchAll(/^- \[(R\d+), major\]/gm)].map(([, id]) => id), ['R2', 'R9']);
    assert.match(prompt, /^- \[R9, major\] `README\.md`: It greets the world\..* The user decided: fix\. Greet the reader\.$/m);
    assert.ok(!prompt.includes('Fix this finding,'), 'no second note');
    assert.deepEqual((await current.jobs.readLedger('app', 'A-1')).map((each) => [each.id, each.status]), [['R1', 'fixed'], ['R2', 'fixed'], ['R9', 'fixed']]);
  } finally {
    await stop(current.served);
  }
});

test('on the workflow engine, a reopening whose message the workflow answers with a stop of its own reopens nothing: the settlement answers accepted_risk', async () => {
  const risk = ledgerEntry('R1', 'accepted_risk', 'major', { settled: { decision: 'accept', note: 'n', at: STARTED, by: 'arbiter', reason: 'Rare.', resolution: 'f'.repeat(64) } });
  const { core } = await world('app', { ledger: [risk, ledgerEntry('R2', 'escalated')] });
  const asked: unknown[] = [];
  const control = { request: async (...args: unknown[]) => (asked.push(args), { state: 'needs_human', decision: 'cost_cap' }) };
  const reviews = new ReviewsPart(core, core, core, core, core, core, { control } as unknown as ReviewsPeers);
  assert.deepEqual(await reviews.settle('app', 'T-1', 'R1', 'fix', 'Greet the reader.'), { state: 'needs_human', id: 'R1', status: 'accepted_risk', waiting: ['R2'] });
  assert.deepEqual(asked, [['app', 'T-1', { kind: 'say', message: 'The user reopened R1, a risk the arbiter accepted, to fix.', reopens: { id: 'R1', note: 'Greet the reader.' } }]]);
});
