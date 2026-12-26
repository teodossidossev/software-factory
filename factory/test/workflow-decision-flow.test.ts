// A workflow job's decision request from its stop to its continuation
// (src/execution/workflow-decisions.ts) on Core's ports, with fixture bindings: an evaluator-counted
// cap bound to cap_reached stages exactly one durable request offering Stop alone and one
// decision_requested event before the job's state changes; every other stop is deferred and keeps
// its native stop, as do unbound and unproved stops. The trusted user alone resolves, only at the stop;
// Stop aborts once, a repeat is a receipt; a deferred answer is refused before any write. The fixture proof of the deferred categories, the declared Settle and Rerun
// (below the engine's entry points), the pickup's holds and the pending-decision refusal of every
// job mutation across the transports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { COMMANDS, type Serve } from '../src/commands.js';
import type { Config } from '../src/config.js';
import type { DashboardActions } from '../src/dashboard.js';
import { POST_ROUTES } from '../src/dashboard-routes.js';
import { FactoryError } from '../src/errors.js';
import { Execution } from '../src/execution.js';
import { HOOK_FAILED } from '../src/workflow-hook-checkpoint.js';
import { Core } from '../src/execution/core.js';
import {
  acceptWaivedIds, answerRoute, classicRouteEnded, consumeAnswer, consumeTriage, DECISION_REQUESTED, decisionMessage, decisionRequestFor, evidenceFor, gateItemId, holdDecisionLock, issueDecisionAuthority, listDecisions, refusePendingDecision, requestHold, resolveDecision,
  restoreDecisionHold, resumeDecisions,
} from '../src/execution/workflow-decisions.js';
import { DECISIONS_FILE, type DecisionNote } from '../src/decision-records.js';
import { journaledJobWrite, journaledLedger, withJournal } from '../src/execution/continuation-journal.js';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { callSocket } from '../src/ipc.js';
import { JobStore, TERMINAL_STATES } from '../src/jobs.js';
import { sayBindingOf } from '../src/execution/continuation-effects.js';
import { WorkflowDispatch, type WorkflowSide } from '../src/execution/workflow-dispatch.js';
import type { ContinuationRecord } from '../src/workflow-checkpoint-schema.js';
import { checkpointStore, pinClassic, servePickup, validateRecovery, WorkflowRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { questionResult, recordImplementerResult, turnResult } from '../src/implementer-results.js';
import { dismissShownComments } from '../src/last-review-choices.js';
import type { GateRecord, Job } from '../src/jobs.js';
import { writeGateOverride, writeSkip } from '../src/execution/review-result-hooks.js';
import type { LedgerEntry } from '../src/ledger.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import type { Workspace } from '../src/registry.js';
import { canonicalResultPath, commandClassic, readCommandAttempt, recordDeliveryResult, writeResultAt } from '../src/review-result-store.js';
import { attemptId, commandResult, deliveryResult, lastReviewResult, metricsOf, simplifyResult, verdictResult } from '../src/review-results.js';
import { enqueue, heldSay, lockPath, sayDelivered, sayMarker, sayScope, takeRequest } from '../src/runner.js';
import { classicRunGone, continuationScope, workflowStop } from '../src/execution/workflow-dispatch.js';
import { guardedReplay } from '../src/execution/workflow-dispatch-pickup.js';
import { pickUpContinuations, unreconciled } from '../src/execution/workflow-continuations.js';
import type { BoundResultRef, WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { positionOf, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { admittedOrStopped, budgetStopNow, publishBudgetStop, publishRefusedRound, refuseOverBudget, settleDetached, settledBeforeStop, settleParkedRound, stepUsage } from '../src/execution/workflow-budget.js';
import { admitStockLaunch, admittedLaunch, launchOrStop } from '../src/execution/workflow-stock-launch.js';
import { continueCommandChecks } from '../src/execution/workflow-command-adapters.js';
import { roundReviewers } from '../src/execution/workflow-dispatch-hooks.js';
import { attemptSessions, pendingOf, settleSessions } from '../src/execution/workflow-sessions.js';
import { attemptStart } from '../src/goals-records.js';
import { chainAdmission, stampImplementerTurn } from '../src/execution/implementer-adapter.js';
import { budgetEventId } from '../src/workflow-budget.js';
import type { RoundDeps } from '../src/execution/review-round.js';
import type { DeltaReads } from '../src/review-delta.js';
import { recordPublishedResult } from '../src/review-result-store.js';
import { BudgetRefusal, budgetOf, settleUsage } from '../src/workflow-checkpoint-budget.js';
import { offersFor } from '../src/workflow-decision-policy.js';
import { type DecisionBinding, LIMIT_NAMES } from '../src/workflow-schema.js';
import {
  batchId, confirmedResolution, type DecisionBatchMember, type DecisionCause, type DecisionRequestEntry, requestId, settleItems, type WorkflowDecisionBatchV1, type WorkflowDecisionRequestV1, type WorkflowDecisionResolution,
} from '../src/workflow-decision-records.js';
import { dispatchBudgetStop, evaluateCommand, type WorkflowDecision } from '../src/workflow-evaluator.js';
import { contextOf } from '../src/workflow-recovery.js';
import { canonicalSha256, fuseSnapshotBytes, readWorkflowSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import type { FrozenBudgetFuse } from '../src/workflow-budget.js';
import { buildWorkflow } from '../src/workflow.js';
import { atHeldStep, heldFrom, heldPreparation, heldRoundGoOn, publishHold, refusalProved, REFUSALS_DIR, rerunHeldRound, roundHold, sandboxHold, sandboxStopMessage } from '../src/execution/agent-holds.js';
import { type ArbiterOptions, type ArbiterSession, arbitrationOutstanding, gatherFacts, WorkflowArbiter } from '../src/execution/workflow-arbiter.js';
import { replayTriage, triageSettlement } from '../src/execution/workflow-last-review-triage.js';
import { ARBITER_RULES, ARBITER_RULES_VERSION, arbiterAuthority, arbitrationNotice, checkCandidate, currentProposal, parseReply, triageProblem } from '../src/workflow-arbiter.js';
import { WorkflowSteps } from '../src/execution/workflow-dispatch-steps.js';
import { shownLastReview } from '../src/last-review-choices.js';
import { holdTriage, TRIAGE_BINDING, type TriageWorld, triageWorld } from './support/triage-world.js';
import { recordSettle } from '../src/user-actions.js';
import type { SettleItem } from '../src/workflow-decision-policy.js';
import { type Admit, confirmBatch, freezeDecisionBatches, offerFollowUp, recordedReceipt, replayConfirmed, separateDecision } from '../src/execution/workflow-confirmation.js';
import { noAnswerRoute, settleMember } from '../src/execution/workflow-decision-continue.js';
import { DECISION_ANSWERS, DECISION_COMMANDS } from '../src/decision-commands.js';
import { readConfirmation, readWorkflowConfirmation } from '../src/workflow-confirmation.js';
import { agentLaunchFor } from '../src/execution/workflow-agent-launch.js';
import { type AgentHold, AUTH_REFRESH_INSTRUCTION, type SandboxRefusal, WORKFLOW_AUTH_REFRESH_REQUIRED, WORKFLOW_SANDBOX_STOP } from '../src/execution/workflow-agent-launch.js';
import { stepHandler } from '../src/execution/workflow-dispatch-adapters.js';
import { evidenceIntact } from '../src/workflow-decision-records.js';
import { STOPS } from '../src/stops.js';
import { saveRegistry } from '../src/registry.js';
import { jobEngine } from '../src/execution/workflow-dispatch.js';
import { call, git, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, task, waitFor, wholeFlow } from './support/harness.js';
import { freePort } from './support/fake-tunnel.js';
import { exists, until } from './support/pause.js';

wholeFlow();

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const BINDINGS = {
  caps: { category_handler: 'cap_reached', mode: 'human', rule_version: 'v1', actions: { stop: 'stop', accept: 'accept' } },
  simplify: { category_handler: 'simplify_offered', mode: 'human', rule_version: 'v1', actions: { skip: 'skip', simplify: 'simplify' } },
  disputes: { category_handler: 'reviewer_dispute', mode: 'human', rule_version: 'v1', actions: { settle_findings: 'settle_findings', rerun_review: 'rerun_review' } },
  infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } },
};
const STARTED = '2026-12-12T10:00:00.000Z';
const SUGGESTION = { path: 'src/a.ts', what: 'w', why: 'y', saves_lines: 3, ledger_ids: [] };
const WAITING = 'Waiting for a decision: sf decision list app T-1';
const PENDING = 'A decision is pending: sf decision list app T-1';

type World = { core: Core; job: Job; dir: string; root: string; config: Config; ports: WorkflowPorts };

// A workflow job awaiting review on Core's ports (the engine its claim froze), its snapshot frozen
// with the decision bindings given and its checkpoint at step a. The snapshot names the limits a claim
// resolves that its workflow holds; not with named false, as one frozen before they were on that list.
async function world(decisions: Record<string, unknown> | null = BINDINGS, extra: Record<string, unknown> = {}, fuse?: FrozenBudgetFuse, named = true): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-decision-flow-'));
  roots.push(root);
  const config = { stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const resolve = async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  };
  const core = new Core(config, resolve, () => undefined, '', {});
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'awaiting_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } }, ...(decisions === null ? {} : { decisions }) },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] }, ...extra,
  };
  const { workflow } = buildWorkflow('mini', JSON.stringify(template));
  const resolved = LIMIT_NAMES.filter((name) => named && workflow.limits[name] !== undefined);
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, ...(resolved.length > 0 ? { resolved_limits: resolved } : {}) };
  const raw = Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`);
  // fuse: an opted-in claim's frozen fuse (its template opts in: limits.calibrated_budget).
  await writeWorkflowSnapshot(dir, fuse === undefined ? raw : fuseSnapshotBytes(raw, fuse));
  const ports = { store: core, locks: core, settings: core };
  await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    await store.initialize({ stepId: 'a', attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  });
  return { core, job, dir, root, config, ports };
}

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

type ProofStep = 'claude_review' | 'clean_review' | 'simplify' | 'tests' | 'commit' | 'implementer';

// A unified result of the step written as its adapter writes it (a review with findings, the
// simplification's offer, an unavailable test run, a passing commit): its bound reference.
async function resultOf(current: World, step: ProofStep, attempt = attemptId(STARTED)): Promise<BoundResultRef> {
  const scrub = new Redactor({ cwd: '/work/app', env: {}, secrets: [] });
  const iterationDir = current.core.jobs.iterationDir('app', 'T-1', 1);
  await mkdir(iterationDir, { recursive: true });
  const metrics = metricsOf({ startedAt: STARTED, endedAt: STARTED, costUsd: 0.1, role: 'joint' }, scrub);
  if (step === 'implementer') {
    const written = await recordImplementerResult(current.dir, questionResult(attempt, 1, STARTED, null));
    return { attempt, path: written.path, step, iteration: 1, sha256: written.sha256 };
  }
  if (step === 'clean_review') {
    await writeResultAt(join(iterationDir, 'review.json'), verdictResult('claude_review', 1, { items: [] } as never, 'claude', metrics, scrub, attempt));
    const path = canonicalResultPath('claude_review', 1, attempt)!;
    return { attempt, path, step: 'claude_review', iteration: 1, sha256: createHash('sha256').update(await readFile(join(current.dir, path))).digest('hex') };
  }
  if (step === 'commit') {
    const written = (await recordDeliveryResult(current.dir, deliveryResult('commit', 1, { status: 'pass', reason: null }, { startedAt: STARTED, endedAt: STARTED }, attempt)))!;
    return { ...written, step, iteration: 1, sha256: createHash('sha256').update(await readFile(join(current.dir, written.path))).digest('hex') };
  }
  const [classic, result] = step === 'claude_review'
    ? [join(iterationDir, 'review.json'), verdictResult('claude_review', 1, { items: [{ path: 'src/a.ts', problem: 'p', expected: 'e', severity: 'major' }] } as never, 'claude', metrics, scrub, attempt)]
    : step === 'simplify'
      ? [join(iterationDir, 'simplify.json'), simplifyResult(1, [SUGGESTION], 'claude', metrics, scrub, attempt)]
      : [commandClassic(current.dir, 'tests', 1), commandResult('tests', 1, { status: 'needs_human', reason: 'could not run', classicReason: null, reusedFrom: null }, { evidence: [], omissions: [], exclusions: [] }, { startedAt: STARTED, endedAt: STARTED }, undefined, attempt)];
  await writeResultAt(classic, result);
  const path = canonicalResultPath(step, 1, attempt)!;
  return { attempt, path, step, iteration: 1, sha256: createHash('sha256').update(await readFile(join(current.dir, path))).digest('hex') };
}

// The cursor's attempt completed with a bound result of the step; the stop decision of reason.
async function proved(current: World, step: ProofStep, reason: Extract<WorkflowDecision, { kind: 'needs_human' }>['reason'] = { code: 'result_needs_human' }): Promise<Extract<WorkflowDecision, { kind: 'needs_human' }>> {
  const attempt = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const begun = (await store.beginAttempt({ stepId: 'a', attempt: null, iterations: 2, edgeUses: {} }, STARTED, ['claude'])).position.attempt!;
    const ref = await resultOf(current, step);
    await store.bindResult(begun, { adapterAttempt: ref.attempt, resultRef: ref });
    await store.completeAttempt({ stepId: 'a', attempt: begun, status: 'findings', findings: [{ severity: 'major', path: 'src/a.ts', line: 1, text: 'A finding.', source: 'claude' }] }, {});
    return begun;
  });
  return { source: { stepId: 'a', attempt, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: 'a', reason };
}

const capStop: Extract<WorkflowDecision, { kind: 'needs_human' }> = {
  source: { stepId: 'a', attempt: null, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: 'a', reason: { code: 'iteration_cap', cap: 2, edgeId: 'loop', edgeIndex: 0 },
};
const refusedWith = (code: string, message?: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === code && (message === undefined || error.message === message);
const entry = (id: string, status: LedgerEntry['status']): LedgerEntry => ({
  id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'src/a.ts', problem: `Problem ${id}.`, expected: `Expected ${id}.`, status, response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
});
const continuations = { publish: async (job: Job) => job };
const checkpointBytes = (current: World): Promise<Buffer> => readFile(join(current.dir, 'workflow.checkpoint.json'));
// The job's checkpoint, ledger, job state and event log, byte for byte (null: no such file).
const jobFiles = (current: World): Promise<Array<Buffer | null>> => Promise.all(['workflow.checkpoint.json', 'ledger.json', 'job.json', 'events.jsonl'].map((name) => readFile(join(current.dir, name)).catch(() => null)));

// The workflow's edges for commands at step a's completed attempt, each taken at the status given: proved's result
// has findings, so an edge at findings is the route of the command's answer and one at pass reads the command and misses.
const edges = (at: Readonly<Record<string, 'findings' | 'pass'>>): Record<string, unknown> => ({
  facts: Object.keys(at).map((command) => `command_${command}`),
  transitions: Object.entries(at).map(([command, status]) => ({ id: command, from: { node: 'a', status }, to: 'a', when: { fact: `command_${command}`, equals: true }, cap: 2 })),
});

// An answer that the frozen workflow has no route for is refused, named so in the refusal, before anything of it is
// recorded: no file of the job changes, so its request stays as it was and the run is not pinned.
async function refusedUnrouted(current: World, name: string, answered: () => Promise<unknown>, label = name): Promise<void> {
  const before = await jobFiles(current);
  await assert.rejects(answered(), refusedWith('invalid_state', `The workflow engine has no route for ${name} here. Nothing was changed. Choose another answer, or start again with the files: sf abort app T-1, then sf restart app T-1 --keep-files.`), label);
  assert.deepEqual(await jobFiles(current), before, label);
}

// The session's record of a Say handed on: a user prompt with the message, recorded with its marker
// (runner.ts's sayMarker: the request's ID, and the continuation's that sent it), then the session's message.
async function sessionGot(current: World, id: string, key: string | undefined, message = 'Look again.'): Promise<void> {
  const queuedAt = Number(id.slice(0, 15));
  await writeFile(current.core.jobs.eventsPath('app', 'T-1'), `${JSON.stringify({ ts: new Date(queuedAt + 5).toISOString(), iteration: 2, prompt: `${message}\n\nRules.`, by: 'user', say: sayMarker(id, key) })}\n${JSON.stringify({ ts: new Date(queuedAt + 6).toISOString(), iteration: 2, message: { type: 'system' } })}\n`, { flag: 'a' });
}

// The decision_requested events of the job's log.
async function requestEvents(current: World): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>).filter((record) => record.type === 'decision_requested');
}

// The stop staged (twice: inert the second time) and published; the job as written.
async function stopWith(current: World, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, error: { code: string; message: string }): Promise<{ published: { code: string; message: string } | undefined; job: Job }> {
  const published = await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, decision, error));
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, decision, error));
  const job = await current.core.transition(current.job, 'needs_human', 'verdict', published ?? error);
  return { published, job };
}

// A request of a deferred category staged as a fixture (below the engine's entry points: production
// stages none yet), its evidence the cursor's proof; the job held at decision_requested.
async function fixtureRequest(current: World, category: WorkflowDecisionRequestV1['category'], binding: keyof typeof BINDINGS, cause: DecisionCause, allowed: string[], requiredIds: string[] = []): Promise<{ request: WorkflowDecisionRequestV1; job: Job }> {
  const store = await checkpointStore(current.ports, current.job);
  const checkpoint = (await store.load())!;
  const evidence = await evidenceFor(current.ports, current.job, checkpoint, cause, false);
  assert.ok(evidence !== undefined, 'the fixture is proved');
  const fields = {
    workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: (await store.snapshot())!.digest,
    origin: { step_id: checkpoint.position.stepId, attempt: checkpoint.position.attempt, iterations: checkpoint.counters.iterations }, cause,
  };
  const request: WorkflowDecisionRequestV1 = {
    schema_version: 1, id: requestId(fields), ...fields, category, binding, mode: 'human', offers: offersFor(BINDINGS[binding] as DecisionBinding, allowed, requiredIds), evidence, requested_at: STARTED,
    stop_code: cause.kind === 'simplify' ? 'simplify_offered' : cause.kind === 'last_review_comments' || cause.kind === 'follow_up' ? cause.kind : cause.code,
  };
  await asRunner(current.dir, () => store.stageDecisionRequest(request));
  const job = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  return { request, job };
}

test('an evaluator-counted cap bound to cap_reached stages exactly one durable request offering Stop alone and one event before the stop; its frozen limit and counter or usage; every mode holds for the user', async () => {
  const cases: Array<{ reason: Extract<WorkflowDecision, { kind: 'needs_human' }>['reason']; code: string; cause: DecisionCause; mode: string }> = [
    { reason: { code: 'iteration_cap', cap: 2, edgeId: 'loop', edgeIndex: 0 }, code: 'iteration_limit', cause: { kind: 'cap', code: 'iteration_cap', limit: 2, used: 2, waived_ids: [] }, mode: 'human' },
    { reason: { code: 'edge_cap', cap: 3, edgeId: 'review_fix', edgeIndex: 0 }, code: 'iteration_limit', cause: { kind: 'cap', code: 'edge_cap', limit: 3, used: 0, waived_ids: [] }, mode: 'propose' },
    // The usage is the checkpoint's own total (no attempt used any in this fixture).
    { reason: { code: 'cost_cap', usage: 'claude_usd' }, code: 'workflow_cost_cap', cause: { kind: 'cap', code: 'cost_cap', limit: 1, used: 0, waived_ids: [] }, mode: 'arbiter' },
    // A cost stop since the budget fuse: its effective cap (a calibrated one below the absolute) and the measured total it names.
    {
      reason: { code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: 0.95, effective_cap: 0.9, source: 'calibrated' }, code: 'workflow_cost_cap',
      cause: { kind: 'cap', code: 'cost_cap', limit: 0.9, used: 0.95, waived_ids: [] }, mode: 'human',
    },
  ];
  for (const each of cases) {
    const arbitration = each.mode === 'human' ? {} : { arbitration: { actions: ['stop'], disputed_vendors: { claude: 'review', codex: 'think' } } };
    const bindings = { caps: { ...BINDINGS.caps, mode: each.mode, ...arbitration } };
    const extra = {
      limits: { iterations: null, cost_usd: 1, codex_tokens: null },
      ...(each.mode === 'human' ? {} : { bindings: { executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } }, actions: { think: { executor: 'claude', handler: 'think' }, review: { executor: 'codex', handler: 'review' } }, decisions: bindings } }),
    };
    const current = await world(bindings, extra);
    const { published, job } = await stopWith(current, { ...capStop, reason: each.reason }, { code: each.code, message: 'The classic stop.' });
    assert.deepEqual(published, { code: DECISION_REQUESTED, message: WAITING }, each.code);
    assert.deepEqual([job.state, job.error], ['needs_human', { code: DECISION_REQUESTED, message: WAITING }]);
    const listed = await listDecisions(current.ports, job);
    assert.deepEqual(listed.map((item) => [item.category, item.head, item.offers]), [['cap_reached', null, [{ action: 'stop', payload: { type: 'null' } }]]], each.reason.code);
    const staged = (await (await checkpointStore(current.ports, job)).load())!.decision_requests![listed[0]!.id]!;
    assert.deepEqual([staged.request.cause, staged.request.mode, staged.request.binding, staged.request.evidence, staged.request.stop_code, staged.head, staged.consumed, staged.resolutions, staged.continued],
      [each.cause, each.mode, 'caps', [], each.code, null, null, [], false]);
    assert.deepEqual((await requestEvents(current)).map((event) => [event.request_id, event.category, event.head, event.stop_code, typeof event.ts, event.iteration]), [[listed[0]!.id, 'cap_reached', null, each.code, 'string', 1]]);
  }
});

test('a native stop without its own proof, unbound and unproved stops keep their native stop and stage nothing', async () => {
  // The pre-review gate budget (never a request); a simplification offer whose suggestions bind no
  // published result; a dispute with no contested entry; a check stop proved by another check's run.
  const deferred: Array<[ProofStep, string]> = [['claude_review', 'gate_budget'], ['simplify', 'simplify_offered'], ['claude_review', 'review_disputed'], ['tests', 'e2e_unavailable']];
  for (const [step, code] of deferred) {
    const current = await world();
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated'), entry('R2', 'open')]);
    const decision = await proved(current, step);
    assert.equal(await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, decision, { code, message: 'm' })), undefined, code);
    assert.deepEqual(await asRunner(current.dir, () => requestHold(current.ports, current.job, { code, message: 'native' })), { code, message: 'native' }, code);
    assert.deepEqual([await listDecisions(current.ports, current.job), await requestEvents(current)], [[], []], code);
  }
  // An escalation proved by the owned Implementer result, its escalated ledger entry exactly: staged as
  // a dispute offering Settle (of R1 alone) and Rerun, through requestHold too.
  const escalated = await world();
  await escalated.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated'), entry('R2', 'open')]);
  await proved(escalated, 'implementer');
  assert.deepEqual(await asRunner(escalated.dir, () => requestHold(escalated.ports, escalated.job, { code: 'escalated', message: 'native' })), { code: DECISION_REQUESTED, message: decisionMessage(escalated.job) });
  const [dispute] = await listDecisions(escalated.ports, escalated.job);
  assert.deepEqual([dispute?.category, dispute?.offers.map((offer) => offer.action), dispute?.offers[0]?.payload], ['reviewer_dispute', ['settle_findings', 'rerun_review'], { type: 'array', required_ids: ['R1'], choices: ['accept_risk', 'must_fix'] }]);
  assert.equal((await requestEvents(escalated)).length, 1);
  for (const decisions of [null, { caps: { ...BINDINGS.caps, actions: { accept: 'accept' } } }]) {
    const unbound = await world(decisions);
    assert.equal(await asRunner(unbound.dir, () => decisionRequestFor(unbound.ports, unbound.job, capStop, { code: 'iteration_limit', message: 'm' })), undefined);
    assert.deepEqual(await listDecisions(unbound.ports, unbound.job), []);
  }
  // A cost cap without a frozen limit, and a cap whose cursor's bound result no longer reads back.
  const limitless = await world();
  assert.equal(await asRunner(limitless.dir, () => decisionRequestFor(limitless.ports, limitless.job, { ...capStop, reason: { code: 'cost_cap', usage: 'codex_tokens' } }, { code: 'workflow_cost_cap', message: 'm' })), undefined);
  const unproved = await world();
  const decision = await proved(unproved, 'claude_review', capStop.reason);
  const ref = (await (await checkpointStore(unproved.ports, unproved.job)).load())!.attempts[decision.source.attempt!]!.resultRef!;
  await writeFile(join(unproved.dir, ref.path), '{}');
  assert.equal(await asRunner(unproved.dir, () => decisionRequestFor(unproved.ports, unproved.job, decision, { code: 'iteration_limit', message: 'm' })), undefined);
  assert.deepEqual(await listDecisions(unproved.ports, unproved.job), []);
});

test('a cap at a completed attempt binds the attempt\'s verified results as its evidence; changed or linked evidence refuses the answer before anything is written', async () => {
  for (const tamper of ['changed', 'linked'] as const) {
    const current = await world();
    const decision = await proved(current, 'claude_review', capStop.reason);
    const { job } = await stopWith(current, decision, { code: 'iteration_limit', message: 'm' });
    const [pending] = await listDecisions(current.ports, job);
    const loaded = (await (await checkpointStore(current.ports, job)).load())!;
    const staged = loaded.decision_requests![pending!.id]!.request;
    const { path } = loaded.attempts[decision.source.attempt!]!.resultRef!;
    assert.deepEqual(staged.evidence, [{ path, sha256: createHash('sha256').update(await readFile(join(current.dir, path))).digest('hex') }]);
    const bytes = await readFile(join(current.dir, path));
    await rm(join(current.dir, path));
    if (tamper === 'changed') {
      await writeFile(join(current.dir, path), Buffer.concat([bytes, Buffer.from(' ')]));
    } else {
      await writeFile(join(current.root, 'copy.json'), bytes);
      await symlink(join(current.root, 'copy.json'), join(current.dir, path));
    }
    const before = await checkpointBytes(current);
    await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, job, { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'r', actor: 'user' }),
      refusedWith('invalid_state', 'The evidence the decision request was made on has changed.')));
    assert.deepEqual(await checkpointBytes(current), before, tamper);
  }
});

test('fixture proof: the cursor\'s attempt and its joined children read back verified; the cause\'s own result is required', async () => {
  const sha = canonicalSha256([SUGGESTION]);
  const causes: Array<[ProofStep, DecisionCause, boolean]> = [
    ['claude_review', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: [] }, true],
    ['clean_review', { kind: 'cap', code: 'gate_rounds', limit: 3, used: 3, waived_ids: [] }, false],
    ['claude_review', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1'] }, true],
    ['clean_review', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1'] }, false],
    ['implementer', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, true],
    ['claude_review', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, false],
    ['simplify', { kind: 'simplify', attempt: 'x', suggestions: 1, suggestions_sha256: sha, waived_ids: [] }, true],
    ['commit', { kind: 'simplify', attempt: 'x', suggestions: 1, suggestions_sha256: sha, waived_ids: [] }, false],
    ['tests', { kind: 'infrastructure', code: 'tests_unavailable' }, true],
    ['tests', { kind: 'infrastructure', code: 'e2e_unavailable' }, false],
    ['commit', { kind: 'infrastructure', code: 'tests_unavailable' }, false],
  ];
  for (const [step, cause, proves] of causes) {
    const current = await world();
    const decision = await proved(current, step);
    const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
    const evidence = await evidenceFor(current.ports, current.job, checkpoint, cause, false);
    assert.equal(evidence !== undefined, proves, `${step} ${JSON.stringify(cause)}`);
    if (proves) {
      assert.deepEqual(evidence, [{ path: checkpoint.attempts[decision.source.attempt!]!.resultRef!.path, sha256: checkpoint.attempts[decision.source.attempt!]!.resultRef!.sha256 }]);
    }
  }
  // A joined child's result is evidence too: its proof counts, its broken bytes leave the stop unproved.
  const current = await world();
  const decision = await proved(current, 'commit');
  const loaded = (await (await checkpointStore(current.ports, current.job)).load())!;
  const child = attemptId('2026-12-12T10:05:00.000Z');
  const childRef = await resultOf(current, 'tests', child);
  const group = decision.source.attempt!;
  const joined = {
    ...loaded, attempts: { ...loaded.attempts, [child]: { ...loaded.attempts[group]!, resultRef: childRef } },
    joins: { [group]: { completions: [{ groupAttempt: group, result: { attempt: child }, descendantResults: [] }] } },
  } as unknown as WorkflowCheckpointV1;
  const infra: DecisionCause = { kind: 'infrastructure', code: 'tests_unavailable' };
  assert.deepEqual((await evidenceFor(current.ports, current.job, joined, infra, false))?.map((item) => item.path), [loaded.attempts[group]!.resultRef!.path, childRef.path]);
  await writeFile(join(current.dir, childRef.path), '{}');
  assert.equal(await evidenceFor(current.ports, current.job, joined, infra, false), undefined);
  assert.equal(await evidenceFor(current.ports, current.job, joined, { kind: 'cap', code: 'iteration_cap', limit: 1, used: 1, waived_ids: [] }, true), undefined);
  // A joined child that is a group itself: its descendant's result is bound evidence too, and its
  // changed or linked bytes leave the stop unproved.
  for (const tamper of ['intact', 'changed', 'linked'] as const) {
    const nested = await world();
    const stop = await proved(nested, 'commit');
    const base = (await (await checkpointStore(nested.ports, nested.job)).load())!;
    const outer = stop.source.attempt!;
    const inner = attemptId('2026-12-12T10:06:00.000Z');
    const leaf = attemptId('2026-12-12T10:07:00.000Z');
    const leafRef = await resultOf(nested, 'tests', leaf);
    const { resultRef: _none, ...unbound } = base.attempts[outer]!;
    const tree = {
      ...base, attempts: { ...base.attempts, [inner]: unbound, [leaf]: { ...unbound, resultRef: leafRef } },
      joins: { [outer]: { completions: [{ groupAttempt: outer, result: { attempt: inner }, descendantResults: [{ attempt: leaf }] }] } },
    } as unknown as WorkflowCheckpointV1;
    const bytes = await readFile(join(nested.dir, leafRef.path));
    if (tamper !== 'intact') {
      await rm(join(nested.dir, leafRef.path));
      if (tamper === 'changed') {
        await writeFile(join(nested.dir, leafRef.path), Buffer.concat([bytes, Buffer.from(' ')]));
      } else {
        await writeFile(join(nested.root, 'leaf.json'), bytes);
        await symlink(join(nested.root, 'leaf.json'), join(nested.dir, leafRef.path));
      }
    }
    const read = await evidenceFor(nested.ports, nested.job, tree, infra, false);
    assert.deepEqual(read?.map((item) => item.path), tamper === 'intact' ? [base.attempts[outer]!.resultRef!.path, leafRef.path] : undefined, tamper);
  }
});

test('resolution: only the trusted user, only at the stop, only an offered action that is not deferred; Stop aborts once and keeps the worktree; a repeat is a receipt; a stale alternative conflicts; a correction after Stop is history', async () => {
  const current = await world();
  const { ports, core } = current;
  await asRunner(current.dir, () => decisionRequestFor(ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const [pending] = await listDecisions(ports, current.job);
  const answer = { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Too many rounds.', actor: 'user' };
  await asRunner(current.dir, async () => {
    await assert.rejects(resolveDecision(ports, continuations, current.job, { ...answer, actor: 'arbiter' }), refusedWith('decision_authority_required'));
    await assert.rejects(resolveDecision(ports, continuations, current.job, answer), refusedWith('invalid_state'));
    const stopped = await core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
    const before = await checkpointBytes(current);
    await assert.rejects(resolveDecision(ports, continuations, stopped, { ...answer, request: 'f'.repeat(64) }), refusedWith('decision_request_unknown', 'No such decision request.'));
    for (const action of ['accept', 'retry', 'nope']) {
      await assert.rejects(resolveDecision(ports, continuations, stopped, { ...answer, action }), refusedWith('decision_action_unknown', 'The request does not offer this action.'), action);
    }
    await assert.rejects(resolveDecision(ports, continuations, stopped, { ...answer, payload: [] }), refusedWith('decision_payload_invalid'));
    assert.deepEqual(await checkpointBytes(current), before);
    const resolved = await resolveDecision(ports, continuations, stopped, answer);
    assert.deepEqual([resolved.result.request_id, resolved.result.state, resolved.classic], [pending!.id, 'aborted', undefined]);
    // The stop route: a decision:<resolution> continuation, carried out with the abort.
    const stoppedRecord = (await (await checkpointStore(ports, current.job)).load())!.continuations![`decision:${resolved.result.resolution_id}`]!;
    assert.deepEqual([stoppedRecord.route, stoppedRecord.action, stoppedRecord.original_stop.code, typeof stoppedRecord.continued_at], ['stop', 'stop', 'iteration_limit', 'string']);
    const aborted = (await core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([aborted.state, aborted.worktree], ['aborted', current.job.worktree]);
    assert.deepEqual(await listDecisions(ports, current.job), []);
    const again = await resolveDecision(ports, continuations, aborted, answer);
    assert.equal(again.result.resolution_id, resolved.result.resolution_id);
    assert.equal((await core.jobs.read('app', 'T-1'))!.updated_at, aborted.updated_at);
    await assert.rejects(resolveDecision(ports, continuations, aborted, { ...answer, reason: 'Other.' }),
      refusedWith('decision_head_conflict', 'The decision request was answered meanwhile; list it again and answer its current head.'));
    const corrected = await resolveDecision(ports, continuations, aborted, { ...answer, head: resolved.result.resolution_id, reason: 'Noted later.' });
    const kept = (await (await checkpointStore(ports, aborted)).load())!.decision_requests![pending!.id]!;
    assert.deepEqual([kept.head, kept.consumed, kept.resolutions.length, kept.resolutions[1]!.id, kept.resolutions[1]!.superseded], [resolved.result.resolution_id, resolved.result.resolution_id, 2, corrected.result.resolution_id, null]);
  });
  // Consumed: a republication of the stop is native.
  assert.equal(await asRunner(current.dir, () => decisionRequestFor(ports, current.job, capStop, { code: 'iteration_limit', message: 'm' })), undefined);
});

test('two answers race on one head: exactly one wins, the other conflicts and changes nothing', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const held = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  const [pending] = await listDecisions(current.ports, held);
  const answer = (reason: string) => ({ request: pending!.id, head: null, action: 'stop', payload: null, reason, actor: 'user' });
  const settled = await asRunner(current.dir, () => Promise.allSettled([
    current.core.locked(() => resolveDecision(current.ports, continuations, held, answer('First.'))),
    current.core.locked(() => resolveDecision(current.ports, continuations, held, answer('Second.'))),
  ]));
  assert.deepEqual(settled.map((each) => each.status), ['fulfilled', 'rejected']);
  assert.ok(refusedWith('decision_head_conflict')((settled[1] as PromiseRejectedResult).reason));
  const kept = (await (await checkpointStore(current.ports, held)).load())!.decision_requests![pending!.id]!;
  assert.deepEqual([kept.resolutions.length, kept.resolutions[0]!.reason, kept.continued], [1, 'First.', true]);
});

test('a settlement below the engine\'s entry points settles every listed entry in one write, matching the IDs, choices, resolution ID and receipt time, and goes on once by the workflow\'s settle edge, the run never pinned; the same answer again is its receipt, or finishes what a cut left', async () => {
  for (const cut of [false, true]) {
    const current = await world(BINDINGS, edges({ settle: 'findings' }));
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated'), entry('R2', 'open'), entry('R3', 'fixed')]);
    await proved(current, 'implementer');
    const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1', 'R2'] }, ['settle_findings', 'rerun_review'], ['R1', 'R2']);
    assert.deepEqual((await listDecisions(current.ports, job))[0]!.offers, [
      { action: 'settle_findings', payload: { type: 'array', required_ids: ['R1', 'R2'], choices: ['accept_risk', 'must_fix'] } }, { action: 'rerun_review', payload: { type: 'null' } },
    ]);
    const answer = { request: request.id, head: null, action: 'settle_findings', payload: [{ id: 'R2', choice: 'must_fix' }, { id: 'R1', choice: 'accept_risk' }], reason: 'R1 is rare.', actor: 'user' };
    const went: Job[] = [];
    const going = { publish: async (j: Job) => {
      went.push(j);
      assert.deepEqual((await current.core.jobs.readLedger('app', 'T-1')).map((item) => `${item.id}:${item.status}`), ['R1:accepted_risk', 'R2:user_fix', 'R3:fixed']);
      if (cut && went.length === 1) {
        throw new Error('the runner ended');
      }
      return j;
    } };
    await asRunner(current.dir, async () => {
      // An incomplete settlement is refused before anything is written.
      await assert.rejects(resolveDecision(current.ports, going, job, { ...answer, payload: [{ id: 'R1', choice: 'accept_risk' }] }), refusedWith('decision_payload_invalid'));
      const resolved = cut ? await assert.rejects(resolveDecision(current.ports, going, job, answer), /the runner ended/) : await resolveDecision(current.ports, going, job, answer);
      const kept = (await (await checkpointStore(current.ports, job)).load())!;
      const resolution = kept.decision_requests![request.id]!.resolutions[0]!;
      assert.deepEqual(resolution.payload, [{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'must_fix' }]);
      if (resolved !== undefined) {
        assert.equal(resolved.result.resolution_id, resolution.id);
      }
      const note = `Settled by workflow decision ${resolution.id}.`;
      assert.deepEqual((await current.core.jobs.readLedger('app', 'T-1')).map((item) => [item.id, item.status, item.settled]), [
        ['R1', 'accepted_risk', { decision: 'accept', note, at: resolution.at }], ['R2', 'user_fix', { decision: 'fix', note, at: resolution.at }], ['R3', 'fixed', null],
      ]);
      // A journaled continuation the cut left stays listed (guarded) until the same answer, or its pickup, finalizes it.
      assert.deepEqual([went.length, went[0]!.workflow_superseded, kept.superseded, kept.decision_requests![request.id]!.continued], [1, undefined, undefined, !cut]);
      assert.deepEqual((await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!)).map((each) => each.id), cut ? [request.id] : []);
      assert.equal((await resolveDecision(current.ports, going, job, answer)).result.resolution_id, resolution.id);
      const settled = (await (await checkpointStore(current.ports, job)).load())!;
      assert.deepEqual([went.length, settled.decisions.applied.filter((id) => id === `decision:${resolution.id}`).length, settled.decision_requests![request.id]!.continued, settled.superseded], [cut ? 2 : 1, 1, true, undefined]);
    });
    const settles = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"action":"settle"'));
    assert.equal(settles.length, 2, 'one settle record per entry, written once');
  }
});

test('a declared Settle is staged as decision:<resolution> with the consumption, applied once and published again by the same answer; a declared Rerun goes on with the ledger kept', async () => {
  const transitions = [{ id: 'settled', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_settle', equals: true }, cap: 2 },
    { id: 'reviewed', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 2 }];
  for (const action of ['settle_findings', 'rerun_review'] as const) {
    const current = await world(BINDINGS, { facts: ['command_settle', 'command_review'], transitions });
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
    await proved(current, 'implementer');
    const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
    const answer = { request: request.id, head: null, action, payload: action === 'settle_findings' ? [{ id: 'R1', choice: 'must_fix' }] : null, reason: 'Go on.', actor: 'user' };
    const published: string[] = [];
    let failing = true;
    const flaky = { publish: async (j: Job, _w: unknown, id: string) => {
      published.push(id);
      if (failing) {
        failing = false;
        throw new Error('the runner ended');
      }
      return j;
    } };
    await asRunner(current.dir, async () => {
      await assert.rejects(resolveDecision(current.ports, flaky, job, answer), /the runner ended/);
      const store = await checkpointStore(current.ports, job);
      let checkpoint = (await store.load())!;
      const resolution = checkpoint.decision_requests![request.id]!.consumed!;
      assert.deepEqual([checkpoint.decisions.pending, checkpoint.decisions.last?.id, checkpoint.decision_requests![request.id]!.continued], [null, `decision:${resolution}`, false], action);
      // The cut left a durable workflow-route continuation, its decision applied, not yet carried out;
      // the hold keeps every gate from routing meanwhile.
      const open = checkpoint.continuations![`decision:${resolution}`]!;
      assert.deepEqual([open.route, open.action, open.continued_at], ['workflow', action, null], action);
      assert.equal((await current.core.steps.gate({ ...job, state: 'awaiting_review' }, 'review', { status: 'pass' })).go, false);
      await resolveDecision(current.ports, flaky, job, answer);
      checkpoint = (await store.load())!;
      assert.deepEqual(published, [`decision:${resolution}`, `decision:${resolution}`], action);
      assert.equal(checkpoint.decisions.applied.filter((id) => id === `decision:${resolution}`).length, 1);
      assert.deepEqual([checkpoint.decision_requests![request.id]!.continued, checkpoint.superseded, typeof checkpoint.continuations![`decision:${resolution}`]!.continued_at], [true, undefined, 'string']);
    });
    assert.equal((await current.core.jobs.readLedger('app', 'T-1'))[0]!.status, action === 'settle_findings' ? 'user_fix' : 'escalated', action);
  }
});

// The answers a frozen workflow may have no route for: each as the refusal names it, the command it goes on as, the stop that
// offers it and another answer offered there.
const ANSWERS = [
  ['accept', 'Accept', 'accept', 'caps', 'stop'], ['skip', 'Skip', 'accept', 'simplify', 'simplify'], ['simplify', 'Simplify', 'simplify', 'simplify', 'skip'], ['retry', 'Retry', 'retry', 'infra', 'stop'],
  ['settle_findings', 'this settlement', 'settle', 'disputes', 'rerun_review'], ['rerun_review', 'a new review', 'review', 'disputes', 'settle_findings'],
] as const;

// A job at the decision stop that offers an answer (one of ANSWERS), its request staged, on a workflow with the transitions
// given; answer: the user's answer of an action to it, on a head.
async function atStopOf(stop: keyof typeof BINDINGS, extra: Record<string, unknown>) {
  const stops: Record<keyof typeof BINDINGS, [ProofStep, WorkflowDecisionRequestV1['category'], DecisionCause]> = {
    caps: ['claude_review', 'cap_reached', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: [] }],
    simplify: ['simplify', 'simplify_offered', { kind: 'simplify', attempt: 'x', suggestions: 1, suggestions_sha256: canonicalSha256([SUGGESTION]), waived_ids: [] }],
    disputes: ['implementer', 'reviewer_dispute', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }],
    infra: ['tests', 'infrastructure_error', { kind: 'infrastructure', code: 'tests_unavailable' }],
  };
  const current = await world(BINDINGS, extra);
  const [step, category, cause] = stops[stop];
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', stop === 'disputes' ? 'escalated' : 'fixed')]);
  await proved(current, step);
  await (stop === 'simplify' ? current.core.jobs.writeSimplify('app', 'T-1', 1, { reviewer: 'simplify', summary: 's', suggestions: [SUGGESTION], dropped: [], cost_usd: null, model: null, started_at: STARTED, ended_at: STARTED }) : undefined);
  const { request, job } = await fixtureRequest(current, category, stop, cause, Object.keys(BINDINGS[stop].actions), ['R1']);
  const answer = (given: string, head: string | null = null) => ({ request: request.id, head, action: given, payload: given === 'settle_findings' ? [{ id: 'R1', choice: 'accept_risk' }] : null, reason: 'r', actor: 'user' as const });
  return { current, request, job, answer };
}

test('an answer the workflow routes by no edge is refused before anything of it is recorded, whatever its kind (Accept, Skip, Simplify, Retry, a settlement, a new review): its request stays pending, no byte of the job changes and the run is not pinned; another answer the stop offers still goes through', async () => {
  for (const [action, name, command, stop, other] of ANSWERS) {
    // The workflow reads the command but only on a pass: the stop's findings result misses it (evaluateCommand's fallback). The other answer has its edge (a Stop needs none).
    const edge = ANSWERS.find(([each]) => each === other)?.[2];
    const { current, request, job, answer } = await atStopOf(stop, edges({ [command]: 'pass', ...(edge === undefined ? {} : { [edge]: 'findings' }) }));
    const published: string[] = [];
    const going = { publish: async (j: Job, _w: unknown, id: string) => (published.push(id), j) };
    await asRunner(current.dir, async () => {
      // A pending request blocks the pin itself.
      await assert.rejects(pinClassic(current.ports, job, 'command'), refusedWith('invalid_state', PENDING));
      await refusedUnrouted(current, name, () => resolveDecision(current.ports, going, job, answer(action)));
      assert.deepEqual((await listDecisions(current.ports, job)).map((each) => [each.id, each.head]), [[request.id, null]], action);
      // The other one: a Stop aborts, a command is handed to the dispatch, a settlement or a new review is published by its edge.
      const { classic, result } = await resolveDecision(current.ports, going, job, answer(other));
      const after = (await (await checkpointStore(current.ports, job)).load())!;
      const written = (await current.core.jobs.read('app', 'T-1'))!;
      assert.deepEqual([classic?.kind, published, written.state], edge === undefined ? [undefined, [], 'aborted'] : stop === 'disputes' ? [undefined, [`decision:${result.resolution_id}`], 'needs_human'] : [edge, [], 'needs_human'], action);
      assert.deepEqual([after.decision_requests![request.id]!.consumed, after.superseded, written.workflow_superseded], [result.resolution_id, undefined, undefined], action);
    });
    assert.equal((await current.core.jobs.readLedger('app', 'T-1'))[0]!.status, other === 'settle_findings' ? 'accepted_risk' : stop === 'disputes' ? 'escalated' : 'fixed', action);
  }
});

test('an answer that another check refuses keeps that refusal where the workflow has no route for it either: a payload that does not fit, evidence that changed, a spent budget', async () => {
  const refusedAs = async (stop: 'caps' | 'disputes', action: string, spoil: (made: Awaited<ReturnType<typeof atStopOf>>) => Promise<unknown>, refusal: Parameters<typeof refusedWith>, payload?: unknown): Promise<void> => {
    const made = await atStopOf(stop, { ...edges({}), limits: { iterations: null, cost_usd: 1, codex_tokens: null } });
    const { current, job, answer } = made;
    await spoil(made);
    await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, job, { ...answer(action), ...(payload === undefined ? {} : { payload }) }), refusedWith(...refusal)));
  };
  await refusedAs('disputes', 'settle_findings', async () => undefined, ['decision_payload_invalid'], [{ id: 'R2', choice: 'accept_risk' }]);
  await refusedAs('caps', 'accept', ({ current, request }) => writeFile(join(current.dir, request.evidence[0]!.path), '{}'), ['invalid_state', 'The evidence the decision request was made on has changed.']);
  await refusedAs('caps', 'accept', ({ current }) => asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => (Object.assign(next.usage, { claude_usd: { total: 1.25, complete: true } }), true))),
    ['invalid_state', `Workflow cost limit reached for claude_usd: 1.25 USD of the absolute cap 1.00. Its Stop-only request is published: ${WAITING}`]);
});

test('an answer an earlier version consumed with no route on the workflow, its runner cut before anything of it was carried out: the pickup puts the job back at its decision stop and starts nothing, twice, and the user\'s repeat is refused', async () => {
  for (const [action, name, command, stop] of ANSWERS) {
    const { current, request, answer } = await atStopOf(stop, edges({ [command]: 'pass' }));
    const store = await checkpointStore(current.ports, current.job);
    // Consumed in its journal, then cut at the stop it answers.
    const consumed = await asRunner(current.dir, async () => {
      const { actor, payload, reason } = answer(action);
      const { resolution } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action, payload, actor, at: STARTED, reason });
      const { workflow } = (await store.snapshot())!.payload;
      const evaluated = await consumeAnswer(current.job, store, { ...(await store.load())!, superseded: 'command' }, workflow, request, action, resolution.id, true);
      assert.equal(evaluated, undefined, action);
      return resolution;
    });
    await current.core.jobs.write({ ...(await jobNow(current)), worktree: current.root, error: { code: request.stop_code, message: 'The stop.' } });
    await (action === 'retry' ? reviewed(current, 'clean') : undefined); // what a Retry checks itself
    const ran: string[] = [];
    const going = { publish: async (job: Job) => (ran.push('publish'), job) };
    const retry = async () => (ran.push('retry'), current.core.transition(await jobNow(current), 'preparing_mr', 'prepare_mr'));
    // The pickup, with the errors it caught (it logs them as they are; its other lines are not errors).
    const pickup = async (): Promise<string[]> => {
      const errors: string[] = [];
      const logged = console.error;
      console.error = (error: unknown) => void (error instanceof Error && errors.push(error.message));
      try {
        await asRunner(current.dir, async () => resumeDecisions(current.ports, going, await jobNow(current), (await store.load())!, guardedReplay(missedRoute(current), retry)));
      } finally {
        console.error = logged;
      }
      return errors;
    };
    const at = async () => {
      const [job, checkpoint] = [await jobNow(current), (await store.load())!];
      return [job.error?.code, job.workflow_superseded, checkpoint.superseded, checkpoint.decision_requests![request.id]!.consumed, checkpoint.decision_requests![request.id]!.continued];
    };
    const refusal = `The workflow engine has no route for ${name} here. Nothing was changed. Choose another answer, or start again with the files: sf abort app T-1, then sf restart app T-1 --keep-files.`;
    const ledger = await current.core.jobs.readLedger('app', 'T-1');
    const refusedAgain = async (errors: string[]): Promise<void> => {
      assert.deepEqual([errors, ran, await at()], [[refusal], [], [DECISION_REQUESTED, undefined, undefined, consumed.id, false]], action);
      assert.deepEqual([await current.core.jobs.readLedger('app', 'T-1'), (await listDecisions(current.ports, await jobNow(current))).map((each) => each.id)], [ledger, [request.id]], action);
    };
    await refusedAgain(await pickup());
    await refusedAgain(await pickup());
    const runner = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', { runner: { workspace: 'app', ticket: 'T-1' } });
    await refusedAgain(await asRunner(current.dir, () => runner.apply({ kind: 'resolve_decision', ...answer(action, consumed.id) })).then(() => [], (error: Error) => [error.message]));
  }
});

test('a run pinned to classic takes no decision answer: an Accept is refused through the runner with the pin on job.json (an old run\'s refusal) and with it in the checkpoint alone (decision_request_unknown), nothing recorded; the pickup of an Accept or a Stop consumed before the pin asks no route and writes nothing, twice; a Say meets the old run\'s refusal, not the open answer; Abort ends the job, and the runner\'s finalization and pickup after it leave the answer open', async () => {
  for (const place of ['job.json', 'the checkpoint alone'] as const) {
    // The checkpoint's pin put in place as it is: a pending request keeps the engine from writing one.
    const pinned = async (current: World): Promise<void> => {
      await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).supersede('command'));
      await (place === 'job.json' ? current.core.jobs.write({ ...(await jobNow(current)), workflow_superseded: 'command' }) : undefined);
      assert.equal((await jobNow(current)).workflow_superseded, place === 'job.json' ? 'command' : undefined);
    };
    const execution = (current: World, runner: Record<string, unknown> = {}) => new Execution(current.config, async () => ({ name: 'app' }) as Workspace, () => undefined, '', runner);
    const aborted = async (current: World, label: string): Promise<void> => {
      assert.equal((await execution(current).abort('app', 'T-1', false)).state, 'aborted', label);
      assert.equal((await jobNow(current)).state, 'aborted', label);
    };
    // The workflow has the Accept's edge: the pin alone refuses the answer.
    const { current, request, answer } = await atStopOf('caps', edges({ accept: 'findings' }));
    await pinned(current);
    const before = await jobFiles(current);
    const refusal = place === 'job.json' ? refusedWith('invalid_state', classicRunGone(current.job).message) : refusedWith('decision_request_unknown');
    await assert.rejects(asRunner(current.dir, () => execution(current, { runner: { workspace: 'app', ticket: 'T-1' } }).apply({ kind: 'resolve_decision', ...answer('accept') })), refusal, place);
    assert.deepEqual(await jobFiles(current), before, place);
    assert.deepEqual((await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![request.id]!.resolutions, [], place);
    await aborted(current, place);
    for (const action of ['accept', 'stop'] as const) {
      const label = `${action}, ${place}`;
      const open = await atStopOf('caps', edges({ accept: 'findings' }));
      const store = await checkpointStore(open.current.ports, open.current.job);
      const consumed = await asRunner(open.current.dir, async () => {
        const { actor, payload, reason } = open.answer(action);
        const { resolution } = await store.resolveDecisionRequest({ requestId: open.request.id, priorHead: null, action, payload, actor, at: STARTED, reason });
        await consumeAnswer(open.job, store, (await store.load())!, (await store.snapshot())!.payload.workflow, open.request, action, resolution.id, true);
        return resolution.id;
      });
      await pinned(open.current);
      const files = await jobFiles(open.current);
      const asked: string[] = [];
      const route = async (_job: Job, _key: string, kind: string): Promise<void> => void asked.push(kind);
      const going = { publish: async (job: Job) => (asked.push('publish'), job) };
      for (const pickup of ['the first pickup', 'a second pickup']) {
        await asRunner(open.current.dir, async () => resumeDecisions(open.current.ports, going, await jobNow(open.current), (await store.load())!, route));
        const { decision_requests, continuations: kept } = (await store.load())!;
        assert.deepEqual([asked, decision_requests![open.request.id]!.consumed, decision_requests![open.request.id]!.continued, kept![`decision:${consumed}`]!.continued_at], [[], consumed, false, null], `${label}: ${pickup}`);
        assert.deepEqual(await jobFiles(open.current), files, `${label}: ${pickup}`);
      }
      // The open answer holds no command back: the user's Say meets the refusal of an old run, and nothing is queued.
      if (place === 'job.json') {
        await assert.rejects(execution(open.current).say('app', 'T-1', 'Go on.'), refusedWith('invalid_state', classicRunGone(open.job).message), label);
        assert.deepEqual(await jobFiles(open.current), files, `${label}: a Say`);
      }
      await aborted(open.current, label);
      // Off its stop, with no effect of it left to prove, the answer still stays open: the runner neither carries it out nor finalizes it.
      const left = await jobFiles(open.current);
      const runner = execution(open.current, { runner: { workspace: 'app', ticket: 'T-1' } });
      for (const [step, run] of [['the finalization', () => runner.finalize()], ['a pickup', () => runner.recover()], ['its finalization', () => runner.finalize()]] as const) {
        await asRunner(open.current.dir, run);
        const { decision_requests, continuations: kept } = (await store.load())!;
        assert.deepEqual([decision_requests![open.request.id]!.continued, kept![`decision:${consumed}`]!.continued_at], [false, null], `${label}, aborted: ${step}`);
        assert.deepEqual(await jobFiles(open.current), left, `${label}, aborted: ${step}`);
      }
    }
  }
});

test('pickup: a staged hold cut off before its stop is published with exactly one event before any replay; a consumed settlement left at the stop\'s own code is held again; one its continuation moved on is marked continued', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  await rm(current.core.jobs.eventsPath('app', 'T-1'), { force: true });
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.equal(await asRunner(current.dir, () => restoreDecisionHold(current.ports, current.job, checkpoint)), true);
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error?.code], ['needs_human', DECISION_REQUESTED]);
  assert.equal(await asRunner(current.dir, () => restoreDecisionHold(current.ports, held, checkpoint)), true);
  // Exactly one event, with the code the stop published (not the cause's iteration_cap).
  assert.deepEqual((await requestEvents(current)).map((event) => [event.stop_code, event.head]), [['iteration_limit', null]]);
  // A declared rerun consumed, its publication cut off with the job back at the stop's own code.
  const transitions = [{ id: 'reviewed', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 2 }];
  const dispute = await world(BINDINGS, { facts: ['command_review'], transitions });
  await dispute.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
  await proved(dispute, 'implementer');
  const { request, job } = await fixtureRequest(dispute, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  const cut = { publish: async (): Promise<Job> => {
    throw new Error('the runner ended');
  } };
  await asRunner(dispute.dir, () => assert.rejects(resolveDecision(dispute.ports, cut, job, { request: request.id, head: null, action: 'rerun_review', payload: null, reason: 'r', actor: 'user' }), /the runner ended/));
  const native = (await dispute.core.jobs.read('app', 'T-1'))!;
  assert.equal(native.error?.code, 'escalated');
  const picked = await servePickup(dispute.ports, native, false);
  assert.equal(picked?.error?.code, DECISION_REQUESTED);
  const moved = await dispute.core.transition(picked!, 'working', 'say');
  const loaded = (await (await checkpointStore(dispute.ports, moved)).load())!;
  assert.equal(await asRunner(dispute.dir, () => restoreDecisionHold(dispute.ports, moved, loaded)), false);
  // A journaled continuation is carried out by its pickup's finalization (resumeDecisions), never by the hold's restoration.
  assert.deepEqual((await listDecisions(dispute.ports, moved)).map((each) => each.id), [request.id]);
  await asRunner(dispute.dir, () => resumeDecisions(dispute.ports, continuations, moved, loaded));
  assert.deepEqual(await listDecisions(dispute.ports, moved), []);
});

test('after the consumption, before its continuation ran: another answer is history with its own ID and runs nothing; the consumed action on the current head carries the continuation out once and answers its own ID', async () => {
  const transitions = [{ id: 'reviewed', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 2 }];
  const current = await world(BINDINGS, { facts: ['command_review'], transitions });
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
  await proved(current, 'implementer');
  const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  const published: string[] = [];
  let failing = true;
  const flaky = { publish: async (j: Job, _w: unknown, id: string) => {
    published.push(id);
    if (failing) {
      failing = false;
      throw new Error('the runner ended');
    }
    return j;
  } };
  const rerun = { request: request.id, head: null, action: 'rerun_review', payload: null, reason: 'Again.', actor: 'user' };
  await asRunner(current.dir, async () => {
    await assert.rejects(resolveDecision(current.ports, flaky, job, rerun), /the runner ended/);
    const store = await checkpointStore(current.ports, job);
    const consumed = (await store.load())!.decision_requests![request.id]!.consumed!;
    // A settlement now: recorded as history only; the ledger, the head and the continuation stay.
    const settle = await resolveDecision(current.ports, flaky, job, { ...rerun, head: consumed, action: 'settle_findings', payload: [{ id: 'R1', choice: 'accept_risk' }], reason: 'Accept it.' });
    let kept = (await store.load())!.decision_requests![request.id]!;
    assert.deepEqual([settle.result.resolution_id === consumed, kept.resolutions.at(-1)!.id, kept.head, kept.consumed, kept.continued], [false, settle.result.resolution_id, consumed, consumed, false]);
    assert.equal((await current.core.jobs.readLedger('app', 'T-1'))[0]!.status, 'escalated');
    assert.deepEqual(published, [`decision:${consumed}`]);
    // The consumed action on the head the list shows: its own record, the consumed continuation run once.
    const again = await resolveDecision(current.ports, flaky, job, { ...rerun, head: consumed, reason: 'Run it now.' });
    kept = (await store.load())!.decision_requests![request.id]!;
    assert.deepEqual([again.result.resolution_id, kept.resolutions.length, kept.head, kept.continued], [kept.resolutions.at(-1)!.id, 3, consumed, true]);
    assert.notEqual(again.result.resolution_id, consumed);
    assert.deepEqual(published, [`decision:${consumed}`, `decision:${consumed}`]);
  });
});

test('the decision lock serializes a staging with a change sf serve makes to the job\'s files: a staging waits while a change holds it, a change waits while a staging holds it', async () => {
  const current = await world();
  await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const settledWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
  // A change holds the lock (its check passed, its write not yet made): the staging waits for it.
  const change = await holdDecisionLock(current.root, current.job);
  const staging = asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  assert.equal(await settledWithin(staging, 300), false);
  assert.deepEqual(await listDecisions(current.ports, current.job), []);
  await change.release();
  assert.deepEqual(await staging, { code: DECISION_REQUESTED, message: WAITING });
  // A staging holds it: the last review's Dismiss waits, then finds the hold and writes nothing.
  const other = await world();
  await other.core.transition(other.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const execution = new Execution(other.config, async () => assert.fail('no registry'), () => undefined, '', {});
  const stagingLock = await holdDecisionLock(other.root, other.job);
  const store = execution.dismissLastReview('app', 'T-1', 1, ['C1']);
  assert.equal(await settledWithin(store, 300), false);
  await asRunner(other.dir, async () => {
    const checkpointStoreOf = await checkpointStore(other.ports, other.job);
    const snapshot = (await checkpointStoreOf.snapshot())!;
    const loaded = (await checkpointStoreOf.load())!;
    const fields = { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, origin: { step_id: 'a', attempt: null, iterations: loaded.counters.iterations }, cause: { kind: 'cap' as const, code: 'iteration_cap' as const, limit: 2, used: 2, waived_ids: [] } };
    await checkpointStoreOf.stageDecisionRequest({ schema_version: 1, id: requestId(fields), ...fields, category: 'cap_reached', binding: 'caps', mode: 'human', offers: [{ action: 'stop', handler: 'stop', payload: { type: 'null' } }], evidence: [], requested_at: STARTED, stop_code: 'iteration_limit' });
  });
  await stagingLock.release();
  await assert.rejects(store, refusedWith('invalid_state', PENDING));
  await assert.rejects(readFile(join(other.core.jobs.iterationDir('app', 'T-1', 1), 'last-review-choices.json')), { code: 'ENOENT' });
});

test('an already pending decision refuses the last review\'s dismissal before any effect: its sending file stays', async () => {
  const current = await world();
  await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
  const files = ['last-review-send.json'];
  await writeFile(join(current.dir, 'last-review-send.json'), '{}\n');
  const before = await Promise.all(files.map((file) => readFile(join(current.dir, file))));
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  await assert.rejects(execution.dismissLastReview('app', 'T-1', 1, ['C1']), refusedWith('invalid_state', PENDING));
  assert.deepEqual(await Promise.all(files.map((file) => readFile(join(current.dir, file)))), before);
});

// A world whose job waits at escalated with the last review's sending marker and choices on disk;
// the files' bytes, and an Execution of sf serve on it.
async function dismissible(): Promise<{ current: World; execution: Execution; files: string[]; bytes: () => Promise<Buffer[]> }> {
  const current = await world();
  await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
  const files = ['last-review-send.json', 'last-review-choices.json'];
  for (const file of files) {
    await writeFile(join(current.dir, file), `{"file":"${file}"}\n`);
  }
  return { current, execution, files, bytes: () => Promise.all(files.map((file) => readFile(join(current.dir, file)))) };
}

// A hold staged while a dismissal, its first check passed, waits for its file's section (held by
// holder until released): the dismissal's check in the section refuses it before any effect.
async function stagedWhileWaiting(current: World, holder: (gate: Promise<void>) => Promise<unknown>, dismissal: () => Promise<unknown>): Promise<void> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = holder(gate).catch(() => undefined);
  const dismissing = dismissal();
  // The dismissal's first check (the job-scoped lock's) has passed: no decision is pending yet.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  release();
  await holding;
  await assert.rejects(dismissing, refusedWith('invalid_state', PENDING));
}

test('the last review\'s Dismiss checks first in its section: a decision pending by then leaves the sending marker and the choices on disk', async () => {
  const { current, execution, bytes } = await dismissible();
  const before = await bytes();
  await stagedWhileWaiting(current, (gate) => dismissShownComments(current.core.jobs, 'app', 'T-1', 1, ['C1'], () => current.core.job('app', 'T-1'), async () => {
    await gate;
    throw new Error('held');
  }), () => execution.dismissLastReview('app', 'T-1', 1, ['C1']));
  assert.deepEqual(await bytes(), before);
});

test('a pause whose check passed before the runner staged a hold (another process\'s lock) is refused once the runner stopped: the hold is published with one event, the job never paused', async () => {
  const current = await world();
  const checkout = join(current.root, 'checkout');
  execFileSync('git', ['init', '-q', checkout]);
  const workspace = { name: 'app', workCheckout: checkout } as unknown as Workspace;
  const execution = new Execution(current.config, async () => workspace, () => undefined, '', {});
  // The runner stages its hold right after pause's check read the job: at pause's next read.
  const read = execution.jobs.read.bind(execution.jobs);
  let reads = 0;
  execution.jobs.read = async (workspaceName, ticket) => {
    reads += 1;
    if (reads === 2) {
      await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
    }
    return read(workspaceName, ticket);
  };
  await assert.rejects(execution.pause('app', 'T-1'), refusedWith('invalid_state', PENDING));
  assert.ok(reads >= 2);
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error?.code, held.paused], ['needs_human', DECISION_REQUESTED, undefined]);
  assert.deepEqual((await requestEvents(current)).map((event) => event.stop_code), ['iteration_limit']);
  const [listed] = await listDecisions(current.ports, held);
  assert.equal(listed?.head, null);
});

test('an unfinished record of a classic-route action holds the job at pickup; its answer again goes the classic route, the job back at the saved stop', async () => {
  const current = await world();
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'open')]);
  await proved(current, 'claude_review');
  const { request } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: ['R1'] }, ['stop', 'accept']);
  // An Accept recorded and consumed by an earlier version, its hand-off never run.
  const store = await checkpointStore(current.ports, current.job);
  await asRunner(current.dir, async () => {
    const { resolution } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action: 'accept', payload: null, actor: 'user', at: STARTED, reason: 'r' });
    await store.consumeDecisionResolution(request.id, resolution.id);
  });
  const native = await current.core.jobs.read('app', 'T-1');
  await current.core.jobs.write({ ...native!, error: { code: 'review_churn', message: 'm' } });
  const picked = await servePickup(current.ports, (await current.core.jobs.read('app', 'T-1'))!, false);
  assert.deepEqual([picked?.state, picked?.error?.code], ['needs_human', DECISION_REQUESTED]);
  assert.equal(await asRunner(current.dir, async () => restoreDecisionHold(current.ports, picked!, (await store.load())!)), true);
  assert.equal((await requestEvents(current)).length, 1);
  assert.equal((await listDecisions(current.ports, picked!)).length, 1);
  // The native Accept admits review_churn: the answer again is handed to the dispatch as the classic
  // Accept under decision:<resolution>, the job back at review_churn with no state event.
  const events = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').length;
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, picked!, { request: request.id, head: null, action: 'accept', payload: null, reason: 'r', actor: 'user' }));
  const consumed = (await store.load())!.decision_requests![request.id]!.consumed!;
  assert.deepEqual(resolved.classic, { key: `decision:${consumed}`, kind: 'accept' });
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.error?.code, 'review_churn');
  assert.equal((await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').length, events);
});

test('a native review cap binds the frozen limit with the counter that reached it; below it, with a limit the claim did not freeze, a churn whose round took the settings or left no capture, or a dispute without its disputed round, the stop stays native', async () => {
  // Not the setting's 3 (world's config): the claim froze its own.
  const limited = { limits: { iterations: null, cost_usd: null, codex_tokens: null, stalled_review_rounds: 4 } };
  // round: what the stopped round's capture says of the limit (none: no capture); a Fix's stop needs none.
  const cases = (['iteration_limit', 'review_churn'] as const).flatMap((code) => [
    { code, stalled: 3, named: true, round: 'frozen', staged: false }, { code, stalled: 4, named: true, round: 'frozen', staged: true },
    { code, stalled: 5, named: true, round: 'frozen', staged: true }, { code, stalled: 9, named: false, round: 'frozen', staged: false },
    { code, stalled: 9, named: true, round: 'setting', staged: code === 'iteration_limit' }, { code, stalled: 9, named: true, round: 'none', staged: code === 'iteration_limit' },
  ]);
  for (const { code, stalled, named, round, staged } of cases) {
    const current = await world(BINDINGS, limited, undefined, named);
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'open')]);
    await current.core.jobs.write({ ...current.job, stalled_fixes: stalled });
    const { source } = await proved(current, 'claude_review');
    if (round !== 'none') {
      const { attempt, path } = (await (await checkpointStore(current.ports, current.job)).load())!.attempts[source.attempt!]!.resultRef!;
      const claude = { eligibility: 'eligible', origin: 'fresh', result_attempt: { id: attempt, path }, status: 'findings', gap: null, findings: [], dropped: [] };
      await writeFile(join(current.dir, `iterations/001/review-round-${attempt}.json`), JSON.stringify({
        schema_version: 1, job_created_at: current.job.created_at, iteration: 1, children: { claude_review: claude, codex_gate: { ...claude, eligibility: 'skipped', origin: null, result_attempt: null, status: null } },
        policy: { stalled_fixes: stalled, max_iterations: round === 'frozen' ? 4 : 3, ...(round === 'frozen' ? { frozen_limits: ['stalled_review_rounds'] } : {}) }, classic: { kind: 'stop', code, step: null },
      }));
    }
    const job = { ...current.job, stalled_fixes: stalled };
    const published = await asRunner(current.dir, () => requestHold(current.ports, job, { code, message: 'The Fix round limit.' }));
    assert.equal(published.code, staged ? DECISION_REQUESTED : code, `${code} ${stalled} ${named} ${round}`);
    const [request] = await listDecisions(current.ports, job);
    if (staged) {
      const kept = (await (await checkpointStore(current.ports, job)).load())!.decision_requests![request!.id]!.request;
      assert.deepEqual([kept.cause, kept.stop_message], [{ kind: 'cap', code, limit: 4, used: stalled, waived_ids: ['R1'] }, 'The Fix round limit.']);
    } else {
      assert.equal(request, undefined);
    }
  }
  // No stalled_review_rounds in the workflow at all: native whatever the counter.
  const unlimited = await world();
  await proved(unlimited, 'claude_review');
  assert.deepEqual(await asRunner(unlimited.dir, () => requestHold(unlimited.ports, { ...unlimited.job, stalled_fixes: 9 }, { code: 'iteration_limit', message: 'm' })), { code: 'iteration_limit', message: 'm' });
  // Contested entries but no captured round that stopped as review_disputed: native.
  const disputed = await world();
  await disputed.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'contested')]);
  await proved(disputed, 'claude_review');
  assert.deepEqual(await asRunner(disputed.dir, () => requestHold(disputed.ports, disputed.job, { code: 'review_disputed', message: 'm' })), { code: 'review_disputed', message: 'm' });
  assert.deepEqual(await listDecisions(disputed.ports, disputed.job), []);
});

test('the gate override and the Skip, with their events, are written once: a replayed continuation writes neither again', async () => {
  const current = await world();
  const job = current.job;
  await mkdir(current.core.jobs.iterationDir('app', 'T-1', job.iteration), { recursive: true });
  const override = { at: STARTED, code: 'gate_rounds', unapplied: [] };
  await writeGateOverride(current.core.jobs, job, override);
  await writeGateOverride(current.core.jobs, job, { ...override, at: '2026-12-12T11:00:00.000Z' });
  const record = { reviewer: 'simplify', summary: 's', suggestions: [SUGGESTION], dropped: [], cost_usd: null, model: null, started_at: STARTED, ended_at: STARTED };
  await current.core.jobs.writeSimplify('app', 'T-1', job.iteration, record);
  await writeSkip(current.core.jobs, job, record);
  await writeSkip(current.core.jobs, job, record);
  const events = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as { type?: string });
  assert.deepEqual([events.filter((event) => event.type === 'gate_overridden').length, events.filter((event) => event.type === 'simplify_chosen').length], [1, 1]);
  assert.equal((await current.core.jobs.readGateOverride('app', 'T-1', job.iteration))?.at, STARTED);
});

test('a classic-route answer whose native command refuses goes back to the hold and is repeatable; once a native command moved the job on, a pickup reconciles it instead of holding the job again', async () => {
  const current = await world(BINDINGS, edges({ accept: 'findings' }));
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'open')]);
  await proved(current, 'claude_review');
  const { request, job } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R1'] }, ['stop', 'accept']);
  const answer = { request: request.id, head: null, action: 'accept', payload: null, reason: 'Ship it.', actor: 'user' };
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, job, answer));
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.error?.code, 'iteration_limit');
  // The native Accept refused before any change: back at the hold, nothing carried out.
  await asRunner(current.dir, () => classicRouteEnded(current.ports, job, request.id));
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error?.code, held.workflow_superseded], ['needs_human', DECISION_REQUESTED, undefined]);
  const store = await checkpointStore(current.ports, job);
  assert.deepEqual([(await store.load())!.decision_requests![request.id]!.continued, (await store.load())!.continuations![resolved.classic!.key]!.continued_at], [false, null]);
  // Repeated: the same continuation goes the classic route again, the job back at the saved stop.
  const again = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, held, { ...answer, head: resolved.result.resolution_id }));
  assert.deepEqual([again.classic?.key, (await current.core.jobs.read('app', 'T-1'))!.error?.code], [resolved.classic!.key, 'iteration_limit']);
  // A native command the user gave at that stop moved the job on: the pickup marks the answer carried
  // out and never transitions the running job back to the hold.
  const moved = { ...(await current.core.jobs.read('app', 'T-1'))!, state: 'working' as const, error: undefined };
  await current.core.jobs.write(moved);
  assert.equal(await asRunner(current.dir, async () => restoreDecisionHold(current.ports, moved, (await store.load())!)), false);
  // Its journal is finalized by the pickup (resumeDecisions), which finds the job gone on.
  await asRunner(current.dir, async () => resumeDecisions(current.ports, continuations, moved, (await store.load())!));
  const after = (await store.load())!;
  assert.deepEqual([after.decision_requests![request.id]!.continued, typeof after.continuations![resolved.classic!.key]!.continued_at, (await current.core.jobs.read('app', 'T-1'))!.state], [true, 'string', 'working']);
});

test('interrupted before the waiver\'s or the Skip\'s event: the replay under the same continuation appends each event once, never writes the record twice, and another continuation or none adds nothing', async () => {
  const current = await world();
  const job = current.job;
  await mkdir(current.core.jobs.iterationDir('app', 'T-1', job.iteration), { recursive: true });
  const key = 'command:accept:20261212T100000000Z-0000000a';
  const override = { at: STARTED, code: 'gate_rounds', unapplied: [] };
  // The cut: the override written under the continuation, its event never appended.
  await current.core.jobs.writeGateOverride('app', 'T-1', job.iteration, { ...override, continuation: key } as never);
  const record = { reviewer: 'simplify', summary: 's', suggestions: [SUGGESTION], dropped: [], cost_usd: null, model: null, started_at: STARTED, ended_at: STARTED };
  await current.core.jobs.writeSimplify('app', 'T-1', job.iteration, { ...record, skipped_at: STARTED, continuation: key } as never);
  const count = async (type: string): Promise<number> => (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '')).split('\n').filter((line) => line.includes(`"type":"${type}"`)).length;
  // Another continuation, or none, finds the records and adds nothing.
  await continuationScope.run('command:accept:20261212T100000000Z-0000000b', () => writeGateOverride(current.core.jobs, job, override));
  await writeSkip(current.core.jobs, job, record);
  assert.deepEqual([await count('gate_overridden'), await count('simplify_chosen')], [0, 0]);
  // The same continuation replayed (twice): each event once, the records untouched.
  for (let pickup = 0; pickup < 2; pickup += 1) {
    await continuationScope.run(key, async () => {
      await writeGateOverride(current.core.jobs, job, { ...override, at: '2026-12-12T11:00:00.000Z' });
      await writeSkip(current.core.jobs, job, record);
    });
  }
  assert.deepEqual([await count('gate_overridden'), await count('simplify_chosen')], [1, 1]);
  assert.deepEqual([(await current.core.jobs.readGateOverride('app', 'T-1', job.iteration))?.at, ((await current.core.jobs.readSimplify('app', 'T-1', job.iteration)) as { skipped_at?: string }).skipped_at], [STARTED, STARTED]);
});

test('Stop interrupted after the abort was written, before its continuation was carried out: the answer again aborts nothing more, carries it out once, and leaves the worktree', async () => {
  const current = await world();
  await proved(current, 'claude_review');
  const { request, job } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: [] }, ['stop', 'accept']);
  const store = await checkpointStore(current.ports, job);
  const answer = { request: request.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' };
  // The cut: consumed with its stop-route continuation, the abort written, nothing marked.
  const resolution = await asRunner(current.dir, async () => {
    const { resolution: made } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action: 'stop', payload: null, actor: 'user', at: STARTED, reason: 'Enough.' });
    await store.consumeDecisionResolution(request.id, made.id, undefined, { action: 'stop', original_stop: { code: 'review_churn', message: 'm' }, continued_at: null, route: 'stop' });
    return made;
  });
  const aborted = await current.core.transition(job, 'aborted', 'abort');
  const transitions = async (): Promise<number> => (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"to":"aborted"')).length;
  assert.equal(await transitions(), 1);
  for (let pickup = 0; pickup < 2; pickup += 1) {
    await asRunner(current.dir, () => resolveDecision(current.ports, continuations, aborted, { ...answer, at: undefined } as never).catch((error: unknown) => error));
  }
  const after = (await store.load())!;
  assert.deepEqual([await transitions(), after.decision_requests![request.id]!.continued, typeof after.continuations![`decision:${resolution.id}`]!.continued_at], [1, true, 'string']);
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.worktree, job.worktree);
});

test('a journaled Stop cut after its abort\'s job.json, before its state event: the pickup carries it on from the saved resolution with no answer given again, the event appended once at the saved time, the request and continuation finalized in one write; a second pickup adds nothing, decision rows included', async () => {
  const current = await world();
  await proved(current, 'claude_review');
  const { request, job } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: [] }, ['stop', 'accept']);
  const store = await checkpointStore(current.ports, job);
  const answer = { request: request.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' };
  // The cut: the state event of the abort refused once (the runner killed between the two writes).
  const appendEvent = current.core.jobs.appendEvent.bind(current.core.jobs);
  let cut = true;
  current.core.jobs.appendEvent = async (...args: Parameters<typeof appendEvent>) => {
    if (cut && (args[2] as { state?: { to?: string } }).state?.to === 'aborted') {
      cut = false;
      throw new Error('killed');
    }
    return appendEvent(...args);
  };
  await assert.rejects(asRunner(current.dir, () => resolveDecision(current.ports, continuations, job, answer)), /killed/);
  const aborted = (await current.core.jobs.read('app', 'T-1'))!;
  const transitions = async (): Promise<Array<Record<string, unknown>>> => (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"to":"aborted"')).map((line) => JSON.parse(line) as Record<string, unknown>);
  const rows = async (): Promise<string> => readFile(join(current.dir, DECISIONS_FILE), 'utf8').catch(() => '');
  let checkpoint = (await store.load())!;
  const key = Object.keys(checkpoint.continuations ?? {}).find((each) => each.startsWith('decision:'))!;
  assert.deepEqual([aborted.state, aborted.continuation_write, (await transitions()).length], ['aborted', { continuation: key, effect: 'job_write:transition/aborted/1' }, 0]);
  assert.deepEqual(checkpoint.continuations![key]!.intent!.effects.map((effect) => [effect.kind, effect.selector, effect.done]), [['job_write', 'transition/aborted/1', true], ['event', 'state/aborted/1', false]]);
  assert.equal(checkpoint.decision_requests![request.id]!.continued, false);
  // The pickup: no answer given again.
  await asRunner(current.dir, async () => resumeDecisions(current.ports, continuations, aborted, (await store.load())!));
  checkpoint = (await store.load())!;
  const events = await transitions();
  assert.deepEqual(events.map((event) => [event.ts, event.continuation, event.effect]), [[aborted.updated_at, key, 'event:state/aborted/1']]);
  assert.deepEqual([checkpoint.decision_requests![request.id]!.continued, typeof checkpoint.continuations![key]!.continued_at, checkpoint.continuations![key]!.intent!.effects.every((effect) => effect.done)], [true, 'string', true]);
  // A second pickup, and the same answer again, add nothing.
  const [log, decided] = [await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8'), await rows()];
  await asRunner(current.dir, async () => resumeDecisions(current.ports, continuations, aborted, (await store.load())!));
  await asRunner(current.dir, () => resolveDecision(current.ports, continuations, aborted, answer).catch((error: unknown) => error));
  assert.deepEqual([await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8'), await rows()], [log, decided]);
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.worktree, job.worktree);
});

// The answer resolved by a child process (test/support/decision-child.ts) as the job's runner, SIGKILLed
// right after the writer's matching write (test/support/fault.ts's kill mode).
function killedAfter(current: World, answer: Record<string, unknown>, writer: string): void {
  const child = spawnSync(process.execPath, ['--import', new URL('./support/fault.js', import.meta.url).href, fileURLToPath(new URL('./support/decision-child.js', import.meta.url))], {
    env: { ...process.env, SF_TEST_DECISION: JSON.stringify({ root: current.root, answer }), SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: join(current.root, `fault-${writer.replace(/\W+/g, '-')}`), SF_TEST_FAULT_MODE: 'kill' },
    encoding: 'utf8',
  });
  assert.equal(child.signal, 'SIGKILL', `the runner was killed after ${writer}: ${child.stdout}${child.stderr}`);
}

// The job's events.jsonl and decisions.jsonl as they are (what a second pickup must leave alone).
const logsOf = async (current: World): Promise<string[]> => Promise.all([readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8'), readFile(join(current.dir, DECISIONS_FILE), 'utf8').catch(() => '')]);
const stateEvents = async (current: World, to: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes(`"to":"${to}"`)).map((line) => JSON.parse(line) as Record<string, unknown>);

// The user's route of a classic-route answer as the pickup wires it (WorkflowRecovery's own command
// first) on a workflow no edge of which routes it: refused.
function missedRoute(current: World): NonNullable<Parameters<typeof resumeDecisions>[4]> {
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
  return answerRoute((job, request, kind) => side.command(job, request, kind), async () => assert.fail('no edge routes it'));
}

// The pickup of the job's runner (WorkflowRecovery.reconcile's resumeDecisions) twice: the first carries
// the decision on and finalizes it with its request; the second changes none of the job's logs. The
// guard holds before (no other mutation admitted) unless the cut came after the finalization.
async function pickedUpOnce(current: World, request: string, guarded: boolean): Promise<string> {
  const store = await checkpointStore(current.ports, current.job);
  if (guarded && !TERMINAL_STATES.includes((await current.core.jobs.read('app', 'T-1'))!.state)) {
    await assert.rejects(current.core.lockedJob({ workspace: 'app', ticket: 'T-1' }, async () => 'ran'), refusedWith('invalid_state'));
  }
  const pickup = (): Promise<void> => asRunner(current.dir, async () => resumeDecisions(current.ports, continuations, (await current.core.jobs.read('app', 'T-1'))!, (await store.load())!));
  await pickup();
  const after = (await store.load())!;
  const key = `decision:${after.decision_requests![request]!.consumed}`;
  assert.deepEqual([after.decision_requests![request]!.continued, typeof after.continuations![key]!.continued_at, after.continuations![key]!.intent!.effects.filter((effect) => !effect.done)], [true, 'string', []]);
  const logs = await logsOf(current);
  await pickup();
  assert.deepEqual(await logsOf(current), logs, 'a second pickup adds nothing, decision rows included');
  return key;
}

for (const writer of ['intent:decision', 'record:job_write', 'write:aborted', 'state:needs_human>aborted', 'final']) {
  test(`a Stop whose runner is SIGKILLed right after ${writer}: the pickup carries it on from the saved resolution with nothing answered again, one abort and one state event, finalized once; a second pickup adds nothing`, async () => {
    const current = await world();
    await proved(current, 'claude_review');
    const { request } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: [] }, ['stop', 'accept']);
    killedAfter(current, { request: request.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' }, writer);
    await pickedUpOnce(current, request.id, writer !== 'final');
    assert.equal((await current.core.jobs.read('app', 'T-1'))!.state, 'aborted');
    assert.equal((await stateEvents(current, 'aborted')).length, 1);
  });
}

for (const writer of ['intent:decision', 'ledger', 'event:user_action', 'write:needs_human', 'effect:job_write', 'final']) {
  test(`a settlement whose runner is SIGKILLed right after ${writer}: the pickup completes it with nothing answered again: one ledger write, one settle event per entry, the settle edge taken once, the run never pinned; finalized once; a second pickup adds nothing`, async () => {
    const current = await world(BINDINGS, edges({ settle: 'findings' }));
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated'), entry('R2', 'open')]);
    await proved(current, 'implementer');
    const { request } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1', 'R2'] }, ['settle_findings', 'rerun_review'], ['R1', 'R2']);
    killedAfter(current, { request: request.id, head: null, action: 'settle_findings', payload: [{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'must_fix' }], reason: 'R1 is rare.', actor: 'user' }, writer);
    const key = await pickedUpOnce(current, request.id, writer !== 'final');
    assert.deepEqual((await current.core.jobs.readLedger('app', 'T-1')).map((item) => `${item.id}:${item.status}`), ['R1:accepted_risk', 'R2:user_fix']);
    const settles = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"action":"settle"')).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(settles.map((event) => [event.id, event.continuation, event.effect]), [['R1', key, 'event:user_action/settle/R1'], ['R2', key, 'event:user_action/settle/R2']]);
    const { superseded, decisions } = (await (await checkpointStore(current.ports, current.job)).load())!;
    assert.deepEqual([(await current.core.jobs.read('app', 'T-1'))!.workflow_superseded, superseded, decisions.applied.filter((id) => id === key).length, decisions.pending], [undefined, undefined, 1, null]);
  });
}

// A stock continuation staged and applied on the world's job: workflow route, intent at iteration 2 with
// the effects given; its key.
async function stagedJournal(current: World, extra: Partial<ContinuationRecord> = {}): Promise<string> {
  const store = await checkpointStore(current.ports, current.job);
  return asRunner(current.dir, async () => {
    const attempt = (await store.load())!.position.attempt!;
    const decision = { source: { stepId: 'a', attempt, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0 as const, kind: 'retry' as const, to: 'a', rule: { kind: 'edge' as const, edgeId: 'told', edgeIndex: 0 } };
    const key = `command:${extra.action === 'say' ? 'say' : 'accept'}:${attempt}`;
    await store.stageContinuation(key, { action: 'accept', original_stop: { code: 'escalated', message: 'm' }, continued_at: null, route: 'workflow', decision, destination_attempt: null, intent: { iteration: 2, effects: [] }, ...extra } as ContinuationRecord);
    await store.applyDecision(key);
    return key;
  });
}

test('a ledger write replayed from its journal is made only over the ledger it was computed from: one changed since is a checkpoint_conflict and stays as it is; the saved result already there is its proof, nothing written', async () => {
  const before = [entry('R1', 'open')];
  const settled = [entry('R1', 'accepted_risk')];
  // A settlement's ledger write recorded in its continuation's journal, then cut before its write.
  const cutOff = async (): Promise<{ current: World; replay: (jobs: Pick<JobStore, 'readLedger' | 'writeLedger'>) => Promise<unknown>; ledger: () => Promise<LedgerEntry[]>; done: () => Promise<boolean | undefined> }> => {
    const current = await world();
    await proved(current, 'implementer');
    const key = await stagedJournal(current);
    await current.core.jobs.writeLedger('app', 'T-1', before);
    const job = (await current.core.jobs.read('app', 'T-1'))!;
    const replay = (jobs: Pick<JobStore, 'readLedger' | 'writeLedger'>): Promise<unknown> =>
      asRunner(current.dir, () => withJournal(current.core.jobs, current.core.config.stateDir, job, key, () => journaledLedger(jobs, job, 'settle', () => ({ ledger: settled }))));
    const cut = { readLedger: (workspace: string, ticket: string) => current.core.jobs.readLedger(workspace, ticket), writeLedger: async (): Promise<void> => { throw new Error('cut'); } };
    await assert.rejects(replay(cut), /cut/);
    const done = async (): Promise<boolean | undefined> => (await (await checkpointStore(current.ports, job)).load())!.continuations![key]!.intent!.effects.find((effect) => effect.kind === 'ledger')?.done;
    assert.equal(await done(), false);
    return { current, replay, ledger: () => current.core.jobs.readLedger('app', 'T-1'), done };
  };
  // The ledger changed after the effect was recorded: the replay refuses and leaves it, the effect unproved.
  const changedSince = await cutOff();
  const changed = [entry('R1', 'open'), entry('R2', 'open')];
  await changedSince.current.core.jobs.writeLedger('app', 'T-1', changed);
  await assert.rejects(changedSince.replay(changedSince.current.core.jobs), refusedWith('checkpoint_conflict'));
  assert.deepEqual([await changedSince.ledger(), await changedSince.done()], [changed, false]);
  // Still the ledger it was computed from: the saved result written once, the effect marked.
  const unchanged = await cutOff();
  await unchanged.replay(unchanged.current.core.jobs);
  assert.deepEqual([await unchanged.ledger(), await unchanged.done()], [settled, true]);
  // The saved result already there (the write made before the cut): its proof; no write is made.
  const written = await cutOff();
  await written.current.core.jobs.writeLedger('app', 'T-1', settled);
  const refusing = { readLedger: (workspace: string, ticket: string) => written.current.core.jobs.readLedger(workspace, ticket), writeLedger: async (): Promise<void> => assert.fail('no write is made') };
  await written.replay(refusing);
  assert.deepEqual([await written.ledger(), await written.done()], [settled, true]);
});

test('an unfinished journal keeps the guard: one staged a moment ago (no effect yet) and a fully marked prefix are both unfinished; only its finalization releases the job', async () => {
  const current = await world();
  await proved(current, 'implementer');
  const key = await stagedJournal(current);
  const store = await checkpointStore(current.ports, current.job);
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  const notCarriedOut = refusedWith('invalid_state', 'A command of this job is not carried out yet: its runner reconciles it first, then takes the next command. Only Abort and Reset change the job meanwhile.');
  // A journal with no effect: every recorded effect done, still unfinished.
  await assert.rejects(refusePendingDecision(current.ports, job), notCarriedOut);
  // A prefix recorded and marked (the handler cut before its next effect): still unfinished.
  await asRunner(current.dir, async () => {
    await store.recordContinuationEffect(key, { kind: 'ledger', selector: 'accept', input_sha256: createHash('sha256').update('x').digest('hex') });
    await store.markContinuationEffect(key, 'ledger', 'accept');
  });
  await assert.rejects(refusePendingDecision(current.ports, job), notCarriedOut);
  // Finalized: the job is free.
  await asRunner(current.dir, () => store.finalizeContinuation(key, STARTED));
  await refusePendingDecision(current.ports, job);
});

test('a journal-bound Say has its binding: validated on the job and exposed by the dispatch, so only the journal\'s stricter evidence retires it', async () => {
  const current = await world();
  await proved(current, 'implementer');
  const id = await enqueue(current.dir, { kind: 'say', message: 'Look again.' });
  await takeRequest(current.dir);
  const { sha256 } = (await heldSay(current.dir, id))!;
  const key = await stagedJournal(current, { action: 'say', input: { request_id: id, sha256 }, intent: { iteration: 2, effects: [{ kind: 'say', selector: id, input_sha256: sha256, done: false }] } });
  assert.deepEqual(await sayBindingOf(current.ports, (await current.core.jobs.read('app', 'T-1'))!, id), { sha256, continuation: key });
  const classic = { idle: true, apply: async () => undefined, resume: async () => undefined, recover: async () => undefined, stop: async () => undefined };
  const side = { sayBinding: (job: Job, request: string) => sayBindingOf(current.ports, job, request) } as unknown as WorkflowSide;
  const dispatch = new WorkflowDispatch(classic, side, current.core.engine, async () => current.core.jobs.read('app', 'T-1'));
  assert.deepEqual(await dispatch.sayBinding(id), { sha256, continuation: key });
  // A marked prompt followed only by an initialization: the legacy evidence would retire it, the journal's keeps it held.
  const attempt = '20261212T100001000Z-0000000a';
  await writeFile(current.core.jobs.eventsPath('app', 'T-1'), `${JSON.stringify({ ts: STARTED, iteration: 2, prompt: 'Look again.', by: 'user', say: sayMarker(id, key), attempt })}\n${JSON.stringify({ ts: STARTED, iteration: 2, message: { type: 'system', subtype: 'init' }, attempt })}\n`);
  assert.deepEqual([await sayDelivered(current.dir, id, { sha256, continuation: key, journal: true }), await sayDelivered(current.dir, id)], [false, true]);
});

test('a journaled continuation is never withdrawn once an effect of it is recorded: a drop or an abandon conflicts and leaves its journal; a legacy one beside it on the same job is dropped as before', async () => {
  const current = await world();
  const store = await checkpointStore(current.ports, current.job);
  await proved(current, 'implementer');
  await asRunner(current.dir, async () => {
    const checkpoint = (await store.load())!;
    const attempt = checkpoint.position.attempt!;
    const decision = { source: { stepId: 'a', attempt, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0 as const, kind: 'retry' as const, to: 'a', rule: { kind: 'edge' as const, edgeId: 'told', edgeIndex: 0 } };
    const journaledKey = `command:accept:${attempt}`;
    await store.stageContinuation(journaledKey, { action: 'accept', original_stop: { code: 'escalated', message: 'm' }, continued_at: null, route: 'workflow', decision, destination_attempt: null, intent: { iteration: 2, effects: [] } });
    await store.applyDecision(journaledKey);
    await store.recordContinuationEffect(journaledKey, { kind: 'ledger', selector: 'accept', input_sha256: createHash('sha256').update('x').digest('hex') });
    await assert.rejects(store.dropContinuation(journaledKey), { code: 'checkpoint_conflict' });
    await assert.rejects(store.dropContinuation(journaledKey, true), { code: 'checkpoint_conflict' });
    assert.equal((await store.load())!.continuations![journaledKey]!.intent!.effects.length, 1);
    // A legacy (unjournaled) continuation on the same job: staged, never applied, dropped as before.
    const legacyKey = `command:retry:${attempt}`;
    await store.stageContinuation(legacyKey, { action: 'retry', original_stop: { code: 'tests_unavailable', message: 'm' }, continued_at: null, route: 'classic' });
    const dropped = await store.dropContinuation(legacyKey);
    assert.deepEqual([dropped.continuations?.[legacyKey], dropped.continuations?.[journaledKey]?.action], [undefined, 'accept']);
  });
});

test('a Say continuation picked up again and again: undelivered, its held request goes back on the queue once; once delivered, it is carried out once and the request retired; no pin', async () => {
  const current = await world();
  const store = await checkpointStore(current.ports, current.job);
  await proved(current, 'implementer');
  const id = await enqueue(current.dir, { kind: 'say', message: 'Look again.' });
  await takeRequest(current.dir);
  const held = (await heldSay(current.dir, id))!;
  const job = { ...current.job, state: 'working' as const };
  await current.core.jobs.write(job);
  const key = await asRunner(current.dir, async () => {
    const checkpoint = (await store.load())!;
    const at = `command:say:${checkpoint.position.attempt}`;
    const decision = { source: { stepId: 'a', attempt: checkpoint.position.attempt, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0 as const, kind: 'retry' as const, to: 'a', rule: { kind: 'edge' as const, edgeId: 'told', edgeIndex: 0 } };
    await store.stageContinuation(at, { action: 'say', original_stop: { code: 'escalated', message: 'm' }, continued_at: null, route: 'workflow', decision, destination_attempt: null, input: { request_id: id, sha256: held.sha256 } });
    await store.applyDecision(at);
    return at;
  });
  // Moved on (working), undelivered: the first pickup puts the request back, the second finds none held.
  for (let pickup = 0; pickup < 2; pickup += 1) {
    await asRunner(current.dir, async () => pickUpContinuations(current.ports, job, (await store.load())!));
  }
  assert.deepEqual([(await readdir(join(current.dir, 'queue'))).filter((name) => name.endsWith('.json')), (await store.load())!.continuations![key]!.continued_at], [[`${id}.json`], null]);
  // Taken again and delivered (its prompt, then the session's message): carried out once, retired.
  await takeRequest(current.dir);
  await sessionGot(current, id, key);
  for (let pickup = 0; pickup < 2; pickup += 1) {
    await asRunner(current.dir, async () => pickUpContinuations(current.ports, job, (await store.load())!));
  }
  const after = (await store.load())!;
  assert.deepEqual([typeof after.continuations![key]!.continued_at, await heldSay(current.dir, id), after.superseded, (await current.core.jobs.read('app', 'T-1'))!.workflow_superseded], ['string', undefined, undefined, undefined]);
});

test('a Say continuation\'s delivery is proved only by its own request (ID and bound SHA-256): a changed or missing request leaves it open whatever the log says; a matching delivery carries it out once and the retired request keeps its bytes as the proof', async () => {
  for (const variant of ['changed', 'missing', 'matching'] as const) {
    const current = await world();
    const store = await checkpointStore(current.ports, current.job);
    await proved(current, 'implementer');
    const id = await enqueue(current.dir, { kind: 'say', message: 'Look again.' });
    await takeRequest(current.dir);
    const held = (await heldSay(current.dir, id))!;
    const job = { ...current.job, state: 'working' as const };
    await current.core.jobs.write(job);
    const key = await asRunner(current.dir, async () => {
      const checkpoint = (await store.load())!;
      const at = `command:say:${checkpoint.position.attempt}`;
      const decision = { source: { stepId: 'a', attempt: checkpoint.position.attempt, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0 as const, kind: 'retry' as const, to: 'a', rule: { kind: 'edge' as const, edgeId: 'told', edgeIndex: 0 } };
      await store.stageContinuation(at, { action: 'say', original_stop: { code: 'escalated', message: 'm' }, continued_at: null, route: 'workflow', decision, destination_attempt: null, input: { request_id: id, sha256: held.sha256 } });
      await store.applyDecision(at);
      return at;
    });
    const message = variant === 'changed' ? 'Something else.' : 'Look again.';
    if (variant === 'changed') {
      await writeFile(join(current.dir, 'queue', `.say-${id}.json`), JSON.stringify({ kind: 'say', message }));
    } else if (variant === 'missing') {
      await rm(join(current.dir, 'queue', `.say-${id}.json`));
    }
    // The log shows the request's own marker delivered (with the changed request's own message for the changed variant).
    await sessionGot(current, id, key, message);
    for (let pickup = 0; pickup < 2; pickup += 1) {
      await asRunner(current.dir, async () => pickUpContinuations(current.ports, job, (await store.load())!));
    }
    const continued = (await store.load())!.continuations![key]!.continued_at;
    if (variant !== 'matching') {
      assert.equal(continued, null, variant);
      await assert.rejects(refusePendingDecision(current.ports, job), refusedWith('invalid_state'), variant);
      continue;
    }
    assert.equal(typeof continued, 'string');
    assert.deepEqual([await heldSay(current.dir, id), (await heldSay(current.dir, id, true))?.sha256, await sayDelivered(current.dir, id, { sha256: held.sha256, continuation: key })], [undefined, held.sha256, true]);
  }
});

test('two identical Says queued before the first prompt is logged, cut off before the second delivery: the first is carried out on its own marker; the pickup delivers the second exactly once, under its own request and continuation, and retires each request only on its own evidence', async () => {
  const current = await world();
  const store = await checkpointStore(current.ports, current.job);
  await proved(current, 'implementer');
  const first = await enqueue(current.dir, { kind: 'say', message: 'Look again.' });
  const second = await enqueue(current.dir, { kind: 'say', message: 'Look again.' });
  await takeRequest(current.dir);
  await takeRequest(current.dir);
  const job = { ...current.job, state: 'working' as const };
  await current.core.jobs.write(job);
  // Each Say a continuation of its own completed attempt's stop.
  const keys: string[] = [];
  for (const id of [first, second]) {
    if (keys.length > 0) {
      await proved(current, 'implementer');
    }
    await asRunner(current.dir, async () => {
      const checkpoint = (await store.load())!;
      const key = `command:say:${checkpoint.position.attempt}`;
      keys.push(key);
      const decision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0 as const, kind: 'retry' as const, to: 'a', rule: { kind: 'edge' as const, edgeId: 'told', edgeIndex: 0 } };
      await store.stageContinuation(key, { action: 'say', original_stop: { code: 'escalated', message: 'm' }, continued_at: null, route: 'workflow', decision, destination_attempt: null, input: { request_id: id, sha256: (await heldSay(current.dir, id))!.sha256 } });
      await store.applyDecision(key);
    });
  }
  const [a, b] = keys as [string, string];
  // The first Say's prompt is logged (its marker); the runner is cut off before the second's.
  await sessionGot(current, first, a);
  // The replay: the classic Say again, the session getting the prompt with the marker of the request
  // and continuation it runs under (what TurnsPart's Say writes from sayScope and continuationScope).
  const replays: Array<[string, string | undefined]> = [];
  const replay = async (_job: Job, key: string): Promise<void> => {
    replays.push([key, sayScope.getStore()]);
    await sessionGot(current, sayScope.getStore()!, key);
  };
  await asRunner(current.dir, async () => pickUpContinuations(current.ports, job, (await store.load())!, replay));
  // After the first pickup: the first carried out and retired on its own marker; the second, whose
  // text the log already holds, replayed once under its own IDs, still held until its own evidence is seen.
  let after = (await store.load())!;
  assert.deepEqual([typeof after.continuations![a]!.continued_at, await heldSay(current.dir, first), (await heldSay(current.dir, first, true)) !== undefined], ['string', undefined, true]);
  assert.deepEqual([after.continuations![b]!.continued_at, (await heldSay(current.dir, second)) !== undefined, replays], [null, true, [[b, second]]]);
  await asRunner(current.dir, async () => pickUpContinuations(current.ports, job, (await store.load())!, replay));
  after = (await store.load())!;
  assert.deepEqual([typeof after.continuations![b]!.continued_at, await heldSay(current.dir, second), (await heldSay(current.dir, second, true)) !== undefined, replays.length], ['string', undefined, true, 1]);
  const prompts = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"by":"user"'));
  assert.deepEqual([prompts.filter((line) => line.includes(second)).length, prompts.filter((line) => line.includes(first)).length], [1, 1]);
});

test('a stock command\'s continuation not reconciled holds the job-scoped guard and the gate barrier wherever the cursor went: no gate routes and the checkpoint keeps its bytes; the gate reconciles it once it can (a Say once delivered), and the guard is released', async () => {
  const current = await world();
  const store = await checkpointStore(current.ports, current.job);
  await proved(current, 'implementer');
  const id = await enqueue(current.dir, { kind: 'say', message: 'Look again.' });
  await takeRequest(current.dir);
  const held = (await heldSay(current.dir, id))!;
  // The Say published (the job working, the cursor moved past its stop), its turn not run yet.
  const job = { ...current.job, state: 'working' as const };
  await current.core.jobs.write(job);
  const key = await asRunner(current.dir, async () => {
    const checkpoint = (await store.load())!;
    const at = `command:say:${checkpoint.position.attempt}`;
    const decision = { source: { stepId: 'a', attempt: checkpoint.position.attempt, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0 as const, kind: 'retry' as const, to: 'a', rule: { kind: 'edge' as const, edgeId: 'told', edgeIndex: 0 } };
    await store.stageContinuation(at, { action: 'say', original_stop: { code: 'escalated', message: 'm' }, continued_at: null, route: 'workflow', decision, destination_attempt: null, input: { request_id: id, sha256: held.sha256 } });
    await store.applyDecision(at);
    return at;
  });
  await assert.rejects(refusePendingDecision(current.ports, job), refusedWith('invalid_state'));
  const before = await checkpointBytes(current);
  await asRunner(current.dir, async () => {
    for (const boundary of ['turn', 'review', 'prepare', 'tests', 'e2e', 'mr_text'] as const) {
      assert.equal((await current.core.steps.gate({ ...job, state: 'awaiting_review' }, boundary, { status: 'pass' })).go, false, boundary);
    }
  });
  assert.deepEqual(await checkpointBytes(current), before);
  // Its message reached the Implementer (its prompt, then the session's message), the turn still
  // running: a mutation sf serve makes itself (Pause's job-scoped entry) is admitted, before any gate.
  await sessionGot(current, id, key);
  assert.equal(await current.core.lockedJob({ workspace: 'app', ticket: 'T-1' }, async () => 'admitted'), 'admitted');
  assert.equal((await store.load())!.continuations![key]!.continued_at, null);
  // The turn's gate carries it out (its record), its request retired.
  await asRunner(current.dir, () => current.core.steps.gate(job, 'turn', { status: 'pass' }));
  assert.deepEqual([typeof (await store.load())!.continuations![key]!.continued_at, await heldSay(current.dir, id)], ['string', undefined]);
  await refusePendingDecision(current.ports, job);
});

test('a gate_rounds stop binds cap_reached to the frozen stalled_gate_rounds and the count of the round that stopped, its refused Fix with it, with that round\'s capture and the results it cites; below the limit, one not frozen, or without that round\'s own complete capture the stop stays native', async () => {
  const idle = { eligibility: 'skipped', origin: null, result_attempt: null, status: null, gap: null, findings: [], dropped: [] };
  const limits = { limits: { iterations: null, cost_usd: null, codex_tokens: null, stalled_gate_rounds: 3 } };
  const stopping = { stalled: 2, named: true, applied: true, stopped: 'gate_rounds' as string | null, iteration: 1, gate: 'skipped', staged: false };
  for (const each of [
    { ...stopping, name: 'at the limit', staged: true },
    { ...stopping, name: 'one round fewer', stalled: 1 },
    { ...stopping, name: 'not frozen', named: false },
    { ...stopping, name: 'a round that went by the setting', applied: false },
    { ...stopping, name: 'no capture', stopped: null },
    { ...stopping, name: 'a capture of another stop', stopped: 'gate_budget' },
    { ...stopping, name: 'a capture of another iteration', iteration: 2 },
    { ...stopping, name: 'the gate\'s result missing', gate: 'missing' },
  ]) {
    const current = await world(BINDINGS, limits, undefined, each.named);
    const decision = await proved(current, 'claude_review');
    const { attempt, path } = (await (await checkpointStore(current.ports, current.job)).load())!.attempts[decision.source.attempt!]!.resultRef!;
    const claude = { ...idle, eligibility: 'eligible', origin: 'fresh', result_attempt: { id: attempt, path }, status: 'findings' };
    const gate = each.gate === 'missing' ? { ...idle, eligibility: 'eligible', origin: 'fresh', gap: 'missing_attempt' } : idle;
    const capture = `iterations/00${each.iteration}/review-round-${attempt}.json`;
    const policy = { gate_fixes: 3, gate_stalled: each.stalled, stalled_fixes: 2, gate_budget_from: 0, least_open: 1, gate_tokens: 10, changed_lines: 5, gate_max_tokens: 1000, gate_max_rounds: 3, max_iterations: 10, provider_limit: null, ...(each.applied ? { frozen_limits: ['stalled_gate_rounds'] } : {}) };
    if (each.stopped !== null) {
      await mkdir(current.core.jobs.iterationDir('app', 'T-1', each.iteration), { recursive: true });
      await writeFile(join(current.dir, capture), JSON.stringify({ schema_version: 1, job_created_at: current.job.created_at, iteration: each.iteration, children: { claude_review: claude, codex_gate: gate }, policy, classic: { kind: 'stop', code: each.stopped, step: null } }));
    }
    // The job's own count is without the refused round, and stays so.
    const job = { ...current.job, gate_stalled: each.stalled };
    await current.core.jobs.write(job);
    const published = await asRunner(current.dir, () => requestHold(current.ports, job, { code: 'gate_rounds', message: 'The gate\'s limit.' }));
    assert.equal(published.code, each.staged ? DECISION_REQUESTED : 'gate_rounds', each.name);
    assert.equal((await current.core.jobs.read('app', 'T-1'))!.gate_stalled, each.stalled);
    const [request] = await listDecisions(current.ports, job);
    if (!each.staged) {
      assert.deepEqual([request, published.message], [undefined, 'The gate\'s limit.'], each.name);
      continue;
    }
    const kept = (await (await checkpointStore(current.ports, job)).load())!.decision_requests![request!.id]!.request;
    assert.deepEqual([kept.category, kept.cause, kept.offers.map((offer) => offer.action), kept.stop_code], ['cap_reached', { kind: 'cap', code: 'gate_rounds', limit: 3, used: 3, waived_ids: [] }, ['stop', 'accept'], 'gate_rounds']);
    assert.deepEqual(kept.evidence.map((evidence) => evidence.path).sort(), [capture, path].sort());
  }
});

test('a gate_budget stop after a review binds cap_reached to the snapshot\'s frozen gate budget, the round\'s gate tokens that reached it and the fresh reviewer result it cites; a prelaunch hold, a round of another stop, no budget or one the claim did not freeze, tokens below it or an eligible reviewer without its result keep the native stop', async () => {
  const idle = { eligibility: 'budget_held', origin: null, result_attempt: null, status: null, gap: null, findings: [], dropped: [] };
  // The frozen budget: 600 tokens per started 1000 changed lines (1800 for 2001 lines).
  const frozen = { limits: { iterations: null, cost_usd: null, codex_tokens: null, gate_token_budget: { tokens_per_block: 600, changed_lines_per_block: 1000 } } };
  const cases = [
    { name: 'post-review', claude: 'fresh', gate: 'idle', stopped: 'gate_budget', limits: frozen, tokens: 2500, staged: true },
    { name: 'prelaunch', claude: 'held', gate: 'idle', stopped: 'gate_budget', limits: frozen, tokens: 2500, staged: false },
    { name: 'another stop', claude: 'fresh', gate: 'idle', stopped: 'gate_rounds', limits: frozen, tokens: 2500, staged: false },
    { name: 'no frozen budget', claude: 'fresh', gate: 'idle', stopped: 'gate_budget', limits: {}, tokens: 2500, staged: false },
    { name: 'the workflow\'s budget not frozen', claude: 'fresh', gate: 'idle', stopped: 'gate_budget', limits: frozen, unnamed: true, tokens: 2500, staged: false },
    { name: 'a round that went by the setting, of as many tokens', claude: 'fresh', gate: 'idle', stopped: 'gate_budget', limits: frozen, setting: true, tokens: 2500, staged: false },
    { name: 'below the budget', claude: 'fresh', gate: 'idle', stopped: 'gate_budget', limits: frozen, tokens: 1500, staged: false },
    { name: 'gate result missing', claude: 'fresh', gate: 'missing', stopped: 'gate_budget', limits: frozen, tokens: 2500, staged: false },
  ] as const;
  for (const each of cases) {
    const current = await world(BINDINGS, each.limits, undefined, !('unnamed' in each));
    const decision = await proved(current, 'claude_review');
    const { attempt, path } = (await (await checkpointStore(current.ports, current.job)).load())!.attempts[decision.source.attempt!]!.resultRef!;
    const status = (JSON.parse(await readFile(join(current.dir, path), 'utf8')) as { status: string }).status;
    const claude = each.claude === 'fresh' ? { ...idle, eligibility: 'eligible', origin: 'fresh', result_attempt: { id: attempt, path }, status } : { ...idle, eligibility: 'skipped' };
    const gate = each.gate === 'idle' ? idle : { ...idle, eligibility: 'eligible', origin: 'fresh', gap: 'missing_attempt' };
    const capture = `iterations/001/review-round-${attempt}.json`;
    const policy = { gate_fixes: 0, gate_stalled: 0, stalled_fixes: 0, gate_budget_from: 0, least_open: null, gate_tokens: each.tokens, changed_lines: 2001, gate_max_tokens: 600, gate_max_rounds: 3, max_iterations: 10, provider_limit: null, ...('setting' in each ? {} : { frozen_limits: ['gate_token_budget'] }) };
    await writeFile(join(current.dir, capture), JSON.stringify({ schema_version: 1, job_created_at: current.job.created_at, iteration: 1, children: { claude_review: claude, codex_gate: gate }, policy, classic: { kind: 'stop', code: each.stopped, step: null } }));
    const published = await asRunner(current.dir, () => requestHold(current.ports, current.job, { code: 'gate_budget', message: 'Over the budget.' }));
    assert.equal(published.code, each.staged ? DECISION_REQUESTED : 'gate_budget', each.name);
    const [request] = await listDecisions(current.ports, current.job);
    if (!each.staged) {
      assert.equal(request, undefined, each.name);
      continue;
    }
    const kept = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![request!.id]!.request;
    assert.deepEqual([kept.category, kept.cause, kept.offers.map((offer) => offer.action), kept.stop_code], ['cap_reached', { kind: 'cap', code: 'gate_budget', limit: 1800, used: 2500, waived_ids: [] }, ['stop', 'accept'], 'gate_budget']);
    assert.deepEqual([capture, path].map((item) => kept.evidence.some((evidence) => evidence.path === item)), [true, true]);
  }
});

// A job on frozen limits of 1 review round, 1 gate round and 600 tokens per 1000 changed lines, with the
// capture of a round that stopped with this code, complete, under this policy (undefined leaves it out),
// one contested finding in its ledger.
async function stoppedUnder(code: 'gate_rounds' | 'gate_budget' | 'review_churn' | 'review_disputed', policy: unknown): Promise<{ current: World; capture: string; written: Record<string, unknown> }> {
  const current = await world(BINDINGS, { limits: { iterations: null, cost_usd: null, codex_tokens: null, stalled_review_rounds: 1, stalled_gate_rounds: 1,gate_token_budget: { tokens_per_block: 600, changed_lines_per_block: 1000 } } });
  const { source } = await proved(current, 'claude_review');
  const { attempt, path } = (await (await checkpointStore(current.ports, current.job)).load())!.attempts[source.attempt!]!.resultRef!;
  const claude = { eligibility: 'eligible', origin: 'fresh', result_attempt: { id: attempt, path }, status: 'findings', gap: null, findings: [], dropped: [] };
  const written = {
    schema_version: 1, job_created_at: current.job.created_at, iteration: 1, children: { claude_review: claude, codex_gate: { ...claude, eligibility: 'skipped', origin: null, result_attempt: null, status: null } },
    policy, ledger: { before: [entry('R1', 'contested')], proposed: null }, classic: { kind: 'stop', code, step: null },
  };
  const capture = `iterations/001/review-round-${attempt}.json`;
  await writeFile(join(current.dir, capture), JSON.stringify(written));
  return { current, capture, written };
}
const provenPolicy = {
  gate_fixes: 1, gate_stalled: 0, stalled_fixes: 0, gate_budget_from: 0, least_open: 1, gate_tokens: 2500, changed_lines: 2001, gate_max_tokens: 600, gate_max_rounds: 1, max_iterations: 10, provider_limit: null,
  frozen_limits: ['stalled_gate_rounds', 'gate_token_budget'],
};

test('a capture whose policy is missing or malformed, or lacks a valid count that its stop\'s request would state, proves no cap: the gate_rounds or gate_budget stop stays native', async () => {
  const { gate_stalled: _stalled, ...uncounted } = provenPolicy;
  const { gate_tokens: _tokens, ...unmeasured } = provenPolicy;
  const { changed_lines: _lines, ...unsized } = provenPolicy;
  const { gate_max_rounds: _rounds, ...unlimited } = provenPolicy;
  const broken = [undefined, null, 'policy', [], { ...provenPolicy, frozen_limits: 'stalled_gate_rounds gate_token_budget' }, { ...provenPolicy, frozen_limits: null }];
  const counts = [null, '2500', -1, 2500.5, true, {}];
  const cases: Array<{ code: 'gate_rounds' | 'gate_budget'; policy: unknown; staged?: true }> = [
    { code: 'gate_rounds', policy: provenPolicy, staged: true },
    ...[...broken, uncounted, ...counts.map((count) => ({ ...provenPolicy, gate_stalled: count }))].map((policy) => ({ code: 'gate_rounds' as const, policy })),
    { code: 'gate_budget', policy: provenPolicy, staged: true },
    { code: 'gate_budget', policy: { ...provenPolicy, changed_lines: null }, staged: true }, // not known: one block
    ...[
      ...broken, unmeasured, unsized, unlimited, ...counts.map((count) => ({ ...provenPolicy, gate_tokens: count })),
      ...counts.filter((count) => count !== null).map((count) => ({ ...provenPolicy, changed_lines: count })),
    ].map((policy) => ({ code: 'gate_budget' as const, policy })),
  ];
  for (const { code, policy, staged } of cases) {
    const { current } = await stoppedUnder(code, policy);
    const published = await asRunner(current.dir, () => requestHold(current.ports, current.job, { code, message: 'The limit.' }));
    assert.equal(published.code, staged === true ? DECISION_REQUESTED : code, `${code} ${JSON.stringify(policy)}`);
    assert.equal((await listDecisions(current.ports, current.job)).length, staged === true ? 1 : 0);
  }
});

test('a capture without a readable classic decision or reviewers proves no stop: each of the four stops that would bind it stays native, and none fails', async () => {
  for (const code of ['gate_rounds', 'gate_budget', 'review_churn', 'review_disputed'] as const) {
    const { current, capture, written } = await stoppedUnder(code, { ...provenPolicy, frozen_limits: [...provenPolicy.frozen_limits, 'stalled_review_rounds'] });
    const { classic, ...undecided } = written;
    const { children, ...unreviewed } = written;
    const job = { ...current.job, stalled_fixes: 1 };
    const broken: Array<[string, Record<string, unknown>]> = [
      ['no classic', undecided],
      ...[null, code, [], {}, { ...(classic as object), code: null }].map((value): [string, Record<string, unknown>] => [`classic ${JSON.stringify(value)}`, { ...written, classic: value }]),
      ['no children', unreviewed],
      ['children null', { ...written, children: null }],
      ...(code === 'gate_budget' ? [['the gate null', { ...written, children: { ...(children as object), codex_gate: null } }] as [string, Record<string, unknown>]] : []),
    ];
    const hold = async (round: Record<string, unknown>): Promise<{ code: string; message: string }> => {
      await writeFile(join(current.dir, capture), JSON.stringify(round));
      return asRunner(current.dir, () => requestHold(current.ports, job, { code, message: 'The limit.' }));
    };
    for (const [name, round] of broken) {
      assert.deepEqual(await hold(round), { code, message: 'The limit.' }, `${code}: ${name}`);
      assert.deepEqual(await listDecisions(current.ports, job), [], `${code}: ${name}`);
    }
    assert.equal((await hold(written)).code, DECISION_REQUESTED, `${code}: the whole capture`);
  }
});

test('a gate_budget request goes by one capture: when a newer one of another limit appears between the check of its frozen limit and the reading of its budget, the stop stays native', async () => {
  const { current, capture, written } = await stoppedUnder('gate_budget', provenPolicy);
  const { frozen_limits: _frozen, ...setting } = provenPolicy;
  const newer = join(current.dir, 'iterations/001/review-round-20991231T000000000Z-00000000.json');
  const { jobs } = current.ports.store;
  const iterationDir = jobs.iterationDir.bind(jobs);
  let calls = 0;
  // The first call lists the captures; the newer one is written before the next.
  jobs.iterationDir = (...args) => {
    calls += 1;
    if (calls === 2) {
      writeFileSync(newer, JSON.stringify({ ...written, policy: setting }));
    }
    return iterationDir(...args);
  };
  const published = await asRunner(current.dir, () => requestHold(current.ports, current.job, { code: 'gate_budget', message: 'The limit.' }));
  assert.deepEqual([published.code, existsSync(newer), existsSync(join(current.dir, capture))], ['gate_budget', true, true]);
  assert.deepEqual(await listDecisions(current.ports, current.job), []);
});

test('a review_disputed round binds a dispute only when every eligible reviewer\'s result is cited and verified: one whose eligible gate left no result keeps the native stop', async () => {
  const idle = { eligibility: 'budget_held', origin: null, result_attempt: null, status: null, gap: null, findings: [], dropped: [] };
  for (const [gateLeft, staged] of [['idle', true], ['missing', false]] as const) {
    const current = await world();
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'contested')]);
    const decision = await proved(current, 'claude_review');
    const { attempt, path } = (await (await checkpointStore(current.ports, current.job)).load())!.attempts[decision.source.attempt!]!.resultRef!;
    const status = (JSON.parse(await readFile(join(current.dir, path), 'utf8')) as { status: string }).status;
    const claude = { ...idle, eligibility: 'eligible', origin: 'fresh', result_attempt: { id: attempt, path }, status };
    const gate = gateLeft === 'idle' ? idle : { ...idle, eligibility: 'eligible', origin: 'fresh', gap: 'missing_attempt' };
    await writeFile(join(current.dir, `iterations/001/review-round-${attempt}.json`), JSON.stringify({
      schema_version: 1, job_created_at: current.job.created_at, iteration: 1, children: { claude_review: claude, codex_gate: gate }, ledger: { before: [entry('R1', 'contested')], proposed: null }, classic: { kind: 'stop', code: 'review_disputed', step: null },
    }));
    const published = await asRunner(current.dir, () => requestHold(current.ports, current.job, { code: 'review_disputed', message: 'Disputed.' }));
    assert.equal(published.code, staged ? DECISION_REQUESTED : 'review_disputed', gateLeft);
    assert.deepEqual((await listDecisions(current.ports, current.job)).map((item) => item.category), staged ? ['reviewer_dispute'] : [], gateLeft);
  }
});

test('while a request is unanswered no gate routes or starts anything: every boundary answers go false and the checkpoint keeps its bytes; once answered the gate is free again', async () => {
  const current = await world();
  await proved(current, 'claude_review');
  const { request, job } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: [] }, ['stop', 'accept']);
  const before = await checkpointBytes(current);
  await asRunner(current.dir, async () => {
    for (const boundary of ['turn', 'review', 'prepare', 'tests', 'e2e', 'mr_text'] as const) {
      const answer = await current.core.steps.gate({ ...job, state: 'awaiting_review' }, boundary, { status: 'pass' });
      assert.equal(answer.go, false, boundary);
    }
  });
  assert.deepEqual(await checkpointBytes(current), before);
  // Answered (Stop): the request is consumed, and the hold no longer blocks a gate.
  await asRunner(current.dir, () => resolveDecision(current.ports, continuations, job, { request: request.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' }));
  assert.equal((await (await checkpointStore(current.ports, job)).load())!.decision_requests![request.id]!.consumed !== null, true);
});

test('an Accept of a review stop the native handler admits is consumed with a classic-route continuation in one write, the job back at the saved stop', async () => {
  const current = await world(BINDINGS, edges({ accept: 'findings' }));
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'open')]);
  await proved(current, 'claude_review');
  const { request, job } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R1'] }, ['stop', 'accept']);
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, job, { request: request.id, head: null, action: 'accept', payload: null, reason: 'Ship it.', actor: 'user' }));
  const checkpoint = (await (await checkpointStore(current.ports, job)).load())!;
  const record = checkpoint.continuations![resolved.classic!.key]!;
  assert.deepEqual([record.route, record.action, record.original_stop.code, record.continued_at, checkpoint.decision_requests![request.id]!.consumed !== null], ['classic', 'accept', request.stop_code, null, true]);
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.error?.code, request.stop_code);
  // Its journal stays guarded (listed, mutations refused) until it is finalized, but for its own native
  // handler, which carries it out in that journal.
  const scope = { workspace: 'app', ticket: 'T-1' };
  assert.deepEqual((await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!)).map((each) => each.id), [request.id]);
  await assert.rejects(current.core.lockedJob(scope, async () => 'ran'), refusedWith('invalid_state'));
  await withJournal(current.core.jobs, current.core.config.stateDir, (await current.core.jobs.read('app', 'T-1'))!, resolved.classic!.key, async () => {
    assert.deepEqual(await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!), []);
    assert.equal(await current.core.lockedJob(scope, async () => 'ran'), 'ran');
  });
  // Answered again with the same Accept: the same continuation, staged once.
  const again = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, job, { request: request.id, head: resolved.result.resolution_id, action: 'accept', payload: null, reason: 'Ship it.', actor: 'user' }).catch((error: unknown) => error));
  assert.ok(!(again instanceof Error) || (again as FactoryError).code === 'invalid_state', String(again));
  assert.equal(Object.keys((await (await checkpointStore(current.ports, job)).load())!.continuations!).length, 1);
});

test('the job-scoped lock refuses every mutation while a decision of the current run is pending: a staged hold, the published stop; never a finished job', async () => {
  const current = await world();
  const scope = { workspace: 'app', ticket: 'T-1' };
  const ran = (): Promise<string> => current.core.lockedJob(scope, async () => 'ran');
  assert.equal(await ran(), 'ran');
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  // Staged, its stop not yet published: the job still awaits review.
  await assert.rejects(ran(), refusedWith('invalid_state', PENDING));
  const held = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  await assert.rejects(ran(), refusedWith('invalid_state', PENDING));
  // The answer and Abort take the lock without the scope.
  assert.equal(await current.core.locked(async () => 'answer'), 'answer');
  const [pending] = await listDecisions(current.ports, held);
  await asRunner(current.dir, () => resolveDecision(current.ports, continuations, held, { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' }));
  assert.equal(await ran(), 'ran');
});

test('across the transports (the CLI\'s command, the dashboard\'s job POST and the last review\'s Dismiss, a queued request) a pending decision refuses the mutation before any check; Abort and Reset stay; only the local CLI authorizes an answer', async () => {
  const run = async (): Promise<{ current: World; execution: Execution }> => {
    const current = await world();
    await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
    await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
    // The workspace's checkout, a repository of its own (Abort and Reset clear its sandbox lock).
    const checkout = join(current.root, 'checkout');
    execFileSync('git', ['init', '-q', checkout]);
    const workspace = { name: 'app', workCheckout: checkout } as unknown as Workspace;
    return { current, execution: new Execution(current.config, async () => workspace, () => undefined, '', {}) };
  };
  const { current, execution } = await run();
  const pending = refusedWith('invalid_state', PENDING);
  await assert.rejects(COMMANDS.say.run({ execution } as unknown as Serve, ['app', 'T-1', 'Go', 'on.']) as Promise<unknown>, pending);
  await assert.rejects(COMMANDS.restart.run({ execution } as unknown as Serve, ['app', 'T-1'], {}) as Promise<unknown>, pending);
  await assert.rejects(POST_ROUTES.say.call(execution as unknown as DashboardActions, undefined, ['app', 'T-1'], { message: 'Go on.' }), pending);
  await assert.rejects(POST_ROUTES.accept.call(execution as unknown as DashboardActions, undefined, ['app', 'T-1'], {}), pending);
  await assert.rejects(POST_ROUTES.pause.call(execution as unknown as DashboardActions, undefined, ['app', 'T-1'], {}), pending);
  await assert.rejects(execution.settle('app', 'T-1', 'R1', 'accept', 'n'), pending);
  await assert.rejects(execution.dismissLastReview('app', 'T-1', 1, ['C1']), pending);
  // An answer without the local CLI's authority (the dashboard, MCP, a forged token) is refused first.
  const [listed] = await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!);
  const answer = { request: listed!.id, head: null, action: 'stop', payload: null, reason: 'r' };
  for (const authority of [undefined, { kind: 'local_cli' as const }]) {
    await assert.rejects(execution.resolveDecision('app', 'T-1', answer, authority), refusedWith('decision_authority_required'));
  }
  await assert.rejects(COMMANDS.decisionResolve.run({ execution } as unknown as Serve, ['app', 'T-1', listed!.id, 'none', 'stop', 'null', 'r']) as Promise<unknown>, refusedWith('decision_authority_required'));
  assert.equal(issueDecisionAuthority() === issueDecisionAuthority(), false);
  // A request queued before the hold is refused again where the job's runner applies it.
  const runner = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', { runner: { workspace: 'app', ticket: 'T-1' } });
  for (const request of [{ kind: 'accept' }, { kind: 'say', message: 'Go on.' }, { kind: 'settle', id: 'R1', decision: 'accept', note: 'n' }, { kind: 'review' }] as const) {
    await assert.rejects(runner.apply(request), pending, request.kind);
  }
  // Abort stays open; the job is aborted with its worktree kept.
  const aborted = await execution.abort('app', 'T-1', false);
  assert.equal(aborted.state, 'aborted');
  // Reset stays open too.
  const second = await run();
  await second.execution.reset('app', 'T-1');
  assert.equal(await second.current.core.jobs.read('app', 'T-1'), undefined);
});

test('a review stop\'s waived IDs are exactly what its classic Accept leaves unapplied: the gate\'s items at the gate\'s stops, settled entries and gate items at review_churn', () => {
  const items = [{ path: 'src/a.ts', problem: 'Gate major.', expected: 'e', severity: 'major' as const }, { path: 'src/b.ts', problem: 'Gate nit.', expected: 'e', severity: 'nit' as const }];
  const gate = { reviewer: 'codex', verdict: 'fix', items, started_at: STARTED, ended_at: STARTED } as unknown as GateRecord;
  const ledger = [entry('R1', 'open'), entry('R2', 'escalated'), entry('R3', 'fixed')];
  const ids = items.map((item) => gateItemId(1, item));
  assert.ok(ids.every((id) => /^gate:1:[0-9a-f]{16}$/.test(id)) && ids[0] === `gate:1:${canonicalSha256(items[0]).slice(0, 16)}`);
  for (const code of ['gate_rounds', 'gate_budget']) {
    assert.deepEqual(acceptWaivedIds(ledger, code, gate, 1), ids, code);
    assert.deepEqual(acceptWaivedIds(ledger, code, undefined, 1), [], code);
  }
  assert.deepEqual(acceptWaivedIds(ledger, 'iteration_limit', gate, 1), ['R1']);
  const churn = acceptWaivedIds(ledger, 'review_churn', gate, 1);
  assert.equal(churn[0], 'R1');
  assert.ok(churn.length > 1 && churn.slice(1).every((id) => /^(R\d+|gate:1:[0-9a-f]{16})$/.test(id)), churn.join(','));
  assert.equal(churn.includes('R2'), false);
});

test('a finished job takes a further answer to a consumed request as history only, under its runner lock; its head and state stay', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const stopped = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  const [pending] = await listDecisions(current.ports, stopped);
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, stopped, { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' }));
  const workspace = { name: 'app', workCheckout: current.root } as unknown as Workspace;
  const execution = new Execution(current.config, async () => workspace, () => undefined, '', {});
  const authority = issueDecisionAuthority();
  const receipt = await execution.resolveDecision('app', 'T-1', { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Enough.' }, authority);
  assert.equal(receipt.resolution_id, resolved.result.resolution_id);
  const later = await execution.resolveDecision('app', 'T-1', { request: pending!.id, head: resolved.result.resolution_id, action: 'stop', payload: null, reason: 'Recorded later.' }, authority);
  const kept = (await (await checkpointStore(current.ports, stopped)).load())!.decision_requests![pending!.id]!;
  assert.deepEqual([kept.head, kept.consumed, kept.continued, kept.resolutions.length, kept.resolutions[1]!.id], [resolved.result.resolution_id, resolved.result.resolution_id, true, 2, later.resolution_id]);
  await assert.rejects(execution.resolveDecision('app', 'T-1', { request: pending!.id, head: null, action: 'accept', payload: null, reason: 'r' }, authority), refusedWith('decision_action_unknown'));
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.state, 'aborted');
});

// The three records that make an old run (workflow-dispatch.ts's refuseOldRun), written past the store, which keeps a pin.
const OLD_RUNS: Array<[kind: string, old: (job: Job) => Job]> = [
  ['no engine', ({ engine: _engine, ...rest }) => rest],
  ['engine: classic', (job) => ({ ...job, engine: 'classic' })],
  ['workflow_superseded', (job) => ({ ...job, workflow_superseded: 'command' })],
];
const writeRecord = (current: World, record: Job): Promise<void> => writeFile(join(current.dir, 'job.json'), `${JSON.stringify(record, null, 2)}\n`);
// The answers refused in an old run's words; the job's files as they were and nothing queued.
async function refusedAsOldRun(current: World, label: string, answers: Array<() => Promise<unknown>>): Promise<void> {
  const before = await jobFiles(current);
  for (const [index, answered] of answers.entries()) {
    await assert.rejects(answered(), refusedWith('invalid_state', classicRunGone(current.job).message), `${label}: answer ${index + 1}`);
  }
  assert.deepEqual([await jobFiles(current), await exists(join(current.dir, 'queue'))], [before, false], label);
}

test('sf decision resolve on an old run of each kind, stopped or finished: every answer (an exact repeat, a further one, one nothing offers, an unknown request) meets the old run\'s refusal and changes no file; the authority and a missing job are refused first; a finished run on the workflow engine gets its receipt, and a pin in the checkpoint alone keeps decision_request_unknown', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const stopped = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  const [pending] = await listDecisions(current.ports, stopped);
  const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
  const authority = issueDecisionAuthority();
  const stop = { request: pending!.id, head: null as string | null, action: 'stop', payload: null, reason: 'Enough.' };
  const answers = (head: string | null) => [stop, { ...stop, head, reason: 'Recorded later.' }, { ...stop, action: 'accept' }, { ...stop, action: 'unknown' }, { ...stop, request: 'f'.repeat(64) }]
    .map((answer) => () => execution.resolveDecision('app', 'T-1', answer, authority));
  for (const [kind, old] of OLD_RUNS) {
    await writeRecord(current, old(stopped));
    await refusedAsOldRun(current, `${kind}, needs_human`, answers(null));
  }
  await writeRecord(current, stopped);
  const { result } = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, stopped, { ...stop, actor: 'user' }));
  const aborted = await jobNow(current);
  assert.equal(aborted.state, 'aborted');
  for (const [kind, old] of OLD_RUNS) {
    await writeRecord(current, old(aborted));
    await refusedAsOldRun(current, `${kind}, aborted`, answers(result.resolution_id));
    await assert.rejects(execution.resolveDecision('app', 'T-1', stop), refusedWith('decision_authority_required'), kind);
  }
  await assert.rejects(execution.resolveDecision('app', 'GONE-1', stop, authority), refusedWith('job_not_found'));
  await writeRecord(current, aborted);
  assert.equal((await execution.resolveDecision('app', 'T-1', stop, authority)).resolution_id, result.resolution_id);
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, aborted)).supersede('command'));
  await assert.rejects(execution.resolveDecision('app', 'T-1', stop, authority), refusedWith('decision_request_unknown'));
});

test('sf decide and the dashboard\'s batch answer on an old run of each kind, stopped or finished: a batch not answered and one answered already meet the old run\'s refusal and change no file; a pin in the checkpoint alone keeps the stale answer and the receipt of a repeat', async () => {
  for (const answered of [false, true]) {
    const current = await routed([dispute(RERUN)], ROUTED);
    await freeze(current);
    const [batch] = await batchesOf(current);
    const receipt = answered ? (await confirm(current, batch!.id, 'yes')).receipt : undefined;
    const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
    const answer = (given: 'yes' | 'no', kind: 'local_cli' | 'dashboard_batch' = 'local_cli') => execution.confirmDecisionBatch('app', 'T-1', batch!.id, given, issueDecisionAuthority(kind));
    const record = await jobNow(current);
    for (const [kind, old] of OLD_RUNS) {
      for (const state of [record.state, 'aborted'] as const) {
        await writeRecord(current, old({ ...record, state }));
        await refusedAsOldRun(current, `${kind}, ${state}, answered: ${answered}`, [() => answer('yes'), () => answer('no'), () => answer('yes', 'dashboard_batch')]);
      }
    }
    await writeRecord(current, record);
    await asRunner(current.dir, async () => (await checkpointStore(current.ports, record)).supersede('command'));
    await (receipt === undefined ? assert.rejects(answer('yes'), refusedWith('decision_batch_stale')) : assert.deepEqual(await answer('yes'), receipt));
  }
});

test('the arbiter actor only with the runner\'s grant: a refused recheck writes nothing; a granted answer is a version 2 record written with its records and carried out as the user\'s; the user\'s same words are no receipt of it', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const stopped = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  const [pending] = await listDecisions(current.ports, stopped);
  // A fixture grant: the arbiter's own rules (src/workflow-arbiter.ts) never answer Stop; only the
  // grant's mechanics are tested here.
  const answer = { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'arbiter' };
  const before = await checkpointBytes(current);
  const refusing = { recheck: async () => Promise.reject(new FactoryError('decision_authority_required', 'Not the arbiter\'s.')), alongside: () => assert.fail('nothing is written') };
  await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, stopped, answer, refusing), refusedWith('decision_authority_required', 'Not the arbiter\'s.')));
  // A forged actor without any grant, as a queued request would carry it.
  await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, stopped, answer), refusedWith('decision_authority_required')));
  assert.deepEqual(await checkpointBytes(current), before);
  const written: string[] = [];
  const granting = { recheck: async () => undefined, alongside: (_next: WorkflowCheckpointV1, resolution: { id: string; actor: string }) => void written.push(`${resolution.actor} ${resolution.id}`) };
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, stopped, answer, granting));
  assert.equal(resolved.result.state, 'aborted');
  const kept = (await (await checkpointStore(current.ports, stopped)).load())!.decision_requests![pending!.id]!;
  assert.deepEqual([kept.resolutions.length, kept.resolutions[0]!.actor, (kept.resolutions[0] as { schema_version?: number }).schema_version, kept.consumed, kept.continued], [1, 'arbiter', 2, resolved.result.resolution_id, true]);
  assert.deepEqual(written, [`arbiter ${resolved.result.resolution_id}`]);
  // The user's same answer on the same head is not the arbiter's receipt: a stale head.
  await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, stopped, { ...answer, actor: 'user' }), refusedWith('decision_head_conflict')));
});

test('a needs_human decision published on a job already at needs_human writes decision_requested with the mark; a direct hold on invalid recovery data keeps its native stop', async () => {
  const current = await world();
  const native = await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const recovery = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
  const snapshot = (await (await checkpointStore(current.ports, native)).snapshot())!;
  const published = await asRunner(current.dir, () => recovery.publish(native, snapshot.payload.workflow, 'command:settle:x', capStop));
  assert.deepEqual([published.state, published.error?.code, published.workflow_decision], ['needs_human', DECISION_REQUESTED, 'command:settle:x']);
  assert.equal((await listDecisions(current.ports, published)).length, 1);
  const broken = await world();
  await rm(join(broken.dir, 'workflow.checkpoint.json'));
  assert.deepEqual(await asRunner(broken.dir, () => requestHold(broken.ports, broken.job, { code: 'gate_budget', message: 'Budget.' })), { code: 'gate_budget', message: 'Budget.' });
});

// A guarded workflow agent's sandbox refusal at the world's prelaunch position (step a, no attempt,
// iterations 2), as the launcher hands it over.
async function refusalAt(current: World, overrides: Partial<SandboxRefusal['context']> = {}, launchId = 'a'.repeat(32)): Promise<Extract<AgentHold, { code: 'sandbox_unavailable' }>> {
  const snapshot = (await (await checkpointStore(current.ports, current.job)).snapshot())!;
  const context = {
    workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, step_id: 'a', attempt: null, iterations: 2,
    executor: { handler: stepHandler(snapshot.payload.workflow, 'a') ?? '', vendor: 'claude' as const }, role: 'review' as const, ...overrides,
  };
  return { kind: 'needs_human', code: 'sandbox_unavailable', message: 'refused', refusal: { reason: 'bwrap_missing', launch_id: launchId, refused_at: STARTED, context } };
}

test('a sandbox refusal of the current prelaunch position stages an infrastructure_error request with Retry and Stop, proved by its refusal record; the published and restored stops start with the sandbox words', async () => {
  const current = await world();
  const hold = await refusalAt(current);
  const published = await asRunner(current.dir, () => sandboxHold(current.ports, current.job, hold));
  assert.deepEqual(published, { code: DECISION_REQUESTED, message: `${WORKFLOW_SANDBOX_STOP}. ${WAITING}` });
  const [pending] = await listDecisions(current.ports, current.job);
  assert.ok(pending !== undefined);
  const request = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![pending.id]!.request;
  assert.deepEqual(request.cause, { kind: 'infrastructure', code: 'sandbox_unavailable', reason: 'bwrap_missing' });
  assert.deepEqual(request.offers.map((offer) => offer.handler), ['retry', 'stop']);
  assert.deepEqual([request.stop_code, request.stop_message], ['sandbox_unavailable', sandboxStopMessage('bwrap_missing')]);
  assert.ok(request.stop_message!.startsWith(WORKFLOW_SANDBOX_STOP));
  assert.deepEqual(request.evidence.map((item) => item.path), [`${REFUSALS_DIR}/${'a'.repeat(32)}.json`]);
  assert.equal(await evidenceIntact(current.dir, request.evidence), true);
  // The record names the run, the snapshot, the position and the executor; no path, no diagnostic.
  const record = JSON.parse(await readFile(join(current.dir, request.evidence[0]!.path), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), ['attempt', 'created_at', 'executor', 'iterations', 'launch_id', 'reason', 'refused_at', 'role', 'schema_version', 'snapshot_digest', 'step_id', 'ticket', 'workspace']);
  // A changed record no longer proves the request.
  await writeFile(join(current.dir, request.evidence[0]!.path), '{}\n');
  assert.equal(await evidenceIntact(current.dir, request.evidence), false);
  assert.equal(decisionMessage(current.job, request), `${WORKFLOW_SANDBOX_STOP}. ${WAITING}`);
  assert.equal(decisionMessage(current.job), WAITING);
});

test('a sandbox refusal keeps its native stop without an infrastructure binding, and is dropped when it is another run\'s, snapshot\'s, position\'s or executor\'s', async () => {
  const unbound = await world({ caps: BINDINGS.caps });
  const native = await asRunner(unbound.dir, async () => sandboxHold(unbound.ports, unbound.job, await refusalAt(unbound)));
  assert.deepEqual(native, { code: 'sandbox_unavailable', message: sandboxStopMessage('bwrap_missing') });
  assert.deepEqual(await listDecisions(unbound.ports, unbound.job), []);
  const current = await world();
  for (const stale of [{ created_at: '2026-12-12T11:00:00.000Z' }, { snapshot_digest: 'f'.repeat(64) }, { iterations: 3 }, { attempt: attemptId(STARTED) }, { step_id: 'b' }, { executor: { handler: 'other', vendor: 'claude' as const } }]) {
    const dropped = await asRunner(current.dir, async () => sandboxHold(current.ports, current.job, await refusalAt(current, stale)));
    assert.equal(dropped, undefined, JSON.stringify(stale));
  }
  // A launch ID that is not the nonce's form proves nothing either.
  assert.equal(await asRunner(current.dir, async () => sandboxHold(current.ports, current.job, await refusalAt(current, {}, '../x'))), undefined);
  assert.deepEqual(await listDecisions(current.ports, current.job), []);
});

test('a step\'s sandbox refusal is published at decision_requested, its attempt still the checkpoint\'s cursor', async () => {
  const current = await world();
  const hold = await refusalAt(current);
  const before = (await (await checkpointStore(current.ports, current.job)).load())!.position;
  assert.equal(await asRunner(current.dir, () => publishHold(current.ports, current.job, { ok: false, hold }, { action: 'verdict' })), true);
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.state, job.error], ['needs_human', { code: DECISION_REQUESTED, message: `${WORKFLOW_SANDBOX_STOP}. ${WAITING}` }]);
  assert.deepEqual((await (await checkpointStore(current.ports, current.job)).load())!.position, before);
});

test('a sandbox request is proved by its own refusal record: one record naming the request\'s run, snapshot, position and reason; a prelaunch one is admitted for arbitration on it', async () => {
  const current = await world();
  await asRunner(current.dir, async () => sandboxHold(current.ports, current.job, await refusalAt(current)));
  const [pending] = await listDecisions(current.ports, current.job);
  const request = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![pending!.id]!.request;
  assert.equal(await refusalProved(current.dir, request), true);
  assert.equal(request.origin.attempt, null, 'a prelaunch refusal');
  for (const stale of [{ origin: { ...request.origin, iterations: 3 } }, { snapshot_digest: 'e'.repeat(64) }, { created_at: '2026-12-12T11:00:00.000Z' }, { cause: { ...request.cause, reason: 'scratch_unsafe' } }, { evidence: [] }]) {
    assert.equal(await refusalProved(current.dir, { ...request, ...stale } as WorkflowDecisionRequestV1), false, JSON.stringify(stale));
  }
  // Another cause is proved by its evidence alone.
  assert.equal(await refusalProved(current.dir, { ...request, cause: { kind: 'infrastructure', code: 'tests_unavailable' } }), true);
  // A changed record fails both the digest and the record's own check.
  await writeFile(join(current.dir, request.evidence[0]!.path), '{}\n');
  assert.equal(await refusalProved(current.dir, request), false);
});

test('Go on at a hold runs its held step again: a review round runs its reviewers again; MR preparation is prepared again; any other message is the Implementer\'s', async () => {
  const current = await world();
  const ports = current.ports;
  // A login hold published from the review round.
  await publishHold(ports, current.job, { ok: false, hold: { kind: 'needs_human', code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION, vendor: 'claude' } }, { action: 'verdict' });
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error?.code, atHeldStep(held)], ['needs_human', WORKFLOW_AUTH_REFRESH_REQUIRED, true]);
  assert.equal(await heldPreparation(current.core.jobs, held, 'Go on.'), false);
  assert.equal(await rerunHeldRound(ports, async () => assert.fail('no review for another message'), held, 'Look at x.'), undefined);
  const started: Job[] = [];
  const rerun = await rerunHeldRound(ports, async (job) => void started.push(job), { ...held, worktree: '/work/app' }, 'Go on.');
  assert.deepEqual([rerun?.state, started.map((job) => job.state)], ['awaiting_review', ['awaiting_review']]);
  // A hold published from MR preparation is prepared again.
  const preparing = await world();
  const atPrep: Job = { ...preparing.job, state: 'preparing_mr' };
  await preparing.core.jobs.write(atPrep);
  await publishHold(preparing.ports, atPrep, { ok: false, hold: { kind: 'needs_human', code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION, vendor: 'claude' } }, { action: 'mr_turn_end' });
  const heldPrep = (await preparing.core.jobs.read('app', 'T-1'))!;
  assert.equal(await heldPreparation(preparing.core.jobs, heldPrep, 'Go on.'), true);
  assert.equal(await heldPreparation(preparing.core.jobs, { ...heldPrep, mr_conflict_turn: true }, 'Go on.'), false, 'a conflict turn goes on as the Implementer\'s');
});

test('Go on at Clean\'s guarded stop (builtin_unavailable, published from awaiting_review, the run not at a review round) is not a review round\'s hold: no review or gate record removed, no review started', async () => {
  const current = await world();
  const at = '2026-12-12T10:30:00.000Z';
  const clean = { verdict: 'clean' as const, summary: 'Fine.', items: [], accepted_sensitive: [], started_at: at, ended_at: at };
  await mkdir(current.core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  await current.core.jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', ...clean, cost_usd: 0.5 });
  await current.core.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', ...clean, tokens: { input: 1, cached_input: 0, output: 1 } });
  const worktree = { ...current.job, worktree: '/work/app' };
  await current.core.jobs.write(worktree);
  // from: awaiting_review, as MrPart.prepareMr publishes Clean's refusal
  const held = await current.core.transition(worktree, 'needs_human', 'fix', { code: 'builtin_unavailable', message: 'The workflow builtin could not run: clean.' });
  assert.equal(await heldFrom(current.core.jobs, held), 'awaiting_review');
  assert.equal(await heldRoundGoOn(current.ports, held, 'Go on.'), false);
  assert.equal(await rerunHeldRound(current.ports, async () => assert.fail('no review at Clean\'s stop'), held, 'Go on.'), undefined);
  assert.notEqual(await current.core.jobs.readReview('app', 'T-1', 1), undefined, 'the review record kept');
  assert.notEqual(await current.core.jobs.readGate('app', 'T-1', 1), undefined, 'the gate record kept');
  assert.deepEqual([(await current.core.jobs.read('app', 'T-1'))!.state], ['needs_human']);
});

// A review round's sandbox refusal staged and published as decision_requested; the request as staged.
async function sandboxRequestOfRound(current: World): Promise<{ request: WorkflowDecisionRequestV1; job: Job }> {
  const hold = await refusalAt(current);
  await asRunner(current.dir, () => publishHold(current.ports, current.job, { ok: false, hold }, { action: 'verdict' }));
  const [pending] = await listDecisions(current.ports, current.job);
  const request = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![pending!.id]!.request;
  return { request, job: (await current.core.jobs.read('app', 'T-1'))! };
}

test('a stale refusal record is refused at arbiter admission and at the settlement of an answer', async () => {
  const current = await world();
  const { request, job } = await sandboxRequestOfRound(current);
  const checkpoint = (await (await checkpointStore(current.ports, job)).load())!;
  const snapshot = (await (await checkpointStore(current.ports, job)).snapshot())!;
  const entry = checkpoint.decision_requests![request.id]!;
  const proved = await gatherFacts(current.ports, job, checkpoint, snapshot.payload, entry);
  assert.ok(!('hold' in proved) || proved.hold !== 'The evidence the request was made on has changed.', 'a proved prelaunch refusal is admitted on its record');
  // A record naming another executor, rewritten with its digest updated in the request: still refused.
  const path = join(current.dir, request.evidence[0]!.path);
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  await writeFile(path, `${JSON.stringify({ ...record, executor: { handler: 'other', vendor: 'codex' } })}\n`);
  const resealed = { ...entry, request: { ...request, evidence: [{ path: request.evidence[0]!.path, sha256: createHash('sha256').update(await readFile(path)).digest('hex') }] } };
  assert.deepEqual(await gatherFacts(current.ports, job, checkpoint, snapshot.payload, resealed), { hold: 'The evidence the request was made on has changed.' });
  await writeFile(path, '{}\n');
  assert.deepEqual(await gatherFacts(current.ports, job, checkpoint, snapshot.payload, entry), { hold: 'The evidence the request was made on has changed.' });
  await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, job, { request: request.id, head: null, action: 'stop', payload: null, reason: 'r', actor: 'user' }),
    refusedWith('invalid_state', 'The evidence the decision request was made on has changed.')));
});

test('Retry of a review round\'s sandbox request goes the classic route back to the saved stop, where the held round is found and runs again', async () => {
  const current = await world();
  const { request, job } = await sandboxRequestOfRound(current);
  assert.deepEqual(request.offers.map((offer) => offer.handler), ['retry', 'stop']);
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, job, { request: request.id, head: null, action: 'retry', payload: null, reason: 'r', actor: 'user' }));
  assert.equal(resolved.classic?.kind, 'retry');
  const atStop = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([atStop.state, atStop.error?.code, atHeldStep(atStop)], ['needs_human', 'sandbox_unavailable', true]);
  assert.equal(await heldFrom(current.core.jobs, atStop), 'awaiting_review', 'the decision_requested publication is the held phase');
  assert.equal(await heldPreparation(current.core.jobs, atStop, 'Go on.'), false);
  const started: Job[] = [];
  const rerun = await rerunHeldRound(current.ports, async (next) => void started.push(next), { ...atStop, worktree: '/work/app' }, 'Go on.');
  assert.deepEqual([rerun?.state, started.length], ['awaiting_review', 1]);
});

test('the launch by the frozen claim: guarded for each role, with the job\'s path denials and only an owned session; without a verified snapshot it carries no digest', async () => {
  const current = await world();
  const job = { ...current.job, worktree: join(current.root, 'worktree') };
  // A home of the test's own: the job's path denials read the user settings there.
  const home = process.env.HOME;
  process.env.HOME = join(current.root, 'home');
  after(() => {
    process.env.HOME = home;
  });
  const guarded = (await agentLaunchFor(current.ports, job, 'review')).agentLaunch;
  assert.ok(guarded?.denials !== undefined, 'the job\'s path denials built');
  assert.ok(guarded !== undefined);
  assert.deepEqual([guarded.context.step_id, guarded.context.attempt, guarded.context.executor.vendor, guarded.context.role], ['a', null, 'claude', 'review']);
  assert.equal(guarded.ownedSession, undefined, 'a reviewer resumes nothing');
  assert.equal((await agentLaunchFor(current.ports, job, 'implementer')).agentLaunch?.ownedSession, null, 'nothing owned: the Implementer starts fresh');
  assert.equal((await agentLaunchFor(current.ports, job, 'gate')).agentLaunch?.context.executor.vendor, 'codex');
  await rm(join(current.dir, 'workflow.snapshot.json'), { force: true });
  assert.equal((await agentLaunchFor(current.ports, job, 'review')).agentLaunch?.context.snapshot_digest, '', 'no verified snapshot: the launch refuses (mount_unsafe)');
});

test('a review round with a reviewer\'s hold ends on that hold: its sibling\'s findings make no Fix', () => {
  const hold = { kind: 'needs_human', code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION, vendor: 'codex' } as const;
  assert.equal(roundHold({ claude: { result_attempt: undefined } as never, gate: { hold } }), hold);
  assert.equal(roundHold({ claude: { hold }, gate: undefined }), hold);
  assert.equal(roundHold({ claude: {}, gate: {} }), undefined, 'no hold: the round\'s outcome applies');
});

test('the login hold is never a decision request, and its stop offers Go on and Abort', async () => {
  const current = await world();
  const error = { code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION };
  assert.equal(await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, { ...capStop, reason: { code: 'result_needs_human' } }, error)), undefined);
  assert.deepEqual(STOPS.workflow_auth_refresh_required.actions.map((action) => action.id), ['goon', 'abort']);
  assert.deepEqual(await listDecisions(current.ports, current.job), []);
});

// An MR text the factory takes as valid.
const FLOOR_MR_TEXT = [
  'feat(T-1): Change the README', '',
  '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
  '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'Not checked: nothing to run.', '## Screenshots', 'N/A',
  '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
].join('\n');

test('Retry at the quality floor\'s stop with the tests\' evidence missing runs the checks again on the workflow through MR preparation\'s stock Retry edge, which a snapshot frozen before has: never pinned, the commit follows; the stop names only Retry', async () => {
  const env = await newEnv('workflow-floor-retry', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'workflow-floor-retry-repo', true);
  // The first run prints an environment dump (its log withheld whole), the run after the marker a clean line.
  const marker = join(env.home, 'floor-clean');
  const command = `if [ -e '${marker}' ]; then printf 'ok 1\\n'; else printf 'ALPHA=1\\nBETA=2\\nGAMMA=3\\n'; fi`;
  await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: command } } }, env.config);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': FLOOR_MR_TEXT }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const jobDir = join(env.state, 'jobs', 'app', 'T-1');
  const testsStarted = async (): Promise<number> => (await readFile(join(jobDir, 'events.jsonl'), 'utf8')).trim().split('\n').filter((line) => JSON.parse(line).type === 'tests_started').length;
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'workflow_floor_unmet');
    assert.equal(stopped.error.message, 'The quality floor is not met before the commit (tests: no readable evidence). Run the checks again with sf retry, or abort the job.');
    assert.equal(await testsStarted(), 1);
    // The frozen workflow has no edge from the evidence step: the Retry takes MR preparation's own.
    const frozen = { transitions: (await readWorkflowSnapshot(jobDir))!.workflow.transitions ?? [] };
    assert.deepEqual(frozen.transitions.filter((edge) => edge.from.node === 'evidence'), []);
    assert.ok(frozen.transitions.some((edge) => edge.id === 'retry_tests_unavailable' && edge.from.node === 'mr_prep'));
    // With the check unmet (the workspace's test command changed since its run), Retry is refused before
    // anything changes: never handed to the classic Retry.
    await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: `${command} # changed` } } }, env.config);
    const refused = await runCli(env, ['retry', 'app', 'T-1']);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr + refused.stdout, /sf retry at the quality floor runs the checks again only when a check's evidence is missing or its pass is on the merge with the target; the floor is not met \(tests: /);
    const held = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.deepEqual([held.error.code, await testsStarted()], ['workflow_floor_unmet', 1]);
    assert.equal((JSON.parse(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8')) as WorkflowCheckpointV1).superseded, undefined);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: command } } }, env.config);
    await writeFile(marker, '');
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal(await testsStarted(), 2);
    const checkpoint = JSON.parse(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8')) as WorkflowCheckpointV1;
    assert.equal(checkpoint.superseded, undefined, 'never pinned');
    assert.equal(JSON.parse(await readFile(join(jobDir, 'job.json'), 'utf8')).workflow_superseded, undefined);
    const continuation = Object.values(checkpoint.continuations ?? {}).find((record) => record.action === 'retry');
    assert.equal(continuation?.route, 'workflow');
    assert.equal(continuation?.original_stop.code, 'workflow_floor_unmet');
    const decision = continuation?.route === 'workflow' ? continuation.decision : undefined;
    assert.deepEqual(decision?.kind === 'retry' ? [decision.to, decision.rule] : undefined, ['mr_prep', { kind: 'edge', edgeId: 'retry_tests_unavailable', edgeIndex: frozen.transitions.findIndex((edge) => edge.id === 'retry_tests_unavailable') }]);
    assert.equal(checkpoint.results.evidence?.status, 'pass');
    const logs = await readdir(join(jobDir, 'evidence', 'tests'));
    assert.equal(logs.length, 2);
  } finally {
    await stop(served);
  }
});

test('a consumed Retry cut at the stop of a workspace with no test command, before Clean ran, is carried out once that has one: the first pickup starts Clean and ends in its test run, the second goes on from there: one Clean, one finalized answer, never pinned', async () => {
  const env = await newEnv('workflow-clean-retry-pickup', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'workflow-clean-retry-pickup-repo', true);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
    '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }', ''].join('\n'));
  await saveRegistry({ workspaces: { app: { read_checkout: repo } } }, env.config);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': FLOOR_MR_TEXT }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const first = await serve(env);
  try {
    await call(first, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(first, 'T-1', 'needs_human', 1);
    await until('the runner of the stopped job to end', async () => !(await exists(lockPath(join(env.state, 'jobs', 'app', 'T-1')))), 60_000);
  } finally {
    await stop(first);
  }
  const core = new Core({ stateDir: env.state } as Config, async () => assert.fail('no registry'), () => undefined, '', {});
  const ports = { store: core, locks: core, settings: core };
  const [dir, stopped] = [core.jobs.dir('app', 'T-1'), (await core.jobs.read('app', 'T-1'))!];
  const message = 'The workspace has no test command, so the required tests check cannot be met on the workflow engine. Add a test_command to the workspace and run sf retry.';
  assert.deepEqual(stopped.error, { code: 'tests_unavailable', message });
  // The stop's request, its Retry consumed, and the runner cut right after it put the job back at the stop the request saved.
  const store = await checkpointStore(ports, stopped);
  const { request, consumed } = await asRunner(dir, async () => {
    const [{ position }, { digest, payload }] = [(await store.load())!, (await store.snapshot())!];
    const cause: DecisionCause = { kind: 'infrastructure', code: 'tests_unavailable' };
    const fields = { workspace: 'app', ticket: 'T-1', created_at: stopped.created_at, snapshot_digest: digest, origin: { step_id: position.stepId, attempt: position.attempt, iterations: 0 }, cause };
    const made: WorkflowDecisionRequestV1 = {
      schema_version: 1, id: requestId(fields), ...fields, category: 'infrastructure_error', binding: 'infra', mode: 'human', offers: offersFor(payload.workflow.bindings.decisions!.infra!, ['retry', 'stop']), evidence: [],
      requested_at: stopped.updated_at, stop_code: 'tests_unavailable', stop_message: message,
    };
    await store.stageDecisionRequest(made);
    const held: Job = { ...stopped, error: { code: DECISION_REQUESTED, message: WAITING } };
    await core.jobs.write(held);
    const { resolution } = await store.resolveDecisionRequest({ requestId: made.id, priorHead: null, action: 'retry', payload: null, actor: 'user', at: stopped.updated_at, reason: 'It has one.' });
    assert.equal(await consumeAnswer(held, store, (await store.load())!, payload.workflow, made, 'retry', resolution.id, true), undefined);
    await withJournal(core.jobs, env.state, held, `decision:${resolution.id}`, () => journaledJobWrite(core.jobs, 'restore_stop', { ...held, error: stopped.error! }));
    return { request: made.id, consumed: resolution.id };
  });
  const attempts = async (step: string): Promise<number> => Object.values((await store.load())!.attempts).filter((attempt) => attempt.stepId === step).length;
  const cleans = (): Promise<number> => attempts('clean');
  const events = async () => (await readFile(core.jobs.eventsPath('app', 'T-1'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string; state?: { from: string; to: string } });
  const retried = async (): Promise<number> => (await events()).filter(({ state }) => state?.from === 'needs_human' && state.to === 'preparing_mr').length;
  // The one Clean of the answer, the answer finalized once and the run on its workflow.
  const carriedOnce = async (label: string): Promise<void> => {
    const [job, { superseded, decision_requests, continuations: kept }] = [(await core.jobs.read('app', 'T-1'))!, (await store.load())!];
    const { resolutions, consumed: head, continued } = decision_requests![request]!;
    assert.deepEqual([await cleans(), await retried(), job.workflow_superseded, superseded], [2, 1, undefined, undefined], label);
    assert.deepEqual([resolutions.map((each) => each.id), head, continued, typeof kept![`decision:${consumed}`]!.continued_at], [[consumed], consumed, true, 'string'], label);
  };
  assert.deepEqual([await cleans(), await retried(), (await store.load())!.decision_requests![request]!.continued], [1, 0, false], 'the cut');
  // The workspace has a test command by then: its first run waits until its runner is killed.
  const passes = join(env.home, 'tests-pass');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: `if [ -e '${passes}' ]; then echo 'ok 1'; else sleep 60; fi` } } }, env.config);
  const testsStarted = async (): Promise<number> => (await events()).filter(({ type }) => type === 'tests_started').length;
  const pickedUp = await serve(env);
  try {
    await until('the test run of the first pickup', async () => (await testsStarted()) === 1, 60_000);
    await until('the answer to be finalized', async () => (await store.load())!.decision_requests![request]!.continued, 60_000);
    await carriedOnce('the first pickup');
    process.kill(Number((await readFile(join(dir, 'runner.pid'), 'utf8')).split(/\s/)[0]), 'SIGKILL');
  } finally {
    await stop(pickedUp);
  }
  await writeFile(passes, '');
  const again = await serve(env);
  try {
    await waitFor(again, 'T-1', 'ready_for_human_review', 1);
    await carriedOnce('the second pickup');
    // The first preparation's child, which had no command, then one for each pickup: neither launched its run twice.
    assert.deepEqual([await testsStarted(), await attempts('tests')], [2, 3], 'the run cut is run again');
  } finally {
    await stop(again);
  }
});

// origin's main moved by one commit adding file, from a clone of its own (made once, pulled after):
// the new target commit.
function moveMain(repo: string, file: string): string {
  const bare = git(repo, 'remote', 'get-url', 'origin').trim();
  const pusher = `${bare}-pusher`;
  if (existsSync(pusher)) {
    git(pusher, 'pull', '-q', '--ff-only');
  } else {
    execFileSync('git', ['clone', '-q', bare, pusher]);
  }
  writeFileSync(join(pusher, file), `${file}\n`);
  git(pusher, 'add', file);
  git(pusher, 'commit', '-q', '-m', `chore: ${file}`);
  git(pusher, 'push', '-q', 'origin', 'main');
  return git(pusher, 'rev-parse', 'HEAD').trim();
}

// SF-449: a workflow job in a workspace with test_merged whose target moved after its base, before
// its tests: they pass on the merge into that target. The Implementer's first turn waits until
// origin's main moved; its MR text turn waits, once started, for seed (the tests' record rewritten
// before the quality floor reads it), then the job is awaited at state.
async function floorOnMerge(name: string, state: string, seed?: (jobs: JobStore, base: string) => Promise<void>): Promise<{ env: Awaited<ReturnType<typeof newEnv>>; served: Awaited<ReturnType<typeof serve>>; jobDir: string; stopped: Record<string, any>; target: string }> {
  const env = await newEnv(name, { SF_REVIEW: 'on' });
  const repo = await newRepo(env, `${name}-repo`, true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: 'printf \'ok 1\\n\'', test_merged: true } } }, env.config);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ waitFile: 'moved', write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { startFile: 'mr-started', waitFile: 'mr-release', write: { '.software-factory/T-1.mr.md': FLOOR_MR_TEXT }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const target = moveMain(repo, 'MOVED.md');
    await writeFile(join(env.home, 'moved'), '');
    await until('the MR text turn to start', () => exists(join(env.home, 'mr-started')), 60_000);
    const jobs = new JobStore(env.state);
    await seed?.(jobs, (await jobs.read('app', 'T-1'))!.base_commit!);
    await writeFile(join(env.home, 'mr-release'), '');
    const stopped = await waitFor(served, 'T-1', state, 1);
    return { env, served, jobDir: join(env.state, 'jobs', 'app', 'T-1'), stopped, target };
  } catch (error) {
    await stop(served);
    throw error;
  }
}

// The job's events of a type.
const eventsOf = async (jobDir: string, type: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(jobDir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === type);

// The codes of the job's stops, in order (its state changes into needs_human).
const stopsOf = async (jobDir: string): Promise<string[]> => (await readFile(join(jobDir, 'events.jsonl'), 'utf8')).trim().split('\n')
  .map((line) => (JSON.parse(line) as { state?: { to: string; error?: { code: string } } }).state).flatMap((state) => (state?.to === 'needs_human' ? [state.error?.code ?? ''] : []));

test('test_merged: tests that pass on the merge into the pinned target meet the quality floor: one run, no floor stop, ready with its proof on the merge\'s tree', async () => {
  const { env, served, jobDir, target } = await floorOnMerge('workflow-floor-merged-ready', 'ready_for_human_review');
  try {
    const jobs = new JobStore(env.state);
    const record = (await jobs.readTests('app', 'T-1', 1))!;
    const job = (await jobs.read('app', 'T-1'))!;
    // The job's base is the target once ready; the run merged from the base the iteration was built on.
    const meta = await jobs.readMeta('app', 'T-1', 1);
    assert.deepEqual([record.outcome, record.merged_into?.commit, record.merged_into?.base, job.target_commit], ['passed', target, meta.base_commit, target]);
    assert.notEqual(record.tree, meta.commit_tree, 'the merge\'s tree');
    assert.deepEqual([(await eventsOf(jobDir, 'tests_started')).length, (await eventsOf(jobDir, 'tests_merge')).length], [1, 1]);
    const attempt = (record.workflow_result as { attempt: string }).attempt;
    assert.equal((await readCommandAttempt(jobs, job, 'tests', 1, attempt))?.command_proof?.tree, record.tree);
    assert.deepEqual(await stopsOf(jobDir), [], 'no stop on the way');
    const checkpoint = JSON.parse(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8')) as WorkflowCheckpointV1;
    assert.deepEqual([checkpoint.superseded, checkpoint.results.evidence?.status], [undefined, 'pass']);
  } finally {
    await stop(served);
  }
});

// The floor's Retry of a pass on a merge that does not meet the floor (seed: the record as rewritten
// before the floor reads it; older: merged into an older target, else on the current merge without
// its proof): its tests run again, fresh, on the job's worktree, and the commit follows.
async function floorRetryOnWorktree(name: string, older: boolean): Promise<void> {
  const seed = async (jobs: JobStore, base: string): Promise<void> => {
    const { workflow_result: attachment, ...record } = (await jobs.readTests('app', 'T-1', 1))!;
    await jobs.writeTests('app', 'T-1', 1, older ? { ...record, workflow_result: attachment, merged_into: { ...record.merged_into!, commit: base } } : record);
  };
  const { env, served, jobDir, stopped, target } = await floorOnMerge(name, 'needs_human', seed);
  try {
    const jobs = new JobStore(env.state);
    const commitTree = (await jobs.readMeta('app', 'T-1', 1)).commit_tree!;
    const onMerge = (await jobs.readTests('app', 'T-1', 1))!;
    assert.deepEqual([onMerge.outcome, onMerge.merged_into?.ref, onMerge.merged_into?.commit], ['passed', 'origin/main', older ? (await jobs.read('app', 'T-1'))!.base_commit : target]);
    assert.match(onMerge.tree ?? '', /^[0-9a-f]{40}$/u);
    assert.notEqual(onMerge.tree, commitTree, 'the merge\'s tree');
    assert.equal(stopped.error.code, 'workflow_floor_unmet');
    assert.equal(stopped.error.message, 'The quality floor is not met before the commit (tests: no_reusable_pass). Run the checks again with sf retry, or abort the job.');
    assert.equal((await eventsOf(jobDir, 'tests_merge')).length, 1);
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    // Run again once, on the job's worktree: no merge built for it.
    assert.deepEqual([(await eventsOf(jobDir, 'tests_started')).length, (await eventsOf(jobDir, 'tests_merge')).length], [2, 1]);
    const onWorktree = (await jobs.readTests('app', 'T-1', 1))!;
    assert.deepEqual([onWorktree.outcome, Object.hasOwn(onWorktree, 'merged_into'), Object.hasOwn(onWorktree, 'reused'), onWorktree.tree], ['passed', false, false, commitTree]);
    const attempt = (onWorktree.workflow_result as { attempt: string }).attempt;
    const job = (await jobs.read('app', 'T-1'))!;
    assert.equal((await readCommandAttempt(jobs, job, 'tests', 1, attempt))?.command_proof?.tree, commitTree, 'the proof names the commit_tree');
    const checkpoint = JSON.parse(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8')) as WorkflowCheckpointV1;
    assert.equal(checkpoint.superseded, undefined, 'never pinned');
    const continuation = Object.values(checkpoint.continuations ?? {}).find((record) => record.action === 'retry');
    assert.deepEqual([continuation?.route, continuation?.original_stop.code], ['workflow', 'workflow_floor_unmet']);
    const decision = continuation?.route === 'workflow' ? continuation.decision : undefined;
    const transitions = (await readWorkflowSnapshot(jobDir))!.workflow.transitions ?? [];
    assert.deepEqual(decision?.kind === 'retry' ? [decision.to, decision.rule] : undefined, ['mr_prep', { kind: 'edge', edgeId: 'retry_tests_unavailable', edgeIndex: transitions.findIndex((edge) => edge.id === 'retry_tests_unavailable') }]);
    assert.equal(checkpoint.results.evidence?.status, 'pass');
  } finally {
    await stop(served);
  }
}

test('Retry at the quality floor\'s stop with the tests passed only on a merge into an older target runs them again on the job\'s worktree through MR preparation\'s stock Retry edge: no new merge, its proof names the commit_tree, the floor passes and the commit follows', () => floorRetryOnWorktree('workflow-floor-merge', true));

test('Retry at the quality floor\'s stop with the tests passed on the current merge but their proof never attached runs them again on the job\'s worktree: the floor passes and the commit follows', () => floorRetryOnWorktree('workflow-floor-merge-unproved', false));

test('Retry at the quality floor\'s stop with the tests passed on another tree but not on the merge (no merged_into) is refused before anything changes', async () => {
  // Seeded before the floor reads it: the pass on the merge's tree without its merged_into.
  const gone = async (jobs: JobStore): Promise<void> => {
    const { merged_into: _merged, ...record } = (await jobs.readTests('app', 'T-1', 1))!;
    await jobs.writeTests('app', 'T-1', 1, record);
  };
  const { served, jobDir, stopped } = await floorOnMerge('workflow-floor-merge-gone', 'needs_human', gone);
  try {
    assert.equal(stopped.error.code, 'workflow_floor_unmet');
    assert.equal(stopped.error.message, 'The quality floor is not met before the commit (tests: no_reusable_pass). Tell the Implementer what to do, or abort the job.');
    const before = await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8');
    // Through the socket, as sf retry sends it: the refusal's code as well as its text.
    const refused = await callSocket(served.state, { command: 'retry', args: ['app', 'T-1'] });
    assert.deepEqual(refused.ok ? undefined : refused.error, {
      code: 'invalid_state',
      message: 'sf retry at the quality floor runs the checks again only when a check\'s evidence is missing or its pass is on the merge with the target; the floor is not met (tests: no_reusable_pass).',
    });
    const held = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.deepEqual([held.error.code, (await eventsOf(jobDir, 'tests_started')).length], ['workflow_floor_unmet', 1]);
    assert.equal(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8'), before, 'the checkpoint is unchanged');
  } finally {
    await stop(served);
  }
});

// The e2e command of the stale-rerun flows: it fails on every run (a proved failure the user may accept).
const FAILING_E2E = 'echo "E2E-FAILED: login.cy.ts › shows an error"; exit 1';

// The registry of the stale-rerun flows: test_merged, the test command given and FAILING_E2E.
const mergedRegistry = (env: Awaited<ReturnType<typeof newEnv>>, repo: string, testCommand: string): Promise<void> =>
  saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: testCommand, test_merged: true, e2e_command: FAILING_E2E } } }, env.config);

// SF-449: a workflow job with test_merged whose e2e specs fail on every run. origin's main moves
// (MOVED.md: first) after the job's base, before its first turn; its tests pass on the merge into first
// while the e2e specs fail, until e2e_failed (two E2E Fix rounds). With testsFail the tests fail on the
// first testsFail iterations (two Tests Fix rounds: the Fix allowance used up), and main moves to first
// only once those runs are over, as the next turn starts, before the marker tests-ok, which the test
// command may need, is created: a Tests Fix of a run on the merge would put the job onto first, and no
// later run would be on a merge. Then main moves again (MOVED2.md: second, a new target and merge tree),
// before the Accept's preparation of the same iteration.
async function e2eFailedOnMovedTarget(name: string, testCommand: (home: string) => string, testsFail: 0 | 2 = 0) {
  const env = await newEnv(name, { SF_REVIEW: 'on' });
  const repo = await newRepo(env, `${name}-repo`, true);
  await mergedRegistry(env, repo, testCommand(env.home));
  await putTask(env, repo, 'T-1', 'Change README');
  const iterations = testsFail + 3;
  const turns = Array.from({ length: iterations }, (_, index) => ({
    ...(index === 0 ? { waitFile: 'moved' } : {}), ...(testsFail > 0 && index === testsFail ? { startFile: 'passing-started', waitFile: 'passing' } : {}),
    write: { 'README.md': `iteration ${index + 1}\n` }, text: `iteration ${index + 1}`,
  }));
  await script(env, [...turns, { write: { '.software-factory/T-1.mr.md': FLOOR_MR_TEXT }, text: 'prepared' }]);
  await reviewScript(env, turns.map(() => ({ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } })));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    let first = testsFail > 0 ? '' : moveMain(repo, 'MOVED.md');
    await writeFile(join(env.home, 'moved'), '');
    if (testsFail > 0) {
      await until('the turn after the failing tests', () => exists(join(env.home, 'passing-started')), 120_000);
      first = moveMain(repo, 'MOVED.md');
      await writeFile(join(env.home, 'tests-ok'), '');
      await writeFile(join(env.home, 'passing'), '');
    }
    const stopped = await waitFor(served, 'T-1', 'needs_human', iterations);
    assert.equal(stopped.error.code, 'e2e_failed');
    const second = moveMain(repo, 'MOVED2.md');
    return { env, repo, served, jobDir: join(env.state, 'jobs', 'app', 'T-1'), iteration: iterations, first, second };
  } catch (error) {
    await stop(served);
    throw error;
  }
}

// The commits of the iteration's runs on the merge, in order.
const mergedInto = async (jobDir: string, iteration: number): Promise<unknown[]> => (await eventsOf(jobDir, 'tests_merge')).filter((event) => event.iteration === iteration).map((event) => event.commit);
const startedOn = async (jobDir: string, type: string, iteration: number): Promise<number> => (await eventsOf(jobDir, type)).filter((event) => event.iteration === iteration).length;

test('a later preparation of the same iteration that pins a newer target runs the stale tests once on the new merge: the Accept over the proved e2e failure keeps the e2e settled, the floor is met, ready', async () => {
  const { env, served, jobDir, iteration, first, second } = await e2eFailedOnMovedTarget('workflow-stale-rerun', () => 'printf \'ok 1\\n\'');
  try {
    const jobs = new JobStore(env.state);
    const stale = (await jobs.readTests('app', 'T-1', iteration))!;
    assert.deepEqual([stale.outcome, stale.merged_into?.commit], ['passed', first]);
    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', iteration);
    // Once on the new merge: a new merge tree, the e2e specs not run again.
    assert.deepEqual(await mergedInto(jobDir, iteration), [first, second]);
    assert.deepEqual([await startedOn(jobDir, 'tests_started', iteration), (await eventsOf(jobDir, 'e2e_started')).length], [2, 3]);
    const record = (await jobs.readTests('app', 'T-1', iteration))!;
    assert.deepEqual([record.outcome, record.merged_into?.commit, Object.hasOwn(record, 'reused')], ['passed', second, false]);
    assert.notEqual(record.tree, stale.tree, 'the merge\'s tree changed');
    assert.deepEqual([(await jobs.readTests('app', 'T-1', iteration, 'e2e'))!.outcome, (await jobs.read('app', 'T-1'))!.target_commit], ['accepted_failing', second]);
    assert.deepEqual(await stopsOf(jobDir), ['e2e_failed'], 'no floor stop');
    const checkpoint = JSON.parse(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8')) as WorkflowCheckpointV1;
    assert.deepEqual([checkpoint.superseded, checkpoint.results.evidence?.status], [undefined, 'pass']);
  } finally {
    await stop(served);
  }
});

test('a stale tests rerun that fails on the new merge with the Tests Fix allowance used up takes the ordinary check stop (tests_failed), not the floor\'s', async () => {
  const { env, served, jobDir, iteration, first, second } = await e2eFailedOnMovedTarget('workflow-stale-failed', (home) => `test -e '${home}/tests-ok' && test ! -e MOVED2.md`, 2);
  try {
    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    const stopped = await waitFor(served, 'T-1', 'needs_human', iteration);
    assert.equal(stopped.error.code, 'tests_failed');
    assert.deepEqual(await mergedInto(jobDir, iteration), [first, second]);
    const record = (await new JobStore(env.state).readTests('app', 'T-1', iteration))!;
    assert.deepEqual([record.outcome, record.merged_into?.commit], ['failed', second]);
    assert.deepEqual(await stopsOf(jobDir), ['e2e_failed', 'tests_failed']);
  } finally {
    await stop(served);
  }
});

test('a stale tests rerun that cannot run on the new merge takes the stop of a command that cannot run (command_unavailable), naming that merge', async () => {
  const { env, served, jobDir, iteration, first, second } = await e2eFailedOnMovedTarget('workflow-stale-unavailable', () => 'if [ -e MOVED2.md ]; then exit 127; fi; printf \'ok 1\\n\'');
  try {
    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    const stopped = await waitFor(served, 'T-1', 'needs_human', iteration);
    assert.equal(stopped.error.code, 'command_unavailable');
    assert.ok(String(stopped.error.message).includes(`merged into origin/main (${second.slice(0, 12)})`), stopped.error.message);
    assert.deepEqual(await mergedInto(jobDir, iteration), [first, second]);
    assert.deepEqual(await stopsOf(jobDir), ['e2e_failed', 'command_unavailable']);
  } finally {
    await stop(served);
  }
});

// A runner killed during the stale tests rerun; written: after the rerun wrote its pass on the new
// pin, before its proof was attached and its gate completed the workflow's child (the record put as
// the test step writes it first). Pickup runs it again, fresh, on the saved target: ready.
async function staleRerunKilled(name: string, written: boolean): Promise<void> {
  const { env, repo, served, jobDir, iteration, first, second } = await e2eFailedOnMovedTarget(name, () => 'printf \'ok 1\\n\'');
  const jobs = new JobStore(env.state);
  const stale = (await jobs.readTests('app', 'T-1', iteration))!;
  try {
    await mergedRegistry(env, repo, 'sleep 30');
    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    await until('the stale rerun to start', async () => (await startedOn(jobDir, 'tests_started', iteration)) === 2, 60_000);
    // The runner dies while the rerun runs on the merge into the new target.
    process.kill(Number((await readFile(join(jobDir, 'runner.pid'), 'utf8')).split(/\s/)[0]), 'SIGKILL');
  } finally {
    await stop(served);
  }
  assert.equal((await jobs.read('app', 'T-1'))!.target_commit, second, 'the saved target');
  await mergedRegistry(env, repo, 'printf \'ok 1\\n\'');
  if (written) {
    const { workflow_result: _attachment, ...record } = stale;
    const at = new Date().toISOString();
    await jobs.writeTests('app', 'T-1', iteration, { ...record, started_at: at, ended_at: at, merged_into: { ...stale.merged_into!, commit: second } });
  }
  const restarted = await serve(env);
  try {
    await waitFor(restarted, 'T-1', 'ready_for_human_review', iteration);
    assert.deepEqual(await mergedInto(jobDir, iteration), [first, second, second]);
    assert.deepEqual([await startedOn(jobDir, 'tests_started', iteration), (await eventsOf(jobDir, 'e2e_started')).length], [3, 3]);
    const record = (await jobs.readTests('app', 'T-1', iteration))!;
    assert.deepEqual([record.outcome, record.merged_into?.commit, Object.hasOwn(record, 'reused'), typeof record.workflow_result], ['passed', second, false, 'object']);
    assert.deepEqual(await stopsOf(jobDir), ['e2e_failed'], 'no floor stop');
  } finally {
    await stop(restarted);
  }
}

test('a runner killed during the stale tests rerun: pickup runs it again on the saved target and the job reaches ready', () => staleRerunKilled('workflow-stale-pickup', false));

test('a runner killed after the stale tests rerun wrote its pass, before its proof and the workflow\'s child: pickup runs it again, fresh, and the job reaches ready', () => staleRerunKilled('workflow-stale-pickup-written', true));

test('an e2e Retry on a newer target whose stale tests rerun is killed after writing its pass: pickup runs the tests again, fresh, then the pending e2e Retry; the join and the evidence step complete, ready', async () => {
  const env = await newEnv('workflow-stale-e2e-retry', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'workflow-stale-e2e-retry-repo', true);
  // The e2e specs need a port on which nothing answers (e2e_unavailable), until the settings leave it out.
  const port = await freePort();
  const registry = (testCommand: string, ports: { e2e_ports?: number[] } = { e2e_ports: [port] }): Promise<void> =>
    saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: testCommand, test_merged: true, e2e_command: 'echo \'ok 1\'', ...ports } } }, env.config);
  await registry('printf \'ok 1\\n\'');
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ waitFile: 'moved', write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': FLOOR_MR_TEXT }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const jobDir = join(env.state, 'jobs', 'app', 'T-1');
  const jobs = new JobStore(env.state);
  let first = '';
  let second = '';
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    first = moveMain(repo, 'MOVED.md');
    await writeFile(join(env.home, 'moved'), '');
    const { error } = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.deepEqual([error.code, error.message.split('\n')[0]], ['e2e_unavailable', `nothing answers on 127.0.0.1:${port}.`]);
    second = moveMain(repo, 'MOVED2.md');
    await registry('sleep 30');
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await until('the stale tests rerun to start', async () => (await startedOn(jobDir, 'tests_started', 1)) === 2, 60_000);
    process.kill(Number((await readFile(join(jobDir, 'runner.pid'), 'utf8')).split(/\s/)[0]), 'SIGKILL');
  } finally {
    await stop(served);
  }
  // As the rerun leaves it once its pass on the new pin is written: no proof attached, its child open.
  const { workflow_result: _attachment, ...stale } = (await jobs.readTests('app', 'T-1', 1))!;
  const at = new Date().toISOString();
  await jobs.writeTests('app', 'T-1', 1, { ...stale, started_at: at, ended_at: at, merged_into: { ...stale.merged_into!, commit: second } });
  await registry('printf \'ok 1\\n\'', {});
  const restarted = await serve(env);
  try {
    await waitFor(restarted, 'T-1', 'ready_for_human_review', 1);
    assert.deepEqual(await mergedInto(jobDir, 1), [first, second, second]);
    assert.deepEqual([await startedOn(jobDir, 'tests_started', 1), await startedOn(jobDir, 'e2e_started', 1)], [3, 2]);
    const tests = (await jobs.readTests('app', 'T-1', 1))!;
    assert.deepEqual([tests.outcome, tests.merged_into?.commit, Object.hasOwn(tests, 'reused'), typeof tests.workflow_result], ['passed', second, false, 'object']);
    assert.equal((await jobs.readTests('app', 'T-1', 1, 'e2e'))!.outcome, 'passed');
    assert.deepEqual(await stopsOf(jobDir), ['e2e_unavailable'], 'no floor or recovery stop');
    const checkpoint = JSON.parse(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8')) as WorkflowCheckpointV1;
    assert.deepEqual([checkpoint.superseded, checkpoint.results.mr_prep?.status, checkpoint.results.evidence?.status], [undefined, 'pass', 'pass']);
  } finally {
    await stop(restarted);
  }
});

// The last review's triage (test/support/triage-world.ts): what its continuation adapters were asked.
function triageContinuations(calls: string[]) {
  return {
    publish: async (job: Job) => (calls.push('publish'), job),
    triageFix: async (job: Job, content: string, byUser: boolean) => calls.push(`fix ${job.state} ${byUser} ${content}`),
    resumePrecommit: async (job: Job) => calls.push(`precommit ${job.state}`),
  };
}
const triageAnswer = (request: string, action: string, payload: unknown, actor = 'user', head: string | null = null) => ({ request, head, action, payload, reason: 'r', actor });

test('triage, human mode: the user\'s selection settles the step with its consumption (findings, the delivery\'s results cleared, the one Fix charged) and its Fix goes from the stop; a dismissal goes on to the commit through MR preparation', async () => {
  const current = await triageWorld(roots);
  const { job } = await holdTriage(current);
  const store = await checkpointStore(current.ports, job);
  const request = Object.keys((await store.load())!.decision_requests!)[0]!;
  const calls: string[] = [];
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(request, 'select_comments', ['C2', 'C1'])));
  assert.deepEqual(calls, ['fix needs_human true From the last review of iteration 1:\n- C1 `src/a.ts:7`: [change] Validate input\n- C2 `src/b.ts:3`: [question] Why a loop?']);
  const after = (await store.load())!;
  const entry = after.decision_requests![request]!;
  assert.deepEqual([entry.consumed, entry.continued, resolved.result.resolution_id], [entry.head, true, entry.head]);
  assert.deepEqual(after.continuations![`decision:${entry.head}`]!.action, 'select_comments');
  const triage = Object.values(after.attempts).find((each) => each.stepId === 'last_review_triage')!;
  assert.equal(triage.disposition, 'completed');
  assert.deepEqual([after.results.last_review_triage!.status, after.results.last_review_triage!.findings.map((finding) => finding.severity)], ['findings', ['major', 'major']]);
  assert.deepEqual([after.results.last_review, after.results.delivery], [undefined, undefined], 'a fresh delivery and last review follow the Fix');
  assert.deepEqual([after.position.stepId, after.attempts[after.position.attempt!]!.disposition, after.counters.edgeUses[0], after.context.facts.fix_due, after.context.facts.last_review_triage_due], ['fix', 'active', 1, true, false]);
  assert.ok(Object.values(after.attempts).some((each) => each.stepId === 'last_review' && each.disposition === 'completed'), 'the historical attempts stay');
  // A later answer once carried out is kept as history only: the head and the continuation unchanged.
  const later = await asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(request, 'dismiss_comments', null, 'user', entry.head)));
  assert.notEqual(later.result.resolution_id, entry.head);
  assert.equal((await store.load())!.decision_requests![request]!.head, entry.head);
  assert.equal(calls.length, 1);
  // A dismissal: the step passes, the cursor at the commit (its attempt begun by the MR text's gate), MR preparation resumed from preparing_mr.
  const other = await triageWorld(roots);
  const { job: held } = await holdTriage(other);
  const otherStore = await checkpointStore(other.ports, held);
  const otherRequest = Object.keys((await otherStore.load())!.decision_requests!)[0]!;
  const [listed] = await listDecisions(other.ports, held);
  assert.deepEqual([listed!.id, listed!.category, listed!.comments!.map((each) => each.id)], [otherRequest, 'last_review_comments', ['C1', 'C2', 'C3']]);
  assert.equal(await shownLastReview(other.core.jobs, held), null, 'the hold is answered by sf decision, not by Send and Dismiss');
  const dismissed: string[] = [];
  await asRunner(other.dir, () => resolveDecision(other.ports, triageContinuations(dismissed), held, triageAnswer(otherRequest, 'dismiss_comments', null)));
  const done = (await otherStore.load())!;
  assert.deepEqual(dismissed, ['precommit preparing_mr']);
  assert.deepEqual([done.results.last_review_triage!.status, done.position.stepId, done.position.attempt, done.decision_requests![otherRequest]!.continued], ['pass', 'commit', null, true]);
  assert.equal((await other.core.jobs.read('app', 'T-1'))!.state, 'preparing_mr');
  assert.deepEqual(await listDecisions(other.ports, (await other.core.jobs.read('app', 'T-1'))!), []);
});

test('triage refusals before anything is recorded: an oversized selection (invalid_content), a stale head (decision_head_conflict), the arbiter\'s dismissal (decision_authority_required), a second Fix past the edge\'s cap (invalid_state); the request stays held', async () => {
  const current = await triageWorld(roots);
  const { job } = await holdTriage(current, [{ path: 'src/a.ts', line: 1, text: 'y'.repeat(900), kind: 'change' }, ...Array.from({ length: 4 }, (_, index) => ({ path: 'src/a.ts', line: index + 2, text: 'z'.repeat(900), kind: 'change' as const }))]);
  const store = await checkpointStore(current.ports, job);
  const request = Object.keys((await store.load())!.decision_requests!)[0]!;
  const calls: string[] = [];
  const refusedWith = async (answer: ReturnType<typeof triageAnswer>, code: string, grant?: Parameters<typeof resolveDecision>[4]) => {
    await assert.rejects(asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, answer, grant)), (error: FactoryError) => error.code === code);
    const entry = (await store.load())!.decision_requests![request]!;
    assert.deepEqual([entry.resolutions.length, entry.consumed, calls], [0, null, []], code);
  };
  await refusedWith(triageAnswer(request, 'select_comments', ['C1', 'C2', 'C3', 'C4', 'C5']), 'invalid_content');
  await refusedWith(triageAnswer(request, 'select_comments', ['C1'], 'user', 'a'.repeat(64)), 'decision_head_conflict');
  await refusedWith(triageAnswer(request, 'dismiss_comments', null, 'arbiter'), 'decision_authority_required', { recheck: async () => undefined, alongside: () => undefined });
  await refusedWith(triageAnswer(request, 'select_comments', []), 'decision_payload_invalid');
  // The one triage Fix of the job used already.
  await asRunner(current.dir, () => store.amend((next) => ((next.counters.edgeUses as Record<number, number>)[0] = 1, true)));
  await refusedWith(triageAnswer(request, 'select_comments', ['C1']), 'invalid_state');
});

test('triage restart: a consumed selection a cut left before its Fix is carried on by the pickup once (replayTriage), its proof checked again; a second pickup adds nothing', async () => {
  const current = await triageWorld(roots);
  const { job, review } = await holdTriage(current);
  const store = await checkpointStore(current.ports, job);
  const checkpoint = (await store.load())!;
  const [entry] = Object.values(checkpoint.decision_requests!);
  const workflow = current.workflow;
  // The answer recorded and consumed with its settlement, then the runner ended.
  await asRunner(current.dir, async () => {
    const { resolution } = await store.resolveDecisionRequest({ requestId: entry!.request.id, priorHead: null, action: 'select_comments', payload: ['C1'], actor: 'user', at: STARTED, reason: 'r' });
    const settlement = triageSettlement(workflow, checkpoint, entry!.request, 'select_comments', ['C1'], review);
    await store.consumeDecisionResolution(entry!.request.id, resolution.id, settlement.decision, { action: 'select_comments', original_stop: { code: 'last_review_comments', message: 'm' }, continued_at: null, route: 'workflow', decision: settlement.decision, destination_attempt: null }, settlement);
  });
  const calls: string[] = [];
  await asRunner(current.dir, async () => replayTriage(current.ports, triageContinuations(calls), job, (await store.load())!));
  assert.deepEqual(calls, ['fix needs_human true From the last review of iteration 1:\n- C1 `src/a.ts:7`: [change] Validate input']);
  const after = (await store.load())!;
  assert.deepEqual([after.position.stepId, after.decision_requests![entry!.request.id]!.continued, after.counters.edgeUses[0]], ['fix', true, 1]);
  await asRunner(current.dir, async () => replayTriage(current.ports, triageContinuations(calls), job, (await store.load())!));
  assert.equal(calls.length, 1, 'carried out once');
});

test('triage, arbiter: the seat opposes the accepted review\'s executor; it selects only verified [change] comments whose Fix fits; never dismisses; a review without a change request holds before any launch', async () => {
  const arbitration = { actions: ['select_comments'], disputed_vendors: { claude: 'judge_x', codex: 'judge_c' } };
  const current = await triageWorld(roots, { comments: { ...TRIAGE_BINDING.comments, mode: 'arbiter', arbitration } });
  const { job } = await holdTriage(current);
  const store = await checkpointStore(current.ports, job);
  const checkpoint = (await store.load())!;
  const [entry] = Object.values(checkpoint.decision_requests!);
  const snapshot = (await readWorkflowSnapshot(current.dir))!;
  const gathered = await gatherFacts(current.ports, job, checkpoint, snapshot, entry!);
  assert.ok(!('hold' in gathered));
  assert.deepEqual([gathered.seat.vendor, gathered.facts.triage!.comments.map((each) => each.id)], ['codex', ['C1', 'C2', 'C3']]);
  const reply = (action: string | null, payload: unknown) => ({ decision: action === null ? 'decline' as const : 'resolve' as const, action, payload: payload as string[] | null, reason: 'Clear request.', assessments: [] });
  assert.deepEqual(checkCandidate(current.workflow, gathered.facts, reply('select_comments', ['C1'])), { ok: true, handler: 'select_comments', payload: ['C1'] });
  assert.deepEqual(checkCandidate(current.workflow, gathered.facts, reply('select_comments', ['C1', 'C2'])), { ok: false, reason: 'The arbiter selects only the review\'s change requests.' });
  assert.deepEqual(checkCandidate(current.workflow, gathered.facts, reply('dismiss_comments', null)), { ok: false, reason: 'The action is not on the arbiter\'s allowlist.' });
  const long = { ...gathered.facts, triage: { iteration: 1, comments: [{ id: 'C1', text: `[change] ${'x'.repeat(4000)}`, path: null, line: null }] } };
  assert.deepEqual(checkCandidate(current.workflow, long, reply('select_comments', ['C1'])), { ok: false, reason: 'The chosen comments make a Fix over a message\'s limit.' });
  assert.equal(triageProblem({ ...gathered.facts, triage: { iteration: 1, comments: [{ id: 'C1', text: '[question] Why?', path: null, line: null }] } }), 'No comment of the last review is a change request: the choice is the user\'s.');
  // The reply's strict schema takes a selection; the rules name it and are version 2.
  assert.equal(parseReply(reply('select_comments', ['C1'])).ok, true);
  assert.equal(ARBITER_RULES_VERSION, 2);
  assert.match(ARBITER_RULES, /select only verified, clear, in-scope change requests/);
  // Outside the factory's own workspace the arbiter mode only proposes, for the user to confirm; a request of another workspace holds.
  assert.deepEqual([arbiterAuthority(current.workflow, entry!.request, 'software-factory'), arbiterAuthority(current.workflow, entry!.request, 'app')], ['hold', 'propose']);
  // The arbiter's allowlisted selection, through the resolution with its grant: carried out as the arbiter's Fix (not the user's), its notice written with it.
  const calls: string[] = [];
  const grant = { recheck: async () => undefined, alongside: (next: WorkflowCheckpointV1, resolution: { id: string }) => void (next.arbitration_notices = { ...next.arbitration_notices, [resolution.id]: arbitrationNotice(entry!.request, { id: resolution.id, action: 'select_comments', at: STARTED }, 'Clear.', 1) }) };
  await asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(entry!.request.id, 'select_comments', ['C1'], 'arbiter'), grant));
  assert.deepEqual(calls, ['fix needs_human false From the last review of iteration 1:\n- C1 `src/a.ts:7`: [change] Validate input']);
  const resolved = (await store.load())!;
  assert.deepEqual([Object.keys(resolved.arbitration_notices ?? {}).length, resolved.decision_requests![entry!.request.id]!.resolutions[0]!.actor], [1, 'arbiter']);
  // Changed bytes: the arbiter holds.
  const file = join(current.dir, (entry!.request.cause as { path: string }).path);
  await writeFile(file, (await readFile(file, 'utf8')).replace('Validate input', 'Drop it'));
  assert.ok('hold' in (await gatherFacts(current.ports, job, checkpoint, snapshot, entry!)));
});

test('triage, propose mode: the arbiter\'s selection is kept as a proposal (nothing resolved, no Fix); the user confirms it with select_comments and its Fix goes from the stop as the user\'s', async () => {
  const arbitration = { actions: ['select_comments'], disputed_vendors: { claude: 'judge_x', codex: 'judge_c' } };
  const current = await triageWorld(roots, { comments: { ...TRIAGE_BINDING.comments, mode: 'propose', arbitration } });
  const { job } = await holdTriage(current);
  const store = await checkpointStore(current.ports, job);
  const request = Object.keys((await store.load())!.decision_requests!)[0]!;
  const reply = { decision: 'resolve' as const, action: 'select_comments', payload: ['C1'], reason: 'A clear change request.', assessments: [] };
  const session = async () => ({ ok: true as const, reply, usage: { codex_tokens: 100 }, model: 'gpt-x', startedAt: STARTED, endedAt: STARTED });
  const arbiter = new WorkflowArbiter(current.ports, { session, send: async () => ({ desktop: 'off' as const, ntfy: 'off' as const }), bwrapPath: '/usr/bin/bwrap', checkouts: async () => [] });
  const calls: string[] = [];
  const resolveAs = (answer: Parameters<typeof resolveDecision>[3], grant: Parameters<typeof resolveDecision>[4]) => current.ports.locks.locked(() => resolveDecision(current.ports, triageContinuations(calls), job, answer, grant));
  assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(job, resolveAs)), 'proposed');
  const proposed = (await store.load())!;
  const entry = proposed.decision_requests![request]!;
  assert.deepEqual([entry.resolutions, entry.consumed, calls], [[], null, []]);
  assert.deepEqual(currentProposal(entry, proposed.arbitrations![request]), { action: 'select_comments', payload: ['C1'], reason: 'A clear change request.' });
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.error?.code, DECISION_REQUESTED);
  // The user confirms the proposal.
  await asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(request, 'select_comments', ['C1'])));
  assert.deepEqual(calls, ['fix needs_human true From the last review of iteration 1:\n- C1 `src/a.ts:7`: [change] Validate input']);
  const confirmed = (await store.load())!.decision_requests![request]!;
  assert.deepEqual([confirmed.resolutions.map((each) => each.actor), confirmed.consumed, confirmed.continued], [['user'], confirmed.head, true]);
});

test('triage supersession: an answer recorded but not consumed (the runner ended between the two writes) is superseded by the user\'s answer on its head, which alone is settled and carried out', async () => {
  const current = await triageWorld(roots);
  const { job } = await holdTriage(current);
  const store = await checkpointStore(current.ports, job);
  const request = Object.keys((await store.load())!.decision_requests!)[0]!;
  const first = await asRunner(current.dir, () => store.resolveDecisionRequest({ requestId: request, priorHead: null, action: 'select_comments', payload: ['C1'], actor: 'user', at: STARTED, reason: 'First.' }));
  // Answering the old head again conflicts; the head shown supersedes it.
  const calls: string[] = [];
  await assert.rejects(asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(request, 'dismiss_comments', null))), (error: FactoryError) => error.code === 'decision_head_conflict');
  await asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(request, 'dismiss_comments', null, 'user', first.resolution.id)));
  const after = (await store.load())!;
  const entry = after.decision_requests![request]!;
  assert.deepEqual([entry.resolutions.length, entry.resolutions[1]!.superseded, entry.head, entry.consumed, entry.continued], [2, first.resolution.id, entry.resolutions[1]!.id, entry.resolutions[1]!.id, true]);
  assert.deepEqual([calls, after.results.last_review_triage!.status, after.position.stepId, after.counters.edgeUses[0] ?? 0], [['precommit preparing_mr'], 'pass', 'commit', 0]);
});

// The triage's binding with cap_reached bound to Stop (the budget's Stop-only request), and a frozen
// fuse whose Claude cap is 3 USD (Codex has none).
const TRIAGE_CAPS = { ...TRIAGE_BINDING, caps: { category_handler: 'cap_reached', mode: 'human', rule_version: 'v1', actions: { stop: 'stop' } } };
const TRIAGE_FUSE: FrozenBudgetFuse = {
  window_start: '2026-09-13T09:00:00.000Z', window_end: STARTED, coverage: { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false },
  providers: { claude: { median: 1, warning: 2, stop: 3, reason: null, measured: 5 }, codex: { median: null, warning: null, stop: null, reason: 'insufficient_samples', measured: 1 } },
};
// The budget's cases: past a frozen fuse's cap (the absolute cap off), or past the absolute cap without a fuse; bound: cap_reached bound to Stop.
const BUDGET_CASES = [
  { name: 'frozen cap', limits: {}, fuse: TRIAGE_FUSE, spend: 3.5, cap: 3, bound: true },
  { name: 'absolute cap', limits: { cost_usd: 1 }, fuse: undefined, spend: 1, cap: 1, bound: true },
  { name: 'absolute cap, no Stop binding', limits: { cost_usd: 1 }, fuse: undefined, spend: 1, cap: 1, bound: false },
] as const;
// The run's cap_reached requests (the budget's) and the decision_requested events of the job's log naming one of them.
async function budgetRequests(current: TriageWorld): Promise<{ requests: DecisionRequestEntry[]; events: number }> {
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  const requests = Object.values(checkpoint.decision_requests ?? {}).filter((entry) => entry.request.category === 'cap_reached');
  const log = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"type":"decision_requested"'));
  return { requests, events: log.filter((line) => requests.some((entry) => line.includes(`"request_id":"${entry.request.id}"`))).length };
}

test('triage over the job-wide limits: past a frozen cap or the absolute cost cap either answer publishes the budget\'s own stop (Stop-only when bound, else native) with no triage resolution, consumption, result or routing change; past the iteration limit a selection is refused and a dismissal still goes', async () => {
  // The iteration limit alone: the evaluator takes no Fix (invalid_state), nothing recorded, the request held; a dismissal goes on.
  const limited = await triageWorld(roots, TRIAGE_BINDING, { iterations: 1 });
  const { job: held } = await holdTriage(limited);
  const limitedStore = await checkpointStore(limited.ports, held);
  const limitedRequest = Object.keys((await limitedStore.load())!.decision_requests!)[0]!;
  const went: string[] = [];
  await assert.rejects(asRunner(limited.dir, () => resolveDecision(limited.ports, triageContinuations(went), held, triageAnswer(limitedRequest, 'select_comments', ['C1']))),
    (error: FactoryError) => error.code === 'invalid_state' && error.message.includes('(iteration_cap)'));
  const kept = (await limitedStore.load())!.decision_requests![limitedRequest]!;
  assert.deepEqual([kept.resolutions.length, kept.consumed, went, (await limited.core.jobs.read('app', 'T-1'))!.error?.code], [0, null, [], DECISION_REQUESTED]);
  await asRunner(limited.dir, () => resolveDecision(limited.ports, triageContinuations(went), held, triageAnswer(limitedRequest, 'dismiss_comments', null)));
  assert.deepEqual(went, ['precommit preparing_mr']);
  // The budget: each answer on a fresh hold.
  for (const each of BUDGET_CASES) {
    for (const [action, payload] of [['select_comments', ['C1']], ['dismiss_comments', null]] as const) {
      const label = `${each.name}: ${action}`;
      const current = await triageWorld(roots, each.bound ? TRIAGE_CAPS : TRIAGE_BINDING, each.limits, each.fuse);
      const { job } = await holdTriage(current);
      const store = await checkpointStore(current.ports, job);
      await asRunner(current.dir, () => store.amend((next) => ((next.usage.claude_usd.total = each.spend), true)));
      const before = (await store.load())!;
      const request = Object.keys(before.decision_requests!)[0]!;
      const calls: string[] = [];
      await assert.rejects(asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(request, action, payload))),
        (error: FactoryError) => error.code === 'invalid_state' && error.message.includes(each.bound ? 'Its Stop-only request is published' : 'Abort ends the job.'), label);
      const after = (await store.load())!;
      const entry = after.decision_requests![request]!;
      assert.deepEqual([entry.resolutions.length, entry.consumed, entry.continued, calls], [0, null, false, []], label);
      assert.deepEqual([after.results.last_review_triage, after.position, after.counters, after.context.facts, after.attempts[before.position.attempt!]!.disposition],
        [undefined, before.position, before.counters, before.context.facts, 'active'], label);
      const stopped = (await current.core.jobs.read('app', 'T-1'))!;
      const { requests, events } = await budgetRequests(current);
      if (each.bound) {
        assert.deepEqual([stopped.state, stopped.error?.code, requests.length, events], ['needs_human', DECISION_REQUESTED, 1, 1], label);
        assert.deepEqual([requests[0]!.request.offers.map((offer) => offer.action), requests[0]!.request.cause], [['stop'], { kind: 'cap', code: 'cost_cap', limit: each.cap, used: each.spend, waived_ids: [] }], label);
      } else {
        assert.deepEqual([stopped.state, stopped.error?.code, requests.length], ['needs_human', 'workflow_cost_cap', 0], label);
      }
      // The budget's stop took over the triage: only its own request is presented, and sf serve's pickup (no runner) keeps the stop as published.
      const presented = each.bound ? [[requests[0]!.request.id, 'cap_reached']] : [];
      assert.deepEqual((await listDecisions(current.ports, stopped)).map((listed) => [listed.id, listed.category]), presented, label);
      assert.deepEqual(await unreconciled(current.ports, stopped, true), [], `${label}: nothing left for a runner`);
      const picked = (await servePickup(current.ports, stopped, false))!;
      assert.deepEqual([picked.state, picked.error, (await current.core.jobs.read('app', 'T-1'))!.error], ['needs_human', stopped.error, stopped.error], label);
      assert.deepEqual((await listDecisions(current.ports, picked)).map((listed) => [listed.id, listed.category]), presented, label);
      // The same answer again by its request's ID, more usage settled since: refused at the same stop, no other budget stop, request or event.
      await asRunner(current.dir, () => store.amend((next) => ((next.usage.claude_usd.total = each.spend + 1), true)));
      await assert.rejects(asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), picked, triageAnswer(request, action, payload))), (error: FactoryError) => error.code === 'invalid_state', `${label}: again`);
      const again = await budgetRequests(current);
      assert.deepEqual([again.requests.map((each) => each.request.id), again.events, (await store.load())!.decisions.last!.id, (await store.load())!.decision_requests![request]!.resolutions.length],
        [requests.map((each) => each.request.id), events, after.decisions.last!.id, 0], `${label}: again`);
    }
  }
});

// The console's error lines written while work runs (the runner's log), but the budget warning's
// notification, sent detached and best effort, whose failure depends on the machine's desktop.
async function errorsDuring(work: () => Promise<unknown>): Promise<string[]> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => void lines.push(args.map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg))).join(' '));
  try {
    await work();
  } finally {
    console.error = original;
  }
  return lines.filter((line) => !line.includes('the budget warning\'s notification'));
}

// Where a budget stop's publication is cut (the runner killed once): before its staged decision is
// applied, before its request is staged, before its request's event is appended (triage: the triage
// request's own event is never cut), or before the job's native hold is written.
type BudgetCut = 'none' | 'apply' | 'request' | 'event' | 'hold';

// The cut armed on the world's store and on the checkpoint store's class (every store of the file);
// the returned function disarms it.
function cutOnce(current: TriageWorld, at: BudgetCut, triage: string): () => void {
  let armed = at !== 'none';
  const kill = (): never => {
    armed = false;
    throw new Error('killed');
  };
  const proto = WorkflowCheckpointStore.prototype;
  const { applyDecision, stageDecisionRequest } = proto;
  const jobs = current.core.jobs;
  const [append, write] = [jobs.appendEvent.bind(jobs), jobs.write.bind(jobs)];
  proto.applyDecision = async function (this: WorkflowCheckpointStore, id: string) {
    return armed && at === 'apply' && id.startsWith('budget:') ? kill() : applyDecision.call(this, id);
  };
  proto.stageDecisionRequest = async function (this: WorkflowCheckpointStore, request: WorkflowDecisionRequestV1) {
    return armed && at === 'request' && request.category === 'cap_reached' ? kill() : stageDecisionRequest.call(this, request);
  };
  jobs.appendEvent = async (...args: Parameters<typeof append>) => {
    const event = args[2] as { type?: string; request_id?: string };
    return armed && at === 'event' && event.type === 'decision_requested' && event.request_id !== triage ? kill() : append(...args);
  };
  jobs.write = async (job: Job) => (armed && at === 'hold' && job.error?.code === 'workflow_cost_cap' ? kill() : write(job));
  return () => {
    Object.assign(proto, { applyDecision, stageDecisionRequest });
    Object.assign(jobs, { appendEvent: append, write });
  };
}

test('triage restart publishes one Stop-only request when the budget refuses a consumed selection: the Fix edge use and iteration stay counted, no Fix starts, the continuation and request close; a cut publication is finished once with its saved reason; further pickups add nothing and log nothing; sf serve starts the runner for it; Stop aborts and keeps the worktree; without a Stop binding the native stop', async () => {
  for (const each of [...BUDGET_CASES.map((budget) => ({ ...budget, cut: 'none' as BudgetCut })), { ...BUDGET_CASES[0], cut: 'event' as BudgetCut }, { ...BUDGET_CASES[0], cut: 'apply' as BudgetCut }]) {
    const label = `${each.name}${each.cut === 'none' ? '' : `, cut before ${each.cut}`}`;
    const current = await triageWorld(roots, each.bound ? TRIAGE_CAPS : TRIAGE_BINDING, each.limits, each.fuse);
    // A real fixture worktree, the job's.
    const repo = join(current.root, 'repo');
    await mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    await writeFile(join(repo, 'README.md'), 'hello\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'initial');
    const worktree = join(current.root, 'worktrees', 'T-1');
    git(repo, 'worktree', 'add', '-q', '-b', 'T-1-x', worktree);
    current.job = { ...current.job, worktree };
    await current.core.jobs.write(current.job);
    const { job, review } = await holdTriage(current);
    const store = await checkpointStore(current.ports, job);
    const checkpoint = (await store.load())!;
    const [entry] = Object.values(checkpoint.decision_requests!);
    // Consumed below the cap with its settlement (the answer's own write), then the runner ended before its Fix; the usage then past the cap.
    const resolution = await asRunner(current.dir, async () => {
      const { resolution: made } = await store.resolveDecisionRequest({ requestId: entry!.request.id, priorHead: null, action: 'select_comments', payload: ['C1'], actor: 'user', at: STARTED, reason: 'r' });
      const snapshot = (await store.snapshot())!;
      await consumeTriage(job, store, entry!.request, 'select_comments', made.id, triageSettlement(current.workflow, checkpoint, entry!.request, 'select_comments', ['C1'], review, budgetOf(snapshot)));
      await store.amend((next) => ((next.usage.claude_usd.total = each.spend), true));
      return made;
    });
    const consumed = (await store.load())!;
    const key = `decision:${resolution.id}`;
    // sf serve starts the runner of the held job no runner owns for it (src/execution/start.ts: unreconciled's records).
    assert.deepEqual(await unreconciled(current.ports, (await current.core.jobs.read('app', 'T-1'))!, true), [key], label);
    const fixes: string[] = [];
    const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, undefined, {
      triageFix: async () => fixes.push('fix'), resumePrecommit: async () => fixes.push('precommit'),
    });
    // Full pickups (reconcile, then the replay under the lock): none fails (no checkpoint_conflict). After a cut, more usage
    // settles before the next pickup: the stop keeps the reason it saved.
    const pickups: string[][] = [];
    const disarm = cutOnce(current, each.cut, entry!.request.id);
    try {
      pickups.push(await errorsDuring(() => asRunner(current.dir, () => side.recover())));
    } finally {
      disarm();
    }
    if (each.cut !== 'none') {
      await asRunner(current.dir, () => store.amend((next) => ((next.usage.claude_usd.total = each.spend + 1), true)));
      assert.deepEqual(await unreconciled(current.ports, (await current.core.jobs.read('app', 'T-1'))!, true), [key], `${label}: the cut publication still needs the runner`);
    }
    for (let pickup = 1; pickup < 3; pickup += 1) {
      pickups.push(await errorsDuring(() => asRunner(current.dir, () => side.recover())));
    }
    // The publishing pickup (the second after a cut, whose first logged only the kill) is the last that may log; the ones after log nothing.
    assert.deepEqual(pickups, each.cut !== 'none' ? [['Error: killed'], [], []] : [[], [], []], label);
    assert.deepEqual(await unreconciled(current.ports, (await current.core.jobs.read('app', 'T-1'))!, true), [], `${label}: nothing left for a runner`);
    const after = (await store.load())!;
    assert.deepEqual([after.decision_requests![entry!.request.id]!.continued, typeof after.continuations![key]!.continued_at], [true, 'string'], label);
    assert.deepEqual([after.position, after.counters.edgeUses[0], after.counters.iterations], [{ stepId: 'fix', attempt: null }, 1, consumed.counters.iterations + 1], label);
    assert.deepEqual([fixes, Object.values(after.attempts).filter((attempt) => attempt.stepId === 'fix').length], [[], 0], label);
    assert.ok(after.decisions.applied.includes(`budget:after:${key}`), label);
    const stopped = (await current.core.jobs.read('app', 'T-1'))!;
    const { requests, events } = await budgetRequests(current);
    if (!each.bound) {
      // The native budget stop: no request, the triage's no longer listed.
      assert.deepEqual([stopped.state, stopped.error?.code, requests.length, await listDecisions(current.ports, stopped)], ['needs_human', 'workflow_cost_cap', 0, []], label);
      continue;
    }
    assert.deepEqual([stopped.state, stopped.error?.code, requests.length, events], ['needs_human', DECISION_REQUESTED, 1, 1], label);
    assert.deepEqual(requests[0]!.request.cause, { kind: 'cap', code: 'cost_cap', limit: each.cap, used: each.spend, waived_ids: [] }, label);
    const listed = await listDecisions(current.ports, stopped);
    assert.deepEqual(listed.map((item) => [item.id, item.category, item.offers.map((offer) => offer.action)]), [[requests[0]!.request.id, 'cap_reached', ['stop']]], label);
    // Stop aborts the job and keeps its worktree.
    const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations([]), stopped, { request: listed[0]!.id, head: null, action: 'stop', payload: null, reason: 'Over budget.', actor: 'user' }));
    const aborted = (await current.core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([resolved.result.state, aborted.state, aborted.worktree, existsSync(join(worktree, 'README.md'))], ['aborted', 'aborted', worktree, true], label);
    assert.ok(git(repo, 'worktree', 'list', '--porcelain').includes(`worktree ${worktree}\n`), label);
  }
});

test('a triage answer refused past the budget, its stop\'s publication cut before its application, its request, its event or its native hold: sf serve starts the runner, whose pickup finishes it once from the saved refusal with no answer given again (or the original answer again finishes it); the triage is no longer presented; further pickups and the answer again add nothing', async () => {
  const cases = [
    { ...BUDGET_CASES[0], cut: 'apply' as BudgetCut, retryFirst: false }, { ...BUDGET_CASES[0], cut: 'request' as BudgetCut, retryFirst: false }, { ...BUDGET_CASES[0], cut: 'event' as BudgetCut, retryFirst: false },
    { ...BUDGET_CASES[2], cut: 'hold' as BudgetCut, retryFirst: false }, { ...BUDGET_CASES[0], cut: 'request' as BudgetCut, retryFirst: true }, { ...BUDGET_CASES[2], cut: 'apply' as BudgetCut, retryFirst: true },
  ];
  // The original answer given again: refused at the budget's stop (its Stop-only request, or Abort for the native stop), nothing of it recorded.
  const pastBudget = (bound: boolean) => (error: FactoryError): boolean => error.code === 'invalid_state' && error.message.includes(bound ? 'Its Stop-only request is published' : 'Abort ends the job.');
  for (const each of cases) {
    const label = `${each.name}, cut before ${each.cut}${each.retryFirst ? ', the answer given again' : ''}`;
    const current = await triageWorld(roots, each.bound ? TRIAGE_CAPS : TRIAGE_BINDING, each.limits, each.fuse);
    const { job } = await holdTriage(current);
    const store = await checkpointStore(current.ports, job);
    await asRunner(current.dir, () => store.amend((next) => ((next.usage.claude_usd.total = each.spend), true)));
    const request = Object.keys((await store.load())!.decision_requests!)[0]!;
    const calls: string[] = [];
    const disarm = cutOnce(current, each.cut, request);
    try {
      await assert.rejects(asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), job, triageAnswer(request, 'select_comments', ['C1']))), /killed/, label);
    } finally {
      disarm();
    }
    // Cut before its application, the stop is staged (pending); else applied (the last decision).
    const cutAt = (await store.load())!.decisions;
    const stop = (each.cut === 'apply' ? cutAt.pending : cutAt.last)!;
    assert.ok(stop.id.startsWith('budget:'), label);
    // More usage settles before any pickup; the job no runner owns has work for one (src/execution/start.ts: unreconciled's records).
    await asRunner(current.dir, () => store.amend((next) => ((next.usage.claude_usd.total = each.spend + 1), true)));
    assert.deepEqual(await unreconciled(current.ports, (await current.core.jobs.read('app', 'T-1'))!, true), [stop.id], label);
    if (each.retryFirst) {
      // The original answer again, before any pickup: it finishes the stop as saved and is refused.
      const again = (await current.core.jobs.read('app', 'T-1'))!;
      await assert.rejects(asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), again, triageAnswer(request, 'select_comments', ['C1']))), pastBudget(each.bound), label);
      assert.deepEqual(await unreconciled(current.ports, (await current.core.jobs.read('app', 'T-1'))!, true), [], `${label}: finished by the answer`);
    }
    const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
    const pickups: string[][] = [];
    for (let pickup = 0; pickup < 2; pickup += 1) {
      pickups.push(await errorsDuring(() => asRunner(current.dir, () => side.recover())));
    }
    assert.deepEqual(pickups, [[], []], label);
    // The original answer again after the recovery, more usage settled still: refused at the same stop, nothing more published.
    await asRunner(current.dir, () => store.amend((next) => ((next.usage.claude_usd.total = each.spend + 2), true)));
    const recovered = (await current.core.jobs.read('app', 'T-1'))!;
    const retried = asRunner(current.dir, () => resolveDecision(current.ports, triageContinuations(calls), recovered, triageAnswer(request, 'select_comments', ['C1'])));
    await assert.rejects(retried, each.bound ? pastBudget(true) : (error: FactoryError) => error.code === 'invalid_state', label);
    const after = (await store.load())!;
    const entry = after.decision_requests![request]!;
    assert.deepEqual([entry.resolutions.length, entry.consumed, calls, after.results.last_review_triage, after.decisions.last!.id, after.decisions.pending], [0, null, [], undefined, stop.id, null], label);
    assert.equal(after.decisions.applied.filter((id) => id.startsWith('budget:')).length, 1, `${label}: one budget stop`);
    assert.deepEqual(await unreconciled(current.ports, (await current.core.jobs.read('app', 'T-1'))!, true), [], `${label}: nothing left for a runner`);
    const stopped = (await current.core.jobs.read('app', 'T-1'))!;
    const { requests, events } = await budgetRequests(current);
    if (each.bound) {
      assert.deepEqual([stopped.error?.code, requests.length, events, requests[0]!.request.cause], [DECISION_REQUESTED, 1, 1, { kind: 'cap', code: 'cost_cap', limit: each.cap, used: each.spend, waived_ids: [] }], label);
    } else {
      assert.deepEqual([stopped.error?.code, requests.length], ['workflow_cost_cap', 0], label);
    }
    const presented = each.bound ? [[requests[0]!.request.id, 'cap_reached']] : [];
    assert.deepEqual((await listDecisions(current.ports, stopped)).map((listed) => [listed.id, listed.category]), presented, label);
    // sf serve's pickup keeps the stop as published.
    assert.deepEqual((await servePickup(current.ports, stopped, false))!.error, stopped.error, label);
    assert.deepEqual((await current.core.jobs.read('app', 'T-1'))!.error, stopped.error, label);
  }
});

test('budget fuse: a stock launch refused past the cap settles its attempt as a proven zero, then publishes the Stop-only cap_reached request once with the cap details; a begin the final admission refuses publishes the same stop at the position', async () => {
  const limits = { limits: { iterations: null, cost_usd: 1, codex_tokens: null } };
  const current = await world(BINDINGS, limits);
  const reason = { code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: 1.25, effective_cap: 1, source: 'absolute' };
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const begun = await store.beginAttempt(positionOf((await store.load())!), STARTED, ['claude']);
    const attempt = begun.position.attempt!;
    // Usage another attempt settled after this one began: past the absolute cap before its launch.
    await store.amend((next) => ((next.usage.claude_usd.total = 1.25), true));
    let launched = false;
    await launchOrStop(current.ports, current.job, 'think', async () => void (launched = true));
    const after = (await store.load())!;
    assert.deepEqual([launched, after.attempts[attempt]!.disposition, after.usage.claude_usd], [false, 'interrupted', { total: 1.25, complete: true }]);
    assert.deepEqual([after.decisions.last!.id, (after.decisions.last!.decision as { reason: unknown }).reason], [`budget:${attempt}`, reason]);
    const job = (await current.core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([job.state, job.error?.code], ['needs_human', DECISION_REQUESTED]);
    const listed = await listDecisions(current.ports, job);
    assert.deepEqual(listed.map((item) => [item.category, item.offers.map((offer) => offer.action)]), [['cap_reached', ['stop']]]);
    const staged = after.decision_requests![listed[0]!.id]!.request.cause;
    assert.deepEqual(staged, { kind: 'cap', code: 'cost_cap', limit: 1, used: 1.25, waived_ids: [] });
    // Again (a replay): the job no longer runs, so nothing more is published.
    await launchOrStop(current.ports, job, 'think', async () => void (launched = true));
    assert.equal((await listDecisions(current.ports, job)).length, 1);
  });

  // A begin refused at the position (no attempt yet): budget:after:start, published the same way.
  const second = await world(BINDINGS, limits);
  await asRunner(second.dir, async () => {
    const store = await checkpointStore(second.ports, second.job);
    await store.amend((next) => ((next.usage.claude_usd.total = 1.25), true));
    const begun = await admittedOrStopped(second.ports, second.job, async () => store.beginAttempt(positionOf((await store.load())!), STARTED, ['claude']));
    const after = (await store.load())!;
    assert.deepEqual([begun, after.position.attempt, after.decisions.last!.id], [undefined, null, 'budget:after:start']);
    assert.equal((await second.core.jobs.read('app', 'T-1'))!.error?.code, DECISION_REQUESTED);
  });

  // A pickup of a workflow job whose snapshot opted in without its fuse: workflow_recovery_invalid.
  const missing = await world(BINDINGS, limits);
  const path = join(missing.dir, 'workflow.snapshot.json');
  const { payload } = JSON.parse(await readFile(path, 'utf8')) as { payload: WorkflowSnapshotV1 };
  const opted = { ...payload, workflow: { ...payload.workflow, limits: { ...payload.workflow.limits, calibrated_budget: true } } };
  await writeFile(path, `${JSON.stringify({ digest: workflowSnapshotDigest(opted), payload: opted }, null, 2)}\n`);
  await assert.rejects(asRunner(missing.dir, () => validateRecovery(missing.ports, missing.job)), refusedWith('workflow_recovery_invalid'));
});

// A review round (group 'a': the Claude review and the gate, a 1 USD absolute cap): its join begun,
// one reviewer admitted at its launch and run (its unified result and its clean record written), the
// other's launch refused once another settlement took Claude past the cap; then the round's end as
// src/execution/reviews.ts's #round publishes it (publishRefusedRound).
// ended: how the reviewer that ran ended: clean (its record), failed (an error record with its
// measured usage), usage-limited (no record: its published result alone), or retried (an earlier
// attempt's failed record left in place, 999 tokens, then this attempt usage-limited).
async function refusedBeside(refused: 'claude' | 'gate', ended: 'clean' | 'failed' | 'limited' | 'retried' = 'clean'): Promise<{ current: World; after: WorkflowCheckpointV1; group: string; ran: string; refusedChild: string; notes: Array<DecisionNote | undefined> }> {
  const bindings = {
    executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } },
    actions: { claude_review: { executor: 'claude', handler: 'claude_review' }, codex_gate: { executor: 'codex', handler: 'codex_gate' } }, decisions: BINDINGS,
  };
  const children = [{ id: 'claude_review', executor: 'claude', action: 'claude_review' }, { id: 'codex_gate', executor: 'codex', action: 'codex_gate' }];
  const current = await world(BINDINGS, { limits: { iterations: null, cost_usd: 1, codex_tokens: null }, bindings, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', kind: 'parallel', join: 'all_pass', children }] } });
  const ranStep = refused === 'gate' ? 'claude_review' : 'codex_gate';
  const refusedStep = refused === 'gate' ? 'codex_gate' : 'claude_review';
  const ranAt = '2026-12-12T10:05:00.000Z';
  return asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const group = (await store.beginAttempt(positionOf((await store.load())!), STARTED, [])).position.attempt!;
    const begun = await store.beginJoin({ groupId: 'a', groupAttempt: group, childIds: ['claude_review', 'codex_gate'] }, STARTED, (id) => (id === 'codex_gate' ? ['codex'] : ['claude']));
    await admitStockLaunch(current.ports, current.job, ranStep);
    await store.amend((next) => ((next.usage.claude_usd.total = 1.25), true));
    const refusal = await admitStockLaunch(current.ports, current.job, refusedStep).then(() => assert.fail('admitted past the cap'), (error: unknown) => error as BudgetRefusal);
    assert.ok(refusal instanceof BudgetRefusal);
    // The admitted reviewer ran: its unified result and its clean record (0.5 USD, or 300 + 200 tokens).
    const gate = ranStep === 'codex_gate';
    const tokens = { input: 300, cached_input: 0, output: 200 };
    await mkdir(current.core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
    if (ended === 'retried') {
      const earlierAt = '2026-12-12T10:01:00.000Z';
      const earlierTokens = { input: 900, cached_input: 0, output: 99 };
      const earlier = (await recordPublishedResult(current.core.jobs, current.job, ranStep, 1, earlierAt, (scrub, attempt) => verdictResult(ranStep, 1, undefined, 'codex', metricsOf({
        startedAt: earlierAt, endedAt: earlierAt, tokens: earlierTokens, role: 'joint',
      }, scrub), scrub, attempt), () => undefined))!;
      await current.core.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', error: 'The earlier gate failed.', tokens: earlierTokens, started_at: earlierAt, ended_at: earlierAt, result_attempt: earlier });
    }
    const ref = (await recordPublishedResult(current.core.jobs, current.job, ranStep, 1, ranAt, (scrub, attempt) => verdictResult(ranStep, 1, ended === 'clean' ? { items: [] } : undefined, gate ? 'codex' : 'claude', metricsOf({
      startedAt: ranAt, endedAt: ranAt, ...(gate ? { tokens } : { costUsd: 0.5 }), role: 'joint',
    }, scrub), scrub, attempt), () => undefined))!;
    const clean = { verdict: 'clean' as const, summary: 'Fine.', items: [], accepted_sensitive: [], started_at: ranAt, ended_at: ranAt, result_attempt: ref };
    if (ended === 'clean') {
      await (gate ? current.core.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', ...clean, tokens }) : current.core.jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', ...clean, cost_usd: 0.5 }));
    } else if (ended === 'failed') {
      await (gate ? current.core.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', error: 'The gate failed.', tokens, started_at: ranAt, ended_at: ranAt, result_attempt: ref })
        : current.core.jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', error: 'The review failed.', result_attempt: ref }));
    }
    const deps: RoundDeps = {
      jobs: current.core.jobs, config: current.config, withinDelta: async (_job, record) => [record, []], deltaReads: () => ({ meta: async () => ({}) }) as unknown as DeltaReads, unaccepted: async () => [], log: () => undefined,
    };
    const end = { result_attempt: ref };
    const ends = refused === 'gate' ? { claude: end, gate: { refused: refusal } } : { claude: { refused: refusal }, gate: end };
    // The notes the job's state changes are recorded with (their decision rows'), kept.
    const notes: Array<DecisionNote | undefined> = [];
    const core = current.core;
    const store_ = { jobs: core.jobs, job: (workspace: string, ticket: string) => core.job(workspace, ticket), transition: (...args: Parameters<Core['transition']>) => (notes.push(args[5]), core.transition(...args)) };
    await publishRefusedRound({ ...current.ports, store: store_ as unknown as Core }, deps, current.job, 'joint', ends, { budget: 5_000_000, lines: undefined }, refusal);
    const childAttempts = begun.joins![group]!.childAttempts as Record<string, string>;
    return { current, after: (await store.load())!, group, ran: childAttempts[ranStep]!, refusedChild: childAttempts[refusedStep]!, notes };
  });
}

// What both directions share: no child left active, the ran child completed with its bound clean
// result, the refused one a proven zero, the round captured with the budget stop as its decision, and
// the budget stop published once as the Stop-only cap_reached request.
// record: the iteration's record the row names (null: none written, a usage-limited end).
async function assertRefusedRound(outcome: Awaited<ReturnType<typeof refusedBeside>>, ranStep: string, status = 'pass', record: string | null = ranStep === 'codex_gate' ? 'gate.json' : 'review.json'): Promise<void> {
  const { current, after, group, ran, refusedChild } = outcome;
  assert.ok(Object.values(after.joins![group]!.childAttempts).every((child) => after.attempts[child]!.disposition !== 'active'), 'no admitted child stays active');
  assert.deepEqual([after.attempts[ran]!.disposition, after.attempts[ran]!.resultRef?.step, after.results[ranStep]?.status], ['completed', ranStep, status]);
  assert.equal(after.attempts[refusedChild]!.disposition, 'interrupted');
  assert.equal(after.decisions.last!.id, `budget:${refusedChild}`);
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.state, job.error?.code], ['needs_human', DECISION_REQUESTED]);
  assert.deepEqual((await listDecisions(current.ports, job)).map((item) => item.category), ['cap_reached']);
  const dir = current.core.jobs.iterationDir('app', 'T-1', 1);
  const rounds = (await readdir(dir)).filter((name) => name.startsWith('review-round-'));
  assert.equal(rounds.length, 1);
  assert.deepEqual((JSON.parse(await readFile(join(dir, rounds[0]!), 'utf8')) as { classic: unknown }).classic, { kind: 'stop', code: 'workflow_cost_cap', step: null });
  // The stop's decision row: its note cites the capture, the reviewer's own result and its record, as #applyRound's does.
  assert.equal(outcome.notes.length, 1);
  const note = outcome.notes[0]!;
  assert.ok(note.results!.some((path) => path.endsWith(rounds[0]!)), JSON.stringify(note));
  assert.ok(note.results!.includes(after.attempts[ran]!.resultRef!.path), JSON.stringify(note));
  assert.deepEqual(note.iterationResults, record === null ? [] : [record]);
}

test('budget fuse: a gate refused at its launch beside a Claude review that was admitted and ran: the review recorded and its child completed with its 0.5 USD before the budget stop is published', async () => {
  const outcome = await refusedBeside('gate');
  await assertRefusedRound(outcome, 'claude_review');
  // The review's cost counted once beside the other settlement; the refused gate a proven zero.
  assert.deepEqual(outcome.after.usage, { claude_usd: { total: 1.75, complete: true }, codex_tokens: { total: 0, complete: true } });
});

test('budget fuse: a Claude review refused at its launch beside a gate that was admitted and ran: the gate recorded and its child completed with its 500 tokens before the budget stop is published', async () => {
  const outcome = await refusedBeside('claude');
  await assertRefusedRound(outcome, 'codex_gate');
  // The gate's input plus output tokens counted once; the refused review a proven zero, Claude complete.
  assert.deepEqual(outcome.after.usage, { claude_usd: { total: 1.25, complete: true }, codex_tokens: { total: 500, complete: true } });
});

test('budget fuse: a failed gate (its error record), a usage-limited one (no record, its published result) and a retried one (an earlier attempt\'s record left in place) beside a refused Claude review: the gate\'s child fails with this attempt\'s 500 measured tokens, Codex complete', async () => {
  for (const ended of ['failed', 'limited', 'retried'] as const) {
    const outcome = await refusedBeside('claude', ended);
    await assertRefusedRound(outcome, 'codex_gate', 'fail', ended === 'limited' ? null : 'gate.json');
    assert.deepEqual(outcome.after.usage, { claude_usd: { total: 1.25, complete: true }, codex_tokens: { total: 500, complete: true } }, ended);
  }
});

// A world past its 1 USD absolute cap (another settlement), and its runner's side.
async function overCap(): Promise<{ current: World; side: WorkflowRecovery }> {
  const current = await world(BINDINGS, { limits: { iterations: null, cost_usd: 1, codex_tokens: null } });
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => ((next.usage.claude_usd.total = 1.25), true)));
  return { current, side: new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined) };
}

test('budget fuse: a cost stop stays Stop-only: Send and a command\'s classic fallback are refused past the cap with its message', async () => {
  const { current, side } = await overCap();
  await assert.rejects(asRunner(current.dir, () => side.checkSend(current.job)), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && /cost limit reached for claude_usd/.test(error.message));
  const { snapshot, checkpoint } = await asRunner(current.dir, () => validateRecovery(current.ports, current.job));
  const jobs = current.core.jobs;
  await assert.rejects(refuseOverBudget(jobs, current.job, snapshot, checkpoint), { code: 'invalid_state' });
  await refuseOverBudget(jobs, current.job, snapshot, { ...checkpoint!, usage: { ...checkpoint!.usage, claude_usd: { total: 0.5, complete: true } } });
});

// The settlement at a failure stop itself runs through production (test/budget-failure-stops.test.ts).
test('budget fuse: Send and a command count an active turn\'s measured session not settled yet: refused past the cap', async () => {
  const current = await stockWorld('implement');
  await asRunner(current.dir, async () => {
    await begunAt(current, 0.8);
    await admitStockLaunch(current.ports, current.job, 'implement');
  });
  // The turn measured 0.3 USD and its session is not settled yet; the job is at a stop for the user.
  await sessionRecord(current, 'implement', new Date(Date.now() + 1000).toISOString(), 0.3);
  const stopped = await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'review_failed', message: 'The review failed.' });
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
  await assert.rejects(asRunner(current.dir, () => side.checkSend(stopped)), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && /cost limit/.test(error.message));
  const { snapshot, checkpoint } = await asRunner(current.dir, () => validateRecovery(current.ports, stopped));
  await assert.rejects(refuseOverBudget(current.core.jobs, stopped, snapshot, checkpoint), { code: 'invalid_state' });
});

test('budget fuse: a bound simplification offer whose pass reached the cap refuses Simplify, its answer unrecorded, and publishes the Stop-only cap_reached request, which Stop answers; a consumed Accept is not replayed past the cap', async () => {
  const limits = { limits: { iterations: null, cost_usd: 1, codex_tokens: null } };
  // The fixture's proved attempt measured nothing: its Claude total is set, complete, here.
  const pastCap = (current: World, total = 1.25): Promise<unknown> => asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => (Object.assign(next.usage.claude_usd, { total, complete: true }), true)));
  const costRefusal = (error: unknown): boolean => error instanceof FactoryError && error.code === 'invalid_state' && /cost limit reached for claude_usd/.test(error.message) && /Stop-only request is published/.test(error.message);
  // The simplification pass's settlement took Claude past the cap; its offer was bound before.
  const offered = await world(BINDINGS, limits);
  await proved(offered, 'simplify');
  await mkdir(offered.core.jobs.iterationDir('app', 'T-1', offered.job.iteration), { recursive: true });
  await offered.core.jobs.writeSimplify('app', 'T-1', offered.job.iteration, { reviewer: 'simplify', summary: 's', suggestions: [SUGGESTION], dropped: [], cost_usd: 1.25, model: null, started_at: STARTED, ended_at: STARTED });
  const { request, job } = await fixtureRequest(offered, 'simplify_offered', 'simplify', { kind: 'simplify', attempt: 'x', suggestions: 1, suggestions_sha256: canonicalSha256([SUGGESTION]), waived_ids: [] }, ['skip', 'simplify']);
  await pastCap(offered);
  for (const action of ['simplify', 'skip']) {
    await asRunner(offered.dir, () => assert.rejects(resolveDecision(offered.ports, continuations, job, { request: request.id, head: null, action, payload: null, reason: 'Go on.', actor: 'user' }), costRefusal, action));
  }
  const listed = await listDecisions(offered.ports, (await offered.core.jobs.read('app', 'T-1'))!);
  assert.deepEqual(listed.map((item) => [item.category, item.head, item.offers.map((offer) => offer.action)]), [['simplify_offered', null, ['skip', 'simplify']], ['cap_reached', null, ['stop']]]);
  const budgetStop = (await offered.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([budgetStop.state, budgetStop.error?.code], ['needs_human', DECISION_REQUESTED]);
  const ended = await asRunner(offered.dir, () => resolveDecision(offered.ports, continuations, budgetStop, { request: listed[1]!.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' }));
  assert.equal(ended.result.state, 'aborted');
  // A consumed Accept whose native command refused (the hold back): its replay past the cap is refused; Stop answers.
  const capped = await world(BINDINGS, { ...limits, ...edges({ accept: 'findings' }) });
  await capped.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'open')]);
  await proved(capped, 'claude_review');
  const held = await fixtureRequest(capped, 'cap_reached', 'caps', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R1'] }, ['stop', 'accept']);
  const accept = { request: held.request.id, head: null, action: 'accept', payload: null, reason: 'Ship it.', actor: 'user' };
  await pastCap(capped, 0.5); // under the cap when it is first answered
  const resolved = await asRunner(capped.dir, () => resolveDecision(capped.ports, continuations, held.job, accept));
  await asRunner(capped.dir, () => classicRouteEnded(capped.ports, held.job, held.request.id));
  await pastCap(capped);
  const back = (await capped.core.jobs.read('app', 'T-1'))!;
  await asRunner(capped.dir, () => assert.rejects(resolveDecision(capped.ports, continuations, back, { ...accept, head: resolved.result.resolution_id }), costRefusal));
  assert.equal((await capped.core.jobs.read('app', 'T-1'))!.error?.code, DECISION_REQUESTED);
  const fresh = await world(BINDINGS, limits);
  await fresh.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'open')]);
  await proved(fresh, 'claude_review');
  const open = await fixtureRequest(fresh, 'cap_reached', 'caps', { kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R1'] }, ['stop', 'accept']);
  await pastCap(fresh);
  await asRunner(fresh.dir, () => assert.rejects(resolveDecision(fresh.ports, continuations, open.job, { ...accept, request: open.request.id }), costRefusal));
  const stopped = await asRunner(fresh.dir, () => resolveDecision(fresh.ports, continuations, open.job, { ...accept, request: open.request.id, action: 'stop', reason: 'Enough.' }));
  assert.equal(stopped.result.state, 'aborted');
});

test('budget fuse: the pickup does not carry out a consumed answer left unfinished once another settlement reached the cap: the budget stop is published at its stop instead, and the continuation stays open', async () => {
  const transitions = [{ id: 'reviewed', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 2 }];
  const current = await world(BINDINGS, { facts: ['command_review'], transitions, limits: { iterations: null, cost_usd: 1, codex_tokens: null } });
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
  await proved(current, 'implementer');
  const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  const setTotal = (total: number): Promise<unknown> => asRunner(current.dir, async () => (await checkpointStore(current.ports, job)).amend((next) => (Object.assign(next.usage.claude_usd, { total, complete: true }), true)));
  await setTotal(0.5);
  const published: string[] = [];
  const cut = { publish: async (_j: Job, _w: unknown, id: string) => {
    published.push(id);
    throw new Error('the runner ended');
  } };
  await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, cut, job, { request: request.id, head: null, action: 'rerun_review', payload: null, reason: 'Again.', actor: 'user' }), /the runner ended/));
  await setTotal(1.25); // another settlement took Claude past the cap meanwhile
  const going = { publish: async (j: Job, _w: unknown, id: string) => (published.push(id), j) };
  const loaded = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, job)).load()))!;
  const pickedUp = (await current.core.jobs.read('app', 'T-1'))!;
  await asRunner(current.dir, () => resumeDecisions(current.ports, going, pickedUp, loaded));
  assert.equal(published.length, 1, 'the pickup published nothing more');
  const after = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, job)).load()))!;
  assert.equal(after.decision_requests![request.id]!.continued, false);
  assert.deepEqual((await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!)).filter((item) => item.category === 'cap_reached').map((item) => item.offers.map((offer) => offer.action)), [['stop']]);
});

// A workflow job whose one step a runs the stock handler given, under a 1 USD absolute cap.
const stockWorld = (handler: string): Promise<World> => world(BINDINGS, {
  limits: { iterations: null, cost_usd: 1, codex_tokens: null },
  bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler } }, decisions: BINDINGS },
});
const SESSION_SCRUB = new Redactor({ cwd: '/work/app', env: {}, secrets: [] });
// A session's record as its step writes it, started at: a last review's unified result (failed or
// passing) in the iteration, or an Implementer turn's (its kind's) in the job's folder; cost in USD.
async function sessionRecord(current: World, handler: 'last_review' | 'mr_text' | 'implement', at: string, cost: number | null, passed = true): Promise<string> {
  const id = attemptId(at);
  const metrics = metricsOf({ startedAt: at, endedAt: at, costUsd: cost, role: 'only' }, SESSION_SCRUB);
  if (handler === 'last_review') {
    const dir = current.core.jobs.iterationDir('app', 'T-1', 1);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `last-review.result-${id}.json`), JSON.stringify(lastReviewResult(1, passed ? { summary: 's', comments: [] } : undefined, 'claude', metrics, SESSION_SCRUB, id)));
  } else {
    await recordImplementerResult(current.dir, turnResult({ attempt: id, startedAt: at, continued: 0, stalls: 0, end: { kind: 'done' }, result: undefined, model: undefined, costUsd: cost },
      { iteration: 1, kind: handler === 'mr_text' ? 'mr_text' : 'implementation', endedAt: at, model: undefined }, SESSION_SCRUB));
  }
  return id;
}

// An attempt of step a begun (its first launch admitted) at STARTED, Claude's total set to before.
async function begunAt(current: World, before: number): Promise<{ store: Awaited<ReturnType<typeof checkpointStore>>; attempt: string }> {
  const store = await checkpointStore(current.ports, current.job);
  const attempt = (await store.beginAttempt(positionOf((await store.load())!), STARTED, ['claude'])).position.attempt!;
  await store.amend((next) => (Object.assign(next.usage.claude_usd, { total: before, complete: true }), true));
  return { store, attempt };
}

// A session's start after every admission so far (an admission stamps the time it is made).
const later = (ms: number): string => new Date(Date.now() + ms).toISOString();
const usd = (total: number): number => Math.round(total * 100) / 100;

test('budget fuse: a last review\'s failed first session is settled once before its retry is admitted: reaching the cap refuses the retry; under it the checkpoint holds it at once, and the final session adds only its own; a later unknown session keeps what was measured', async () => {
  for (const before of [0.98, 0.5]) {
    const current = await stockWorld('last_review');
    await asRunner(current.dir, async () => {
      const { store, attempt } = await begunAt(current, before);
      await admitStockLaunch(current.ports, current.job, 'last_review'); // the first session's launch
      await sessionRecord(current, 'last_review', later(1000), 0.02, false);
      const retry = await admitStockLaunch(current.ports, current.job, 'last_review').then(() => undefined, (error: unknown) => error);
      const after = (await store.load())!;
      if (before === 0.98) {
        assert.ok(retry instanceof BudgetRefusal, 'the retry is refused at 0.98 + 0.02');
        assert.equal(after.attempts[attempt]!.disposition, 'interrupted');
        assert.deepEqual([usd(after.usage.claude_usd.total), after.usage.claude_usd.complete], [1, true]);
        return;
      }
      assert.equal(retry, undefined);
      // The first session is in the checkpoint between the sessions, once.
      assert.deepEqual([after.attempts[attempt]!.disposition, usd(after.usage.claude_usd.total), after.attempts[attempt]!.settled_sessions?.length], ['active', 0.52, 1]);
      await sessionRecord(current, 'last_review', later(2000), 0.03);
      const workflow = (await store.snapshot())!.payload.workflow;
      assert.deepEqual(await stepUsage(current.core.jobs, current.job, store, workflow, attempt, 'result'), { claude: 0 });
      assert.deepEqual([usd((await store.load())!.usage.claude_usd.total), (await store.load())!.usage.claude_usd.complete], [0.55, true]);
      // Settled again: nothing more.
      await stepUsage(current.core.jobs, current.job, store, workflow, attempt, 'result');
      assert.equal(usd((await store.load())!.usage.claude_usd.total), 0.55);
    });
  }
  // A measured first session, then a retry whose record is lost: 0.2 kept, the total incomplete.
  const lost = await stockWorld('last_review');
  await asRunner(lost.dir, async () => {
    const { store, attempt } = await begunAt(lost, 0.5);
    await admitStockLaunch(lost.ports, lost.job, 'last_review');
    // Sessions in real time: the first between the launches, none after the retry's launch.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sessionRecord(lost, 'last_review', new Date().toISOString(), 0.2, false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await admitStockLaunch(lost.ports, lost.job, 'last_review');
    const workflow = (await store.snapshot())!.payload.workflow;
    await stepUsage(lost.core.jobs, lost.job, store, workflow, attempt, 'result');
    const usage = (await store.load())!.usage.claude_usd;
    assert.deepEqual([usd(usage.total), usage.complete], [0.7, false]);
  });
});

test('budget fuse: a failed last review that overshoots the warning and the cap: its retry is refused and the warning is published at once, one event, no pickup needed', async () => {
  const fuse: FrozenBudgetFuse = {
    window_start: '2026-09-13T09:00:00.000Z', window_end: STARTED, coverage: { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false },
    providers: { claude: { median: 1, warning: 2, stop: 3, reason: null, measured: 5 }, codex: { median: null, warning: null, stop: null, reason: 'insufficient_samples', measured: 1 } },
  };
  const current = await world(BINDINGS, {
    limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: true },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'last_review' } }, decisions: BINDINGS },
  }, fuse);
  await asRunner(current.dir, async () => {
    await begunAt(current, 1.9);
    await admitStockLaunch(current.ports, current.job, 'last_review');
    await sessionRecord(current, 'last_review', later(1000), 1.2, false);
    assert.equal(await admittedLaunch(current.ports, current.job, 'last_review'), false);
  });
  const events = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"type":"budget_warning"'));
  assert.equal(events.length, 1);
  assert.equal(usd((JSON.parse(events[0]!) as { amount: number }).amount), 3.1);
});

test('budget fuse: a turn chain\'s continuation is admitted as the Implementer step\'s launch (the adapter\'s handlers): the turn that hit the limit settled first; past the cap refused, the budget stop published, the turn charged once', async () => {
  const current = await stockWorld('implement');
  await asRunner(current.dir, async () => {
    const { store, attempt } = await begunAt(current, 0.8);
    await sessionRecord(current, 'implement', later(1000), 0.3);
    assert.equal(await admittedLaunch(current.ports, current.job, ['implement', 'fix', 'mr_text']), false);
    const after = (await store.load())!;
    assert.deepEqual([after.attempts[attempt]!.disposition, usd(after.usage.claude_usd.total), after.usage.claude_usd.complete], ['interrupted', 1.1, true]);
    assert.equal(after.decisions.last!.id, `budget:${attempt}`);
  });
});

test('budget fuse: the first turn\'s attempt is begun admitted: while it runs, no record is no unknown session and Send and a command go on; once it ended (its failure stop) without a result file, the session is unknown, the total incomplete, and Send goes on under the cap; with its record, its cost', async () => {
  for (const written of [false, true]) {
    const current = await stockWorld('implement');
    // A claim whose first turn has not begun: working at iteration 0, no checkpoint yet.
    await rm(join(current.dir, 'workflow.checkpoint.json'));
    const job: Job = { ...current.job, state: 'working', iteration: 0 };
    await current.core.jobs.write(job);
    const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
    await asRunner(current.dir, () => side.firstTurn(job));
    const checkpoint = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, job)).load()))!;
    const first = checkpoint.attempts[checkpoint.position.attempt!]!;
    assert.equal(first.admitted_at, first.startedAt, 'begun admitted');
    // Running: no record yet, and no unknown session; the budget checks see nothing of it.
    assert.deepEqual(await attemptSessions(current.core.jobs, job, 'implement', first), []);
    await asRunner(current.dir, () => side.checkSend(job));
    const { snapshot } = await asRunner(current.dir, () => validateRecovery(current.ports, job));
    await refuseOverBudget(current.core.jobs, job, snapshot, checkpoint);
    // It ended: its record written, or its write failed (the adapter logs it and clears the receipt).
    if (written) {
      await sessionRecord(current, 'implement', later(1000), 0.3);
    }
    assert.deepEqual((await attemptSessions(current.core.jobs, job, 'implement', first, true))!.map((session) => session.readings), [{ claude: written ? 0.3 : null }]);
    // The failed turn's stop settles it (turns.ts through settledBeforeStop).
    assert.equal(await asRunner(current.dir, () => settledBeforeStop(current.ports, job)), false);
    const usage = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, job)).load()))!.usage.claude_usd;
    assert.deepEqual([usd(usage.total), usage.complete], written ? [0.3, true] : [0, false]);
    await asRunner(current.dir, () => side.checkSend(job));
  }
});

test('budget fuse: the Implementer adapter\'s chain admission, for a continuation and a stall\'s resend alike: under the cap it goes on, also after a turn whose record is missing (unknown, the total incomplete); at the cap it is refused; an admission that fails refuses too; a turn whose chain ends takes none', async () => {
  for (const end of [{ kind: 'turn_limit', continued: true }, { kind: 'stall', resent: true }] as const) {
    const begun = async (current: World): Promise<void> => asRunner(current.dir, async () => {
      await begunAt(current, 0.2);
      await admitStockLaunch(current.ports, current.job, 'implement');
    });
    const under = await stockWorld('implement');
    await begun(under);
    await sessionRecord(under, 'implement', later(1000), 0.3);
    assert.equal(await asRunner(under.dir, () => chainAdmission(under.ports as never, under.job, end)), undefined, end.kind);
    const usage = (await asRunner(under.dir, async () => (await checkpointStore(under.ports, under.job)).load()))!.usage.claude_usd;
    assert.deepEqual([usd(usage.total), usage.complete], [0.5, true], 'the turn settled before the next is admitted');
    // The turn ran but its record was not written: an unknown session, the total incomplete, and the next turn admitted under the cap.
    const lost = await stockWorld('implement');
    await begun(lost);
    assert.equal(await asRunner(lost.dir, () => chainAdmission(lost.ports as never, lost.job, end)), undefined, end.kind);
    const after = (await asRunner(lost.dir, async () => (await checkpointStore(lost.ports, lost.job)).load()))!;
    assert.deepEqual([after.usage.claude_usd, Object.values(after.attempts)[0]!.disposition], [{ total: 0.2, complete: false }, 'active']);
    assert.equal((await lost.core.jobs.read('app', 'T-1'))!.state, lost.job.state);
    // The measured turn takes the total to the cap: refused, the stop published.
    const spent = await stockWorld('implement');
    await begun(spent);
    await sessionRecord(spent, 'implement', later(1000), 0.8);
    assert.equal((await asRunner(spent.dir, () => chainAdmission(spent.ports as never, spent.job, end)))?.code, 'workflow_cost_cap', end.kind);
    const refused = (await asRunner(spent.dir, async () => (await checkpointStore(spent.ports, spent.job)).load()))!;
    assert.deepEqual([usd(refused.usage.claude_usd.total), Object.values(refused.attempts)[0]!.disposition], [1, 'interrupted']);
    assert.equal((await spent.core.jobs.read('app', 'T-1'))!.state, 'needs_human');
    // The admission itself fails (here: the checkpoint's ownership lost): no next turn either.
    const broken = await stockWorld('implement');
    await begun(broken);
    assert.equal((await chainAdmission(broken.ports as never, broken.job, end))?.code, 'workflow_admission_failed', end.kind);
  }
  const done = await stockWorld('implement');
  assert.equal(await chainAdmission(done.ports as never, done.job, { kind: 'done' }), undefined);
});

// A frozen fuse: Claude warns at 2 USD and stops at 3; Codex has none.
const STAMP_FUSE: FrozenBudgetFuse = {
  window_start: '2026-09-13T09:00:00.000Z', window_end: STARTED, coverage: { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false },
  providers: { claude: { median: 1, warning: 2, stop: 3, reason: null, measured: 5 }, codex: { median: null, warning: null, stop: null, reason: 'insufficient_samples', measured: 1 } },
};
// A turn taken from the queue at at, as the session tells it (its id of that time).
const startedTurn = (at: string): { attempt: string; startedAt: string; continued: number; stalls: number } => ({ attempt: attemptId(at), startedAt: at, continued: 0, stalls: 0 });

test('budget fuse: a fused run\'s MR text turn is stamped by its id on the join\'s current mr_text child at its dequeue; the same turn again changes nothing; running it is no unknown; ended without its record, one unknown keyed by its id, which another id of the same time does not satisfy, settled once', async () => {
  const bindings = {
    executors: { claude: { kind: 'agent', handler: 'claude' } },
    actions: { text: { executor: 'claude', handler: 'mr_text' }, review: { executor: 'claude', handler: 'claude_review' } }, decisions: BINDINGS,
  };
  const children = [{ id: 'text', executor: 'claude', action: 'text' }, { id: 'review', executor: 'claude', action: 'review' }];
  const current = await world(BINDINGS, { limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: true }, bindings, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', kind: 'parallel', join: 'all_pass', children }] } }, STAMP_FUSE);
  const path = join(current.dir, 'workflow.checkpoint.json');
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const group = (await store.beginAttempt(positionOf((await store.load())!), STARTED, [])).position.attempt!;
    const joined = await store.beginJoin({ groupId: 'a', groupAttempt: group, childIds: ['text', 'review'] }, STARTED, () => ['claude']);
    const { text: child, review } = joined.joins![group]!.childAttempts;
    const at = later(1000);
    const turn = startedTurn(at);
    await stampImplementerTurn(current.ports as never, current.job, 'mr_text', turn);
    const stamped = (await store.load())!;
    assert.deepEqual([stamped.attempts[child!]!.admitted_turn, stamped.attempts[child!]!.admitted_at], [turn.attempt, at]);
    assert.deepEqual([stamped.attempts[review!]!.admitted_turn, stamped.attempts[review!]!.admitted_at], [undefined, undefined]);
    // The same turn again (a replay of its dequeue): the checkpoint byte for byte as it was.
    const bytes = await readFile(path, 'utf8');
    await stampImplementerTurn(current.ports as never, current.job, 'mr_text', turn);
    assert.equal(await readFile(path, 'utf8'), bytes);
    // Running, no record yet: no session, no unknown.
    assert.deepEqual(await attemptSessions(current.core.jobs, current.job, 'mr_text', stamped.attempts[child!]!), []);
    // Another session's record of the same time (another id) ended: the stamped turn's record is still missing.
    const other = await sessionRecord(current, 'mr_text', at, 0.4);
    assert.notEqual(other, turn.attempt);
    assert.equal(attemptStart(other), attemptStart(turn.attempt));
    const ended = (await attemptSessions(current.core.jobs, current.job, 'mr_text', stamped.attempts[child!]!, true))!;
    assert.deepEqual(ended.map((session) => [session.id, session.readings]), [[other, { claude: 0.4 }], [turn.attempt, { claude: null }]]);
    // Settled twice: the same totals and settled sessions.
    const workflow = (await store.snapshot())!.payload.workflow;
    for (const round of [1, 2]) {
      await stepUsage(current.core.jobs, current.job, store, workflow, child!, 'result');
      const after = (await store.load())!;
      assert.deepEqual([usd(after.usage.claude_usd.total), after.usage.claude_usd.complete, after.attempts[child!]!.settled_sessions], [0.4, false, [other, turn.attempt]], `round ${round}`);
    }
  });
});

test('budget fuse: a runner cut during a join\'s MR text turn: the recovery settles the MR text child\'s sessions before it replaces the child (its measured one kept, the cut-off stamped turn without its record unknown, keyed by its id, once)', async () => {
  const bindings = {
    executors: { claude: { kind: 'agent', handler: 'claude' } },
    actions: { text: { executor: 'claude', handler: 'mr_text' }, review: { executor: 'claude', handler: 'claude_review' } }, decisions: BINDINGS,
  };
  const children = [{ id: 'text', executor: 'claude', action: 'text' }, { id: 'review', executor: 'claude', action: 'review' }];
  // A fuse frozen without a usable cohort (no cap): the recovery reaches the join's replacement, no budget stop before it.
  const uncapped: FrozenBudgetFuse = { ...STAMP_FUSE, providers: { ...STAMP_FUSE.providers, claude: { median: null, warning: null, stop: null, reason: 'insufficient_samples', measured: 1 } } };
  const current = await world(BINDINGS, { limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: true }, bindings, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', kind: 'parallel', join: 'all_pass', children }] } }, uncapped);
  const job: Job = { ...current.job, state: 'preparing_mr' };
  await current.core.jobs.write(job);
  const turn = startedTurn(later(2000));
  const child = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, job);
    await store.amend((next) => (Object.assign(next.usage.claude_usd, { total: 0.7, complete: true }), true));
    const group = (await store.beginAttempt(positionOf((await store.load())!), STARTED, [])).position.attempt!;
    const joined = await store.beginJoin({ groupId: 'a', groupAttempt: group, childIds: ['text', 'review'] }, STARTED, () => ['claude']);
    await stampImplementerTurn(current.ports as never, job, 'mr_text', turn);
    return joined.joins![group]!.childAttempts.text!;
  });
  // An earlier MR text session of the child, its record published late (after the stamp): measured, not settled yet.
  const earlier = await sessionRecord(current, 'mr_text', later(1000), 0.3);
  const replayed: string[] = [];
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, {
    replayPreparation: async () => void replayed.push('preparation'),
  } as unknown as ConstructorParameters<typeof WorkflowRecovery>[4]);
  await asRunner(current.dir, () => side.recover());
  assert.deepEqual(replayed, ['preparation']);
  const after = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, job)).load()))!;
  assert.deepEqual([after.attempts[child]!.disposition, after.attempts[child]!.settled_sessions], ['interrupted', [earlier, turn.attempt]]);
  assert.deepEqual([usd(after.usage.claude_usd.total), after.usage.claude_usd.complete], [1, false]);
});

test('budget fuse: a fused Implementer turn\'s stamp settles the attempt\'s earlier stamped turn (missing record: unknown, keyed by its id) before it replaces it; an unfused Fix is left unstamped; a fused entry attempt is begun without admitted_at', async () => {
  const fixHandler = (fuse?: FrozenBudgetFuse): Promise<World> => world(BINDINGS, {
    limits: { iterations: null, cost_usd: null, codex_tokens: null, ...(fuse === undefined ? {} : { calibrated_budget: true }) },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'fix' } }, decisions: BINDINGS },
  }, fuse);
  const fused = await fixHandler(STAMP_FUSE);
  await asRunner(fused.dir, async () => {
    const { store, attempt } = await begunAt(fused, 0.5);
    const first = startedTurn(later(1000));
    await stampImplementerTurn(fused.ports as never, fused.job, 'implementation', first);
    const second = startedTurn(later(2000));
    await stampImplementerTurn(fused.ports as never, fused.job, 'implementation', second);
    const after = (await store.load())!;
    const record = after.attempts[attempt]!;
    assert.deepEqual([record.admitted_turn, record.admitted_at, record.settled_sessions], [second.attempt, second.startedAt, [first.attempt]]);
    assert.deepEqual([usd(after.usage.claude_usd.total), after.usage.claude_usd.complete], [0.5, false]);
  });
  const unfused = await fixHandler();
  await asRunner(unfused.dir, async () => {
    const { store, attempt } = await begunAt(unfused, 0);
    const bytes = await readFile(join(unfused.dir, 'workflow.checkpoint.json'), 'utf8');
    await stampImplementerTurn(unfused.ports as never, unfused.job, 'implementation', startedTurn(later(1000)));
    assert.equal(await readFile(join(unfused.dir, 'workflow.checkpoint.json'), 'utf8'), bytes);
    assert.deepEqual([(await store.load())!.attempts[attempt]!.admitted_turn, (await store.load())!.attempts[attempt]!.admitted_at], [undefined, undefined]);
  });
  // A fused claim's first turn: its entry attempt begun, its stamp left to the turn's dequeue.
  const entry = await world(BINDINGS, {
    limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: true },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'implement' } }, decisions: BINDINGS },
  }, STAMP_FUSE);
  await rm(join(entry.dir, 'workflow.checkpoint.json'));
  const job: Job = { ...entry.job, state: 'working', iteration: 0 };
  await entry.core.jobs.write(job);
  const side = new WorkflowRecovery(entry.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
  await asRunner(entry.dir, () => side.firstTurn(job));
  const begun = (await asRunner(entry.dir, async () => (await checkpointStore(entry.ports, job)).load()))!;
  assert.equal(begun.attempts[begun.position.attempt!]!.admitted_at, undefined);
});

test('budget fuse: a stamped turn without its record is pending unknown cost once the job runs no turn (parked, paused), never while it may still run; a job folder that cannot be listed gives that unknown keyed by the turn\'s id, settled once', async () => {
  const current = await world(BINDINGS, {
    limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: true },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'implement' } }, decisions: BINDINGS },
  }, STAMP_FUSE);
  const turn = startedTurn(later(1000));
  const { attempt, checkpoint } = await asRunner(current.dir, async () => {
    const begun = await begunAt(current, 0.5);
    await stampImplementerTurn(current.ports as never, current.job, 'implementation', turn);
    return { attempt: begun.attempt, checkpoint: (await begun.store.load())! };
  });
  const workflow = (await readWorkflowSnapshot(current.dir))!.workflow;
  for (const state of ['starting', 'working', 'preparing_mr', 'waiting_limit', 'paused'] as const) {
    const ran = !['starting', 'working', 'preparing_mr'].includes(state);
    assert.deepEqual(await pendingOf(current.core.jobs, { ...current.job, state }, checkpoint, workflow), ran ? [{ claude: null }] : [], state);
  }
  // A job folder that cannot be listed (here: a file in its place), the stamped turn ended: its unknown keyed by its id.
  const notFolder = join(current.root, 'not-a-folder');
  await writeFile(notFolder, '');
  const jobs = { dir: () => notFolder, iterationDir: () => notFolder };
  const record = checkpoint.attempts[attempt]!;
  const sessions = (await attemptSessions(jobs, current.job, 'implement', record, true))!;
  assert.deepEqual(sessions, [{ id: turn.attempt, readings: { claude: null } }]);
  // Running: the folder hides what ran, an unknown of no id as before.
  assert.deepEqual(await attemptSessions(jobs, current.job, 'implement', record), [{ readings: { claude: null } }]);
  const next = structuredClone(checkpoint);
  assert.equal(settleSessions(next, next.attempts[attempt]!, sessions), true);
  assert.equal(settleSessions(next, next.attempts[attempt]!, (await attemptSessions(jobs, current.job, 'implement', next.attempts[attempt]!, true))!), false);
  assert.deepEqual([next.attempts[attempt]!.settled_sessions, usd(next.usage.claude_usd.total), next.usage.claude_usd.complete], [[turn.attempt], 0.5, false]);
});

test('budget fuse: an Implementer turn\'s attempt is charged its own turns, never an MR text turn of the same session, nor meta.json\'s session difference', async () => {
  const current = await stockWorld('implement');
  await asRunner(current.dir, async () => {
    const { store, attempt } = await begunAt(current, 0);
    await sessionRecord(current, 'mr_text', later(1000), 0.2); // charged to the MR text step already
    await sessionRecord(current, 'implement', later(2000), 0.3);
    await mkdir(current.core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
    await writeFile(join(current.core.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify({ cost_usd: 0.5 }));
    const workflow = (await store.snapshot())!.payload.workflow;
    assert.deepEqual(await stepUsage(current.core.jobs, current.job, store, workflow, attempt, 'turn'), { claude: 0 });
    assert.equal(usd((await store.load())!.usage.claude_usd.total), 0.3);
  });
});

test('budget fuse: session records are verified: another attempt\'s copy, another iteration\'s or step\'s result and a malformed object with a plausible cost are unknown, never charged', async () => {
  const current = await stockWorld('last_review');
  await asRunner(current.dir, async () => {
    const { store, attempt } = await begunAt(current, 0);
    const dir = current.core.jobs.iterationDir('app', 'T-1', 1);
    const copied = await sessionRecord(current, 'last_review', later(1000), 0.4);
    // The same bytes under a later id: its own attempt is not its name.
    await writeFile(join(dir, `last-review.result-${attemptId(later(2000))}.json`), await readFile(join(dir, `last-review.result-${copied}.json`)));
    const other = attemptId(later(3000));
    const scrub = SESSION_SCRUB;
    const metrics = metricsOf({ startedAt: later(3000), endedAt: later(3000), costUsd: 0.4, role: 'only' }, scrub);
    await writeFile(join(dir, `last-review.result-${other}.json`), JSON.stringify(lastReviewResult(2, { summary: 's', comments: [] }, 'claude', metrics, scrub, other)));
    await writeFile(join(dir, `last-review.result-${attemptId(later(4000))}.json`), JSON.stringify({ metrics: { cost_usd: 0.4 } }));
    const workflow = (await store.snapshot())!.payload.workflow;
    await stepUsage(current.core.jobs, current.job, store, workflow, attempt, 'result');
    const usage = (await store.load())!.usage.claude_usd;
    assert.deepEqual([usd(usage.total), usage.complete], [0.4, false]);
  });
});

test('budget fuse: a simplification pass parked on a usage limit before its attempt began is settled before the park: Resume and the automatic reset are denied past the cap; unmeasured, the Claude total is incomplete and Resume goes on under the cap', async () => {
  for (const wake of ['resume', 'reset', 'unmeasured'] as const) {
    const current = await stockWorld('clean');
    await asRunner(current.dir, async () => {
      await begunAt(current, 0.8);
      await mkdir(current.core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
      const at = later(1000);
      const ref = wake === 'unmeasured' ? undefined : await recordPublishedResult(current.core.jobs, current.job, 'simplify', 1, at,
        (scrub, id) => simplifyResult(1, undefined, 'claude', metricsOf({ startedAt: at, endedAt: at, costUsd: 0.3, role: 'advisory' }, scrub), scrub, id), () => undefined);
      await settleDetached(current.ports, current.job, 'simplify', ref?.id, at);
      await settleDetached(current.ports, current.job, 'simplify', ref?.id, at); // once
    });
    const usage = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).load()))!.usage.claude_usd;
    assert.deepEqual([usd(usage.total), usage.complete], wake === 'unmeasured' ? [0.8, false] : [1.1, true], wake);
    const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
    const parkedAt = '2026-12-12T10:10:00.000Z';
    const parked = { ...current.job, state: 'waiting_limit' as const, paused: { from: 'awaiting_review' as const, step: 'simplify' as const, at: parkedAt }, limit: { provider: 'claude' as const, resets_at: '2026-12-12T10:20:00.000Z' } };
    await current.core.jobs.write(parked);
    if (wake === 'reset') {
      assert.equal(await asRunner(current.dir, () => side.limitReset(parked, { kind: 'limit_reset', parkedAt, resume: true })), 'failed');
      assert.deepEqual((await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!)).map((item) => item.category), ['cap_reached']);
    } else if (wake === 'resume') {
      await assert.rejects(asRunner(current.dir, () => side.checkResume(parked)), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state', wake);
    } else {
      await asRunner(current.dir, () => side.checkResume(parked));
    }
  }
});

test('triage dismissal across a cut: the commit\'s attempt waits for the MR text\'s gate; a pickup after the state change, or during the replayed MR preparation, goes on with MR preparation (never an interrupted delivery, never pinned), and that gate begins the commit', async () => {
  const pickup = (current: TriageWorld, calls: string[]) => asRunner(current.dir, () => new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, {
    replayPreparation: async (job: Job) => void calls.push(`preparation ${job.state}`), triageFix: async () => assert.fail('no Fix'), resumePrecommit: async () => assert.fail('resumed by the preparation'),
  }).recover());
  // Cut after the state change, before the request was carried out (the answer consumed, its decision applied, the job preparing_mr).
  const cut = await triageWorld(roots);
  const { job, review, checkpoint } = await holdTriage(cut);
  const store = await checkpointStore(cut.ports, job);
  const request = Object.keys((await store.load())!.decision_requests!)[0]!;
  await asRunner(cut.dir, async () => {
    const entry = (await store.load())!.decision_requests![request]!;
    const { resolution } = await store.resolveDecisionRequest({ requestId: request, priorHead: null, action: 'dismiss_comments', payload: null, actor: 'user', at: STARTED, reason: 'r' });
    const settlement = triageSettlement(cut.workflow, checkpoint, entry.request, 'dismiss_comments', null, review);
    await store.consumeDecisionResolution(request, resolution.id, settlement.decision, { action: 'dismiss_comments', original_stop: { code: 'last_review_comments', message: 'm' }, continued_at: null, route: 'workflow', decision: settlement.decision, destination_attempt: null }, settlement);
    await store.applyDecision(`decision:${resolution.id}`);
  });
  await cut.core.transition(job, 'preparing_mr', 'prepare_mr');
  const cutCalls: string[] = [];
  await pickup(cut, cutCalls);
  assert.deepEqual(cutCalls, ['preparation preparing_mr']);
  const picked = (await store.load())!;
  assert.deepEqual([picked.position.stepId, picked.position.attempt, picked.decision_requests![request]!.continued, picked.superseded], ['commit', null, true, undefined]);
  // The replayed preparation's gates: the checks begin nothing; the MR text's gate begins the commit, its guarded destination.
  const preparing = (await cut.core.jobs.read('app', 'T-1'))!;
  const steps = new WorkflowSteps(cut.ports);
  assert.equal((await asRunner(cut.dir, () => steps.gate(preparing, 'tests', { status: 'pass' }))).go, true);
  assert.equal((await store.load())!.position.attempt, null);
  const atText = await asRunner(cut.dir, () => steps.gate(preparing, 'mr_text', { status: 'pass' }, { expect: ['last_review_triage', 'commit'] }));
  const begun = (await store.load())!;
  assert.deepEqual([atText.go, begun.position.stepId, begun.attempts[begun.position.attempt!]!.disposition, atText.attempt?.id], [true, 'commit', 'active', begun.position.attempt]);
  // Cut during the replayed MR preparation (the runner ended inside it): the next pickup goes on with it, twice if cut twice.
  const during = await triageWorld(roots);
  const { job: held } = await holdTriage(during);
  const duringStore = await checkpointStore(during.ports, held);
  const other = Object.keys((await duringStore.load())!.decision_requests!)[0]!;
  const ended = { ...triageContinuations([]), resumePrecommit: async () => Promise.reject(new Error('the runner ended')) };
  await assert.rejects(asRunner(during.dir, () => resolveDecision(during.ports, ended, held, triageAnswer(other, 'dismiss_comments', null))), /the runner ended/);
  const duringCalls: string[] = [];
  await pickup(during, duringCalls);
  await pickup(during, duringCalls);
  const kept = (await duringStore.load())!;
  assert.deepEqual([duringCalls, kept.position.stepId, kept.position.attempt, kept.superseded, (await during.core.jobs.read('app', 'T-1'))!.state], [['preparation preparing_mr', 'preparation preparing_mr'], 'commit', null, undefined, 'preparing_mr']);
});

test('budget fuse: an MR text rewrite is admitted with the attempt\'s earlier drafts counted: a first draft reaching the cap refuses the rewrite, charged once; MR text readings skip older and malformed records, and an applicable one that does not read leaves the cost unknown', async () => {
  const current = await stockWorld('mr_text');
  await asRunner(current.dir, async () => {
    // Records of earlier attempts, one of them malformed: never read.
    await sessionRecord(current, 'mr_text', '2026-12-12T09:00:00.000Z', 0.4);
    await writeFile(join(current.dir, `implementer.result-${attemptId('2026-12-12T09:30:00.000Z')}.json`), '{ not json');
    const { store, attempt } = await begunAt(current, 0.95);
    await admitStockLaunch(current.ports, current.job, 'mr_text');
    await sessionRecord(current, 'implement', later(500), 0.5); // another kind's turn: not this step's
    await sessionRecord(current, 'mr_text', later(1000), 0.06);
    // A rewrite past the cap: refused, the draft's 0.06 charged once in the same change.
    const refused = await admitStockLaunch(current.ports, current.job, 'mr_text').then(() => undefined, (error: unknown) => error);
    assert.ok(refused instanceof BudgetRefusal);
    const after = (await store.load())!;
    assert.deepEqual([after.attempts[attempt]!.disposition, Math.round(after.usage.claude_usd.total * 100) / 100, after.usage.claude_usd.complete], ['interrupted', 1.01, true]);
  });
  // An applicable record of the attempt that does not read: the attempt's MR text cost is unknown.
  const partial = await stockWorld('mr_text');
  await asRunner(partial.dir, async () => {
    const { store, attempt } = await begunAt(partial, 0);
    await sessionRecord(partial, 'mr_text', '2026-12-12T10:01:00.000Z', 0.06);
    await writeFile(join(partial.dir, `implementer.result-${attemptId('2026-12-12T10:02:00.000Z')}.json`), '{ not json');
    const workflow = (await store.snapshot())!.payload.workflow;
    assert.deepEqual(await stepUsage(partial.core.jobs, partial.job, store, workflow, attempt, 'result'), { claude: 0 });
    const usage = (await store.load())!.usage.claude_usd;
    assert.deepEqual([usd(usage.total), usage.complete], [0.06, false], 'what was measured kept beside the unknown one');
  });
  // No session at all: unknown.
  const none = await stockWorld('mr_text');
  await asRunner(none.dir, async () => {
    const { store, attempt } = await begunAt(none, 0);
    assert.deepEqual(await stepUsage(none.core.jobs, none.job, store, (await store.snapshot())!.payload.workflow, attempt, 'result'), {});
  });
});

test('budget fuse: a turn parked on a usage limit before its settlement counts at the wake: Resume and the automatic reset are denied when its measured cost takes the total to the cap', async () => {
  for (const wake of ['resume', 'reset'] as const) {
    const current = await stockWorld('implement');
    await asRunner(current.dir, async () => {
      await begunAt(current, 0.8);
      await admitStockLaunch(current.ports, current.job, 'implement');
    });
    const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
    const parkedAt = '2026-12-12T10:10:00.000Z';
    const parked = { ...current.job, state: 'waiting_limit' as const, paused: { from: 'working' as const, step: 'turn' as const, at: parkedAt }, limit: { provider: 'claude' as const, resets_at: '2026-12-12T10:20:00.000Z' } };
    await current.core.jobs.write(parked);
    // Its attempt still active and no record yet: no unknown session (a running launch changes no check); under the cap the wake would go on.
    if (wake === 'resume') {
      await asRunner(current.dir, () => side.checkResume(parked));
    }
    await sessionRecord(current, 'implement', later(1000), 0.3);
    if (wake === 'resume') {
      await assert.rejects(asRunner(current.dir, () => side.checkResume(parked)), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && /cost limit/.test(error.message));
      continue;
    }
    assert.equal(await asRunner(current.dir, () => side.limitReset(parked, { kind: 'limit_reset', parkedAt, resume: true })), 'failed');
    const job = (await current.core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([job.state, job.error?.code], ['needs_human', DECISION_REQUESTED]);
    assert.deepEqual((await listDecisions(current.ports, job)).map((item) => item.category), ['cap_reached']);
  }
});

test('budget fuse: a parked job\'s automatic wake past the cap (limitReset) publishes the durable budget stop: the Stop-only cap_reached request, from waiting_limit', async () => {
  const { current, side } = await overCap();
  const parkedAt = '2026-12-12T10:10:00.000Z';
  const parked = { ...current.job, state: 'waiting_limit' as const, paused: { from: 'awaiting_review' as const, step: 'review' as const, at: parkedAt }, limit: { provider: 'claude' as const, resets_at: '2026-12-12T10:20:00.000Z' } };
  await current.core.jobs.write(parked);
  assert.equal(await asRunner(current.dir, () => side.limitReset(parked, { kind: 'limit_reset', parkedAt, resume: true })), 'failed');
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.state, job.error?.code], ['needs_human', DECISION_REQUESTED]);
  const checkpoint = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, job)).load()))!;
  assert.deepEqual([checkpoint.decisions.last!.id, (checkpoint.decisions.last!.decision as { reason: { code: string; effective_cap: number; measured_total: number } }).reason],
    ['budget:after:start', { code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: 1.25, effective_cap: 1, source: 'absolute' }]);
  assert.deepEqual((await listDecisions(current.ports, job)).map((item) => [item.category, item.offers.map((offer) => offer.action)]), [['cap_reached', ['stop']]]);
});

test('budget fuse: a warning a held job committed (an arbiter settlement at its decision stop) whose event the runner did not append is replayed once at the pickup, whatever the pickups', async () => {
  const current = await world(BINDINGS);
  const held = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  const warning = { event_id: budgetEventId('app', 'T-1', STARTED, 'budget_warning'), ts: STARTED, iteration: 1, provider: 'claude' as const, amount: 1.25, unit: 'usd' as const, warning: 1 };
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, held)).amend((next) => ((next.budget_warning = warning), true)));
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
  await asRunner(current.dir, () => side.recover());
  await asRunner(current.dir, () => side.recover());
  const events = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"type":"budget_warning"'));
  assert.equal(events.length, 1);
  assert.equal((JSON.parse(events[0]!) as { event_id: string }).event_id, warning.event_id);
});

test('budget fuse: each command launch of MR preparation passes the final admission: usage reaching the cap between the test run and the e2e run refuses the e2e launch and publishes the budget stop', async () => {
  const current = await world(BINDINGS, { limits: { iterations: null, cost_usd: 1, codex_tokens: null } });
  const launched: string[] = [];
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const tests = {
      settled: async () => false,
      start: (job: Job, at: Workspace, _command: string, context: { passed: (job: Job, at: Workspace) => Promise<void> }) => {
        launched.push('tests');
        // Another settlement takes Claude past the cap while the tests run.
        void store.amend((next) => ((next.usage.claude_usd.total = 1.5), true)).then(() => context.passed(job, at));
      },
    };
    const e2e = { settled: async () => false, start: async () => void launched.push('e2e') };
    const passed = async (): Promise<void> => void launched.push('mr_text');
    await continueCommandChecks(tests as never, e2e as never, current.job, {} as Workspace, { testCommand: 'npm test', e2eCommand: 'npm run e2e', e2ePorts: [] }, {
      attempts: 0, passed, admit: (job: Job, handler: 'tests' | 'e2e') => admittedLaunch(current.ports, job, handler),
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  assert.deepEqual(launched, ['tests']);
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.state, job.error?.code], ['needs_human', DECISION_REQUESTED]);
});

test('budget fuse: a review round parked on the gate\'s usage limit settles its reviewers first: the Claude review that finished completed with its cost, the limited gate replaced after its 500 tokens are charged; past the cap the replacement is refused and Resume is refused', async () => {
  for (const past of [false, true]) {
    const bindings = {
      executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } },
      actions: { claude_review: { executor: 'claude', handler: 'claude_review' }, codex_gate: { executor: 'codex', handler: 'codex_gate' } }, decisions: BINDINGS,
    };
    const children = [{ id: 'claude_review', executor: 'claude', action: 'claude_review' }, { id: 'codex_gate', executor: 'codex', action: 'codex_gate' }];
    const current = await world(BINDINGS, { limits: { iterations: null, cost_usd: 1, codex_tokens: null }, bindings, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', kind: 'parallel', join: 'all_pass', children }] } });
    const ranAt = '2026-12-12T10:05:00.000Z';
    const tokens = { input: 300, cached_input: 0, output: 200 };
    const after = await asRunner(current.dir, async () => {
      const store = await checkpointStore(current.ports, current.job);
      const group = (await store.beginAttempt(positionOf((await store.load())!), STARTED, [])).position.attempt!;
      const begun = await store.beginJoin({ groupId: 'a', groupAttempt: group, childIds: ['claude_review', 'codex_gate'] }, STARTED, (id) => (id === 'codex_gate' ? ['codex'] : ['claude']));
      await store.amend((next) => ((next.usage.claude_usd.total = past ? 0.75 : 0), true));
      await mkdir(current.core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
      const publish = (step: 'claude_review' | 'codex_gate', clean: boolean) => recordPublishedResult(current.core.jobs, current.job, step, 1, ranAt, (scrub, attempt) => verdictResult(step, 1, clean ? { items: [] } : undefined,
        step === 'codex_gate' ? 'codex' : 'claude', metricsOf({ startedAt: ranAt, endedAt: ranAt, ...(step === 'codex_gate' ? { tokens } : { costUsd: 0.5 }), role: 'joint' }, scrub), scrub, attempt), () => undefined);
      const review = (await publish('claude_review', true))!;
      await current.core.jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [], cost_usd: 0.5, started_at: ranAt, ended_at: ranAt, result_attempt: review });
      const gate = (await publish('codex_gate', false))!; // usage-limited: no gate.json, its published result alone
      await settleParkedRound(current.ports, current.job, { claude: { result_attempt: review }, gate: { result_attempt: gate } });
      const childAttempts = begun.joins![group]!.childAttempts as { claude_review: string; codex_gate: string };
      return { checkpoint: (await store.load())!, childAttempts, group };
    });
    const { checkpoint, childAttempts, group } = after;
    assert.equal(checkpoint.attempts[childAttempts.claude_review]!.disposition, 'completed', String(past));
    assert.equal(checkpoint.attempts[childAttempts.codex_gate]!.disposition, 'interrupted', String(past));
    assert.deepEqual(checkpoint.usage, { claude_usd: { total: past ? 1.25 : 0.5, complete: true }, codex_tokens: { total: 500, complete: true } }, String(past));
    const replaced = checkpoint.joins![group]!.childAttempts.codex_gate!;
    if (!past) {
      assert.notEqual(replaced, childAttempts.codex_gate);
      assert.equal(checkpoint.attempts[replaced]!.disposition, 'active');
    } else {
      assert.equal(replaced, childAttempts.codex_gate, 'refused past the cap: no new attempt');
      const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
      await assert.rejects(asRunner(current.dir, () => side.checkResume(current.job)), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && /cost limit/.test(error.message));
    }
  }
});

test('budget fuse: an ordinary round settles a gate its level skipped as a proven zero and a failed gate with its measured tokens', async () => {
  const current = await world(BINDINGS);
  await mkdir(current.core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  const checkpoint = { attempts: { g: { disposition: 'active' } }, joins: {} } as unknown as WorkflowCheckpointV1;
  const join = { plan: { groupId: 'a', groupAttempt: 'x', childIds: ['codex_gate'] }, childAttempts: { codex_gate: 'g' }, completions: [] } as never;
  await current.core.jobs.writeGateLevel('app', 'T-1', 1, { level: 'none', reasons: ['docs only'], ran: false, files: 1, lines: 10, at: STARTED });
  const skipped = await roundReviewers(current.core.jobs, current.job, checkpoint, join, { status: 'pass' });
  assert.deepEqual(skipped.get('codex_gate')!.usage, { codex: 0 });
  const at = '2026-12-12T10:05:00.000Z';
  await current.core.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', error: 'The gate failed.', tokens: { input: 300, cached_input: 0, output: 200 }, started_at: at, ended_at: at });
  const failed = await roundReviewers(current.core.jobs, current.job, checkpoint, join, { status: 'needs_human' });
  assert.deepEqual([failed.get('codex_gate')!.outcome.status, failed.get('codex_gate')!.usage], ['needs_human', { codex: 500 }]);
  // A gate that launched and failed before it reported usage (gate.ts's all-zero tokens): no measurement,
  // so Codex is left unknown and its total incomplete under an enabled cap, never a proven zero.
  await current.core.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', error: 'The gate failed.', tokens: { input: 0, cached_input: 0, output: 0 }, started_at: at, ended_at: at });
  const unmeasured = await roundReviewers(current.core.jobs, current.job, checkpoint, join, { status: 'needs_human' });
  assert.deepEqual(unmeasured.get('codex_gate')!.usage, {});
  const settled = { usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } } } as WorkflowCheckpointV1;
  settleUsage(settled, { usageKeys: ['codex'] } as never, unmeasured.get('codex_gate')!.usage);
  assert.deepEqual(settled.usage.codex_tokens, { total: 0, complete: false });
  // The incomplete total stops nothing below the cap; at it, what was measured does.
  const capped = { limits: { iterations: null, cost_usd: null, codex_tokens: 1000, calibrated_budget: false } } as never;
  assert.equal(dispatchBudgetStop(capped, settled.usage), undefined);
  settled.usage.codex_tokens.total = 1000;
  assert.equal(dispatchBudgetStop(capped, settled.usage)?.code, 'cost_cap');
});

// ---------- Decision batches (src/execution/workflow-confirmation.ts) ----------

const ARBITRATION = (actions: string[]) => ({ actions, disputed_vendors: { claude: 'codex_arbiter', codex: 'claude_arbiter' } });
// Every category in propose mode; the dispute's rerun under an alias (rerun), its allowlist checked by handler.
const PROPOSE = {
  caps: { category_handler: 'cap_reached', mode: 'propose', rule_version: 'v1', actions: { stop: 'stop', accept: 'accept' }, arbitration: ARBITRATION(['stop', 'accept']) },
  disputes: { category_handler: 'reviewer_dispute', mode: 'propose', rule_version: 'v1', actions: { settle_findings: 'settle_findings', rerun: 'rerun_review' }, arbitration: ARBITRATION(['settle_findings', 'rerun']) },
  infra: { category_handler: 'infrastructure_error', mode: 'propose', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' }, arbitration: ARBITRATION(['retry', 'stop']) },
};
// The arbiter's seat proved: implement and fix on Claude, the Codex arbiter the other vendor.
const PROPOSING = {
  schema_version: 1, id: 'arb', limits: { iterations: null, cost_usd: null, codex_tokens: null },
  bindings: {
    executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } },
    actions: { implement: { executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, claude_arbiter: { executor: 'claude', handler: 'arbiter' }, codex_arbiter: { executor: 'codex', handler: 'arbiter' } },
    decisions: PROPOSE,
  },
  flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', executor: 'claude', action: 'implement' }, { id: 'fix', executor: 'claude', action: 'fix' }] },
};
// The stock template as the factory freezes it, with propose-mode disputes whose arbiter is its own gate.
const CLASSIC = buildWorkflow('classic', readFileSync(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8')).workflow;
const STOCK_DISPUTES = { ...PROPOSE.disputes, arbitration: { ...PROPOSE.disputes.arbitration, disputed_vendors: { claude: 'codex_gate', codex: 'claude_review' } } };
const RERUN = { action: 'rerun', payload: null };
// A Retry command edge at the implement step's stop: the arbiter's Retry is routed (checkCandidate's unrouted), so its proposal stands.
const RETRY_ROUTED = { facts: ['command_retry'], transitions: [{ id: 'retried', from: { node: 'implement', status: 'needs_human' }, to: 'fix', when: { fact: 'command_retry', equals: true }, cap: 2 }] };
// stop: the request's saved stop (default: an infrastructure cause's code, else escalated).
type Made = { category: WorkflowDecisionRequestV1['category']; binding: keyof typeof PROPOSE; cause: DecisionCause; allowed: string[]; required?: string[]; proposal?: { action: string; payload: unknown }; stop?: string };
// A contest a fresh review can resolve (review_disputed: the arbiter's rules take its rerun).
const dispute = (proposal?: Made['proposal']): Made => ({ category: 'reviewer_dispute', binding: 'disputes', cause: { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1', 'R2'] }, allowed: ['settle_findings', 'rerun_review'], required: ['R1', 'R2'], ...(proposal === undefined ? {} : { proposal }) });
const unavailable = (proposal?: Made['proposal']): Made => ({ category: 'infrastructure_error', binding: 'infra', cause: { kind: 'infrastructure', code: 'tests_unavailable' }, allowed: ['retry', 'stop'], ...(proposal === undefined ? {} : { proposal }) });
type Proposing = World & { requests: WorkflowDecisionRequestV1[]; digest: string };

// The arbiter's proposal for a request's head, as its attempt records it (the Codex seat).
function proposed(next: WorkflowCheckpointV1, request: WorkflowDecisionRequestV1, proposal: { action: string; payload: unknown }): boolean {
  const candidate = { decision: 'resolve' as const, action: proposal.action, payload: proposal.payload as never, reason: `Proposed: ${proposal.action}.`, assessments: [] };
  next.arbitrations = {
    ...next.arbitrations, [request.id]: {
      schema_version: 1, request_id: request.id, attempts: [{
        n: 1, version: ARBITER_RULES_VERSION, receipt: { created_at: STARTED, request_id: request.id, snapshot_digest: next.snapshot_digest, head: next.decision_requests![request.id]!.head, vendor: 'codex' }, model: null, effort: null,
        started_at: STARTED, ended_at: STARTED, outcome: 'proposed', candidate, reason: candidate.reason, usage: { codex_tokens: 10 }, resolution: null,
      }],
    },
  };
  return true;
}

// A job of the propose-mode workflow at decision_requested: the Implementer's verified result bound to
// the implement attempt, the ledger's R1 and R2 contested, each request made (its origin's iterations
// apart) staged with the Implementer's evidence and, when it has one, the arbiter's proposal.
// decisions: the workflow's decision bindings;
// extra: the workflow's other fields (its facts and transitions); gates: a job of the stock template instead,
// with the facts its gates recorded. The job's worktree is a folder on disk.
async function proposing(made: Made[], decisions: Partial<typeof PROPOSE> = PROPOSE, extra: Record<string, unknown> = {}, gates?: Record<string, boolean>): Promise<Proposing> {
  const root = await mkdtemp(join(tmpdir(), 'sf-decision-batch-'));
  roots.push(root);
  const config = { stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const core = new Core(config, async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  }, () => undefined, '', {});
  const worktree = join(root, 'worktrees', 'T-1');
  await mkdir(worktree, { recursive: true });
  const created = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'awaiting_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(created);
  const dir = core.jobs.dir('app', 'T-1');
  const workflow = gates === undefined ? buildWorkflow('arb', JSON.stringify({ ...PROPOSING, bindings: { ...PROPOSING.bindings, decisions }, ...extra })).workflow
    : { ...CLASSIC, bindings: { ...CLASSIC.bindings, decisions: decisions as Record<string, DecisionBinding> } };
  const checks: Pick<WorkflowSnapshotV1, 'required_check_ids' | 'command_fingerprints'> = gates === undefined ? { required_check_ids: [], command_fingerprints: {} } : { required_check_ids: ['tests'], command_fingerprints: { tests: null, e2e: null } };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: gates === undefined ? 'arb' : 'classic', workflow, floor_gaps: [], ...checks };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest, payload }, null, 2)}\n`));
  await core.jobs.writeLedger('app', 'T-1', [entry('R1', 'contested'), entry('R2', 'contested')]);
  const ports = { store: core, locks: core, settings: core };
  const requests = await asRunner(dir, async () => {
    const store = await checkpointStore(ports, created);
    await store.initialize({ stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} }, { facts: gates ?? {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    const begun = (await store.beginAttempt({ stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} }, STARTED, ['claude'])).position.attempt!;
    const id = attemptId(STARTED);
    const written = await recordImplementerResult(dir, questionResult(id, 1, STARTED, null));
    await store.bindResult(begun, { adapterAttempt: id, resultRef: { attempt: id, path: written.path, step: 'implementer', iteration: 1, sha256: written.sha256 } });
    const staged: WorkflowDecisionRequestV1[] = [];
    for (const [index, each] of made.entries()) {
      const fields = { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: digest, origin: { step_id: 'implement', attempt: begun, iterations: index }, cause: each.cause };
      const request: WorkflowDecisionRequestV1 = {
        schema_version: 1, id: requestId(fields), ...fields, category: each.category, binding: each.binding, mode: 'propose', offers: offersFor(decisions[each.binding] as DecisionBinding, each.allowed, each.required ?? []),
        evidence: [{ path: written.path, sha256: written.sha256 }], requested_at: STARTED, stop_code: each.stop ?? (each.cause.kind === 'infrastructure' ? each.cause.code : 'escalated'),
      };
      await store.stageDecisionRequest(request);
      if (each.proposal !== undefined) {
        await store.amend((next) => proposed(next, request, each.proposal!));
      }
      staged.push(request);
    }
    return staged;
  });
  const job = await core.transition(created, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  return { core, job, dir, root, config, ports, requests, digest };
}

// The native command's state checks as the runner gives them to preflight: here, every command admitted.
const admitAll: Admit = () => undefined;
// The requests made on a workflow with command edges (extra: its facts and transitions; the Retry's by
// default), the Implementer's attempt completed at its stop (an edge routes from its result).
const routed = async (made: Made[], extra: Record<string, unknown> = RETRY_ROUTED): Promise<Proposing> => stopped(await proposing(made, PROPOSE, extra));
// The same on the stock template, which has no such edges: a rerun is the iteration's review round again.
const stock = async (made: Made[]): Promise<Proposing> =>
  stopped(await proposing(made, { disputes: STOCK_DISPUTES }, {}, { tests_configured: false, e2e_configured: false, review_enabled: true, claude_review_eligible: true, gate_eligible: false, simplify_due: false }));
async function stopped(current: Proposing): Promise<Proposing> {
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    await store.completeAttempt({ stepId: 'implement', attempt: (await store.load())!.position.attempt!, status: 'needs_human', findings: [] }, {});
  });
  return current;
}
// admit null: none given (an admission off the workflow unproved).
const freeze = (current: Proposing, admit: Admit | null = admitAll): Promise<void> => asRunner(current.dir, async () => freezeDecisionBatches(current.ports, (await current.core.jobs.read('app', 'T-1'))!, admit ?? undefined));
const batchesOf = async (current: Proposing) => Object.values((await (await checkpointStore(current.ports, current.job)).load())!.decision_batches ?? {});
// What an answer's going on was asked: its publication and, at a pickup (adapters), the runner's own Retry.
const counted = () => {
  const calls: string[] = [];
  return { calls, publish: async (job: Job) => (calls.push('publish'), job), retry: async () => void calls.push('retry') };
};
const confirm = (current: Proposing, batch: string, answer: 'yes' | 'no', going = counted(), actor: 'user' = 'user', admit: Admit = admitAll) =>
  asRunner(current.dir, async () => confirmBatch(current.ports, going, (await current.core.jobs.read('app', 'T-1'))!, { kind: 'confirm_decision_batch', batch, answer, actor }, admit));
const byRequestId = (requests: WorkflowDecisionRequestV1[]): string[] => requests.map((request) => request.id).sort();
// An answer went on by the workflow's edge: the cursor at the Fix that edge leads to, the run not pinned to classic.
async function tookEdge(current: Proposing, label?: string): Promise<void> {
  const { position, superseded } = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([position.stepId, superseded, (await jobNow(current)).workflow_superseded], ['fix', undefined, undefined], label);
}
// An answer brought the stock template's review round again: the round's attempt begun, the job awaiting its reviews, not pinned.
async function roundEntered(current: Proposing, label?: string): Promise<void> {
  const { position, superseded } = (await (await checkpointStore(current.ports, current.job)).load())!;
  const job = await jobNow(current);
  assert.deepEqual([position.stepId, typeof position.attempt, job.state, superseded, job.workflow_superseded], ['review_round', 'string', 'awaiting_review', undefined, undefined], label);
}

// The run's ordinary batch of two or more as an earlier version froze it, open to a Yes or a No: now it is frozen
// manual, since after the edge the first one takes the workflow has no route for the next one's answer.
async function frozenEarlier(current: Proposing): Promise<WorkflowDecisionBatchV1> {
  await freeze(current);
  const [now] = await batchesOf(current);
  assert.equal(now!.manual, true, 'frozen manual now');
  const batch = { ...now!, manual: false, id: batchId({ ...now!, manual: false }) };
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => ((next.decision_batches = { [batch.id]: batch }), true)));
  return batch;
}

test('freezing: the run\'s one ordinary batch of the eligible proposals (an alias by its handler), frozen before display; no proposal, an accept_risk payload, a separate decision or a held request stay single; a late proposal stays a manual request', async () => {
  const settleRisk = { action: 'settle_findings', payload: [{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'must_fix' }] };
  const current = await proposing([dispute(RERUN), dispute(settleRisk), dispute()]);
  const [rerun, risky, none] = current.requests;
  assert.deepEqual(await (await import('../src/workflow-confirmation.js')).readWorkflowConfirmation(current.core.jobs, current.job), { batches: [], manual_follow_up: [] });
  await freeze(current);
  const [batch, ...others] = await batchesOf(current);
  assert.deepEqual(others, []);
  // Manual: the rerun's classic going on (no declared edge) would be refused while the two others are pending.
  assert.deepEqual([batch!.kind, batch!.manual, batch!.members.map((member) => [member.request_id, member.action, member.payload, member.vendor, member.attempt])], ['ordinary', true, [[rerun!.id, 'rerun', null, 'codex', 1]]]);
  // A late proposal (the request without one gets it now) stays a manual request: no second ordinary batch.
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => proposed(next, none!, RERUN)));
  await freeze(current);
  assert.deepEqual((await batchesOf(current)).map((each) => each.id), [batch!.id]);
  const listed = (await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!)).map((each) => each.id).sort();
  assert.deepEqual(listed, byRequestId([rerun!, risky!, none!]));
  // The separate decisions by their resolved handler and exact payload.
  assert.equal(separateDecision(risky!, 'settle_findings', settleRisk.payload), true);
  assert.equal(separateDecision(rerun!, 'rerun_review', null), false);
  assert.equal(separateDecision({ ...rerun!, stop_code: 'tests_failed' }, 'accept', null), true, 'a quality-floor Accept, whatever its action ID');
  assert.equal(separateDecision({ ...rerun!, cause: { kind: 'cap', code: 'iteration_cap', limit: 2, used: 2, waived_ids: [] } }, 'accept', null), true, 'a hard cap\'s increase');
  for (const handler of ['push', 'approve', 'merge', 'raise_cap']) {
    assert.equal(separateDecision(rerun!, handler, null), true, handler);
  }
});

test('an incompatible set (two reruns that no declared edge routes: both need the stop\'s continuation slot) is frozen manual, spends the run\'s ordinary opportunity, takes no answer and shows Manual resolution', async () => {
  const current = await proposing([dispute(RERUN), dispute(RERUN)]);
  await freeze(current);
  const [batch] = await batchesOf(current);
  assert.deepEqual([batch!.manual, batch!.members.map((member) => member.request_id)], [true, byRequestId(current.requests)]);
  const bytes = await checkpointBytes(current);
  await assert.rejects(confirm(current, batch!.id, 'yes'), refusedWith('decision_batch_stale'));
  assert.deepEqual(await checkpointBytes(current), bytes);
  await freeze(current);
  assert.equal((await batchesOf(current)).length, 1);
  const view = await (await import('../src/workflow-confirmation.js')).readWorkflowConfirmation(current.core.jobs, current.job);
  assert.equal(view?.batches[0]?.disposition, 'manual');
});

test('urgent first: the lowest unresolved urgent request\'s proposal is offered alone; while an urgent request is unresolved (declined included) no ordinary batch freezes or shows; once resolved the ordinary batch freezes', async () => {
  const current = await routed([unavailable({ action: 'retry', payload: null }), unavailable({ action: 'retry', payload: null }), dispute(RERUN)]);
  const [infraA, infraB, rerun] = current.requests;
  const lowest = byRequestId([infraA!, infraB!])[0]!;
  await freeze(current);
  const [urgent, ...rest] = await batchesOf(current);
  // Manual: its Retry's native command is refused while the other requests are pending; it takes no answer, the request stays the user's.
  assert.deepEqual([rest.length, urgent!.kind, urgent!.manual, urgent!.members.map((member) => member.request_id)], [0, 'urgent', true, [lowest]]);
  const bytes = await checkpointBytes(current);
  await assert.rejects(confirm(current, urgent!.id, 'no'), refusedWith('decision_batch_stale'));
  assert.deepEqual(await checkpointBytes(current), bytes);
  // Nothing else is offered meanwhile.
  await freeze(current);
  assert.equal((await batchesOf(current)).length, 1);
  // Both urgent requests resolved by hand: the ordinary batch freezes.
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    for (const request of [infraA!, infraB!]) {
      const { resolution } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action: 'stop', payload: null, actor: 'user', at: STARTED, reason: 'r' });
      await store.consumeDecisionResolution(request.id, resolution.id);
      await store.markDecisionContinued(request.id);
    }
  });
  await freeze(current);
  const ordinary = (await batchesOf(current)).find((each) => each.kind === 'ordinary');
  assert.deepEqual(ordinary?.members.map((member) => member.request_id), [rerun!.id]);
});

test('urgent order: a batch frozen for a higher urgent request while a lower one is unresolved is neither shown nor answered (stale, no byte changed); an ordinary batch of any disposition waits out the urgent hold', async () => {
  const retry = { action: 'retry', payload: null };
  const current = await routed([unavailable(retry), unavailable(retry), dispute(RERUN)]);
  const [low, high] =byRequestId(current.requests.slice(0, 2)).map((id) => current.requests.find((request) => request.id === id)!);
  const rerun = current.requests[2]!;
  const memberOf = (request: WorkflowDecisionRequestV1, proposal: { action: string; payload: null }): DecisionBatchMember =>
    ({ request_id: request.id, head: null, ...proposal, reason: `Proposed: ${proposal.action}.`, evidence: request.evidence.map((item) => ({ ...item })), attempt: 1, vendor: 'codex' });
  const frozen = (kind: 'urgent' | 'ordinary', members: DecisionBatchMember[]): WorkflowDecisionBatchV1 => {
    const fields = { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: current.digest, kind, manual: false, members };
    return { schema_version: 1, id: batchId(fields), ...fields, frozen_at: STARTED, receipt: null };
  };
  // Left by earlier freezes: the higher urgent request's batch, and the ordinary one answered No.
  const early = frozen('urgent', [memberOf(high!, retry)]);
  const ordinary = frozen('ordinary', [memberOf(rerun, RERUN)]);
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    await store.stageDecisionBatch(early);
    await store.stageDecisionBatch(ordinary);
    await store.answerDecisionBatch(ordinary.id, 'no', STARTED);
  });
  const resolveByHand = (request: WorkflowDecisionRequestV1, action = 'stop') => asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const { resolution } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action, payload: null, actor: 'user', at: STARTED, reason: 'r' });
    await store.consumeDecisionResolution(request.id, resolution.id);
    await store.markDecisionContinued(request.id);
  });
  // The dispute answered by hand (its batch answered No stays one of any disposition): only the urgent requests are left.
  await resolveByHand(rerun, 'rerun');
  const shown = async () => (await readWorkflowConfirmation(current.core.jobs, (await current.core.jobs.read('app', 'T-1'))!))!.batches.map((batch) => [batch.selector, batch.disposition]);
  assert.deepEqual(await shown(), []);
  const bytes = await checkpointBytes(current);
  await assert.rejects(confirm(current, early.id, 'yes'), refusedWith('decision_batch_stale'));
  assert.deepEqual(await checkpointBytes(current), bytes);
  // The lowest one's batch freezes and is the only one shown: manual, its Retry refused while the higher one is pending.
  await freeze(current);
  const lowest = (await batchesOf(current)).find((batch) => batch.members[0]!.request_id === low!.id)!;
  assert.deepEqual(await shown(), [[`app/T-1@${lowest.id}`, 'manual']]);
  await assert.rejects(confirm(current, lowest.id, 'no'), refusedWith('decision_batch_stale'));
  // The lower one resolved by hand: the higher one's turn, now alone, so answered; both resolved: the ordinary batch shows again.
  await resolveByHand(low!);
  assert.deepEqual(await shown(), [[`app/T-1@${early.id}`, 'pending'], [`app/T-1@${lowest.id}`, 'manual']]);
  assert.equal((await confirm(current, early.id, 'no')).receipt.answer, 'no', 'answered once it is the lowest');
  await resolveByHand(high!);
  const sorted = (rows: string[][]) => [...rows].sort((a, b) => a[0]!.localeCompare(b[0]!));
  assert.deepEqual(sorted(await shown()), sorted([[`app/T-1@${early.id}`, 'no'], [`app/T-1@${ordinary.id}`, 'no'], [`app/T-1@${lowest.id}`, 'manual']]));
});

test('Yes: every member\'s user resolution and the receipt in one write before consumption, then carried out once; the exact repeat is its receipt (single consumption); another answer, a forged actor or a changed member is stale with no byte changed', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  await freeze(current);
  const [batch] = await batchesOf(current);
  await assert.rejects(confirm(current, batch!.id, 'yes', counted(), 'robot' as 'user'), refusedWith('decision_authority_required'));
  const going = counted();
  const yes = await confirm(current, batch!.id, 'yes', going);
  assert.deepEqual([yes.receipt.batch_id, yes.receipt.answer, typeof yes.receipt.answered_at, yes.carried?.requestId], [batch!.id, 'yes', 'string', current.requests[0]!.id]);
  const entryOf = async () => (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![current.requests[0]!.id]!;
  const consumed = await entryOf();
  assert.deepEqual([consumed.resolutions.length, consumed.resolutions[0]!.actor, consumed.consumed, consumed.continued, going.calls], [1, 'user', consumed.resolutions[0]!.id, true, ['publish']]);
  await tookEdge(current);
  const again = await confirm(current, batch!.id, 'yes', going);
  assert.deepEqual([again.receipt, again.carried, going.calls, (await entryOf()).resolutions.length], [yes.receipt, undefined, ['publish'], 1]);
  const bytes = await checkpointBytes(current);
  await assert.rejects(confirm(current, batch!.id, 'no'), refusedWith('decision_batch_stale'));
  assert.deepEqual(await checkpointBytes(current), bytes);
  // A member answered by hand before the Yes: the batch no longer stands.
  const other = await routed([dispute(RERUN)], ROUTED);
  await freeze(other);
  const [frozen] = await batchesOf(other);
  await asRunner(other.dir, async () => (await checkpointStore(other.ports, other.job)).resolveDecisionRequest({ requestId: other.requests[0]!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Mine.' }));
  const before = await checkpointBytes(other);
  await assert.rejects(confirm(other, frozen!.id, 'yes'), refusedWith('decision_batch_stale'));
  assert.deepEqual(await checkpointBytes(other), before);
});

test('the authority: sf decide and the dashboard\'s batch answer take the local CLI\'s or the dashboard\'s batch authority; none, a forged one, or the dashboard\'s for an individual resolution is decision_authority_required before anything is read', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  await freeze(current);
  const [batch] = await batchesOf(current);
  const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
  for (const authority of [undefined, { kind: 'local_cli' as const }, { kind: 'dashboard_batch' as const }]) {
    await assert.rejects(execution.confirmDecisionBatch('app', 'T-1', batch!.id, 'yes', authority), refusedWith('decision_authority_required'));
    await assert.rejects(execution.confirmDecisionBatch('app', 'GONE-1', batch!.id, 'yes', authority), refusedWith('decision_authority_required'), 'before any read');
  }
  const answer = { request: current.requests[0]!.id, head: null, action: 'rerun', payload: null, reason: 'r' };
  await assert.rejects(execution.resolveDecision('app', 'T-1', answer, issueDecisionAuthority('dashboard_batch')), refusedWith('decision_authority_required'));
  // Answered in the runner, the exact repeat is read back as its receipt for either authority.
  const yes = await confirm(current, batch!.id, 'yes');
  for (const kind of ['local_cli', 'dashboard_batch'] as const) {
    assert.deepEqual(await execution.confirmDecisionBatch('app', 'T-1', batch!.id, 'yes', issueDecisionAuthority(kind)), yes.receipt, kind);
  }
});

test('takeover after the commit: a Yes recorded whose carry-out a cut left is replayed by the pickup before any hold (consumed in its journal) and carried out once; a second pickup and the repeat consume nothing more', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  await freeze(current);
  const [batch] = await batchesOf(current);
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).answerDecisionBatch(batch!.id, 'yes', STARTED));
  const id = current.requests[0]!.id;
  // The taken-over job (its worktree relocated, the same run) keeps the selector.
  const taken = { ...(await current.core.jobs.read('app', 'T-1'))!, worktree: join(current.root, 'relocated') };
  await current.core.jobs.write(taken);
  const load = async () => (await (await checkpointStore(current.ports, taken)).load())!;
  // The repeat of the Yes is its receipt while a member is left too: carrying it out is the pickup's.
  assert.deepEqual(await recordedReceipt(current.ports, taken, batch!.id, 'yes'), { batch_id: batch!.id, answer: 'yes', answered_at: STARTED });
  assert.equal((await load()).decision_requests![id]!.consumed, null, 'the receipt carries nothing out');
  // The runner's reconcile (before any request, at needs_human too): the member consumed in its journal, then carried out once.
  const going = counted();
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { retry: going.retry, admit: admitAll });
  await asRunner(current.dir, () => side.reconcile());
  const consumed = (await load()).decision_requests![id]!;
  const key = `decision:${consumed.consumed}`;
  const carried = async () => [(await load()).decisions.applied.filter((each) => each === key).length, (await jobNow(current)).workflow_decision, going.calls];
  assert.deepEqual([consumed.consumed !== null, consumed.continued, (await load()).continuations?.[key]?.intent !== undefined, await carried()], [true, true, true, [1, key, []]]);
  await tookEdge(current);
  assert.deepEqual(await recordedReceipt(current.ports, (await current.core.jobs.read('app', 'T-1'))!, batch!.id, 'yes'), { batch_id: batch!.id, answer: 'yes', answered_at: STARTED });
  await asRunner(current.dir, () => side.reconcile());
  await asRunner(current.dir, async () => resumeDecisions(current.ports, going, taken, await load()));
  assert.deepEqual(await carried(), [1, key, []]);
  assert.equal(await asRunner(current.dir, async () => replayConfirmed(current.ports, taken, await load())), false);
  const repeat = await confirm(current, batch!.id, 'yes', going);
  assert.deepEqual([repeat.receipt.answer, repeat.carried, await carried(), (await load()).decision_requests![id]!.resolutions.length], ['yes', undefined, [1, key, []], 1]);
});

test('sf serve\'s start finds the confirmation work a runner left (arbitrationOutstanding): the last proposal made before its freeze, and a Yes recorded before its member was carried out; frozen, carried out or answered No, none', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  const outstanding = async (world: Proposing) => arbitrationOutstanding(world.ports, (await world.core.jobs.read('app', 'T-1'))!);
  // Cut after the last proposal, before the freeze: every request proposed for, no batch.
  assert.deepEqual(await batchesOf(current), []);
  assert.equal(await outstanding(current), true);
  await freeze(current);
  const [batch] = await batchesOf(current);
  assert.equal(await outstanding(current), false);
  // Cut after the Yes's commit, before its member was carried out.
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).answerDecisionBatch(batch!.id, 'yes', STARTED));
  assert.equal(await outstanding(current), true);
  // The runner it gets: its pickup replays the Yes and carries it out once; nothing is left.
  const going = counted();
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { retry: going.retry, admit: admitAll });
  await asRunner(current.dir, () => side.reconcile());
  assert.deepEqual([going.calls, await outstanding(current)], [[], false]);
  await tookEdge(current);
  // A No leaves the members to the user: nothing for a runner.
  const declined = await routed([dispute(RERUN)], ROUTED);
  await freeze(declined);
  await confirm(declined, (await batchesOf(declined))[0]!.id, 'no');
  assert.equal(await outstanding(declined), false);
});

test('an sf serve that starts under an update (startRunners false) leaves a held job\'s confirmation work to the catch-up, which gives it a runner: the last proposal made before its freeze, a Yes recorded before its carry-out; frozen and unanswered, no runner', async () => {
  for (const cut of ['freeze', 'commit', 'none'] as const) {
    const current = await routed([dispute(RERUN)], ROUTED);
    if (cut !== 'freeze') {
      await freeze(current);
    }
    if (cut === 'commit') {
      await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).answerDecisionBatch((await batchesOf(current))[0]!.id, 'yes', STARTED));
    }
    const launched: string[] = [];
    const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {
      launch: (workspace, ticket) => (launched.push(`${workspace}/${ticket}`), spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })),
    });
    await execution.recover({ startRunners: false });
    assert.deepEqual(launched, [], `${cut}: gated`);
    await execution.ensureResumable();
    assert.deepEqual(launched, cut === 'none' ? [] : ['app/T-1'], `${cut}: the catch-up`);
  }
});

test('a proposal for an offered action outside the binding\'s arbitration.actions joins no batch and is due no freeze; a batch holding it is stale with no byte changed', async () => {
  const narrowed = { ...PROPOSE, disputes: { ...PROPOSE.disputes, arbitration: ARBITRATION(['settle_findings']) } };
  const current = await proposing([dispute(RERUN)], narrowed);
  const [request] = current.requests;
  await freeze(current);
  assert.deepEqual([await batchesOf(current), await arbitrationOutstanding(current.ports, current.job)], [[], false]);
  const members: DecisionBatchMember[] = [{ request_id: request!.id, head: null, ...RERUN, reason: 'Proposed: rerun.', evidence: request!.evidence.map((item) => ({ ...item })), attempt: 1, vendor: 'codex' }];
  const fields = { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: current.digest, kind: 'ordinary' as const, manual: false, members };
  const batch: WorkflowDecisionBatchV1 = { schema_version: 1, id: batchId(fields), ...fields, frozen_at: STARTED, receipt: null };
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).stageDecisionBatch(batch));
  const bytes = await checkpointBytes(current);
  await assert.rejects(confirm(current, batch.id, 'yes'), refusedWith('decision_batch_stale'));
  assert.deepEqual(await checkpointBytes(current), bytes);
});

test('a confirmed member\'s settlement cut after its ledger write, or between its events, records each missing settle event once on the replay; the ledger is written once', async () => {
  const items = [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }];
  const resolution = { id: 'e'.repeat(64), action: 'settle_findings', payload: items, actor: 'user', at: '2026-12-12T10:05:00.000Z', reason: 'r' } as unknown as WorkflowDecisionResolution;
  const settles = async (world: Proposing) => (await readFile(world.core.jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '')).split('\n').filter((line) => line.includes('"action":"settle"')).map((line) => JSON.parse(line).id as string).sort();
  // The ledger file's identity: each write replaces it (a new inode).
  const ledgerFile = async (world: Proposing) => (await stat(join(world.dir, 'ledger.json'))).ino;
  const cut = async (events: string[]) => {
    const world = await proposing([dispute()]);
    const written = settleItems(await world.core.jobs.readLedger('app', 'T-1'), items as SettleItem[], `Settled by workflow decision ${resolution.id}.`, resolution.at);
    assert.ok(typeof written !== 'string');
    await world.core.jobs.writeLedger('app', 'T-1', written.ledger);
    for (const id of events) {
      await recordSettle(world.core.jobs, 'app', 'T-1', 1, written.ledger, id);
    }
    return world;
  };
  for (const logged of [[], ['R1']]) {
    const world = await cut(logged);
    const before = await ledgerFile(world);
    await asRunner(world.dir, () => settleMember(world.ports, world.job, resolution));
    assert.deepEqual([await settles(world), await ledgerFile(world)], [['R1', 'R2'], before], `logged before: ${logged.join(',')}`);
    await asRunner(world.dir, () => settleMember(world.ports, world.job, resolution));
    assert.deepEqual([await settles(world), await ledgerFile(world)], [['R1', 'R2'], before], 'a second replay adds none');
  }
  // Uncut: the ledger and both events once.
  const fresh = await proposing([dispute()]);
  await asRunner(fresh.dir, () => settleMember(fresh.ports, fresh.job, resolution));
  assert.deepEqual([await settles(fresh), (await fresh.core.jobs.readLedger('app', 'T-1')).map((each) => [each.id, each.status, each.settled?.at])], [['R1', 'R2'], [['R1', 'user_fix', resolution.at], ['R2', 'user_fix', resolution.at]]]);
});

test('corrections: after an applied dispute, the user\'s correction is history and is offered a follow-up (mode human, its rerun alone, bound to the correction), listed with the command that answers it; a later correction makes that rerun stale and is offered its own, which the job goes on with', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  const [request] = current.requests;
  // The dispute applied: its rerun consumed and carried out.
  const applied = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
    await store.consumeDecisionResolution(request!.id, resolution.id);
    await store.markDecisionContinued(request!.id);
    return resolution;
  });
  const at = (await current.core.jobs.read('app', 'T-1'))!;
  const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }], reason: 'Both are real.', actor: 'user' };
  const corrected = await asRunner(current.dir, () => current.core.locked(() => resolveDecision(current.ports, counted(), at, settle)));
  const load = async () => (await (await checkpointStore(current.ports, current.job)).load())!;
  const entryNow = (await load()).decision_requests![request!.id]!;
  assert.deepEqual([entryNow.head, entryNow.consumed, entryNow.resolutions.length], [applied.id, applied.id, 2]);
  const followUp = Object.values((await load()).decision_requests!).find((each) => each.request.cause.kind === 'follow_up')!;
  assert.deepEqual([followUp.request.category, followUp.request.mode, followUp.request.offers.map((offer) => [offer.action, offer.handler]), followUp.request.cause],
    ['reviewer_dispute', 'human', [['rerun', 'rerun_review']], { kind: 'follow_up', correction: corrected.result.resolution_id, effect: `decision:${applied.id}`, inputs_sha256: canonicalSha256({ action: 'settle_findings', payload: settle.payload }) }]);
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.error?.code, DECISION_REQUESTED);
  const workspace = { name: 'app', workCheckout: current.root } as unknown as Workspace;
  const execution = new Execution(current.config, async () => workspace, () => undefined, '', {});
  const listed = await execution.listDecisions('app', 'T-1');
  assert.equal(listed.find((each) => each.id === followUp.request.id)?.rerun, `sf decision resolve app T-1 ${followUp.request.id} none rerun null <reason...>`);
  assert.deepEqual((await execution.decisionConfirmation('app', 'T-1'))?.manual_follow_up, []);
  // A second correction retires the first follow-up (its rerun refused before any write, no longer
  // unfinished) and is offered its own, at the stop the first one saved: the job can go on.
  const second = await asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, { ...settle, reason: 'Second thoughts.' })));
  const bytes = await checkpointBytes(current);
  const rerun = { request: followUp.request.id, head: null, action: 'rerun', payload: null, reason: 'Go.', actor: 'user' };
  await assert.rejects(asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, rerun))), refusedWith('invalid_state'));
  assert.deepEqual(await checkpointBytes(current), bytes);
  const successor = Object.values((await load()).decision_requests!).find((each) => each.request.cause.kind === 'follow_up' && each.request.cause.correction === second.result.resolution_id)!;
  assert.deepEqual([successor.request.stop_code, successor.request.offers.map((offer) => offer.handler)], [followUp.request.stop_code, ['rerun_review']]);
  assert.deepEqual((await execution.listDecisions('app', 'T-1')).map((each) => each.id), [successor.request.id]);
  assert.deepEqual((await execution.decisionConfirmation('app', 'T-1'))?.manual_follow_up, []);
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.error?.code, DECISION_REQUESTED);
  await asRunner(current.dir, async () => pickupSide(current, counted()).resolveDecision(await jobNow(current), { ...rerun, request: successor.request.id }));
  const answered = (await load()).decision_requests![successor.request.id]!;
  assert.deepEqual([answered.consumed !== null, answered.continued, (await jobNow(current)).workflow_decision], [true, true, `decision:${answered.consumed}`]);
  await tookEdge(current);
  assert.deepEqual(await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!), []);
});

test('Pickup finishes a follow-up after the runner dies restoring its stop: the follow-up\'s rerun (bound, at escalated, the review edge declared) cut right after its restore_stop write leaves the job at decision_follow_up with the saved native stop and its rerun pending; the pickup takes the review edge once, publishes under the continuation key and finalizes the journal and request once; a second pickup changes nothing', async () => {
  const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' }, ROUTED);
  const { current, store } = made;
  await made.answer();
  const [followUp] = await made.followUps();
  assert.ok(followUp !== undefined);
  assert.equal((await jobNow(current)).error?.code, DECISION_REQUESTED);
  killedAfter(current, { request: followUp.request.id, head: null, action: 'rerun', payload: null, reason: 'Go.', actor: 'user' }, 'write:needs_human');
  const cut = await jobNow(current);
  const before = (await store.load())!;
  const key = `decision:${before.decision_requests![followUp.request.id]!.consumed}`;
  assert.deepEqual([cut.state, cut.error?.code, cut.continuation_write], ['needs_human', 'decision_follow_up', { continuation: key, effect: 'job_write:restore_stop' }]);
  assert.deepEqual(before.continuations![key]!.original_stop, { code: 'escalated', message: 'The reviewers disagree.' });
  assert.deepEqual([before.decisions.pending?.id, before.decisions.applied.includes(key), before.continuations![key]!.continued_at, before.decision_requests![followUp.request.id]!.continued], [key, false, null, false]);
  // The pickup, twice, nothing answered again.
  const side = pickupSide(current, counted());
  await asRunner(current.dir, () => side.recover());
  const after = (await store.load())!;
  const record = after.continuations![key]!;
  // ROUTED's review edge taken once: its decision applied under the key, once, the cursor at the Fix.
  assert.deepEqual([after.position.stepId, after.decisions.last?.id, (after.decisions.last?.decision as { rule?: unknown } | undefined)?.rule, after.decisions.applied.filter((id) => id === key).length],
    ['fix', key, { kind: 'edge', edgeId: 'reviewed', edgeIndex: 0 }, 1]);
  assert.equal((await jobNow(current)).workflow_decision, key);
  assert.deepEqual([after.decision_requests![followUp.request.id]!.continued, typeof record.continued_at, record.intent!.effects.filter((effect) => !effect.done)], [true, 'string', []]);
  const [bytes, logs] = [await checkpointBytes(current), await logsOf(current)];
  await asRunner(current.dir, () => side.recover());
  assert.deepEqual([await checkpointBytes(current), await logsOf(current)], [bytes, logs], 'a second pickup changes nothing');
});

test('a correction committed before its follow-up was offered (a runner that ended between them) is offered on an exact retry, once: one request, one event, the hold published; a retry once a follow-up of it is staged, or of an earlier correction, is a receipt: nothing staged, the job\'s stop and error as they are', async () => {
  const settlePayload = [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }];
  const world = async () => {
    const current = await routed([dispute(RERUN)], ROUTED);
    const [request] = current.requests;
    const applied = await asRunner(current.dir, async () => {
      const store = await checkpointStore(current.ports, current.job);
      const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
      await store.consumeDecisionResolution(request!.id, resolution.id);
      await store.markDecisionContinued(request!.id);
      return resolution;
    });
    await current.core.jobs.write({ ...(await current.core.jobs.read('app', 'T-1'))!, error: { code: 'escalated', message: 'The reviewers disagree.' } });
    const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: settlePayload, reason: 'Both are real.', actor: 'user' };
    const answer = (given = settle) => asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, given)));
    const followUps = async () => Object.values((await (await checkpointStore(current.ports, current.job)).load())!.decision_requests!).filter((each) => each.request.cause.kind === 'follow_up');
    const events = async (id: string) => (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"type":"decision_requested"') && line.includes(`"request_id":"${id}"`)).length;
    return { current, request: request!, settle, answer, followUps, events };
  };
  // The correction committed, the runner gone before offerFollowUp: the exact retry is a receipt and offers it.
  const cut = await world();
  const committed = await asRunner(cut.current.dir, async () => (await checkpointStore(cut.current.ports, cut.current.job)).resolveDecisionRequest({ requestId: cut.request.id, priorHead: cut.settle.head, action: cut.settle.action, payload: cut.settle.payload, actor: 'user', at: STARTED, reason: cut.settle.reason }));
  assert.deepEqual(await cut.followUps(), []);
  const retried = await cut.answer();
  assert.equal(retried.result.resolution_id, committed.resolution.id);
  const [offered] = await cut.followUps();
  assert.deepEqual([offered?.request.cause, offered?.request.stop_code, offered?.request.stop_message], [
    { kind: 'follow_up', correction: committed.resolution.id, effect: `decision:${cut.settle.head}`, inputs_sha256: canonicalSha256({ action: 'settle_findings', payload: settlePayload }) }, 'escalated', 'The reviewers disagree.']);
  assert.deepEqual([await cut.events(offered!.request.id), (await cut.current.core.jobs.read('app', 'T-1'))!.error?.code], [1, DECISION_REQUESTED]);
  assert.deepEqual((await listDecisions(cut.current.ports, (await cut.current.core.jobs.read('app', 'T-1'))!)).map((each) => each.id), [offered!.request.id]);
  // Done: a further retry changes no byte and adds no event.
  const bytes = await checkpointBytes(cut.current);
  await cut.answer();
  assert.deepEqual([await checkpointBytes(cut.current), (await cut.followUps()).length, await cut.events(offered!.request.id)], [bytes, 1, 1]);
  // The follow-up staged, the runner gone before its event and hold: the retry is a receipt, nothing
  // staged, the job's stop and error as they are.
  const staged = await world();
  const eventsBefore = await readFile(staged.current.core.jobs.eventsPath('app', 'T-1'), 'utf8');
  const jobBefore = (await staged.current.core.jobs.read('app', 'T-1'))!;
  await staged.answer();
  const [first] = await staged.followUps();
  await writeFile(staged.current.core.jobs.eventsPath('app', 'T-1'), eventsBefore);
  await staged.current.core.jobs.write(jobBefore);
  const stagedBytes = await checkpointBytes(staged.current);
  await staged.answer();
  assert.deepEqual([await checkpointBytes(staged.current), await staged.events(first!.request.id), (await staged.current.core.jobs.read('app', 'T-1'))!.error], [stagedBytes, 0, jobBefore.error]);
  // After the hold was published (the job's stop now the follow-up's own): the retry still adds nothing.
  await staged.current.core.jobs.write({ ...jobBefore, error: { code: DECISION_REQUESTED, message: 'Waiting.' } });
  await staged.answer();
  assert.deepEqual([await checkpointBytes(staged.current), (await staged.followUps()).length, await staged.events(first!.request.id), (await staged.current.core.jobs.read('app', 'T-1'))!.error],
    [stagedBytes, 1, 0, { code: DECISION_REQUESTED, message: 'Waiting.' }]);
  // A second correction offers its own follow-up; a retry of the first (no longer the latest) offers none.
  const second = await staged.answer({ ...staged.settle, reason: 'Second thoughts.' });
  const afterSecond = await checkpointBytes(staged.current);
  await staged.answer();
  assert.deepEqual([await checkpointBytes(staged.current), (await staged.followUps()).map((each) => each.request.cause.kind === 'follow_up' && each.request.cause.correction)],
    [afterSecond, [first!.request.cause.kind === 'follow_up' && first!.request.cause.correction, second.result.resolution_id]]);
});

test('a correction whose follow-up was answered and rerun, the job at a later needs_human stop (the cursor moved on): the same resolve repeated is a receipt, no second follow-up, the error unchanged', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  const [request] = current.requests;
  const applied = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
    await store.consumeDecisionResolution(request!.id, resolution.id);
    await store.markDecisionContinued(request!.id);
    return resolution;
  });
  const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }], reason: 'Both are real.', actor: 'user' };
  const resolve = (answer: { request: string; head: string | null; action: string; payload: unknown; reason: string; actor: string }) => asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, answer)));
  const corrected = await resolve(settle);
  const load = async () => (await (await checkpointStore(current.ports, current.job)).load())!;
  const followUps = async () => Object.values((await load()).decision_requests!).filter((each) => each.request.cause.kind === 'follow_up');
  const [followUp] = await followUps();
  // The follow-up answered (its rerun), the review run again on the workflow, the cursor moved on, a later stop.
  await resolve({ request: followUp!.request.id, head: null, action: 'rerun', payload: null, reason: 'Go.', actor: 'user' });
  assert.notEqual((await load()).decision_requests![followUp!.request.id]!.consumed, null);
  await tookEdge(current);
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => {
    next.counters = { ...next.counters, iterations: next.counters.iterations + 1 };
    return true;
  }));
  const later = { code: 'escalated', message: 'The reviewers disagree again.' };
  await current.core.jobs.write({ ...(await current.core.jobs.read('app', 'T-1'))!, state: 'needs_human', error: later });
  const bytes = await checkpointBytes(current);
  const repeated = await resolve(settle);
  assert.equal(repeated.result.resolution_id, corrected.result.resolution_id);
  assert.deepEqual([(await followUps()).map((each) => each.request.id), await checkpointBytes(current), (await current.core.jobs.read('app', 'T-1'))!.error], [[followUp!.request.id], bytes, later]);
});

test('a follow-up retired by a correction that is offered none (not the user\'s) no longer holds the job: it goes back to the stop the follow-up saved, and the correction shows as a manual follow-up', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  const [request] = current.requests;
  const applied = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
    await store.consumeDecisionResolution(request!.id, resolution.id);
    await store.markDecisionContinued(request!.id);
    return resolution;
  });
  await current.core.jobs.write({ ...(await current.core.jobs.read('app', 'T-1'))!, error: { code: 'escalated', message: 'The reviewers disagree.' } });
  const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }], reason: 'Both are real.', actor: 'user' };
  await asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, settle)));
  const load = async () => (await (await checkpointStore(current.ports, current.job)).load())!;
  const followUp = Object.values((await load()).decision_requests!).find((each) => each.request.cause.kind === 'follow_up')!;
  assert.deepEqual([followUp.request.stop_code, followUp.request.stop_message, (await current.core.jobs.read('app', 'T-1'))!.error?.code], ['escalated', 'The reviewers disagree.', DECISION_REQUESTED]);
  // A later correction recorded by another actor: retires the follow-up, offers none.
  const later = await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).resolveDecisionRequest({ requestId: request!.id, priorHead: applied.id, action: 'settle_findings', payload: settle.payload, actor: 'user', at: STARTED, reason: 'Again.' }));
  const entryNow = (await load()).decision_requests![request!.id]!;
  await asRunner(current.dir, () => current.core.locked(async () => offerFollowUp(current.ports, (await current.core.jobs.read('app', 'T-1'))!, entryNow, { ...later.resolution, actor: 'arbiter' } as typeof later.resolution)));
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual(job.error, { code: 'escalated', message: 'The reviewers disagree.' });
  assert.deepEqual(await listDecisions(current.ports, job), []);
  assert.equal(Object.values((await load()).decision_requests!).filter((each) => each.request.cause.kind === 'follow_up').length, 1);
  assert.deepEqual((await readWorkflowConfirmation(current.core.jobs, job))?.manual_follow_up, [later.resolution.id]);
});

// The arbiter of a proposing job with a Codex session that answers Retry for an infrastructure
// request (no edge routes it here: held) and settles a dispute's findings as must-fix (proposed),
// recording the requests it was asked about in turn (the one whose attempt is reserved, running).
const MUST_FIX_BOTH = [{ id: 'R1', choice: 'must_fix' }, { id: 'R2', choice: 'must_fix' }];
function proposingArbiter(current: Proposing, options: ArbiterOptions = {}): { arbiter: WorkflowArbiter; asked: string[]; kick: () => void } {
  const asked: string[] = [];
  const session: ArbiterSession = async (prompt) => {
    const infra = prompt.includes('"infrastructure_error"');
    const arbitrations = (await (await checkpointStore(current.ports, current.job)).load())!.arbitrations ?? {};
    asked.push(Object.values(arbitrations).find((record) => record.attempts.at(-1)?.outcome === 'running')!.request_id);
    const reply = infra
      ? { decision: 'resolve' as const, action: 'retry', payload: null, reason: 'Retry it.', assessments: [] }
      : { decision: 'resolve' as const, action: 'settle_findings', payload: MUST_FIX_BOTH as never, reason: 'Both are real.', assessments: [] };
    return { ok: true, reply, usage: { codex_tokens: 10 }, model: 'gpt-x', startedAt: STARTED, endedAt: STARTED };
  };
  const arbiter = new WorkflowArbiter(current.ports, { session, send: async (notice) => notice.channels, bwrapPath: '/usr/bin/bwrap', checkouts: async () => [], pollMs: 1, ...options });
  const kick = (): void => arbiter.kick(() => current.core.jobs.read('app', 'T-1'), async () => assert.fail('propose mode resolves nothing'));
  return { arbiter, asked, kick };
}

// A sibling's dispute request staged at the job's decision stop (the next origin iterations).
async function stageSibling(current: Proposing, iterations: number): Promise<WorkflowDecisionRequestV1> {
  const [first] = current.requests;
  const fields = { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: current.digest, origin: { ...first!.origin, iterations }, cause: first!.cause };
  const request: WorkflowDecisionRequestV1 = { ...first!, id: requestId(fields), ...fields };
  await (await checkpointStore(current.ports, current.job)).stageDecisionRequest(request);
  return request;
}

const proposalOf = async (current: Proposing, request: WorkflowDecisionRequestV1) => {
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  return currentProposal(checkpoint.decision_requests![request.id]!, checkpoint.arbitrations?.[request.id])?.action;
};

test('the arbiter takes every pending sibling in turn, urgent first, each in request-ID order: both disputes proposed for; the urgent one held, so nothing freezes', async () => {
  const current = await proposing([dispute(), unavailable(), dispute()]);
  const [first, infra, second] = current.requests;
  const { arbiter, asked, kick } = proposingArbiter(current);
  await asRunner(current.dir, async () => {
    kick();
    await arbiter.settled();
  });
  assert.deepEqual(asked, [infra!.id, ...byRequestId([first!, second!])]);
  assert.deepEqual(await Promise.all(current.requests.map((request) => proposalOf(current, request))), ['settle_findings', undefined, 'settle_findings']);
  assert.deepEqual(await batchesOf(current), []);
  // sf decision list shows the three requests and none of the proposals while the urgent one is unresolved.
  const held = await listedLines(current);
  assert.deepEqual([held.filter((line) => line.startsWith('request ')).length, held.filter((line) => line.startsWith('proposal ') || line.startsWith('batch '))], [3, []]);
  // Without the urgent request, the siblings' proposals freeze together as the run's one ordinary batch;
  // while one is still to be arbitrated, sf decision list shows no proposal; frozen, each once, under its batch.
  const ordinary = await proposing([dispute(RERUN), dispute()]);
  const pending = await listedLines(ordinary);
  assert.deepEqual([pending.filter((line) => line.startsWith('request ')).length, pending.filter((line) => line.startsWith('proposal ') || line.startsWith('batch '))], [2, []]);
  const tool = proposingArbiter(ordinary);
  await asRunner(ordinary.dir, async () => {
    tool.kick();
    await tool.arbiter.settled();
  });
  const [frozen] = await batchesOf(ordinary);
  assert.deepEqual([frozen!.kind, frozen!.members.map((member) => member.request_id)], ['ordinary', byRequestId(ordinary.requests)]);
  const shownLines = await listedLines(ordinary);
  const proposals = shownLines.filter((line) => line.startsWith('proposal '));
  assert.deepEqual([proposals.map((line) => line.split(' ')[1]), shownLines.indexOf(proposals[0]!) - shownLines.findIndex((line) => line.startsWith('batch '))], [frozen!.members.map((member) => member.request_id), 1]);
});

// sf decision list's lines for the job, as the CLI prints them.
async function listedLines(current: Proposing): Promise<string[]> {
  const runner = runnerOf(current);
  const result = { decisions: await runner.listDecisions('app', 'T-1'), confirmation: await runner.decisionConfirmation('app', 'T-1') };
  return DECISION_ANSWERS.find(([command]) => command === DECISION_COMMANDS.decisionList)![1](result).lines;
}

test('freezing waits while the runner\'s other work runs: a sibling\'s request staged meanwhile is proposed for too and joins the run\'s one ordinary batch', async () => {
  const current = await proposing([dispute(), dispute()]);
  let busy = true;
  let waiting!: () => void;
  const reached = new Promise<void>((resolve) => (waiting = resolve));
  const { arbiter, asked, kick } = proposingArbiter(current, { working: () => (waiting(), busy) });
  const third = await asRunner(current.dir, async () => {
    kick();
    await reached;
    // Both siblings proposed for, nothing frozen while the other work runs; that work stages a third request.
    assert.deepEqual([asked.length, await batchesOf(current)], [2, []]);
    const staged = await stageSibling(current, 2);
    busy = false;
    await arbiter.settled();
    return staged;
  });
  assert.equal(await proposalOf(current, third), 'settle_findings');
  const [batch, ...others] = await batchesOf(current);
  assert.deepEqual([others.length, batch!.kind, batch!.members.map((member) => member.request_id)], [0, 'ordinary', byRequestId([...current.requests, third])]);
});

test('a sibling staged ahead of the freeze\'s lock (with its kick, or before its kick came) sends the freeze back to arbitration: it is proposed for and joins the ordinary set; one staged after the durable freeze stays a manual request', async () => {
  for (const kicked of [true, false]) {
    const current = await proposing([dispute()]);
    let staged: Promise<WorkflowDecisionRequestV1> | undefined;
    let tool!: ReturnType<typeof proposingArbiter>;
    // Right before the freeze takes the lock: a sibling's staging (and its kick) queued ahead of it.
    const working = (): boolean => {
      staged ??= current.core.locked(async () => {
        const request = await stageSibling(current, 1);
        if (kicked) tool.kick();
        return request;
      });
      return false;
    };
    tool = proposingArbiter(current, { working });
    await asRunner(current.dir, async () => {
      tool.kick();
      await tool.arbiter.settled();
    });
    const sibling = await staged!;
    assert.deepEqual([tool.asked.length, await proposalOf(current, sibling)], [2, 'settle_findings'], `kicked: ${kicked}`);
    const members = byRequestId([current.requests[0]!, sibling]);
    assert.deepEqual((await batchesOf(current)).map((batch) => [batch.kind, batch.members.map((member) => member.request_id)]), [['ordinary', members]], `kicked: ${kicked}`);
    // After the durable freeze: a third request is proposed for and stays a manual request (no second ordinary batch).
    const late = await asRunner(current.dir, () => stageSibling(current, 2));
    await asRunner(current.dir, async () => {
      tool.kick();
      await tool.arbiter.settled();
    });
    assert.deepEqual([await proposalOf(current, late), (await batchesOf(current)).map((batch) => batch.members.map((member) => member.request_id))], ['settle_findings', [members]], `kicked: ${kicked}`);
  }
});

test('a batch of a run that is gone: a Restart (another run), a Reset (the job gone) and a job that has no checkpoint are decision_batch_stale', async () => {
  const authority = issueDecisionAuthority();
  // A Restart: the same ticket, another run.
  const restarted = await proposing([dispute(RERUN)]);
  await freeze(restarted);
  const [old] = await batchesOf(restarted);
  await restarted.core.jobs.write({ ...(await restarted.core.jobs.read('app', 'T-1'))!, created_at: '2026-12-13T10:00:00.000Z' });
  const execution = new Execution(restarted.config, async () => assert.fail('no registry'), () => undefined, '', {});
  await assert.rejects(execution.confirmDecisionBatch('app', 'T-1', old!.id, 'yes', authority), refusedWith('decision_batch_stale'));
  // A Reset: the job is gone.
  await rm(restarted.dir, { recursive: true, force: true });
  await assert.rejects(execution.confirmDecisionBatch('app', 'T-1', old!.id, 'yes', authority), refusedWith('decision_batch_stale'));
  // A workflow job of that ticket whose checkpoint is not there.
  const started = await world(null);
  await rm(join(started.dir, 'workflow.checkpoint.json'));
  const fresh = new Execution(started.config, async () => assert.fail('no registry'), () => undefined, '', {});
  await assert.rejects(fresh.confirmDecisionBatch('app', 'T-1', old!.id, 'no', authority), refusedWith('decision_batch_stale'));
});

// A rerun the workflow routes: its review edge from the Implementer's stop to the Fix (the first of two
// reruns takes it; the second, at the Fix not begun, has no route).
const ROUTED = { facts: ['command_review'], transitions: [{ id: 'reviewed', from: { node: 'implement', status: 'needs_human' }, to: 'fix', when: { fact: 'command_review', equals: true }, cap: 2 }] };
const runnerOf = (current: Proposing, resolve: (name: string) => Promise<Workspace> = async () => assert.fail('no registry')) =>
  new Execution(current.config, resolve, () => undefined, '', { runner: { workspace: 'app', ticket: 'T-1' } });
const pickupSide = (current: Proposing, going: ReturnType<typeof counted>) => new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { retry: going.retry, admit: admitAll });

test('a Yes cut between a member\'s consumption and its application: the pickup of open continuations leaves its staged continuation to the batch\'s replay, which applies it once; the last member of that set (an earlier version froze it open to a Yes), which has no route after the first one\'s edge, stays unconsumed with its receipt, still listed, its answer refused with the way out; a second pickup changes nothing', async () => {
  const current = await routed([dispute(RERUN), dispute(RERUN)], ROUTED);
  const store = await checkpointStore(current.ports, current.job);
  const batch = await frozenEarlier(current);
  const [first, second] = batch.members;
  // The Yes committed and its first member consumed (its workflow decision staged with it), the runner cut before the decision was applied.
  await asRunner(current.dir, async () => {
    const answered = await store.answerDecisionBatch(batch.id, 'yes', STARTED);
    const checkpoint = (await store.load())!;
    const resolution = confirmedResolution(answered.batch, first!, checkpoint.decision_requests)!;
    const staged = await consumeAnswer(current.job, store, checkpoint, (await store.snapshot())!.payload.workflow, checkpoint.decision_requests![first!.request_id]!.request, 'rerun_review', resolution.id, false);
    assert.equal(staged?.kind, 'advance');
  });
  const going = counted();
  const side = pickupSide(current, going);
  await asRunner(current.dir, () => side.reconcile());
  const after = (await store.load())!;
  const key = `decision:${after.decision_requests![first!.request_id]!.consumed}`;
  assert.deepEqual([first, second].map((member) => [after.decision_requests![member!.request_id]!.consumed !== null, after.decision_requests![member!.request_id]!.continued]), [[true, true], [false, false]]);
  assert.deepEqual([after.decisions.applied.filter((id) => id === key).length, typeof after.continuations![key]?.continued_at, after.position.stepId, going.calls], [1, 'string', 'fix', []]);
  const left = current.requests.find((request) => request.id === second!.request_id)!;
  assert.deepEqual([after.decision_batches![batch.id]!.receipt?.answer, (await listDecisions(current.ports, await jobNow(current))).map((each) => each.id)], ['yes', [left.id]]);
  await tookEdge(current);
  const files = await jobFiles(current);
  await asRunner(current.dir, () => side.reconcile());
  assert.deepEqual([await jobFiles(current), going.calls], [files, []]);
  await refusedUnrouted(current, 'a new review', () => answerThroughRunner(current, left, 'rerun', null));
});

test('a last continuation off the workflow beside another pending request is never committed: the rerun no edge routes and the urgent Retry are frozen manual; Yes through the runner\'s dispatch is stale with no byte changed; the job stays at its stop and every request stays answerable; alone, the rerun no edge routes is frozen manual too, the one a review edge routes confirmed', async () => {
  for (const made of [[dispute(RERUN), dispute()], [unavailable({ action: 'retry', payload: null }), dispute()]]) {
    const current = await routed(made);
    await freeze(current);
    const [batch] = await batchesOf(current);
    assert.deepEqual([batch!.manual, batch!.members.map((member) => member.request_id)], [true, [current.requests[0]!.id]]);
    const bytes = await checkpointBytes(current);
    await assert.rejects(runnerOf(current).apply({ kind: 'confirm_decision_batch', batch: batch!.id, answer: 'yes', actor: 'user' }), refusedWith('decision_batch_stale'));
    assert.deepEqual(await checkpointBytes(current), bytes);
    const job = (await current.core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([job.state, job.error?.code, job.workflow_superseded], ['needs_human', DECISION_REQUESTED, undefined]);
    assert.deepEqual((await listDecisions(current.ports, job)).map((each) => each.id).sort(), byRequestId(current.requests));
  }
  for (const extra of [RETRY_ROUTED, ROUTED]) {
    const alone = await routed([dispute(RERUN)], extra);
    await freeze(alone);
    const [batch] = await batchesOf(alone);
    assert.equal(batch!.manual, extra === RETRY_ROUTED);
    if (batch!.manual) {
      const bytes = await jobFiles(alone);
      await assert.rejects(confirm(alone, batch!.id, 'yes'), refusedWith('decision_batch_stale'));
      assert.deepEqual(await jobFiles(alone), bytes);
    } else {
      assert.equal((await confirm(alone, batch!.id, 'yes')).receipt.answer, 'yes');
      await tookEdge(alone);
    }
  }
});

test('a correction at a protected stop is offered no follow-up: a failed hook\'s stop (no infrastructure binding) and a guarded step\'s keep their code and message, nothing is staged, and the correction shows as a manual follow-up', async () => {
  for (const error of [{ code: HOOK_FAILED, message: 'A workflow hook failed.' }, { code: 'builtin_unavailable', message: 'A builtin was unavailable.' }]) {
    const current = await proposing([dispute(RERUN)], { caps: PROPOSE.caps, disputes: PROPOSE.disputes }, ROUTED);
    const [request] = current.requests;
    const applied = await asRunner(current.dir, async () => {
      const store = await checkpointStore(current.ports, current.job);
      await store.completeAttempt({ stepId: 'implement', attempt: (await store.load())!.position.attempt!, status: 'needs_human', findings: [] }, {});
      const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
      await store.consumeDecisionResolution(request!.id, resolution.id);
      await store.markDecisionContinued(request!.id);
      return resolution;
    });
    await current.core.jobs.write({ ...(await current.core.jobs.read('app', 'T-1'))!, error });
    const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: MUST_FIX_BOTH, reason: 'Both are real.', actor: 'user' };
    const corrected = await asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, settle)));
    const job = (await current.core.jobs.read('app', 'T-1'))!;
    const checkpoint = (await (await checkpointStore(current.ports, job)).load())!;
    assert.deepEqual([job.state, job.error], ['needs_human', error], error.code);
    assert.deepEqual(Object.values(checkpoint.decision_requests!).filter((each) => each.request.cause.kind === 'follow_up'), [], error.code);
    assert.deepEqual((await readWorkflowConfirmation(current.core.jobs, job))?.manual_follow_up, [corrected.result.resolution_id], error.code);
  }
});

// A propose-mode job under a 1 USD Claude cap and a 1000-token Codex cap with cap_reached unbound (the
// dispute's rerun binding alone), its Implementer's attempt completed at its stop (extra's command edges
// route from it; by default the review edge, which a follow-up needs) and measured at nothing (both
// totals complete: budget room), its dispute's rerun applied (consumed and carried out), then the job at
// the stop given; the user's correction of the dispute (both findings must-fix), given through resolveDecision.
async function correctable(stop: { code: string; message: string }, extra: Record<string, unknown> = ROUTED) {
  const current = await proposing([dispute(RERUN)], { disputes: PROPOSE.disputes }, { limits: { iterations: null, cost_usd: 1, codex_tokens: 1000 }, ...extra });
  const [request] = current.requests;
  const store = await checkpointStore(current.ports, current.job);
  const applied = await asRunner(current.dir, async () => {
    await store.completeAttempt({ stepId: 'implement', attempt: (await store.load())!.position.attempt!, status: 'needs_human', findings: [] }, {});
    await store.amend((next) => (Object.assign(next.usage, { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }), true));
    const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
    await store.consumeDecisionResolution(request!.id, resolution.id);
    await store.markDecisionContinued(request!.id);
    return resolution;
  });
  await current.core.jobs.write({ ...(await jobNow(current)), error: stop });
  const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: MUST_FIX_BOTH, reason: 'Both are real.', actor: 'user' };
  const answer = async (given: Parameters<typeof resolveDecision>[3] = settle, going: Parameters<typeof resolveDecision>[1] = counted()) =>
    asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, going, await jobNow(current), given)));
  // The run's totals as the checkpoint holds them (each provider's given, the other left as it is).
  const usage = (totals: Partial<Record<'claude_usd' | 'codex_tokens', { total: number; complete: boolean }>>) =>
    asRunner(current.dir, () => store.amend((next) => (Object.assign(next.usage, totals), true)));
  const followUps = async () => Object.values((await store.load())!.decision_requests!).filter((each) => each.request.cause.kind === 'follow_up');
  return { current, store, request: request!, settle, answer, usage, followUps };
}

// The native budget stop the job's frozen budget publishes now (budgetStopNow, workflowStop), as job.json carries it.
async function nativeStop(made: Awaited<ReturnType<typeof correctable>>): Promise<{ code: string; message: string }> {
  const reason = await budgetStopNow(made.current.core.jobs, await jobNow(made.current), (await made.store.snapshot())!, await made.store.load());
  assert.ok(reason !== undefined, 'the budget stops dispatch');
  const stop = workflowStop(reason, 'implement');
  assert.ok(stop.kind === 'stop');
  return stop.error;
}

// The stop an older run recorded for incomplete Claude usage: its budget decision staged and applied in
// the checkpoint, its workflow_usage_incomplete stop in job.json (publishBudgetStop at the held job,
// under the operation lock in the job's runner); both records read again. The stop as job.json carries it.
async function recordedIncompleteStop(made: Awaited<ReturnType<typeof correctable>>): Promise<{ code: string; message: string }> {
  const { current } = made;
  const reason = { code: 'usage_incomplete', usage: 'claude_usd' } as const;
  await asRunner(current.dir, () => current.core.locked(async () => publishBudgetStop(current.ports, await jobNow(current), new BudgetRefusal(reason), undefined, { state: 'needs_human' })));
  const job = await jobNow(current);
  const { pending, last } = (await (await checkpointStore(current.ports, job)).load())!.decisions;
  assert.deepEqual([pending, last?.id.startsWith('budget:after:'), last?.decision.kind === 'needs_human' && last.decision.reason], [null, true, reason]);
  assert.deepEqual([job.state, job.error], ['needs_human', { code: 'workflow_usage_incomplete', message: 'Workflow usage is incomplete for claude_usd.' }]);
  return job.error!;
}

// The correction made, the job as it was before it, the request events unchanged and no follow-up
// staged: the correction shows as a manual follow-up in the detail view and in sf decision list.
async function correctedManually(made: Awaited<ReturnType<typeof correctable>>, label: string): Promise<void> {
  const before = await jobNow(made.current);
  const events = await requestEvents(made.current);
  const corrected = await made.answer();
  const correction = corrected.result.resolution_id;
  const after = await jobNow(made.current);
  assert.deepEqual([after.state, after.error], [before.state, before.error], label);
  assert.deepEqual([await made.followUps(), await requestEvents(made.current)], [[], events], label);
  assert.deepEqual((await runnerOf(made.current).decisionConfirmation('app', 'T-1'))?.manual_follow_up, [correction], label);
  assert.deepEqual(await listedLines(made.current), [`Manual follow-up required: correction ${correction}`], label);
}

test('a correction is offered no follow-up where no declared review edge of the workflow takes its rerun, none declared or none from this stop: nothing is staged, the job keeps its stop, and the correction is listed as a manual follow-up', async () => {
  const elsewhere = { ...ROUTED, transitions: [{ ...ROUTED.transitions[0]!, from: { node: 'fix', status: 'needs_human' } }] };
  for (const [label, extra] of [['none declared', {}], ['none from this stop', elsewhere]] as const) {
    await correctedManually(await correctable({ code: 'escalated', message: 'The reviewers disagree.' }, extra), label);
  }
});

test('A correction keeps a native budget stop: at a reached cost cap (Claude\'s dollars, Codex\'s tokens) and at an older run\'s recorded incomplete usage (settled complete since too), cap_reached unbound, the state, stop code and message stay, nothing is staged, no request event is appended, and the correction shows as a manual follow-up', async () => {
  const cases = [
    { name: 'Claude cost cap', at: { claude_usd: { total: 1.25, complete: true } }, code: 'workflow_cost_cap' },
    { name: 'Codex token cap', at: { codex_tokens: { total: 1500, complete: true } }, code: 'workflow_cost_cap' },
  ];
  for (const each of cases) {
    const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' });
    await made.usage(each.at);
    const stop = await nativeStop(made);
    assert.equal(stop.code, each.code, each.name);
    await made.current.core.jobs.write({ ...(await jobNow(made.current)), error: stop });
    await correctedManually(made, each.name);
  }
  // An older run's stop at incomplete usage, below the cap: the recorded stop alone withholds the offer, also once the usage is settled complete.
  for (const settledSince of [false, true]) {
    const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' });
    await made.usage({ claude_usd: { total: 0.5, complete: false } });
    await recordedIncompleteStop(made);
    await (settledSince ? made.usage({ claude_usd: { total: 0.5, complete: true } }) : undefined);
    await correctedManually(made, settledSince ? 'incomplete usage settled since' : 'incomplete usage');
  }
});

test('A spent budget leaves a correction manual at an ordinary stop: at escalated with the cost cap reached, the stop and message stay and nothing is staged; a follow-up offered with budget room and retired by a later correction once the cap is reached puts the job back at the stop it saved', async () => {
  const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' });
  await made.usage({ claude_usd: { total: 1.25, complete: true } });
  await correctedManually(made, 'escalated');
  // Offered while there is budget room, then retired by a correction once the cap is reached.
  const retired = await correctable({ code: 'escalated', message: 'The reviewers disagree.' });
  await retired.answer();
  const [offered] = await retired.followUps();
  assert.deepEqual([offered?.request.stop_code, (await jobNow(retired.current)).error?.code], ['escalated', DECISION_REQUESTED]);
  await retired.usage({ claude_usd: { total: 1.25, complete: true } });
  const later = await retired.answer({ ...retired.settle, reason: 'Second thoughts.' });
  assert.deepEqual((await jobNow(retired.current)).error, { code: 'escalated', message: 'The reviewers disagree.' });
  assert.deepEqual((await retired.followUps()).map((each) => each.request.id), [offered!.request.id]);
  assert.deepEqual((await runnerOf(retired.current).decisionConfirmation('app', 'T-1'))?.manual_follow_up, [later.result.resolution_id]);
  assert.deepEqual(await listedLines(retired.current), [`Manual follow-up required: correction ${later.result.resolution_id}`]);
});

test('A correction that retires the latest of several follow-ups of a dispute goes by that follow-up\'s saved stop: the first follow-up retired by a second correction, whose follow-up the job went on with (the review edge, published), then a third correction offered its follow-up at a later stop; a fourth correction is offered its own at that later stop, and with the budget spent puts the job back there', async () => {
  const later = { code: 'review_rounds_spent', message: 'The review rounds are spent.' };
  // A review edge from the later stop too, the Fix's: a follow-up is offered there as well.
  const both = { ...ROUTED, transitions: [...ROUTED.transitions, { ...ROUTED.transitions[0]!, id: 'reviewed_again', from: { node: 'fix', status: 'needs_human' } }] };
  for (const spent of [false, true]) {
    const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' }, both);
    const { current, store } = made;
    const label = spent ? 'budget spent' : 'budget room';
    const correct = (reason: string) => made.answer({ ...made.settle, reason });
    const offeredFor = async (correction: string) => (await made.followUps()).find((each) => each.request.cause.kind === 'follow_up' && each.request.cause.correction === correction);
    const first = await offeredFor((await correct('Both are real.')).result.resolution_id);
    const second = await offeredFor((await correct('Second thoughts.')).result.resolution_id);
    assert.deepEqual([first?.request.stop_code, second?.request.stop_code], ['escalated', 'escalated'], label);
    // The second follow-up answered: its rerun goes on by the review edge and is published (the runner's own publication).
    const side = pickupSide(current, counted());
    await asRunner(current.dir, async () => side.resolveDecision(await jobNow(current), { request: second!.request.id, head: null, action: 'rerun', payload: null, reason: 'Go.', actor: 'user' }));
    assert.equal((await store.load())!.decision_requests![second!.request.id]!.continued, true, label);
    // The job at a later stop (its Fix's attempt ended there), the third correction offered its follow-up there.
    await asRunner(current.dir, async () => {
      const { position, counters } = (await store.load())!;
      const { attempt } = (await store.beginAttempt({ ...position, ...counters }, STARTED, ['claude'])).position;
      await store.completeAttempt({ stepId: 'fix', attempt: attempt!, status: 'needs_human', findings: [] }, {});
    });
    await current.core.jobs.write({ ...(await jobNow(current)), error: later });
    const third = await offeredFor((await correct('Third thoughts.')).result.resolution_id);
    assert.deepEqual([third?.request.stop_code, third?.request.stop_message, (await jobNow(current)).error?.code], [later.code, later.message, DECISION_REQUESTED], label);
    assert.equal((await store.load())!.decision_requests![first!.request.id]!.consumed, null, `${label}: the first follow-up is retired, unanswered`);
    await (spent ? made.usage({ claude_usd: { total: 1.25, complete: true } }) : undefined);
    const fourth = (await correct('Fourth thoughts.')).result.resolution_id;
    if (spent) {
      assert.deepEqual((await jobNow(current)).error, later, label);
      assert.equal(await offeredFor(fourth), undefined, label);
      assert.deepEqual((await runnerOf(current).decisionConfirmation('app', 'T-1'))?.manual_follow_up, [fourth], label);
    } else {
      const offered = await offeredFor(fourth);
      assert.deepEqual([offered?.request.stop_code, offered?.request.stop_message, (await jobNow(current)).error?.code], [later.code, later.message, DECISION_REQUESTED], label);
    }
  }
});

test('Answering a follow-up at a native budget stop keeps the existing budget refusal: the follow-up offered with budget room, its rerun consumed, applied and cut before its publication; once the cap is reached the runner\'s reconcile publishes the native cost stop (cap_reached unbound) and its finalization leaves the unpublished rerun unfinished; the same answer again is refused as invalid_state with the budget\'s reason and "Abort ends the job.", the stop stays and the rerun stays unfinished through a later pickup and finalization', async () => {
  const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' }, ROUTED);
  await made.answer();
  const [followUp] = await made.followUps();
  assert.ok(followUp !== undefined, 'offered with budget room');
  const rerun = { request: followUp.request.id, head: null, action: 'rerun', payload: null, reason: 'Go.', actor: 'user' };
  const cut = { publish: async (): Promise<Job> => {
    throw new Error('the runner ended');
  } };
  await assert.rejects(made.answer(rerun, cut), /the runner ended/);
  const consumed = (await made.store.load())!.decision_requests![followUp.request.id]!;
  const key = `decision:${consumed.consumed}`;
  assert.ok(consumed.consumed !== null);
  assert.deepEqual([(await made.store.load())!.decisions.applied.includes(key), (await jobNow(made.current)).workflow_decision === key], [true, false], 'applied, not published');
  const unfinished = async (label: string) => {
    const after = (await made.store.load())!;
    assert.deepEqual([after.decision_requests![followUp.request.id]!.continued, after.continuations![key]!.continued_at], [false, null], label);
  };
  // The cap reached since: the runner reconciles before the queued answer, which publishes the
  // workflow's own stop (no Stop-only request is bound), then finalizes before it releases its lock.
  await made.usage({ claude_usd: { total: 1.25, complete: true } });
  const stop = await nativeStop(made);
  const side = pickupSide(made.current, counted());
  await asRunner(made.current.dir, async () => {
    await side.reconcile();
    await side.finalize();
  });
  assert.deepEqual([(await jobNow(made.current)).state, (await jobNow(made.current)).error], ['needs_human', stop]);
  await unfinished('reconciled and finalized');
  await assert.rejects(made.answer(rerun, counted()), refusedWith('invalid_state', `${stop.message} Abort ends the job.`));
  assert.deepEqual([(await jobNow(made.current)).state, (await jobNow(made.current)).error], ['needs_human', stop]);
  await unfinished('refused');
  await asRunner(made.current.dir, async () => {
    await side.recover();
    await side.finalize();
  });
  assert.deepEqual((await jobNow(made.current)).error, stop);
  await unfinished('a later pickup');
  await assert.rejects(made.answer(rerun, counted()), refusedWith('invalid_state', `${stop.message} Abort ends the job.`));
});

test('An unpublished follow-up rerun is never finalized: applied and cut before its publication, the job then at an older run\'s incomplete-usage stop, which the reconcile keeps, then its usage settled complete under the cap; the pickup that carries it on and the runner\'s finalization leave it unfinished', async () => {
  const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' }, ROUTED);
  await made.answer();
  const [followUp] = await made.followUps();
  assert.ok(followUp !== undefined);
  const rerun = { request: followUp.request.id, head: null, action: 'rerun', payload: null, reason: 'Go.', actor: 'user' };
  await assert.rejects(made.answer(rerun, { publish: async (): Promise<Job> => {
    throw new Error('the runner ended');
  } }), /the runner ended/);
  const key = `decision:${(await made.store.load())!.decision_requests![followUp.request.id]!.consumed}`;
  await made.usage({ claude_usd: { total: 0.5, complete: false } });
  const stop = await recordedIncompleteStop(made);
  const side = pickupSide(made.current, counted());
  await asRunner(made.current.dir, () => side.reconcile());
  assert.deepEqual((await jobNow(made.current)).error, stop);
  await made.usage({ claude_usd: { total: 0.5, complete: true } });
  await asRunner(made.current.dir, async () => {
    await side.recover();
    await side.finalize();
  });
  const after = (await made.store.load())!;
  assert.notEqual((await jobNow(made.current)).workflow_decision, key);
  assert.deepEqual([after.decision_requests![followUp.request.id]!.continued, after.continuations![key]!.continued_at], [false, null]);
});

test('A follow-up cut right after its restore_stop write, its rerun still staged, keeps it once the budget is spent: the pickup publishes the native cost stop in place (cap_reached unbound) with no checkpoint conflict and no budget decision staged over the rerun; a second pickup and the runner\'s finalization change nothing and leave the rerun staged and unfinished', async () => {
  const made = await correctable({ code: 'escalated', message: 'The reviewers disagree.' }, ROUTED);
  const { current, store } = made;
  await made.answer();
  const [followUp] = await made.followUps();
  assert.ok(followUp !== undefined);
  killedAfter(current, { request: followUp.request.id, head: null, action: 'rerun', payload: null, reason: 'Go.', actor: 'user' }, 'write:needs_human');
  const key = `decision:${(await store.load())!.decision_requests![followUp.request.id]!.consumed}`;
  assert.deepEqual([(await jobNow(current)).error?.code, (await store.load())!.decisions.pending?.id], ['decision_follow_up', key]);
  await made.usage({ claude_usd: { total: 1.25, complete: true } });
  const stop = await nativeStop(made);
  const kept = async (label: string) => {
    const after = (await store.load())!;
    assert.deepEqual([(await jobNow(current)).state, (await jobNow(current)).error], ['needs_human', stop], label);
    assert.deepEqual([after.decisions.pending?.id, after.decisions.applied.filter((id) => id === key || id.startsWith('budget:'))], [key, []], label);
    assert.deepEqual([after.decision_requests![followUp.request.id]!.continued, after.continuations![key]!.continued_at, after.continuations![key]!.intent !== undefined], [false, null, true], label);
  };
  const errors: unknown[][] = [];
  const logged = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const side = pickupSide(current, counted());
    await asRunner(current.dir, () => side.recover());
    await kept('the first pickup');
    const [bytes, logs] = [await checkpointBytes(current), await logsOf(current)];
    await asRunner(current.dir, async () => {
      await side.recover();
      await side.finalize();
    });
    await kept('a second pickup and the finalization');
    assert.deepEqual([await checkpointBytes(current), await logsOf(current)], [bytes, logs], 'a second pickup and the finalization change nothing');
  } finally {
    console.error = logged;
  }
  assert.deepEqual(errors, [], 'no pickup failed (no checkpoint conflict)');
});

test('a correction at an agent\'s native hold is offered no follow-up: a login hold published from MR preparation keeps its code and message, nothing is staged, the correction shows as a manual follow-up, and Go on still prepares the MR again; so for a native sandbox refusal and a missing pinned skill', async () => {
  const holds: (AgentHold | { code: string; message: string })[] = [
    { kind: 'needs_human', code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION, vendor: 'claude' },
    { code: 'sandbox_unavailable', message: sandboxStopMessage('bwrap_missing') },
    { code: 'skill_unavailable', message: 'The pinned skill is missing.' },
  ];
  for (const hold of holds) {
    const current = await proposing([dispute(RERUN)], { caps: PROPOSE.caps, disputes: PROPOSE.disputes }, ROUTED);
    const [request] = current.requests;
    const applied = await asRunner(current.dir, async () => {
      const store = await checkpointStore(current.ports, current.job);
      await store.completeAttempt({ stepId: 'implement', attempt: (await store.load())!.position.attempt!, status: 'needs_human', findings: [] }, {});
      const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
      await store.consumeDecisionResolution(request!.id, resolution.id);
      await store.markDecisionContinued(request!.id);
      return resolution;
    });
    // The later MR preparation step held: the login hold as the launch publishes it; the others as their stops read.
    const { error: _published, ...read } = (await current.core.jobs.read('app', 'T-1'))!;
    const preparing: Job = { ...read, state: 'preparing_mr' };
    await current.core.jobs.write(preparing);
    await ('kind' in hold ? publishHold(current.ports, preparing, { ok: false, hold }, { action: 'mr_turn_end' }) : current.core.transition(preparing, 'needs_human', 'mr_turn_end', hold));
    const before = (await current.core.jobs.read('app', 'T-1'))!;
    const stop = { code: hold.code, message: hold.message };
    assert.deepEqual([before.state, before.error], ['needs_human', stop], hold.code);
    const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: MUST_FIX_BOTH, reason: 'Both are real.', actor: 'user' };
    const corrected = await asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, settle)));
    const job = (await current.core.jobs.read('app', 'T-1'))!;
    const checkpoint = (await (await checkpointStore(current.ports, job)).load())!;
    assert.deepEqual([job.state, job.error], ['needs_human', stop], hold.code);
    assert.deepEqual(Object.values(checkpoint.decision_requests!).filter((each) => each.request.cause.kind === 'follow_up'), [], hold.code);
    assert.deepEqual((await readWorkflowConfirmation(current.core.jobs, job))?.manual_follow_up, [corrected.result.resolution_id], hold.code);
    // Go on's route stays open: no pending decision refuses it, and at a held step it prepares the MR again.
    await refusePendingDecision(current.ports, job);
    assert.equal(await heldPreparation(current.core.jobs, job, 'Go on.'), hold.code !== 'skill_unavailable', hold.code);
  }
});

test('the pickup runs a consumed guarded Retry as the dispatch runs it live: on the workflow, never pinned', async () => {
  const current = await proposing([{ ...unavailable(), cause: { kind: 'infrastructure', code: 'builtin_unavailable', phase: 'prelaunch', reason: 'capability_missing' } }]);
  const [request] = current.requests;
  const store = await checkpointStore(current.ports, current.job);
  // Committed and consumed in its journal, the runner cut before the native Retry ran.
  await asRunner(current.dir, async () => {
    const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'retry', payload: null, actor: 'user', at: STARTED, reason: 'By hand.' });
    await consumeAnswer(current.job, store, (await store.load())!, (await store.snapshot())!.payload.workflow, request!, 'retry', resolution.id, true);
  });
  const ran: string[] = [];
  const retry = async () => (ran.push('retry'), current.core.transition(await jobNow(current), 'preparing_mr', 'prepare_mr'));
  for (const pickup of ['the first pickup', 'a second pickup']) {
    await asRunner(current.dir, async () => resumeDecisions(current.ports, continuations, await jobNow(current), (await store.load())!, guardedReplay(missedRoute(current), retry)));
    const [job, checkpoint] = [await jobNow(current), (await store.load())!];
    assert.deepEqual([ran, job.state, job.workflow_superseded, checkpoint.superseded, checkpoint.decision_requests![request!.id]!.continued], [['retry'], 'preparing_mr', undefined, undefined, true], pickup);
  }
});

test('an exact repeat of a Yes queued before the pickup carried it out is its receipt through the runner\'s dispatch; another answer is stale; neither changes a byte', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  await freeze(current);
  const [batch] = await batchesOf(current);
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).answerDecisionBatch(batch!.id, 'yes', STARTED));
  // sf serve answers a repeat with its receipt, a member left or not (one queued earlier still reaches the runner).
  assert.deepEqual(await recordedReceipt(current.ports, await jobNow(current), batch!.id, 'yes'), { batch_id: batch!.id, answer: 'yes', answered_at: STARTED });
  // The runner's recovery first: the member carried out by its edge.
  await asRunner(current.dir, () => pickupSide(current, counted()).reconcile());
  await tookEdge(current);
  // Then the queued repeat reaches the dispatch: its receipt, nothing carried out again.
  const bytes = await jobFiles(current);
  const runner = runnerOf(current);
  assert.deepEqual(await runner.apply({ kind: 'confirm_decision_batch', batch: batch!.id, answer: 'yes', actor: 'user' }), { batch_id: batch!.id, answer: 'yes', answered_at: STARTED });
  await assert.rejects(runner.apply({ kind: 'confirm_decision_batch', batch: batch!.id, answer: 'no', actor: 'user' }), refusedWith('decision_batch_stale'));
  assert.deepEqual([await jobFiles(current), (await jobNow(current)).workflow_superseded], [bytes, undefined]);
});

test('No revalidates the frozen members first: a settlement whose ledger entry was settled since the freeze is stale with no byte changed, and shown stale (sf decision list\'s batch row, the job page\'s disposition, which has no controls); unchanged, No is recorded', async () => {
  // What sf decision list prints for the job, and the disposition the job page renders (its controls only for pending).
  const shown = async (current: Proposing) => {
    const view = await runnerOf(current).decisionConfirmation('app', 'T-1');
    const listed = DECISION_ANSWERS.find(([command]) => command === DECISION_COMMANDS.decisionList)![1]({ decisions: [], confirmation: view }).lines;
    return [view?.batches.map((each) => each.disposition), listed.filter((line) => line.startsWith('batch '))];
  };
  for (const settledSince of [true, false]) {
    const current = await routed([dispute({ action: 'settle_findings', payload: MUST_FIX_BOTH })], SETTLE_ROUTED);
    await freeze(current);
    const [batch] = await batchesOf(current);
    assert.equal(batch!.manual, false);
    assert.deepEqual(await shown(current), [['pending'], [`batch app/T-1@${batch!.id} ordinary pending`]]);
    // The ledger is an input the dashboard's follower watches for this batch (a change of it alone is news).
    assert.ok((await readConfirmation(current.core.jobs, await jobNow(current))).inputs.includes(join(current.dir, 'ledger.json')));
    if (settledSince) {
      const settled = settleItems(await current.core.jobs.readLedger('app', 'T-1'), [{ id: 'R1', choice: 'must_fix' }] as SettleItem[], 'By hand.', STARTED);
      assert.ok(typeof settled !== 'string');
      await current.core.jobs.writeLedger('app', 'T-1', settled.ledger);
      assert.deepEqual(await shown(current), [['stale'], [`batch app/T-1@${batch!.id} ordinary stale`]]);
      const bytes = await checkpointBytes(current);
      await assert.rejects(confirm(current, batch!.id, 'no'), refusedWith('decision_batch_stale'));
      assert.deepEqual(await checkpointBytes(current), bytes);
    } else {
      assert.equal((await confirm(current, batch!.id, 'no')).receipt.answer, 'no');
    }
  }
});

// A triage held in propose mode, the arbiter's selection of C1 proposed and frozen (admitOf: the selection's Fix admission in its world).
async function triageBatch(admitOf: (current: TriageWorld) => Admit | undefined = () => undefined) {
  const arbitration = { actions: ['select_comments'], disputed_vendors: { claude: 'judge_x', codex: 'judge_c' } };
  const reply = { decision: 'resolve' as const, action: 'select_comments', payload: ['C1'], reason: 'A clear change request.', assessments: [] };
  const current = await triageWorld(roots, { comments: { ...TRIAGE_BINDING.comments, mode: 'propose', arbitration } });
  const { job } = await holdTriage(current);
  const store = await checkpointStore(current.ports, job);
  const request = Object.keys((await store.load())!.decision_requests!)[0]!;
  const session = async () => ({ ok: true as const, reply, usage: { codex_tokens: 100 }, model: 'gpt-x', startedAt: STARTED, endedAt: STARTED });
  const arbiter = new WorkflowArbiter(current.ports, { session, send: async () => ({ desktop: 'off' as const, ntfy: 'off' as const }), bwrapPath: '/usr/bin/bwrap', checkouts: async () => [] });
  const calls: string[] = [];
  const resolveAs = (answer: Parameters<typeof resolveDecision>[3], grant: Parameters<typeof resolveDecision>[4]) => current.ports.locks.locked(() => resolveDecision(current.ports, triageContinuations(calls), job, answer, grant));
  assert.equal(await asRunner(current.dir, () => arbiter.arbitrate(job, resolveAs)), 'proposed');
  await asRunner(current.dir, async () => freezeDecisionBatches(current.ports, (await current.core.jobs.read('app', 'T-1'))!, admitOf(current)));
  const batches = Object.values((await store.load())!.decision_batches ?? {});
  return { current, store, request, batches, batch: batches[0]!, calls };
}

test('triage, propose mode, through confirmation: the arbiter\'s selection alone is the run\'s ordinary batch; Yes settles it through the triage\'s own chain, its Fix from the stop as the user\'s; a cut after the commit is replayed by the pickup once; without its Fix\'s admission it is frozen manual', async () => {
  const fix = 'fix needs_human true From the last review of iteration 1:\n- C1 `src/a.ts:7`: [change] Validate input';
  const unproved = await triageBatch();
  assert.equal(unproved.batch.manual, true);
  for (const cut of [false, true]) {
    const { current, store, request, batches, batch, calls } = await triageBatch(() => admitAll);
    assert.deepEqual([batches.length, batch.kind, batch.manual, batch.members.map((member) => [member.request_id, member.action, member.payload])], [1, 'ordinary', false, [[request, 'select_comments', ['C1']]]]);
    if (cut) {
      await asRunner(current.dir, () => store.answerDecisionBatch(batch.id, 'yes', STARTED));
      const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { ...triageContinuations(calls), admit: admitAll });
      await asRunner(current.dir, () => side.reconcile());
      await asRunner(current.dir, () => side.reconcile());
    } else {
      const confirmed = await asRunner(current.dir, async () => confirmBatch(current.ports, triageContinuations(calls), (await current.core.jobs.read('app', 'T-1'))!, { kind: 'confirm_decision_batch', batch: batch.id, answer: 'yes', actor: 'user' }, admitAll));
      assert.equal(confirmed.receipt.answer, 'yes');
    }
    assert.deepEqual(calls, [fix], `cut: ${cut}`);
    const entry = (await store.load())!.decision_requests![request]!;
    assert.deepEqual([entry.resolutions.map((each) => each.actor), entry.consumed, entry.continued], [['user'], entry.head, true], `cut: ${cut}`);
  }
});

// The workspace's checkout of a triage world's job (its branch T-1-x not checked out), the Task file
// there referring to the image 1.png, which is there; admitOf: the job's runner's admission
// (TurnsPart.admitFix through Execution's Admit) on the triage world's state.
async function triageCheckout(): Promise<{ checkout: string; image: string; admitOf: (current: TriageWorld) => Admit }> {
  const checkout = await mkdtemp(join(tmpdir(), 'sf-triage-checkout-'));
  roots.push(checkout);
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  await writeFile(join(checkout, 'a.txt'), 'a\n');
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '-q', '-m', 'init');
  git(checkout, 'branch', 'T-1-x');
  await mkdir(join(checkout, '.software-factory', 'T-1'), { recursive: true });
  await writeFile(join(checkout, '.software-factory', 'T-1.md'), `${task('T-1', 'Triage')}\n![](T-1/1.png)\n`);
  const image = join(checkout, '.software-factory', 'T-1', '1.png');
  await writeFile(image, PNG);
  const workspace = { name: 'app', readCheckout: checkout, workCheckout: checkout } as unknown as Workspace;
  const admitOf = (current: TriageWorld): Admit => new Execution({ stateDir: current.root, worktreeRoot: join(current.root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config,
    async () => workspace, () => undefined, '', { runner: { workspace: 'app', ticket: 'T-1' } }).admission;
  return { checkout, image, admitOf };
}

// A PNG's signature and a body: what the Task's image check takes as a PNG.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);

test('a batched triage selection admits its Fix from the stop as the Fix takes it: the job\'s branch checked out in the user\'s checkout since the freeze refuses the Yes branch_in_checkout before the receipt, no byte changed (request, cursor, counters), no Fix; a committed Yes the pickup finds so stays unconsumed with its receipt; the branch free again, its Fix goes once', async () => {
  const { checkout, admitOf } = await triageCheckout();
  const { current, store, request, batch, calls } = await triageBatch(admitOf);
  assert.equal(batch.manual, false, 'the branch free at the freeze: admitted');
  const admit = admitOf(current);
  git(checkout, 'switch', '-q', 'T-1-x');
  const checkpointFile = () => readFile(join(current.dir, 'workflow.checkpoint.json'));
  const bytes = await checkpointFile();
  const yes = { kind: 'confirm_decision_batch' as const, batch: batch.id, answer: 'yes' as const, actor: 'user' as const };
  await assert.rejects(asRunner(current.dir, async () => confirmBatch(current.ports, triageContinuations(calls), (await current.core.jobs.read('app', 'T-1'))!, yes, admit)), refusedWith('branch_in_checkout'));
  assert.deepEqual([await checkpointFile(), calls], [bytes, []]);
  // A Yes committed (its receipt and resolution) and cut before its consumption: the pickup admits it again and leaves it.
  await asRunner(current.dir, () => store.answerDecisionBatch(batch.id, 'yes', STARTED));
  const committed = (await store.load())!;
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { ...triageContinuations(calls), admit });
  await asRunner(current.dir, () => side.reconcile());
  const left = (await store.load())!;
  const entry = left.decision_requests![request]!;
  assert.deepEqual([left.decision_batches![batch.id]!.receipt?.answer, entry.consumed, entry.resolutions.length, left.position, left.counters, left.continuations ?? {}, calls],
    ['yes', null, 1, committed.position, committed.counters, committed.continuations ?? {}, []]);
  // The branch back out of the checkout: consumed and its Fix sent once.
  git(checkout, 'switch', '-q', 'main');
  await asRunner(current.dir, () => side.reconcile());
  await asRunner(current.dir, () => side.reconcile());
  const done = (await store.load())!.decision_requests![request]!;
  assert.deepEqual([calls, done.consumed, done.continued], [['fix needs_human true From the last review of iteration 1:\n- C1 `src/a.ts:7`: [change] Validate input'], done.head, true]);
});

test('a batched triage selection\'s Fix admission resolves the Fix step it routes to, not begun yet, as its launch will: the workflow\'s Fix with no session setting is fresh (the job has no fix_session), so the Task\'s image gone since the freeze refuses the Yes attachment_invalid before the receipt, no byte changed, no Fix; a committed Yes the pickup finds so stays unconsumed; the image back, its Fix goes once', async () => {
  const { image, admitOf } = await triageCheckout();
  const { current, store, request, batch, calls } = await triageBatch(admitOf);
  assert.deepEqual([batch.manual, current.job.fix_session, current.workflow.flow.kind === 'sequential' && current.workflow.flow.children.find((child) => child.id === 'fix')], [false, undefined, { id: 'fix', executor: 'claude', action: 'fix', when: { fact: 'fix_due', equals: true } }]);
  const admit = admitOf(current);
  await rm(image);
  const checkpointFile = () => readFile(join(current.dir, 'workflow.checkpoint.json'));
  const bytes = await checkpointFile();
  const yes = { kind: 'confirm_decision_batch' as const, batch: batch.id, answer: 'yes' as const, actor: 'user' as const };
  await assert.rejects(asRunner(current.dir, async () => confirmBatch(current.ports, triageContinuations(calls), (await current.core.jobs.read('app', 'T-1'))!, yes, admit)), refusedWith('attachment_invalid'));
  assert.deepEqual([await checkpointFile(), calls], [bytes, []]);
  // A Yes committed and cut before its consumption: the pickup admits it again and leaves it.
  await asRunner(current.dir, () => store.answerDecisionBatch(batch.id, 'yes', STARTED));
  const committed = (await store.load())!;
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { ...triageContinuations(calls), admit });
  await asRunner(current.dir, () => side.reconcile());
  const left = (await store.load())!;
  const entry = left.decision_requests![request]!;
  assert.deepEqual([left.decision_batches![batch.id]!.receipt?.answer, entry.consumed, entry.resolutions.length, left.position, left.counters, left.continuations ?? {}, calls],
    ['yes', null, 1, committed.position, committed.counters, committed.continuations ?? {}, []]);
  await writeFile(image, PNG);
  await asRunner(current.dir, () => side.reconcile());
  await asRunner(current.dir, () => side.reconcile());
  const done = (await store.load())!.decision_requests![request]!;
  assert.deepEqual([calls.length, done.consumed, done.continued], [1, done.head, true]);
});

test('a pending batch of a job that finished (an Abort) shows stale: nothing answers it any more; an answered one keeps its receipt', async () => {
  const view = async (current: Proposing) => (await readWorkflowConfirmation(current.core.jobs, (await current.core.jobs.read('app', 'T-1'))!))!.batches.map((each) => [each.disposition, each.receipt?.answer ?? null]);
  const abort = async (current: Proposing) => current.core.transition((await current.core.jobs.read('app', 'T-1'))!, 'aborted', 'abort');
  const pending = await routed([dispute(RERUN)], ROUTED);
  await freeze(pending);
  assert.deepEqual(await view(pending), [['pending', null]]);
  await abort(pending);
  assert.deepEqual(await view(pending), [['stale', null]]);
  const answered = await routed([dispute(RERUN)], ROUTED);
  await freeze(answered);
  await confirm(answered, (await batchesOf(answered))[0]!.id, 'no');
  await abort(answered);
  assert.deepEqual(await view(answered), [['no', 'no']]);
});

test('a follow-up (mode human) is never arbitrated, whatever its category\'s binding: hold authority, nothing outstanding for a runner, no arbiter launched; its human rerun stays listed', async () => {
  const current = await routed([dispute(RERUN)], ROUTED);
  const [request] = current.requests;
  const applied = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' });
    await store.consumeDecisionResolution(request!.id, resolution.id);
    await store.markDecisionContinued(request!.id);
    return resolution;
  });
  const settle = { request: request!.id, head: applied.id, action: 'settle_findings', payload: MUST_FIX_BOTH, reason: 'Both are real.', actor: 'user' };
  await asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), (await current.core.jobs.read('app', 'T-1'))!, settle)));
  const store = await checkpointStore(current.ports, current.job);
  const followUp = Object.values((await store.load())!.decision_requests!).find((each) => each.request.cause.kind === 'follow_up')!;
  assert.notEqual(followUp.request.origin.attempt, null, 'its origin attempt is recorded');
  assert.equal(arbiterAuthority((await store.snapshot())!.payload.workflow, followUp.request, 'app'), 'hold');
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  assert.equal(await arbitrationOutstanding(current.ports, job), false);
  const { arbiter, asked, kick } = proposingArbiter(current);
  await asRunner(current.dir, async () => {
    kick();
    await arbiter.settled();
  });
  assert.deepEqual([asked, (await store.load())!.arbitrations?.[followUp.request.id]], [[], undefined]);
  assert.deepEqual((await listDecisions(current.ports, job)).map((each) => each.id), [followUp.request.id]);
});

// The user's Yes through the job's runner (its dispatch and its own native checks: ControlPart.checkRequest).
const yesThroughRunner = (current: Proposing, batch: string, resolve?: (name: string) => Promise<Workspace>) =>
  asRunner(current.dir, () => runnerOf(current, resolve).apply({ kind: 'confirm_decision_batch', batch, answer: 'yes', actor: 'user' }));
const jobNow = async (current: World): Promise<Job> => (await current.core.jobs.read('app', 'T-1'))!;

// The iteration's Claude review (clean, or with a major finding) and its clean gate, as the reviewers record them.
async function reviewed(current: World,review: 'clean' | 'major'): Promise<void> {
  const at = { started_at: STARTED, ended_at: STARTED };
  const items = review === 'clean' ? [] : [{ path: 'src/a.ts', problem: 'It breaks.', expected: 'It works.', severity: 'major' as const, reopens: '', caused_by: '' }];
  await mkdir(current.core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  await current.core.jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', verdict: review === 'clean' ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [], cost_usd: 0.1, ...at });
  await current.core.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [], tokens: { input: 1, cached_input: 0, output: 1 }, ...at });
}
// What a Yes left of the batch's one member: its receipt, the request's consumption and its resolutions.
const memberState = async (current: Proposing, batch: string) => {
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  const entry = checkpoint.decision_requests![current.requests[0]!.id]!;
  return { receipt: checkpoint.decision_batches![batch]!.receipt?.answer ?? null, consumed: entry.consumed !== null, resolutions: entry.resolutions.length };
};

test('a batched Retry runs the native Retry\'s own checks before its Yes is recorded: without a clean Claude review of the iteration (#retryAccepted) the Yes is refused in the Retry\'s words, no byte changed, nothing consumed; with one, the Yes is recorded, consumed and the Retry takes the workflow\'s own Retry edge, never the native MR preparation; no native check given, unproved', async () => {
  const unproved = await routed([unavailable({ action: 'retry', payload: null })]);
  await freeze(unproved, null);
  assert.equal((await batchesOf(unproved))[0]!.manual, true);
  const retry = await routed([unavailable({ action: 'retry', payload: null })]);
  await freeze(retry);
  const [batch] = await batchesOf(retry);
  assert.equal(batch!.manual, false);
  await reviewed(retry, 'major');
  const bytes = await checkpointBytes(retry);
  await assert.rejects(yesThroughRunner(retry, batch!.id), refusedWith('invalid_state', 'sf retry needs a clean Claude review of the last iteration (1); tell the Implementer to go on.'));
  assert.deepEqual([await checkpointBytes(retry), await memberState(retry, batch!.id), (await jobNow(retry)).error?.code], [bytes, { receipt: null, consumed: false, resolutions: 0 }, DECISION_REQUESTED]);
  // The review clean now: admitted, and carried by the workflow's own Retry edge.
  await reviewed(retry, 'clean');
  const receipt = await yesThroughRunner(retry, batch!.id);
  assert.deepEqual(receipt, await retriedByEdge(retry, batch!.id, 'live'));
});

// A batch's confirmed Retry carried once by the fixture's declared Retry edge (RETRY_ROUTED: to the
// Fix, its cap uncharged) as the user's, the run unpinned, no native MR preparation; its receipt.
async function retriedByEdge(current: Proposing, batch: string, label: string): Promise<{ batch_id: string; answer: 'yes' | 'no'; answered_at: string }> {
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  const job = await jobNow(current);
  const [entry, ...others] = Object.values(checkpoint.decision_requests!);
  const id = `command:retry:${entry!.request.origin.attempt}`;
  assert.deepEqual([others, entry!.resolutions.map((each) => [each.id, each.actor]), entry!.continued, typeof checkpoint.continuations![`decision:${entry!.consumed}`]!.continued_at], [[], [[entry!.consumed, 'user']], true, 'string'], label);
  assert.deepEqual([checkpoint.position.stepId, checkpoint.decisions.applied.filter((each) => each === id), checkpoint.decisions.last?.id, checkpoint.counters, job.workflow_decision], ['fix', [id], id, { iterations: 0, edgeUses: {} }, id], label);
  assert.deepEqual([job.state, job.mr_attempts, job.workflow_superseded, checkpoint.superseded], ['needs_human', 0, undefined, undefined], label);
  const stored = checkpoint.decision_batches![batch]!.receipt!;
  assert.equal(stored.answer, 'yes', label);
  return { batch_id: batch, answer: stored.answer, answered_at: stored.answered_at };
}

test('a confirmed batch\'s last member, a Retry, left by a cut is carried by the runner\'s pickup through the workflow\'s own Retry edge as the user\'s, whether the Yes alone was recorded, its member was consumed, or its command\'s decision was staged, applied or published; a second pickup changes nothing', async () => {
  for (const cut of ['answered', 'consumed', 'staged', 'applied', 'published'] as const) {
    const current = await routed([unavailable({ action: 'retry', payload: null })]);
    await freeze(current);
    const [batch] = await batchesOf(current);
    await reviewed(current, 'clean');
    const store = await checkpointStore(current.ports, current.job);
    await asRunner(current.dir, async () => {
      const answered = await store.answerDecisionBatch(batch!.id, 'yes', STARTED);
      if (cut === 'answered') {
        return;
      }
      const checkpoint = (await store.load())!;
      const { workflow } = (await store.snapshot())!.payload;
      const member = batch!.members[0]!;
      const { request } = checkpoint.decision_requests![member.request_id]!;
      await consumeAnswer(current.job, store, checkpoint, workflow, request, 'retry', confirmedResolution(answered.batch, member, checkpoint.decision_requests)!.id, true);
      if (cut === 'consumed') {
        return;
      }
      // As WorkflowRecovery.command makes them: the edge's decision staged, applied, then marked on job.json.
      const evaluated = evaluateCommand(workflow, positionOf(checkpoint), 'retry', contextOf(checkpoint, Date.now(), undefined));
      assert.ok(evaluated.kind === 'decision');
      const id = `command:retry:${request.origin.attempt}`;
      await store.stageDecision(id, evaluated.decision);
      await (cut === 'staged' ? undefined : store.applyDecision(id));
      await (cut === 'published' ? current.core.jobs.write({ ...(await jobNow(current)), error: { code: request.stop_code, message: 'm' }, workflow_decision: id }) : undefined);
    });
    await asRunner(current.dir, () => runnerOf(current).recover());
    await retriedByEdge(current, batch!.id, cut);
    const files = async (): Promise<Buffer[]> => Promise.all([checkpointBytes(current), ...['job.json', 'events.jsonl'].map((name) => readFile(join(current.dir, name)))]);
    const before = await files();
    await asRunner(current.dir, () => runnerOf(current).recover());
    assert.deepEqual(await files(), before, cut);
  }
});

test('a journaled command a consumed answer issued, left by a cut at the hold and picked up past the frozen budget: its handler never runs, native or replayed; one not applied is dropped, an applied one stays open, the budget\'s stop is published and the answer waits; a second pickup runs and asks nothing more; within the budget the handler is replayed once at the saved stop', async () => {
  for (const [applied, spent] of [[false, 1.25], [true, 1.25], [false, 0.25], [true, 0.25]] as const) {
    const label = `${applied ? 'applied' : 'staged'}, ${spent} USD`;
    const current = await routed([unavailable()], { ...RETRY_ROUTED, limits: { iterations: null, cost_usd: 1, codex_tokens: null } });
    const [request] = current.requests;
    const store = await checkpointStore(current.ports, current.job);
    const key = `command:retry:${request!.origin.attempt}`;
    await asRunner(current.dir, async () => {
      const recorded = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'retry', payload: null, reason: 'Again.', actor: 'user', at: STARTED });
      const checkpoint = (await store.load())!;
      const { workflow } = (await store.snapshot())!.payload;
      await consumeAnswer(current.job, store, checkpoint, workflow, checkpoint.decision_requests![request!.id]!.request, 'retry', recorded.resolution.id, true);
      // As a stock Retry's journal is staged from the request's position, with nothing of its handler written.
      const evaluated = evaluateCommand(workflow, positionOf(checkpoint), 'retry', contextOf(checkpoint, Date.now(), undefined));
      assert.ok(evaluated.kind === 'decision');
      await store.stageContinuation(key, {
        action: 'retry', original_stop: { code: request!.stop_code, message: 'm' }, continued_at: null, route: 'workflow', decision: evaluated.decision, destination_attempt: null, intent: { iteration: 1, effects: [] },
      } as ContinuationRecord);
      await (applied ? store.applyDecision(key) : undefined);
      await store.amend((next) => ((next.usage.claude_usd.total = spent), true));
    });
    const ran: string[] = [];
    const run = (name: string) => async (at: Job): Promise<undefined> => void ran.push(`${name} at ${at.error?.code}`);
    const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { replay: run('replay'), retry: async () => void ran.push('native') });
    await asRunner(current.dir, () => side.reconcile());
    const [left, job] = [(await store.load())!, await jobNow(current)];
    if (spent < 1) {
      assert.deepEqual([ran, left.decision_requests![request!.id]!.continued], [['replay at tests_unavailable'], true], label);
      continue;
    }
    assert.deepEqual([ran, left.continuations![key]?.continued_at, left.decisions.applied.includes(key), job.state, job.workflow_superseded, left.superseded], [[], applied ? null : undefined, applied, 'needs_human', undefined, undefined], label);
    // The budget's own stop is what the job shows: its request, Stop alone.
    const listed = (await listDecisions(current.ports, job)).filter((each) => each.id !== request!.id);
    assert.deepEqual([job.error?.code, listed.map((each) => [each.category, each.offers.map((offer) => offer.action)])], [DECISION_REQUESTED, [['cap_reached', ['stop']]]], label);
    const entry = left.decision_requests![request!.id]!;
    assert.deepEqual([entry.resolutions.map((each) => [each.id, each.actor]), entry.continued, left.continuations![`decision:${entry.consumed}`]!.continued_at], [[[entry.consumed, 'user']], false, null], label);
    const kept = async (): Promise<unknown[]> => {
      const { decision_requests, continuations } = (await store.load())!;
      return [decision_requests, continuations, ...(await Promise.all(['job.json', 'events.jsonl'].map((name) => readFile(join(current.dir, name), 'utf8'))))];
    };
    const before = await kept();
    await asRunner(current.dir, () => side.reconcile());
    assert.deepEqual([ran, await kept()], [[], before], label);
  }
});

// A run pinned to classic with a consumed Retry (answer: its continuation's key) and the stock command it issued (command), both
// left open by a cut; stop: the command's stop, another one's when no answer issued it. guardFix: the journal that holds the
// Guard Fix its MR preparation launched, every effect of it proved.
async function pinnedRetry(mirrored: boolean, { stop, guardFix }: { stop?: string; guardFix?: 'answer' | 'command' } = {}) {
  const current = await routed([unavailable()]);
  const [request] = current.requests;
  const store = await checkpointStore(current.ports, current.job);
  const command = `command:retry:${request!.origin.attempt}`;
  const answer = await asRunner(current.dir, async () => {
    const { resolution } = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'retry', payload: null, reason: 'Again.', actor: 'user', at: STARTED });
    const [checkpoint, { workflow }] = [(await store.load())!, (await store.snapshot())!.payload];
    await consumeAnswer(current.job, store, checkpoint, workflow, request!, 'retry', resolution.id, true);
    const evaluated = evaluateCommand(workflow, positionOf(checkpoint), 'retry', contextOf(checkpoint, Date.now(), undefined));
    assert.ok(evaluated.kind === 'decision');
    await store.stageContinuation(command, {
      action: 'retry', original_stop: { code: stop ?? request!.stop_code, message: 'm' }, continued_at: null, route: 'workflow', decision: evaluated.decision, destination_attempt: null, intent: { iteration: 1, effects: [] },
    } as ContinuationRecord);
    await store.applyDecision(command);
    const key = `decision:${resolution.id}`;
    for (const [kind, selector] of guardFix === undefined ? [] : [['branch', 'prepare'], ['fix', '1'], ['launch', 'fix']] as const) {
      await store.recordContinuationEffect(guardFix === 'answer' ? key : command, { kind, selector, input_sha256: canonicalSha256(selector) });
      await store.markContinuationEffect(guardFix === 'answer' ? key : command, kind, selector);
    }
    await store.supersede('command');
    return key;
  });
  await (mirrored ? current.core.jobs.write({ ...(await jobNow(current)), workflow_superseded: 'command' }) : undefined);
  const ran: string[] = [];
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { replay: async () => void ran.push('replay'), retry: async () => void ran.push('retry') });
  // Whether the request is carried out, and the answer's and the command's continuations finalized.
  const closed = async (): Promise<boolean[]> => {
    const { decision_requests, continuations: kept } = (await store.load())!;
    return [decision_requests![request!.id]!.continued, kept![answer]!.continued_at !== null, kept![command]!.continued_at !== null];
  };
  return { current, side, ran, closed };
}

test('an answer and the stock command it issued, both left open by a cut on a run pinned to classic: the runner\'s pickup runs no handler and writes nothing, twice, with the pin on job.json or in the checkpoint alone; once an Abort took the job off its stop, neither a finalization nor a pickup finalizes them', async () => {
  for (const mirrored of [true, false]) {
    const { current, side, ran, closed } = await pinnedRetry(mirrored);
    const files = await jobFiles(current);
    for (const pickup of ['the first pickup', 'a second pickup']) {
      await asRunner(current.dir, () => side.reconcile());
      assert.deepEqual([ran, await jobFiles(current)], [[], files], `mirrored: ${mirrored}, ${pickup}`);
    }
    await current.core.transition(await jobNow(current), 'aborted', 'abort');
    const aborted = await jobFiles(current);
    for (const [step, run] of [['the finalization', () => side.finalize()], ['a pickup', () => side.recover()], ['its finalization', () => side.finalize()]] as const) {
      await asRunner(current.dir, run);
      assert.deepEqual([ran, await closed(), await jobFiles(current)], [[], [false, false, false], aborted], `mirrored: ${mirrored}, aborted: ${step}`);
    }
  }
});

test('on a run pinned to classic the runner still finalizes a command that no answer issued, and an answer with its command once a Guard Fix of its MR preparation was launched', async () => {
  for (const mirrored of [true, false]) {
    for (const [made, finalized] of [[{ stop: 'e2e_unavailable' }, [false, false, true]], [{ guardFix: 'answer' }, [true, true, true]], [{ guardFix: 'command' }, [true, true, true]]] as const) {
      // reconciled: the pickup of the open continuations first, which may finalize the command alone.
      for (const reconciled of [false, true]) {
        const { current, side, ran, closed } = await pinnedRetry(mirrored, made);
        await current.core.transition(await jobNow(current), 'aborted', 'abort');
        await asRunner(current.dir, async () => {
          await (reconciled ? side.reconcile() : undefined);
          await side.finalize();
        });
        assert.deepEqual([ran, await closed()], [[], finalized], `mirrored: ${mirrored}, reconciled: ${reconciled}, ${JSON.stringify(made)}`);
      }
    }
  }
});

test('a consumed answer cut before its command ran and picked up past the budget with cap_reached unbound: the native budget stop stays, no handler runs, and neither the answer\'s journal nor its command\'s is finalized, by the pickup, a later pickup or the runner\'s finalization; an answer whose command had moved the job on before that stop is finalized', async () => {
  // The answer given through the runner's side up to its restored stop (or only consumed: at the hold), then what of its command was
  // written: nothing, its declared decision staged or applied and not published, its stock journal staged or applied. held: the hold
  // sf serve put back over the restored stop. moved: its command carried out, then the native budget stop.
  type Cut = { at: 'hold' | 'restored' | 'held'; command: 'none' | 'declared staged' | 'declared applied' | 'stock staged' | 'stock applied'; moved?: true };
  const cuts: Cut[] = [
    { at: 'hold', command: 'none' }, { at: 'restored', command: 'none' }, { at: 'restored', command: 'declared staged' }, { at: 'restored', command: 'declared applied' },
    { at: 'restored', command: 'stock staged' }, { at: 'restored', command: 'stock applied' }, { at: 'held', command: 'stock applied' },
    { at: 'restored', command: 'declared applied', moved: true }, { at: 'restored', command: 'stock applied', moved: true },
  ];
  for (const { at, command, moved } of cuts) {
    const label = `${at}, ${command}${moved ? ', moved on' : ''}`;
    const current = await proposing([unavailable()], { infra: PROPOSE.infra }, { ...RETRY_ROUTED, limits: { iterations: null, cost_usd: 1, codex_tokens: null } });
    const [request] = current.requests;
    const store = await checkpointStore(current.ports, current.job);
    const key = `command:retry:${request!.origin.attempt}`;
    const ran: string[] = [];
    const run = (name: string) => async (job: Job): Promise<undefined> => void ran.push(`${name} at ${job.error?.code}`);
    const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { replay: run('replay'), retry: async () => void ran.push('native') });
    await asRunner(current.dir, async () => {
      await store.completeAttempt({ stepId: 'implement', attempt: (await store.load())!.position.attempt!, status: 'needs_human', findings: [] }, {});
      const { workflow } = (await store.snapshot())!.payload;
      if (at === 'hold') {
        const recorded = await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'retry', payload: null, reason: 'Again.', actor: 'user', at: STARTED });
        const checkpoint = (await store.load())!;
        await consumeAnswer(current.job, store, checkpoint, workflow, checkpoint.decision_requests![request!.id]!.request, 'retry', recorded.resolution.id, true);
      } else {
        await side.resolveDecision(await jobNow(current), { request: request!.id, head: null, action: 'retry', payload: null, reason: 'Again.', actor: 'user' });
        assert.equal((await jobNow(current)).error?.code, 'tests_unavailable', label);
      }
      const checkpoint = (await store.load())!;
      const evaluated = evaluateCommand(workflow, positionOf(checkpoint), 'retry', contextOf(checkpoint, Date.now(), undefined));
      assert.ok(evaluated.kind === 'decision');
      if (command.startsWith('stock')) {
        await store.stageContinuation(key, {
          action: 'retry', original_stop: { code: request!.stop_code, message: 'm' }, continued_at: null, route: 'workflow', decision: evaluated.decision, destination_attempt: null, intent: { iteration: 1, effects: [] },
        } as ContinuationRecord);
      }
      await (command.startsWith('declared') ? store.stageDecision(key, evaluated.decision) : undefined);
      await (command.endsWith('applied') ? store.applyDecision(key) : undefined);
      await store.amend((next) => ((next.usage.claude_usd.total = 1.25), true));
      const job = await jobNow(current);
      if (at === 'held') {
        await current.core.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: WAITING } });
      }
      if (moved) {
        // As the command leaves job.json: the declared decision's mark, or the last journaled write its handler made.
        const mark = command.startsWith('stock') ? { continuation_write: { continuation: key, effect: 'job_write:transition/preparing_mr/1' } } : { workflow_decision: key };
        await current.core.jobs.write({ ...job, ...mark, error: { code: 'workflow_cost_cap', message: 'm' } });
      }
    });
    const consumed = (await store.load())!.decision_requests![request!.id]!.consumed!;
    const kept = async (when: string): Promise<void> => {
      const [left, job] = [(await store.load())!, await jobNow(current)];
      const entry = left.decision_requests![request!.id]!;
      assert.deepEqual([ran, job.state, job.error?.code, job.workflow_superseded, left.superseded], [[], 'needs_human', 'workflow_cost_cap', undefined, undefined], `${label}: ${when}`);
      const open = moved ? 'string' : 'object';
      assert.deepEqual([entry.resolutions.map((each) => [each.id, each.actor]), entry.continued, typeof left.continuations![`decision:${consumed}`]!.continued_at], [[[consumed, 'user']], moved === true, open], `${label}: ${when}`);
      // A staged stock command nothing of which happened is dropped; an applied one stays, open.
      assert.deepEqual(Object.entries(left.continuations!).filter(([id]) => id === key).map(([, each]) => typeof each.continued_at), command === 'stock applied' ? [open] : [], `${label}: ${when}`);
    };
    const errors: unknown[] = [];
    const logged = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      await asRunner(current.dir, () => (moved ? side.finalize() : side.recover()));
      await kept('the first pickup');
      await asRunner(current.dir, () => side.finalize());
      await kept('the runner\'s finalization');
      const files = async (): Promise<unknown[]> => [await checkpointBytes(current), await readFile(join(current.dir, 'job.json')), await logsOf(current)];
      const before = await files();
      await asRunner(current.dir, async () => {
        await side.recover();
        await side.finalize();
      });
      await kept('a second pickup');
      assert.deepEqual(await files(), before, `${label}: a second pickup and its finalization write nothing`);
    } finally {
      console.error = logged;
    }
    assert.deepEqual(errors, [], label);
  }
});

// The job's iteration 1 reviewed clean by Claude, as the review round captured it: its verified
// result and the round's capture (the arbiter's latest Claude review reads both).
async function cleanRound(current: World): Promise<void> {
  const scrub = new Redactor({ cwd: '/work/app', env: {}, secrets: [] });
  const iterationDir = current.core.jobs.iterationDir('app', 'T-1', 1);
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

test('a batched Accept runs the native Accept\'s own checks before its Yes is recorded: a clean review whose acceptance of a marked path is gone since the freeze refuses the Yes in the Accept\'s words, no byte changed, nothing consumed; a committed Yes the pickup finds so stays unconsumed; at the Fix round limit and for a Skip the native rule holds as well', async () => {
  const marked = '.github/workflows/ci.yml';
  const churn: Made = { category: 'cap_reached', binding: 'caps', cause: { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: [] }, allowed: ['stop', 'accept'], proposal: { action: 'accept', payload: null }, stop: 'review_churn' };
  // An Accept command edge at the implement step's stop: the arbiter's Accept is routed, so its proposal stands.
  const current = await routed([churn], { facts: ['command_accept'], transitions: [{ id: 'accepted', from: { node: 'implement', status: 'needs_human' }, to: 'fix', when: { fact: 'command_accept', equals: true }, cap: 2 }] });
  const at = { started_at: STARTED, ended_at: STARTED };
  const review = (accepted: string[]) => current.core.jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', verdict: 'clean', summary: 'Read.', items: [], accepted_sensitive: accepted, cost_usd: 0.1, ...at });
  // The round's capture the arbiter's rules read (its Claude review clean), then the review and gate records the Accept reads.
  await cleanRound(current);
  await reviewed(current, 'clean');
  const meta = { iteration: 1, ...at, denials: [], changed_files: [], files: [{ path: marked, status: 'added', sensitive: 'undeclared', scope: 'none', additions: 1, deletions: 0 }], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null };
  await writeFile(join(current.core.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify(meta));
  await review([marked]);
  const runner = runnerOf(current);
  await freeze(current, runner.admission);
  const [batch] = await batchesOf(current);
  assert.deepEqual([batch!.manual, batch!.members.map((member) => member.action)], [false, ['accept']], 'the path accepted at the freeze: admitted');
  // The review no longer accepts the marked path: the native Accept's refusal, before anything is written.
  await review([]);
  const refusal = `sf accept needs a clean Claude review of the last iteration (1); it does not accept the undeclared sensitive path(s) ${marked}.`;
  const bytes = await checkpointBytes(current);
  await assert.rejects(yesThroughRunner(current, batch!.id), refusedWith('invalid_state', refusal));
  assert.deepEqual([await checkpointBytes(current), await memberState(current, batch!.id), (await jobNow(current)).error?.code], [bytes, { receipt: null, consumed: false, resolutions: 0 }, DECISION_REQUESTED]);
  // A Yes committed and cut before its consumption: the pickup admits it again and leaves it.
  const store = await checkpointStore(current.ports, current.job);
  await asRunner(current.dir, () => store.answerDecisionBatch(batch!.id, 'yes', STARTED));
  const committed = (await store.load())!;
  const going = counted();
  const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { retry: going.retry, admit: runner.admission });
  await asRunner(current.dir, () => side.reconcile());
  const left = (await store.load())!;
  assert.deepEqual([await memberState(current, batch!.id), left.position, left.counters, left.continuations ?? {}, going.calls], [{ receipt: 'yes', consumed: false, resolutions: 1 }, committed.position, committed.counters, committed.continuations ?? {}, []]);
  // The native rule in its other states: a Skip is refused alike; at the Fix round limit no clean review is needed.
  const job = await jobNow(current);
  await assert.rejects(Promise.resolve(runner.admission({ ...job, error: { code: 'simplify_offered', message: 'm' } }, { kind: 'accept' })), refusedWith('invalid_state', refusal));
  await runner.admission({ ...job, error: { code: 'iteration_limit', message: 'm' } }, { kind: 'accept' });
});

test('a batched rerun that brings the stock template\'s round again is admitted by the going on\'s own checks on the ledger, refused in its words when the worktree is gone, no byte changed; a proposed settlement there is frozen manual, none asked; on a ledger that holds the user\'s Fix those checks go the Fix\'s way, which needs no worktree but the workspace', async () => {
  const settles = { action: 'settle_findings', payload: MUST_FIX_BOTH };
  const asked: Array<[string, string[]]> = [];
  for (const [proposal, manual] of [[RERUN, false], [settles, true]] as const) {
    const given = await stock([dispute(proposal)]);
    await freeze(given, (_job, request) => void (request.kind === 'go_on' && asked.push([proposal.action, request.ledger.map((each) => each.status)])));
    assert.equal((await batchesOf(given))[0]!.manual, manual, proposal.action);
  }
  assert.deepEqual(asked, [['rerun', ['contested', 'contested']]]);
  const current = await stock([dispute(RERUN)]);
  // Not yet asked in a Fix of this iteration: settled to fix, they make the user's Fix (userFixItems).
  const ledger = (await current.core.jobs.readLedger('app', 'T-1')).map((each) => ({ ...each, asked: 0 }));
  await current.core.jobs.writeLedger('app', 'T-1', ledger);
  await freeze(current);
  const [batch] = await batchesOf(current);
  await rm(current.job.worktree!, { recursive: true });
  const unknown = async (name: string): Promise<Workspace> => {
    throw new FactoryError('workspace_unknown', `No workspace ${name}.`);
  };
  const files = await jobFiles(current);
  await assert.rejects(yesThroughRunner(current, batch!.id, unknown), refusedWith('worktree_missing', 'The worktree of app/T-1 is missing; sf reset the ticket and start again.'));
  const settled = settleItems(ledger, MUST_FIX_BOTH as SettleItem[], 'Both are real.', STARTED);
  assert.ok(typeof settled !== 'string');
  await assert.rejects(goingOnAdmitted(current, settled.ledger, unknown), refusedWith('workspace_unknown', 'No workspace app.'));
  assert.deepEqual([await jobFiles(current), await memberState(current, batch!.id)], [files, { receipt: null, consumed: false, resolutions: 0 }]);
});

// The going on's own checks (TurnsPart.admitGoOn through the runner's Admit) on the ledger given, the job back at its saved stop.
const goingOnAdmitted = async (current: Proposing, ledger: LedgerEntry[], resolve: (name: string) => Promise<Workspace>): Promise<void> =>
  runnerOf(current, resolve).admission({ ...(await jobNow(current)), error: { code: 'escalated', message: 'm' } }, { kind: 'go_on', ledger });

test('takeover after a committed Yes admits its last continuation again before consuming it, at either pickup (reconcile, recover): a Retry whose review is no longer clean, a rerun that brings the stock round again whose worktree is gone, stay unconsumed with their receipt; admitted again, carried out once', async () => {
  const side = (current: Proposing, going: ReturnType<typeof counted>) => new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, { retry: going.retry, admit: runnerOf(current).admission });
  const committed = async (current: Proposing): Promise<string> => {
    await freeze(current);
    const [batch] = await batchesOf(current);
    assert.equal(batch!.manual, false);
    await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).answerDecisionBatch(batch!.id, 'yes', STARTED));
    return batch!.id;
  };
  for (const entry of ['reconcile', 'recover'] as const) {
    // A Retry committed with a clean review, its review rewritten with a major finding before the pickup.
    const retry = await routed([unavailable({ action: 'retry', payload: null })]);
    await reviewed(retry, 'clean');
    const retried = await committed(retry);
    await reviewed(retry, 'major');
    const going = counted();
    await asRunner(retry.dir, () => side(retry, going)[entry]());
    assert.deepEqual([await memberState(retry, retried), going.calls], [{ receipt: 'yes', consumed: false, resolutions: 1 }, []], `retry, ${entry}`);
    // A rerun whose worktree is gone: left; the worktree back, consumed and carried out once.
    const rerun = await stock([dispute(RERUN)]);
    const rerunBatch = await committed(rerun);
    await rm(rerun.job.worktree!, { recursive: true });
    await asRunner(rerun.dir, () => side(rerun, going)[entry]());
    assert.deepEqual([await memberState(rerun, rerunBatch), going.calls], [{ receipt: 'yes', consumed: false, resolutions: 1 }, []], `rerun, ${entry}`);
    await mkdir(rerun.job.worktree!, { recursive: true });
    await asRunner(rerun.dir, () => side(rerun, going)[entry]());
    assert.deepEqual([await memberState(rerun, rerunBatch), going.calls], [{ receipt: 'yes', consumed: true, resolutions: 1 }, []], `rerun again, ${entry}`);
    await roundEntered(rerun, entry);
    const files = await jobFiles(rerun);
    await asRunner(rerun.dir, () => side(rerun, going).reconcile());
    assert.deepEqual(await jobFiles(rerun), files, `carried out once, ${entry}`);
  }
});

// A dispute in a job whose worktree is a Git worktree on its branch of the workspace's checkout, the Task file there
// referring to an image that does not exist; admitted: the going on's own checks on the ledger that a settlement of
// both findings to fix leaves, which makes the user's Fix.
async function fixWorld(): Promise<{ current: Proposing; admitted: () => Promise<void>; head: () => string }> {
  const current = await proposing([dispute()]);
  const settled = settleItems((await current.core.jobs.readLedger('app', 'T-1')).map((each) => ({ ...each, asked: 0 })), MUST_FIX_BOTH as SettleItem[], 'Both are real.', STARTED);
  assert.ok(typeof settled !== 'string');
  const checkout = join(current.root, 'checkout');
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  await mkdir(join(checkout, '.software-factory'), { recursive: true });
  await writeFile(join(checkout, '.software-factory', 'T-1.md'), `${task('T-1', 'Fix')}\n![](T-1/1.png)\n`);
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '-q', '-m', 'init');
  git(checkout, 'branch', 'T-1-x');
  await rm(current.job.worktree!, { recursive: true });
  git(checkout, 'worktree', 'add', '-q', current.job.worktree!, 'T-1-x');
  const workspace = { name: 'app', readCheckout: checkout, workCheckout: checkout } as unknown as Workspace;
  return { current, admitted: () => goingOnAdmitted(current, settled.ledger, async () => workspace), head: () => git(current.job.worktree!, 'rev-parse', '--abbrev-ref', 'HEAD').trim() };
}

test('the going on\'s Fix admission reads Git only: a detached worktree the Fix would switch back first is unproved, and stays detached; on its branch it is admitted; a fresh fix round whose Task refers to an image that is gone is refused attachment_invalid; none changes a byte', async () => {
  const detached = await fixWorld();
  git(detached.current.job.worktree!, 'switch', '-q', '--detach');
  const files = await jobFiles(detached.current);
  await assert.rejects(detached.admitted(), refusedWith('decision_batch_stale'));
  assert.deepEqual([detached.head(), await jobFiles(detached.current)], ['HEAD', files]);
  // On its branch: admitted.
  const onBranch = await fixWorld();
  await onBranch.admitted();
  assert.equal(onBranch.head(), 'T-1-x');
  // A fresh fix round: its Task's images resolved as the Fix resolves them.
  const fresh = await fixWorld();
  await fresh.current.core.jobs.write({ ...(await jobNow(fresh.current)), fix_session: 'fresh' });
  const before = await jobFiles(fresh.current);
  await assert.rejects(fresh.admitted(), (error: unknown) => error instanceof FactoryError && error.code === 'attachment_invalid');
  assert.deepEqual(await jobFiles(fresh.current), before);
});

test('a declared workflow continuation beside an unanswered request is frozen manual (its publication would leave that request unanswerable): Yes through the runner is stale with no byte changed; the job stays at decision_requested and the unanswered request takes the user\'s own answer', async () => {
  const current = await routed([dispute(RERUN), dispute()], ROUTED);
  await freeze(current);
  const [batch] = await batchesOf(current);
  const [proposed, unanswered] = current.requests;
  assert.deepEqual([batch!.manual, batch!.members.map((member) => member.request_id)], [true, [proposed!.id]]);
  const bytes = await checkpointBytes(current);
  await assert.rejects(yesThroughRunner(current, batch!.id), refusedWith('decision_batch_stale'));
  assert.deepEqual([await checkpointBytes(current), (await jobNow(current)).state, (await jobNow(current)).error?.code], [bytes, 'needs_human', DECISION_REQUESTED]);
  assert.deepEqual((await listDecisions(current.ports, await jobNow(current))).map((each) => each.id).sort(), byRequestId(current.requests));
  const answer = { request: unanswered!.id, head: null, action: 'rerun', payload: null, reason: 'By hand.', actor: 'user' };
  const resolved = await asRunner(current.dir, () => current.core.locked(async () => resolveDecision(current.ports, counted(), await jobNow(current), answer)));
  assert.equal(resolved.result.request_id, unanswered!.id);
});

test('the pickup checks each confirmed member again before applying it: evidence changed after the Yes commit stops the replay at the first member (nothing consumed or applied, the cursor and the ledger as they were); the exact repeat is still its receipt, through sf serve and through the runner', async () => {
  const current = await routed([dispute(RERUN), dispute(RERUN)], ROUTED);
  const batch = await frozenEarlier(current);
  assert.equal(batch.members.length, 2);
  const store = await checkpointStore(current.ports, current.job);
  await asRunner(current.dir, () => store.answerDecisionBatch(batch.id, 'yes', STARTED));
  await writeFile(join(current.dir, current.requests[0]!.evidence[0]!.path), '{"changed":true}\n');
  const before = (await store.load())!;
  const ledger = await current.core.jobs.readLedger('app', 'T-1');
  const going = counted();
  await asRunner(current.dir, () => pickupSide(current, going).reconcile());
  const after = (await store.load())!;
  assert.deepEqual([after.position, after.decisions.pending, going.calls], [before.position, before.decisions.pending, []]);
  assert.deepEqual(batch.members.map((member) => after.decision_requests![member.request_id]!.consumed), [null, null]);
  assert.deepEqual(await current.core.jobs.readLedger('app', 'T-1'), ledger);
  const receipt = { batch_id: batch.id, answer: 'yes', answered_at: STARTED };
  assert.deepEqual(await recordedReceipt(current.ports, await jobNow(current), batch.id, 'yes'), receipt);
  assert.deepEqual(await yesThroughRunner(current, batch.id), receipt);
  assert.deepEqual(batch.members.map((member) => after.decision_requests![member.request_id]!.consumed), [null, null]);
});

// A dispute over one ledger entry, the arbiter's must_fix of it proposed.
const settleOne = (id: string): Made => ({
  category: 'reviewer_dispute', binding: 'disputes', cause: { kind: 'dispute', code: 'review_disputed', ledger_ids: [id] }, allowed: ['settle_findings', 'rerun_review'], required: [id],
  proposal: { action: 'settle_findings', payload: [{ id, choice: 'must_fix' }] },
});
const SETTLE_ROUTED = { facts: ['command_settle'], transitions: [{ id: 'settled', from: { node: 'implement', status: 'needs_human' }, to: 'fix', when: { fact: 'command_settle', equals: true }, cap: 2 }] };
const settleEvents = async (current: Proposing): Promise<string[]> =>
  (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"settle"')).map((line) => JSON.parse(line) as Record<string, unknown>).filter((record) => record.action === 'settle').map((record) => String(record.id)).sort();

test('the pickup\'s checks account for a confirmed settlement a cut left applied in the ledger: its own write does not refuse it; it is carried out once, one settle event per entry', async () => {
  const current = await routed([dispute({ action: 'settle_findings', payload: MUST_FIX_BOTH })], SETTLE_ROUTED);
  await freeze(current);
  const [batch] = await batchesOf(current);
  assert.deepEqual([batch!.manual, batch!.members.length], [false, 1]);
  const store = await checkpointStore(current.ports, current.job);
  // The Yes committed, the member's ledger written, then the cut.
  await asRunner(current.dir, async () => {
    const answered = await store.answerDecisionBatch(batch!.id, 'yes', STARTED);
    await settleMember(current.ports, await jobNow(current), confirmedResolution(answered.batch, answered.batch.members[0]!, (await store.load())!.decision_requests)!);
  });
  await asRunner(current.dir, () => pickupSide(current, counted()).recover());
  const { consumed, continued } = (await store.load())!.decision_requests![batch!.members[0]!.request_id]!;
  assert.deepEqual([continued, (await store.load())!.decisions.applied.filter((id) => id === `decision:${consumed}`).length], [true, 1]);
  assert.deepEqual((await current.core.jobs.readLedger('app', 'T-1')).map((each) => [each.id, each.status]), [['R1', 'user_fix'], ['R2', 'user_fix']]);
  assert.deepEqual(await settleEvents(current), ['R1', 'R2']);
  await tookEdge(current);
});

test('a proposed settlement is checked again by the arbiter\'s written rules: an entry turned nit while still contested drops it from the freeze; once frozen, the change makes Yes stale with no byte changed, and the batch shows stale', async () => {
  const nit = async (current: Proposing) => current.core.jobs.writeLedger('app', 'T-1', (await current.core.jobs.readLedger('app', 'T-1')).map((each) => (each.id === 'R1' ? { ...each, severity: 'nit' as const } : each)));
  const early = await routed([dispute({ action: 'settle_findings', payload: MUST_FIX_BOTH })], SETTLE_ROUTED);
  await nit(early);
  await freeze(early);
  assert.deepEqual(await batchesOf(early), []);
  const late = await routed([dispute({ action: 'settle_findings', payload: MUST_FIX_BOTH })], SETTLE_ROUTED);
  await freeze(late);
  const [batch] = await batchesOf(late);
  assert.equal(batch!.manual, false);
  await nit(late);
  const bytes = await checkpointBytes(late);
  await assert.rejects(confirm(late, batch!.id, 'yes'), refusedWith('decision_batch_stale'));
  assert.deepEqual(await checkpointBytes(late), bytes);
  assert.deepEqual((await readWorkflowConfirmation(late.core.jobs, await jobNow(late)))?.batches.map((each) => each.disposition), ['stale']);
});

test('a proposal whose array the offer takes in another order is kept as proposed: a reversed settlement joins the batch exactly so and Yes settles both, live and replayed after a cut; a reversed selection of the last review\'s comments too', async () => {
  const reversed = [{ id: 'R2', choice: 'must_fix' }, { id: 'R1', choice: 'must_fix' }];
  for (const cut of [false, true]) {
    const current = await routed([dispute({ action: 'settle_findings', payload: reversed })], SETTLE_ROUTED);
    await freeze(current);
    const [batch] = await batchesOf(current);
    assert.deepEqual([batch!.manual, batch!.members[0]!.payload], [false, reversed], `cut: ${cut}`);
    const going = counted();
    if (cut) {
      await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).answerDecisionBatch(batch!.id, 'yes', STARTED));
      await asRunner(current.dir, () => pickupSide(current, going).reconcile());
    } else {
      await confirm(current, batch!.id, 'yes', going);
    }
    assert.deepEqual([(await current.core.jobs.readLedger('app', 'T-1')).map((each) => each.status), going.calls], [['user_fix', 'user_fix'], cut ? [] : ['publish']], `cut: ${cut}`);
    await tookEdge(current, `cut: ${cut}`);
  }
  // The last review's two change requests, selected C2 then C1.
  const arbitration = { actions: ['select_comments'], disputed_vendors: { claude: 'judge_x', codex: 'judge_c' } };
  const reply = { decision: 'resolve' as const, action: 'select_comments', payload: ['C2', 'C1'], reason: 'Both are change requests.', assessments: [] };
  const world = await triageWorld(roots, { comments: { ...TRIAGE_BINDING.comments, mode: 'propose', arbitration } });
  const { job } = await holdTriage(world, [{ path: 'src/a.ts', line: 7, text: 'Validate input', kind: 'change' }, { path: 'src/b.ts', line: 3, text: 'Check the bounds', kind: 'change' }]);
  const store = await checkpointStore(world.ports, job);
  const session = async () => ({ ok: true as const, reply, usage: { codex_tokens: 100 }, model: 'gpt-x', startedAt: STARTED, endedAt: STARTED });
  const arbiter = new WorkflowArbiter(world.ports, { session, send: async () => ({ desktop: 'off' as const, ntfy: 'off' as const }), bwrapPath: '/usr/bin/bwrap', checkouts: async () => [] });
  const calls: string[] = [];
  const resolveAs = (answer: Parameters<typeof resolveDecision>[3], grant: Parameters<typeof resolveDecision>[4]) => world.ports.locks.locked(() => resolveDecision(world.ports, triageContinuations(calls), job, answer, grant));
  assert.equal(await asRunner(world.dir, () => arbiter.arbitrate(job, resolveAs)), 'proposed');
  await asRunner(world.dir, async () => freezeDecisionBatches(world.ports, (await world.core.jobs.read('app', 'T-1'))!, admitAll));
  const [selection] = Object.values((await store.load())!.decision_batches ?? {});
  assert.deepEqual([selection!.manual, selection!.members[0]!.payload], [false, ['C2', 'C1']]);
  await asRunner(world.dir, async () => confirmBatch(world.ports, triageContinuations(calls), (await world.core.jobs.read('app', 'T-1'))!, { kind: 'confirm_decision_batch', batch: selection!.id, answer: 'yes', actor: 'user' }, admitAll));
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.includes('C1 `src/a.ts:7`') && calls[0]!.includes('C2 `src/b.ts:3`'), calls[0]);
});

// The user's own answer to one request through the job's runner (sf decision resolve), on its current head.
async function answerThroughRunner(current: Proposing, request: WorkflowDecisionRequestV1, action: string, payload: unknown): Promise<unknown> {
  const head = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![request.id]!.head;
  return asRunner(current.dir, () => runnerOf(current).apply({ kind: 'resolve_decision', request: request.id, head, action, payload, reason: 'By hand.', actor: 'user' }));
}

// Manual siblings answered one by one through the runner: the first recorded alone (the job held at its
// decision stop, nothing consumed, advanced or pinned, both still answerable), the second carrying out
// the compatible continuation: the first's settlement applied in place, the second's settlement taken by
// the declared settle edge into the Fix, on the workflow.
async function answerSiblings(current: Proposing, first: [WorkflowDecisionRequestV1, string, unknown], second: [WorkflowDecisionRequestV1, string, unknown], label: string): Promise<void> {
  const store = await checkpointStore(current.ports, current.job);
  const ledger = await current.core.jobs.readLedger('app', 'T-1');
  await answerThroughRunner(current, ...first);
  const held = await jobNow(current);
  const recorded = (await store.load())!.decision_requests![first[0].id]!;
  assert.deepEqual([held.state, held.error?.code, held.workflow_superseded, recorded.head !== null, recorded.consumed, (await store.load())!.position.stepId], ['needs_human', DECISION_REQUESTED, undefined, true, null, 'implement'], label);
  assert.deepEqual([(await listDecisions(current.ports, held)).map((each) => each.id).sort(), await current.core.jobs.readLedger('app', 'T-1')], [byRequestId([first[0], second[0]]), ledger], label);
  await answerThroughRunner(current, ...second);
  const after = (await store.load())!;
  const job = await jobNow(current);
  assert.deepEqual([first[0], second[0]].map((request) => [after.decision_requests![request.id]!.consumed !== null, after.decision_requests![request.id]!.continued]), [[true, true], [true, true]], label);
  assert.deepEqual([(await current.core.jobs.readLedger('app', 'T-1')).map((each) => [each.id, each.status]), after.position.stepId, job.workflow_superseded, after.superseded], [[['R1', 'user_fix'], ['R2', 'user_fix']], 'fix', undefined, undefined], label);
  assert.deepEqual([await settleEvents(current), await listDecisions(current.ports, job)], [['R1', 'R2'], []], label);
}

test('manual siblings of an incompatible set stay answerable until both are answered, each answer through the runner recorded by itself; the last one carries out the compatible continuation once, on the workflow', async () => {
  // Two reruns no edge routes, so the set is frozen manual.
  const current = await routed([{ ...settleOne('R1'), proposal: RERUN }, { ...settleOne('R2'), proposal: RERUN }], SETTLE_ROUTED);
  await freeze(current);
  const [batch] = await batchesOf(current);
  assert.equal(batch!.manual, true);
  const [first, second] = current.requests;
  await answerSiblings(current, [first!, 'settle_findings', [{ id: 'R1', choice: 'must_fix' }]], [second!, 'settle_findings', [{ id: 'R2', choice: 'must_fix' }]], 'incompatible');
});

test('the members of a batch answered No stay answerable until both are answered, each answer through the runner recorded by itself; the last one carries out the compatible continuation once, on the workflow; two answers that each run their own command are refused with nothing recorded', async () => {
  const current = await routed([settleOne('R1'), settleOne('R2')], SETTLE_ROUTED);
  const batch = await frozenEarlier(current);
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).answerDecisionBatch(batch.id, 'no', STARTED));
  const [first, second] = current.requests;
  await answerSiblings(current, [first!, 'settle_findings', [{ id: 'R1', choice: 'must_fix' }]], [second!, 'settle_findings', [{ id: 'R2', choice: 'must_fix' }]], 'after No');
  // An urgent Retry and a Stop beside each other: the Stop carried out alone at once; a Retry beside a held Retry is refused.
  const twoRetries = await routed([unavailable(), unavailable()]);
  const [one, two] = twoRetries.requests;
  await answerThroughRunner(twoRetries, one!, 'retry', null);
  const bytes = await checkpointBytes(twoRetries);
  await assert.rejects(answerThroughRunner(twoRetries, two!, 'retry', null), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && error.message.startsWith('More than one of the answers at this stop runs its own command'));
  assert.deepEqual([await checkpointBytes(twoRetries), (await jobNow(twoRetries)).error?.code], [bytes, DECISION_REQUESTED]);
  await answerThroughRunner(twoRetries, two!, 'stop', null);
  assert.equal((await jobNow(twoRetries)).state, 'aborted');
});

const fixOf = (id: string) => [{ id, choice: 'must_fix' }];
// An answer recorded as its request's head, nothing carried out (a runner cut right after it).
async function recordOnly(current: Proposing, request: WorkflowDecisionRequestV1, action: string, payload: unknown, actor: 'user' | 'arbiter' = 'user'): Promise<WorkflowDecisionResolution> {
  const store = await checkpointStore(current.ports, current.job);
  const head = (await store.load())!.decision_requests![request.id]!.head;
  return asRunner(current.dir, async () => (await store.resolveDecisionRequest({ requestId: request.id, priorHead: head, action, payload, actor, at: STARTED, reason: 'Cut.' })).resolution);
}
const headOf = async (current: Proposing, request: WorkflowDecisionRequestV1): Promise<WorkflowDecisionResolution> => {
  const entry = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![request.id]!;
  return entry.resolutions.find((each) => each.id === entry.head)!;
};
// Two settling siblings, their set frozen manual, the first answered through the runner (held).
async function heldSettlements(): Promise<{ current: Proposing; first: WorkflowDecisionRequestV1; second: WorkflowDecisionRequestV1 }> {
  const current = await routed([settleOne('R1'), settleOne('R2')], SETTLE_ROUTED);
  await freeze(current);
  assert.deepEqual((await batchesOf(current)).map((batch) => batch.manual), [true]);
  const [first, second] = current.requests;
  await answerThroughRunner(current, first!, 'settle_findings', fixOf('R1'));
  return { current, first: first!, second: second! };
}
// Both siblings consumed and carried out once: R1 and R2 user_fix with one settle event each, the declared settle edge taken into the Fix, on the workflow.
async function carriedOnce(current: Proposing, label: string): Promise<void> {
  const after = (await (await checkpointStore(current.ports, current.job)).load())!;
  const job = await jobNow(current);
  assert.deepEqual(current.requests.map((request) => [after.decision_requests![request.id]!.consumed !== null, after.decision_requests![request.id]!.continued]), [[true, true], [true, true]], label);
  assert.deepEqual([(await current.core.jobs.readLedger('app', 'T-1')).map((each) => [each.id, each.status]), after.position.stepId, job.workflow_superseded, after.superseded], [[['R1', 'user_fix'], ['R2', 'user_fix']], 'fix', undefined, undefined], label);
  assert.deepEqual([await settleEvents(current), await listDecisions(current.ports, job)], [['R1', 'R2'], []], label);
}

// A settlement answer through the job's runner with the head and reason given (a stale or repeated answer).
const settleAs = (current: Proposing, request: WorkflowDecisionRequestV1, head: string | null, id: string, reason: string): Promise<unknown> =>
  asRunner(current.dir, () => runnerOf(current).apply({ kind: 'resolve_decision', request: request.id, head, action: 'settle_findings', payload: fixOf(id), reason, actor: 'user' }));

test('manual siblings whose carry-out a cut left after an in-place settlement\'s ledger write stay at their decision stop: the same answer given again, the last one, the one applied on its current head or its exact repeat, finishes it once (one settle event per entry); changing the applied answer, or giving it on a stale head that repeats no recorded answer, is refused with no byte changed', async () => {
  for (const again of ['last', 'applied', 'receipt'] as const) {
    const { current, first, second } = await heldSettlements();
    // The second answer recorded, the first's settlement applied in place (its ledger and event), then the cut.
    const other = await recordOnly(current, second, 'settle_findings', fixOf('R2'));
    const applied = await headOf(current, first);
    await asRunner(current.dir, async () => settleMember(current.ports, await jobNow(current), applied));
    assert.deepEqual([(await jobNow(current)).error?.code, await settleEvents(current), applied.prior_head, applied.reason], [DECISION_REQUESTED, ['R1'], null, 'By hand.'], again);
    const bytes = await jobFiles(current);
    await assert.rejects(answerThroughRunner(current, first, 'rerun', null), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && error.message.startsWith('This request\'s answer is already applied'));
    assert.deepEqual(await jobFiles(current), bytes, again);
    // The applied answer on a head that is not the request's (the other request's) or on its recorded prior head with another reason: no receipt of it.
    for (const [head, reason] of [[other.id, 'By hand.'], [null, 'Another reason.']] as const) {
      await assert.rejects(settleAs(current, first, head, 'R1', reason), refusedWith('decision_head_conflict', 'The decision request was answered meanwhile; list it again and answer its current head.'));
      assert.deepEqual(await jobFiles(current), bytes, `${again}: ${head} ${reason}`);
    }
    if (again === 'receipt') {
      const result = await settleAs(current, first, null, 'R1', 'By hand.') as { resolution_id: string };
      assert.equal(result.resolution_id, applied.id);
    } else {
      await (again === 'last' ? answerThroughRunner(current, second, 'settle_findings', fixOf('R2')) : answerThroughRunner(current, first, 'settle_findings', fixOf('R1')));
    }
    await carriedOnce(current, again);
  }
});

test('manual siblings whose carry-out a cut left after the one write that consumes them (the leading answer with its journal, the other carried out in place) are finished by the pickup once; a second pickup changes nothing', async () => {
  const { current, first, second } = await heldSettlements();
  const lead = await recordOnly(current, second, 'settle_findings', fixOf('R2'));
  await asRunner(current.dir, async () => {
    const job = await jobNow(current);
    const inPlace = await headOf(current, first);
    await settleMember(current.ports, job, inPlace);
    const store = await checkpointStore(current.ports, job);
    await consumeAnswer(job, store, (await store.load())!, (await readWorkflowSnapshot(current.dir))!.workflow, second, 'settle_findings', lead.id, true, [{ request: first.id, resolution: inPlace.id }]);
  });
  const cut = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests!;
  assert.deepEqual([[cut[first.id]!.consumed !== null, cut[first.id]!.continued], [cut[second.id]!.consumed, cut[second.id]!.continued]], [[true, true], [lead.id, false]]);
  const going = counted();
  await asRunner(current.dir, () => pickupSide(current, going).reconcile());
  await carriedOnce(current, 'pickup');
  const bytes = await checkpointBytes(current);
  await asRunner(current.dir, () => pickupSide(current, going).reconcile());
  assert.deepEqual([await checkpointBytes(current), await settleEvents(current)], [bytes, ['R1', 'R2']]);
});

// A settle edge into the Fix and a review edge back to the Implementer: a settlement's and a rerun's routes differ.
const MIXED_ROUTED = {
  facts: ['command_settle', 'command_review'], transitions: [...SETTLE_ROUTED.transitions, { id: 'reviewed', from: { node: 'implement', status: 'needs_human' }, to: 'implement', when: { fact: 'command_review', equals: true }, cap: 2 }],
};

test('a rerun goes with other reruns only: a settlement and a rerun at one stop, in either order and with distinct declared routes, are refused at the last answer with no byte changed, both still answerable; two settlements take the settle edge, two reruns are carried out together by the last one\'s review edge', async () => {
  for (const [one, two] of [['rerun', 'settle_findings'], ['settle_findings', 'rerun']] as const) {
    const current = await routed([settleOne('R1'), settleOne('R2')], MIXED_ROUTED);
    await freeze(current);
    assert.deepEqual((await batchesOf(current)).map((batch) => batch.manual), [true]);
    const [first, second] = current.requests;
    const payload = (action: string, id: string) => (action === 'rerun' ? null : fixOf(id));
    await answerThroughRunner(current, first!, one, payload(one, 'R1'));
    const bytes = await checkpointBytes(current);
    await assert.rejects(answerThroughRunner(current, second!, two, payload(two, 'R2')), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && error.message.startsWith('A rerun of the review goes with other reruns only'));
    const held = await jobNow(current);
    assert.deepEqual([await checkpointBytes(current), held.error?.code, (await listDecisions(current.ports, held)).map((each) => each.id).sort()], [bytes, DECISION_REQUESTED, byRequestId([first!, second!])], one);
    // The second answered as the first was: carried out together.
    await answerThroughRunner(current, second!, one, payload(one, 'R2'));
    const after = (await (await checkpointStore(current.ports, current.job)).load())!;
    assert.deepEqual([first!, second!].map((request) => after.decision_requests![request.id]!.continued), [true, true], one);
    assert.deepEqual([(await current.core.jobs.readLedger('app', 'T-1')).map((each) => each.status), after.position.stepId, after.superseded],
      one === 'rerun' ? [['contested', 'contested'], 'implement', undefined] : [['user_fix', 'user_fix'], 'fix', undefined], one);
  }
});

// A Retry edge and a settle edge, both into the Fix.
const BOTH_ROUTED = { facts: [...RETRY_ROUTED.facts, ...SETTLE_ROUTED.facts], transitions: [...RETRY_ROUTED.transitions, ...SETTLE_ROUTED.transitions] };

test('a held native answer takes the workflow\'s Retry edge, never pinned, whichever actor\'s answer completes the set, the settlement beside it applied in place whether an edge routes it or not; where no edge routes the Retry (an earlier version recorded it), the answer that completes the set is refused before anything of either is written, and another answer still goes through', async () => {
  // The user's settlement completes the set, a held Retry of either actor leads it: a settle edge declared too, or none.
  for (const [actor, extra] of [['arbiter', BOTH_ROUTED], ['user', BOTH_ROUTED], ['user', RETRY_ROUTED]] as const) {
    const label = `${actor}, ${extra.facts.join()}`;
    const current = await routed([unavailable(), settleOne('R1')], extra);
    const [infra, disputed] = current.requests;
    const held = await recordOnly(current, infra!, 'retry', null, actor);
    await answerThroughRunner(current, disputed!, 'settle_findings', fixOf('R1'));
    await tookEdge(current, label);
    const after = (await (await checkpointStore(current.ports, current.job)).load())!;
    assert.deepEqual([after.decision_requests![infra!.id]!.consumed, after.decision_requests![disputed!.id]!.continued, after.decisions.last?.id], [held.id, true, `command:retry:${infra!.origin.attempt}`], label);
    assert.deepEqual([await ledgerNow(current), await settleEvents(current)], [['R1 user_fix', 'R2 contested'], ['R1']], label);
  }
  // No Retry edge: the set is refused as the Retry's, both requests left as they were; the Stop of one of them ends the job.
  for (const actor of ['arbiter', 'user'] as const) {
    const current = await routed([unavailable(), settleOne('R1')], SETTLE_ROUTED);
    const [infra, disputed] = current.requests;
    await recordOnly(current, infra!, 'retry', null, actor);
    await refusedUnrouted(current, 'Retry', () => answerThroughRunner(current, disputed!, 'settle_findings', fixOf('R1')), actor);
    assert.deepEqual((await listDecisions(current.ports, await jobNow(current))).map((each) => each.id).sort(), byRequestId(current.requests), actor);
    await answerThroughRunner(current, infra!, 'stop', null);
    assert.deepEqual([(await jobNow(current)).state, await ledgerNow(current)], ['aborted', ['R1 contested', 'R2 contested']], actor);
  }
  // The reverse: the user's held Retry led by the arbiter's settlement goes as the user's, by its edge, no native command run and no pin; with no edge it is refused so too.
  const settles = (request: WorkflowDecisionRequestV1) => ({ request: request.id, head: null, action: 'settle_findings', payload: fixOf('R1'), reason: 'Real.' });
  const reverse = await routed([unavailable(), settleOne('R1')], BOTH_ROUTED);
  const [userRetry, arbiterSettles] = reverse.requests;
  const held = await recordOnly(reverse, userRetry!, 'retry', null);
  assert.deepEqual(await arbiterAnswers(reverse, settles(arbiterSettles!)), []);
  await tookEdge(reverse);
  const led = (await (await checkpointStore(reverse.ports, reverse.job)).load())!;
  const retriedEntry = led.decision_requests![userRetry!.id]!;
  assert.deepEqual([retriedEntry.consumed, retriedEntry.resolutions.map((each) => each.actor), retriedEntry.continued], [held.id, ['user'], true]);
  assert.deepEqual([led.decision_requests![arbiterSettles!.id]!.resolutions.map((each) => each.actor), await ledgerNow(reverse)], [['arbiter'], ['R1 user_fix', 'R2 contested']]);
  const unrouted = await routed([unavailable(), settleOne('R1')], SETTLE_ROUTED);
  await recordOnly(unrouted, unrouted.requests[0]!, 'retry', null);
  await refusedUnrouted(unrouted, 'Retry', () => arbiterAnswers(unrouted, settles(unrouted.requests[1]!)), 'the arbiter\'s settlement');
});

test('two requests at one stop, neither answered: an answer with no route of its own is refused while the other request waits, nothing of it recorded; one with its edge, or a Stop, is taken there', async () => {
  const current = await routed([unavailable(), settleOne('R1')], SETTLE_ROUTED);
  const [infra, disputed] = current.requests;
  await refusedUnrouted(current, 'Retry', () => answerThroughRunner(current, infra!, 'retry', null));
  await refusedUnrouted(current, 'a new review', () => answerThroughRunner(current, disputed!, 'rerun', null));
  const unsettled = await routed([unavailable(), settleOne('R1')]);
  await refusedUnrouted(unsettled, 'this settlement', () => answerThroughRunner(unsettled, unsettled.requests[1]!, 'settle_findings', fixOf('R1')));
  for (const [each, request, action, payload] of [[current, disputed!, 'settle_findings', fixOf('R1')], [unsettled, unsettled.requests[0]!, 'retry', null]] as const) {
    assert.deepEqual((await listDecisions(each.ports, await jobNow(each))).map(({ head }) => head), [null, null], action);
    await answerThroughRunner(each, request, action, payload);
    // Recorded alone, nothing carried out.
    assert.deepEqual([(await headOf(each, request)).action, (await jobNow(each)).error?.code, await ledgerNow(each)], [action, DECISION_REQUESTED, ['R1 contested', 'R2 contested']]);
  }
  await answerThroughRunner(current, infra!, 'stop', null);
  assert.equal((await jobNow(current)).state, 'aborted');
});
const ledgerNow = async (current: Proposing): Promise<string[]> => (await current.core.jobs.readLedger('app', 'T-1')).map((each) => `${each.id} ${each.status}`);

test('on the stock template a rerun is the iteration\'s review round again; where the workflow does not enter the round from the cursor (moved on, its step not begun), it is refused before anything of it is recorded and stays answerable', async () => {
  const current = await stock([dispute()]);
  await asRunner(current.dir, async () => pickupSide(current, counted()).resolveDecision(await jobNow(current), { request: current.requests[0]!.id, head: null, action: 'rerun', payload: null, reason: 'Again.', actor: 'user' }));
  await roundEntered(current);
  const { consumed, continued } = (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![current.requests[0]!.id]!;
  assert.deepEqual([consumed !== null, continued], [true, true]);
  const moved = await stock([dispute()]);
  await asRunner(moved.dir, async () => {
    const store = await checkpointStore(moved.ports, moved.job);
    const source = positionOf((await store.load())!);
    await store.stageDecision('fixture:moved', { source, findings: [], iterationDelta: 0, kind: 'advance', to: 'review_round', rule: { kind: 'sequential' } });
    await store.applyDecision('fixture:moved');
  });
  await refusedUnrouted(moved, 'a new review', () => answerThroughRunner(moved, moved.requests[0]!, 'rerun', null));
  assert.deepEqual((await listDecisions(moved.ports, await jobNow(moved))).map((each) => each.id), [moved.requests[0]!.id]);
});

// A follow-up as an earlier version offered it on the stock template, no review edge taking its rerun: the job held at it.
async function offeredEarlier() {
  const current = await stock([dispute()]);
  const [request] = current.requests;
  const store = await checkpointStore(current.ports, current.job);
  const settle = { request: request!.id, action: 'settle_findings', payload: MUST_FIX_BOTH, actor: 'user' as const };
  // The dispute applied, corrected since, the correction's follow-up staged and holding the job.
  const { head, followUp } = await asRunner(current.dir, async () => {
    const applied = (await store.resolveDecisionRequest({ requestId: request!.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'Rerun.' })).resolution;
    await store.consumeDecisionResolution(request!.id, applied.id);
    await store.markDecisionContinued(request!.id);
    const correction = (await store.resolveDecisionRequest({ requestId: request!.id, priorHead: applied.id, action: settle.action, payload: settle.payload, actor: 'user', at: STARTED, reason: 'Both are real.' })).resolution;
    const { id: _id, evidence: _evidence, cause: _cause, ...rest } = request!;
    const cause = { kind: 'follow_up' as const, correction: correction.id, effect: `decision:${applied.id}`, inputs_sha256: canonicalSha256({ action: settle.action, payload: settle.payload }) };
    const { workspace, ticket, created_at, snapshot_digest, origin } = rest;
    const offered: WorkflowDecisionRequestV1 = {
      ...rest, id: requestId({ workspace, ticket, created_at, snapshot_digest, origin, cause }), cause, mode: 'human', offers: offersFor({ ...STOCK_DISPUTES, mode: 'human' } as DecisionBinding, ['rerun_review']), evidence: [], stop_message: 'The reviewers disagree.',
    };
    await store.stageDecisionRequest(offered);
    return { head: applied.id, followUp: offered };
  });
  return { current, store, settle, head, followUp };
}

test('a follow-up an earlier version offered where no review edge takes its rerun: the rerun is refused before anything of it is recorded, on the stock template too, whose review round a dispute\'s rerun brings again; a new correction puts the job back at the stop it saved', async () => {
  const { current, settle, head, followUp } = await offeredEarlier();
  await refusedUnrouted(current, 'a new review', () => answerThroughRunner(current, followUp, 'rerun', null));
  assert.deepEqual((await listDecisions(current.ports, await jobNow(current))).map((each) => each.id), [followUp.id]);
  await asRunner(current.dir, () => runnerOf(current).apply({ kind: 'resolve_decision', ...settle, head, reason: 'Again.' }));
  assert.deepEqual([(await jobNow(current)).error, await listDecisions(current.ports, await jobNow(current))], [{ code: 'escalated', message: 'The reviewers disagree.' }, []]);
});

test('a follow-up\'s rerun an earlier version consumed with no route, its runner cut right after the write that restored decision_follow_up: the pickup, twice, and the user\'s repeat, after them or first, put the job back at its decision stop, nothing started and no pin', async () => {
  for (const order of [['pickup', 'pickup', 'repeat'], ['repeat', 'pickup']] as const) {
    const { current, store, followUp } = await offeredEarlier();
    // Consumed in its journal, then the stop restored as its going on wrote it, and the cut.
    const consumed = await asRunner(current.dir, async () => {
      const { resolution } = await store.resolveDecisionRequest({ requestId: followUp.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: STARTED, reason: 'By hand.' });
      assert.equal(await consumeAnswer(current.job, store, (await store.load())!, (await store.snapshot())!.payload.workflow, followUp, 'rerun_review', resolution.id, true), undefined);
      const job = await jobNow(current);
      await withJournal(current.core.jobs, current.config.stateDir, job, `decision:${resolution.id}`, () => journaledJobWrite(current.core.jobs, 'restore_stop', { ...job, error: { code: 'decision_follow_up', message: job.error!.message } }));
      return resolution.id;
    });
    const cut = await jobNow(current);
    assert.deepEqual([cut.state, cut.error?.code, cut.continuation_write], ['needs_human', 'decision_follow_up', { continuation: `decision:${consumed}`, effect: 'job_write:restore_stop' }]);
    const [{ position }, ledger, log] = [(await store.load())!, await current.core.jobs.readLedger('app', 'T-1'), await logsOf(current)];
    const going = counted();
    for (const [index, step] of order.entries()) {
      const label = `${order.join(', ')}: ${index}`;
      await (step === 'pickup' ? asRunner(current.dir, () => pickupSide(current, going).recover())
        : assert.rejects(answerThroughRunner(current, followUp, 'rerun', null), refusedWith('invalid_state', noAnswerRoute({ workspace: 'app', ticket: 'T-1' }, 'rerun_review').message), label));
      const [job, checkpoint] = [await jobNow(current), (await store.load())!];
      const { consumed: kept, continued } = checkpoint.decision_requests![followUp.id]!;
      assert.deepEqual([job.state, job.error?.code, job.workflow_superseded, checkpoint.superseded, kept, continued], ['needs_human', DECISION_REQUESTED, undefined, undefined, consumed, false], label);
      assert.deepEqual([going.calls, checkpoint.position, await current.core.jobs.readLedger('app', 'T-1'), await logsOf(current)], [[], position, ledger, log], label);
    }
  }
});

// The arbiter's answer carried out by the runner's own dispatch, as its arbitration resolves it (the
// callback the dispatch kicks it with): the native commands run.
async function arbiterAnswers(current: Proposing, answer: Omit<Parameters<typeof resolveDecision>[3], 'actor'>): Promise<string[]> {
  let resolve: Parameters<WorkflowArbiter['kick']>[1] | undefined;
  const arbiter = { kick: (_job: unknown, given: typeof resolve) => void (resolve = given) } as unknown as WorkflowArbiter;
  const native: string[] = [];
  const classic = { idle: true, apply: async ({ kind }: { kind: string }) => void native.push(kind), resume: async () => undefined, recover: async () => undefined, stop: async () => undefined };
  const dispatch = new WorkflowDispatch(classic, pickupSide(current, counted()), jobEngine, () => jobNow(current), async () => assert.fail('no stock edge here'), arbiter);
  await asRunner(current.dir, async () => {
    await dispatch.recover();
    await resolve!({ ...answer, actor: 'arbiter' }, { recheck: async () => undefined, alongside: () => undefined });
  });
  return native;
}

test('a batch that mixes a rerun with a settlement is frozen manual, in either request-ID order and with distinct declared routes (a ledger entry asked below the current iteration): the review asked for would not run; Yes is stale with no byte changed', async () => {
  for (const rerunFirst of [true, false]) {
    const bare = (id: string): Made => {
      const { proposal: _proposal, ...made } = settleOne(id);
      return made;
    };
    const current = await routed([bare('R1'), bare('R2')], MIXED_ROUTED);
    // R1 and R2 asked in iteration 0, below the job's iteration 1.
    await current.core.jobs.writeLedger('app', 'T-1', (await current.core.jobs.readLedger('app', 'T-1')).map((each) => ({ ...each, asked: 0 })));
    // The first by request ID proposed the rerun (or the settlement), the second the other.
    const [low, high] = [...current.requests].sort((a, b) => (a.id < b.id ? -1 : 1));
    const rerunOn = rerunFirst ? low! : high!;
    const settleOn = rerunFirst ? high! : low!;
    const idOf = (request: WorkflowDecisionRequestV1): string => (request.cause as { ledger_ids: string[] }).ledger_ids[0]!;
    await asRunner(current.dir, async () => {
      const store = await checkpointStore(current.ports, current.job);
      await store.amend((next) => proposed(next, rerunOn, RERUN));
      await store.amend((next) => proposed(next, settleOn, { action: 'settle_findings', payload: fixOf(idOf(settleOn)) }));
    });
    await freeze(current);
    const [batch] = await batchesOf(current);
    assert.deepEqual([batch!.members.map((member) => member.action), batch!.manual], [rerunFirst ? ['rerun', 'settle_findings'] : ['settle_findings', 'rerun'], true], `rerun first: ${rerunFirst}`);
    const bytes = await checkpointBytes(current);
    const ledger = await current.core.jobs.readLedger('app', 'T-1');
    await assert.rejects(yesThroughRunner(current, batch!.id), refusedWith('decision_batch_stale'));
    assert.deepEqual([await checkpointBytes(current), await current.core.jobs.readLedger('app', 'T-1'), (await jobNow(current)).error?.code], [bytes, ledger, DECISION_REQUESTED], `rerun first: ${rerunFirst}`);
  }
});
