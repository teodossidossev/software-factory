// The hooks of a workflow (src/execution/workflow-hooks.ts, src/workflow-hook-checkpoint.ts,
// src/execution/workflow-hook-holds.ts, src/execution/workflow-dispatch-hooks.ts): the schema's
// registrations and references (aliases resolved, human and delivery steps refused), the script's
// safe read, the protocol and its bounds, receipts (provenance, staleness, duplicates, legacy
// checkpoints), the effective result, the durable stop and its request, its publication at pickup,
// and what the user may do there: Restart, Abort (the user's Stop, once), nothing else; the arbiter
// never takes it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { gatherFacts } from '../src/execution/workflow-arbiter.js';
import { runGuardedHook, type GuardedHook, type GuardedHookResult, type WorkflowCommandLaunch } from '../src/execution/workflow-command-launch.js';
import { holdDecisionLock, pickUpHeld, refusePendingDecision, restoreDecisionHold } from '../src/execution/workflow-decisions.js';
import { heldError } from '../src/execution/agent-holds.js';
import { WorkflowDispatch, type WorkflowSide } from '../src/execution/workflow-dispatch.js';
import { guardedTurn } from '../src/execution/agent-runs.js';
import type { AgentLaunch } from '../src/execution/workflow-agent-launch.js';
import { ALL_CAPABILITIES, builtinStop, runGuardedBuiltin } from '../src/execution/workflow-builtin-guards.js';
import { cancelAfterHooks, type Completion, completeHooked, completion, settleRanReviewers } from '../src/execution/workflow-dispatch-hooks.js';
import { settleRefused } from '../src/workflow-checkpoint-budget.js';
import { settleParkedRound } from '../src/execution/workflow-budget.js';
import { guardedStopMessage } from '../src/execution/workflow-guarded-decisions.js';
import type { TurnError } from '../src/turn-failure.js';
import type { WorkflowResult } from '../src/workflow-evaluator.js';
import { servePickup } from '../src/execution/workflow-dispatch-pickup.js';
import { checkpointStore, validateRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { guardedChange, HOOK_STOP_REFUSAL, hookReceiptProved, hookStopError, publishHalted, refuseAtHookStop, restartRecheck, settleHookStop } from '../src/execution/workflow-hook-holds.js';
import {
  AttemptHooks, HOOK_HELD, HOOK_IO_LIMIT, hookHold, hookInput, hookLaunch, type HookSite, parseHookOutput, readHookScript, runHooks, scriptSha256, verifyClaimHooks,
} from '../src/execution/workflow-hooks.js';
import { FactoryError } from '../src/errors.js';
import type { Job } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import type { Workspace } from '../src/registry.js';
import { canonicalResultPath } from '../src/review-result-store.js';
import { commandResult, type ReviewResult } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { checkCandidate } from '../src/workflow-arbiter.js';
import { parseCheckpoint } from '../src/workflow-checkpoint-schema.js';
import { requestId, requestSchema } from '../src/workflow-decision-records.js';
import { effectiveResult, HOOK_FAILED, HOOK_FAILED_MESSAGE, type HookReceiptV1, hookStopOf, receiptKey, receiptSha256 } from '../src/workflow-hook-checkpoint.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow, WorkflowError } from '../src/workflow.js';
import { HOOK_ID_PATTERN } from '../src/workflow-schema.js';
import { type IdleOutcome, ImplementerSession } from '../src/session.js';
import { bubblewrapStarts, BWRAP_CANNOT_START } from './support/fake-bwrap.js';
import { FAKE, newEnv, script } from './support/harness.js';
import { until } from './support/pause.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const STARTED = '2026-12-15T10:00:00.000Z';
const INFRA = { infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } } };
const LINT = '#!/bin/sh\necho \'{"schema_version":1}\'\n';
const sha = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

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

// The template of the hooks' world: a command step with before, during and after hooks, a parallel
// group of two command steps whose left child has an after hook, and the builtin commit. siblings:
// the right child's after hook too (right), and a second after hook of the left one (second, the
// same script registered as another hook).
type Siblings = { right?: boolean; second?: boolean };
function template(decisions: Record<string, unknown> | null, hooks: Record<string, unknown> = { lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 5000 } }, siblings: Siblings = {}): Record<string, unknown> {
  return {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { command: { kind: 'command', handler: 'command' }, builtin: { kind: 'builtin', handler: 'builtin' } },
      actions: { tests: { executor: 'command', handler: 'tests' }, commit: { executor: 'builtin', handler: 'commit' } }, commands: { tests: { setting: 'test_command' } },
      hooks: { ...hooks, ...(siblings.second === true ? { second: { script: 'lint', sha256: sha(LINT), timeout_ms: 5000 } } : {}) }, ...(decisions === null ? {} : { decisions }),
    },
    flow: {
      id: 'root', kind: 'sequential', children: [
        { id: 'run_tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [], hooks: { before: ['lint'], during: { started: ['lint'] }, after: ['lint'] } },
        { id: 'par', kind: 'parallel', children: [
          { id: 'left', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [], hooks: { after: siblings.second === true ? ['lint', 'second'] : ['lint'] } },
          { id: 'right', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [], ...(siblings.right === true ? { hooks: { after: ['lint'] } } : {}) },
        ] },
        { id: 'commit', executor: 'builtin', action: 'commit' },
      ],
    },
  };
}

type World = { core: Core; job: Job; dir: string; ports: WorkflowPorts; root: string; attempt: string };

// A workflow job in MR preparation on Core's ports, its snapshot frozen from template(), its settings
// root holding hooks/lint.sh, its checkpoint's cursor at an active attempt of the step given.
async function world(decisions: Record<string, unknown> | null = INFRA, at = 'run_tests', usageKeys: ReadonlyArray<'claude' | 'codex'> = [], siblings: Siblings = {}): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-hooks-'));
  roots.push(root);
  const config = { stateDir: join(root, 'state'), worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const core = new Core(config, async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  }, () => undefined, '', {});
  const worktree = join(root, 'wt');
  await mkdir(worktree, { recursive: true });
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree,
    prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 2, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  const payload: WorkflowSnapshotV1 = {
    schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template(decisions, undefined, siblings))).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null },
  };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  await mkdir(join(root, 'config', 'hooks'), { recursive: true });
  await writeFile(join(root, 'config', 'hooks', 'lint.sh'), LINT);
  const ports = { store: core, locks: core, settings: core };
  const attempt = await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    await store.initialize({ stepId: at, attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    const begun = await store.beginAttempt({ stepId: at, attempt: null, iterations: 2, edgeUses: {} }, STARTED, usageKeys);
    return begun.position.attempt!;
  });
  return { core, job, dir, ports, root: join(root, 'config'), attempt };
}

// A fake guarded run: the stdout given (or a result of another kind), the stdin it got kept.
function fakeRun(answer: string | Buffer | GuardedHookResult, seen: Buffer[] = []): (launch: WorkflowCommandLaunch, hook: GuardedHook) => Promise<GuardedHookResult> {
  return async (_launch, hook) => {
    seen.push(hook.stdin);
    if (typeof answer === 'object' && !Buffer.isBuffer(answer)) {
      return answer;
    }
    return { kind: 'exited', exit_code: 0, timed_out: false, stdout: Buffer.from(answer), stderr: Buffer.alloc(0) };
  };
}

// The hook site of the world's step at its attempt, the guarded run given.
async function site(current: World, run: HookSite['run'], stepId = 'run_tests', attempt = current.attempt, signal = new AbortController().signal): Promise<HookSite> {
  const recovery = await validateRecovery(current.ports, current.job);
  return {
    workflow: recovery.snapshot.payload.workflow, snapshotDigest: recovery.snapshot.digest, stepId, attempt, iterations: 2, job: current.job, store: recovery.store, ports: current.ports,
    launch: {} as WorkflowCommandLaunch, cwd: current.job.worktree!, hidden: [], root: current.root, signal, run,
  };
}

const errorCode = async (work: Promise<unknown>): Promise<string | undefined> => work.then(() => undefined, (error: unknown) => (error as FactoryError).code);

test('the schema: hooks registered by ID, each with its script, digest and a limit of 1 to 60,000 ms; references fully match the ID pattern, once per list; human steps and the builtin commit, handover and push (aliases resolved) take none', () => {
  const build = (value: Record<string, unknown>): string[] => {
    try {
      buildWorkflow('mini', JSON.stringify(value));
      return [];
    } catch (error) {
      return (error as WorkflowError).diagnostics.map((each) => `${each.path}: ${each.message}`);
    }
  };
  assert.deepEqual(build(template(null)), []);
  assert.deepEqual(build(template(null, { lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 60_001 } })), ['bindings.hooks.lint.timeout_ms: Must be at most 60000.']);
  assert.deepEqual(build(template(null, { lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 0 } })), ['bindings.hooks.lint.timeout_ms: Must be at least 1.']);
  assert.deepEqual(build(template(null, { lint: { script: 'lint', sha256: sha(LINT).toUpperCase(), timeout_ms: 10 } })).length, 1);
  assert.deepEqual(build(template(null, { lint: { script: '../x', sha256: sha(LINT), timeout_ms: 10 } })).length, 1);
  assert.deepEqual(build(template(null, { lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 10, extra: true } })), ['bindings.hooks.lint.extra: Unknown field.']);
  // An ID of 64 characters is one; 65 is not; nor an uppercase or a leading hyphen.
  const long = 'a'.repeat(64);
  assert.deepEqual(build(template(null, { lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 10 }, [long]: { script: long, sha256: sha(LINT), timeout_ms: 10 } })), []);
  assert.equal(build(template(null, { [`${long}a`]: { script: 'lint', sha256: sha(LINT), timeout_ms: 10 }, lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 10 } })).length, 1);
  // A full match: a trailing line terminator is refused in a registration's ID and its script's name
  // (and in a reference, below), as by the generated JSON Schema's ECMA-262 pattern.
  assert.equal(build(template(null, { lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 10 }, 'x\n': { script: 'lint', sha256: sha(LINT), timeout_ms: 10 } })).length, 1);
  assert.equal(build(template(null, { lint: { script: 'lint\n', sha256: sha(LINT), timeout_ms: 10 } })).length, 1);
  assert.equal(new RegExp(HOOK_ID_PATTERN.source, 'u').test('lint\n'), false);
  // A reference to no registered hook, and a repeat in one list.
  const steps = (hooks: unknown, step: Record<string, unknown> = {}): Record<string, unknown> => {
    const value = template(null);
    const flow = value.flow as { children: Array<Record<string, unknown>> };
    flow.children[0] = { ...flow.children[0]!, hooks, ...step };
    return value;
  };
  assert.deepEqual(build(steps({ before: ['nope'] })), ['flow.children.0.hooks.before.0: Unknown hook.']);
  assert.deepEqual(build(steps({ after: ['lint', 'lint'] })), ['flow.children.0.hooks.after: Hooks must be distinct.']);
  assert.equal(build(steps({ after: ['lint\n'] })).length, 1);
  assert.deepEqual(build(steps({ during: { ended: ['lint'] } })), ['flow.children.0.hooks.during.ended: Unknown field.']);
  // The builtin commit through an alias (an action named ship bound to the commit handler).
  const alias = template(null);
  (alias.bindings as { actions: Record<string, unknown> }).actions.ship = { executor: 'builtin', handler: 'commit' };
  (alias.flow as { children: Array<Record<string, unknown>> }).children[2] = { id: 'commit', executor: 'builtin', action: 'ship', hooks: { before: ['lint'] } };
  assert.deepEqual(build(alias), ['flow.children.2.hooks: The builtin commit, handover and push take no hooks.']);
  // The last review's triage, whose answer completes it with the decision (its after hooks would never run), through an alias too.
  for (const field of [{ before: ['lint'] }, { after: ['lint'] }]) {
    const triage = template(null);
    (triage.bindings as { actions: Record<string, unknown> }).actions.sort = { executor: 'builtin', handler: 'last_review_triage' };
    (triage.flow as { children: Array<Record<string, unknown>> }).children[2] = { id: 'last_review_triage', executor: 'builtin', action: 'sort', hooks: field };
    assert.deepEqual(build(triage), ['flow.children.2.hooks: The builtin last_review_triage takes no hooks: its decision completes it.']);
  }
  // A human step.
  const human = template(null);
  (human.bindings as { executors: Record<string, unknown>; actions: Record<string, unknown> }).executors.you = { kind: 'human', handler: 'review_stop' };
  (human.bindings as { actions: Record<string, unknown> }).actions.wait = { executor: 'you', handler: 'review_stop' };
  (human.flow as { children: Array<Record<string, unknown>> }).children.splice(2, 0, { id: 'wait', executor: 'you', action: 'wait', hooks: { after: ['lint'] } });
  assert.deepEqual(build(human), ['flow.children.2.hooks: A human step takes no hooks.']);
});

test('an overlay merges hook bindings by ID and replaces a step\'s hooks whole', () => {
  const base = JSON.stringify(template(null, { lint: { script: 'lint', sha256: sha(LINT), timeout_ms: 5000 }, keep: { script: 'keep', sha256: sha('k'), timeout_ms: 5 } }));
  const overlay = [
    'schema_version: 1', 'extends: mini', 'bindings:', '  hooks:', `    lint: {script: other, sha256: ${sha('o')}, timeout_ms: 7}`, `    added: {script: added, sha256: ${sha('a')}, timeout_ms: 9}`,
    'steps:', '  run_tests:', '    hooks: {after: [added]}', '',
  ].join('\n');
  const { workflow } = buildWorkflow('mini', base, { workspace: 'app', text: overlay });
  assert.deepEqual(workflow.bindings.hooks, {
    lint: { script: 'other', sha256: sha('o'), timeout_ms: 7 }, keep: { script: 'keep', sha256: sha('k'), timeout_ms: 5 }, added: { script: 'added', sha256: sha('a'), timeout_ms: 9 },
  });
  const step = (workflow.flow.children[0] as { hooks?: unknown }).hooks;
  assert.deepEqual(step, { after: ['added'] });
});

test('the script: only hooks/<script>.sh of the settings\' own hooks folder, a regular file of one link, opened without following a link', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-hook-scripts-'));
  roots.push(root);
  assert.deepEqual(await readHookScript(root, 'lint'), { reason: 'script_missing' });
  assert.deepEqual(await readHookScript(root, '../lint'), { reason: 'invalid_script_id' });
  assert.deepEqual(await readHookScript(root, 'Lint'), { reason: 'invalid_script_id' });
  await mkdir(join(root, 'real'));
  await symlink(join(root, 'real'), join(root, 'hooks'));
  await writeFile(join(root, 'real', 'lint.sh'), LINT);
  assert.deepEqual(await readHookScript(root, 'lint'), { reason: 'script_invalid' }, 'a hooks folder that is a link');
  await rm(join(root, 'hooks'));
  await mkdir(join(root, 'hooks'));
  assert.deepEqual(await readHookScript(root, 'lint'), { reason: 'script_missing' });
  await writeFile(join(root, 'hooks', 'lint.sh'), LINT);
  assert.deepEqual(await readHookScript(root, 'lint'), { bytes: Buffer.from(LINT) });
  // A second link of the same file, a link, a dangling link, a folder and a FIFO are refused.
  await link(join(root, 'hooks', 'lint.sh'), join(root, 'real', 'twin.sh'));
  assert.deepEqual(await readHookScript(root, 'lint'), { reason: 'script_invalid' }, 'two links');
  await rm(join(root, 'real', 'twin.sh'));
  await symlink(join(root, 'real', 'lint.sh'), join(root, 'hooks', 'linked.sh'));
  assert.deepEqual(await readHookScript(root, 'linked'), { reason: 'script_invalid' });
  await symlink(join(root, 'gone.sh'), join(root, 'hooks', 'dangling.sh'));
  assert.deepEqual(await readHookScript(root, 'dangling'), { reason: 'script_invalid' });
  await mkdir(join(root, 'hooks', 'folder.sh'));
  assert.deepEqual(await readHookScript(root, 'folder'), { reason: 'script_invalid' });
  execFileSync('mkfifo', [join(root, 'hooks', 'pipe.sh')]);
  assert.deepEqual(await readHookScript(root, 'pipe'), { reason: 'script_invalid' });
  // A name with spaces never reaches the file system.
  assert.deepEqual(await readHookScript(root, 'a b'), { reason: 'invalid_script_id' });
});

test('a workflow claim checks the exact snapshot\'s hooks: invalid_content naming the script, the binding and the fixed reason; a hook no step names is not read', async () => {
  const current = await world();
  const bytes = await readFile(join(current.dir, 'workflow.snapshot.json'));
  await verifyClaimHooks(bytes, current.root);
  await writeFile(join(current.root, 'hooks', 'lint.sh'), `${LINT}# edited\n`);
  await assert.rejects(verifyClaimHooks(bytes, current.root), (error: FactoryError) => error.code === 'invalid_content'
    && error.message === 'hooks/lint.sh: bindings.hooks.lint: The hook\'s script is not the registered one: its SHA-256 differs.');
  await rm(join(current.root, 'hooks', 'lint.sh'));
  await assert.rejects(verifyClaimHooks(bytes, current.root), (error: FactoryError) => error.code === 'invalid_content' && error.message === 'hooks/lint.sh: bindings.hooks.lint: The hook\'s script is missing.');
});

test('the protocol: one UTF-8 JSON object each way, schema_version the number 1; strict output, positive safe-integer lines; an after hook\'s input adds its evidence paths and result', () => {
  const input = JSON.parse(hookInput({ snapshotDigest: 'd'.repeat(64), stepId: 'run_tests', attempt: 'A', hookId: 'lint', trigger: 'during', event: 'started' }).toString('utf8'));
  assert.deepEqual(input, { schema_version: 1, snapshot_digest: 'd'.repeat(64), step_id: 'run_tests', attempt: 'A', hook_id: 'lint', trigger: 'during', event: 'started' });
  const afterInput = JSON.parse(hookInput({ snapshotDigest: 'd', stepId: 's', attempt: 'A', hookId: 'h', trigger: 'after', event: null }, {
    evidence: [{ kind: 'log', path: 'evidence/tests/X/output.log', note: 'n', producer: 'tests', created_at: STARTED }], bound: undefined, jobDir: '/', adapterAttempt: 'X',
    result: { stepId: 's', attempt: 'A', status: 'pass', findings: [] },
  }).toString('utf8'));
  assert.deepEqual([afterInput.evidence_paths, afterInput.result], [['evidence/tests/X/output.log'], { stepId: 's', attempt: 'X', status: 'pass', findings: [] }]);
  assert.deepEqual(parseHookOutput(Buffer.from('{"schema_version":1}')), { schema_version: 1 });
  const finding = { severity: 'major', path: null, line: Number.MAX_SAFE_INTEGER, text: 'x' };
  assert.deepEqual(parseHookOutput(Buffer.from(JSON.stringify({ schema_version: 1, findings: [finding] })))?.findings, [finding]);
  for (const bad of ['{"schema_version":"1"}', '{"schema_version":2}', '[{"schema_version":1}]', '{"schema_version":1}{"schema_version":1}', '{"schema_version":1,"extra":1}',
    JSON.stringify({ schema_version: 1, findings: [{ ...finding, line: 0 }] }), JSON.stringify({ schema_version: 1, findings: [{ ...finding, line: 1.5 }] }),
    JSON.stringify({ schema_version: 1, findings: [{ ...finding, severity: 'fatal' }] }), JSON.stringify({ schema_version: 1, findings: [{ ...finding, source: 'me' }] }), '']) {
    assert.equal(parseHookOutput(Buffer.from(bad)), undefined, bad);
  }
  assert.equal(parseHookOutput(Buffer.from([0x7b, 0xff, 0x7d])), undefined, 'not UTF-8');
});

test('a trigger runs its hooks in order: each receipt keyed by attempt, trigger, event and hook, its findings the hook\'s own (source its ID, text and path scrubbed); an ok receipt is adopted, never run again', async () => {
  const current = await world();
  const seen: Buffer[] = [];
  const answer = JSON.stringify({ schema_version: 1, findings: [{ severity: 'nit', path: 'src/a.ts', line: 3, text: 'Tidy.' }, { severity: 'major', path: '/etc/passwd', line: 9, text: 'Outside.' }] });
  const run = await asRunner(current.dir, async () => runHooks(await site(current, fakeRun(answer, seen)), 'before'));
  assert.equal(run.kind, 'ok');
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  const [receipt] = checkpoint.hook_receipts!;
  assert.equal(receipt!.key, receiptKey(current.attempt, 'before', null, 'lint'));
  assert.deepEqual([receipt!.outcome, receipt!.reason, receipt!.event, receipt!.step_id], ['ok', null, null, 'run_tests']);
  assert.deepEqual(receipt!.additions!.findings, [
    { severity: 'nit', path: 'src/a.ts', line: 3, text: 'Tidy.', source: 'lint' },
    { severity: 'major', path: null, line: null, text: 'Outside.', source: 'lint' },
  ]);
  assert.equal(seen.length, 1);
  // Adopted again: no second run, no second receipt.
  const again = await asRunner(current.dir, async () => runHooks(await site(current, fakeRun(answer, seen)), 'before'));
  assert.equal(again.kind, 'ok');
  assert.equal(seen.length, 1);
  assert.equal((await (await checkpointStore(current.ports, current.job)).load())!.hook_receipts!.length, 1);
});

test('failures: each reason stops its trigger, keeps no output and is the run\'s durable stop; with a bound infrastructure_error its hook_failed request (Stop alone) in the same write, proved by the receipt', async () => {
  const cases: Array<[string, Parameters<typeof fakeRun>[0], string]> = [
    ['exit_nonzero', { kind: 'exited', exit_code: 2, timed_out: false, stdout: Buffer.from('{"schema_version":1}'), stderr: Buffer.from('secret') }, 'exit_nonzero'],
    ['timeout', { kind: 'exited', exit_code: null, timed_out: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, 'timeout'],
    ['overflow', { kind: 'overflow', stream: 'stdout' }, 'output_overflow'],
    // The hook's own guard could not be given (the job's path denials could not be built).
    ['no guard', '{"schema_version":1}', 'guard_refused'],
    ['garbage', 'not json', 'invalid_output'],
    ['evidence before', JSON.stringify({ schema_version: 1, evidence: ['evidence/tests/x/output.log'] }), 'invalid_evidence'],
  ];
  for (const [name, answer, reason] of cases) {
    const current = await world();
    const given = await site(current, fakeRun(answer));
    const run = await asRunner(current.dir, async () => runHooks(name === 'no guard' ? { ...given, hidden: undefined } : given, 'before'));
    assert.equal(run.kind, 'failed', name);
    const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
    const stop = hookStopOf(checkpoint)!;
    assert.deepEqual([stop.reason, stop.additions, stop.outcome], [reason, null, 'failed'], name);
    assert.ok(!JSON.stringify(checkpoint).includes('secret'), name);
    const [entry] = Object.values(checkpoint.decision_requests ?? {});
    assert.deepEqual(entry!.request.cause, { kind: 'infrastructure', code: HOOK_FAILED, receipt_key: stop.key, receipt_sha256: receiptSha256(stop) }, name);
    assert.deepEqual([entry!.request.category, entry!.request.offers, entry!.request.stop_code, entry!.request.stop_message, entry!.request.evidence], [
      'infrastructure_error', [{ action: 'stop', handler: 'stop', payload: { type: 'null' } }], HOOK_FAILED, HOOK_FAILED_MESSAGE, [],
    ], name);
    assert.deepEqual(entry!.request.origin, { step_id: 'run_tests', attempt: current.attempt, iterations: 2 });
    assert.ok(requestSchema.safeParse(entry!.request).success);
    assert.ok(hookReceiptProved(checkpoint, entry!.request));
    assert.ok(!hookReceiptProved({ ...checkpoint, hook_receipts: [{ ...stop, ended_at: '2026-12-15T11:00:00.000Z' }] }, entry!.request), 'another receipt under its key');
    assert.ok(!hookReceiptProved({ ...checkpoint, created_at: '2026-12-15T11:00:00.000Z' }, entry!.request), 'another run');
  }
  // A changed script fails before it runs; a missing one too; the input over its bound never starts.
  const current = await world(null);
  await writeFile(join(current.root, 'hooks', 'lint.sh'), `${LINT}#\n`);
  let ran = 0;
  const counting: HookSite['run'] = async (launch, hook) => {
    ran += 1;
    return fakeRun('{"schema_version":1}')(launch, hook);
  };
  const changed = await asRunner(current.dir, async () => runHooks(await site(current, counting), 'before'));
  assert.deepEqual([changed.kind === 'failed' && changed.receipt.reason, ran], ['script_changed', 0]);
  assert.equal(Object.keys((await (await checkpointStore(current.ports, current.job)).load())!.decision_requests ?? {}).length, 0, 'no binding: no request, the native stop');
  const big = await world(null);
  const huge = { stepId: 'run_tests', attempt: big.attempt, status: 'pass' as const, findings: [{ severity: 'nit' as const, path: null, line: null, text: 'x'.repeat(HOOK_IO_LIMIT), source: 'r' }] };
  const overflowed = await asRunner(big.dir, async () => runHooks(await site(big, counting), 'after', { evidence: [], bound: undefined, jobDir: big.dir, result: huge, adapterAttempt: big.attempt }, true));
  assert.deepEqual([overflowed.kind === 'failed' && overflowed.receipt.reason, ran], ['input_overflow', 0]);
});

test('cancellation: a hook cancelled while it runs (the attempt aborted, no lock held) records nothing and the trigger ends cancelled; the adapter\'s end waits for its started hooks', async () => {
  const current = await world();
  const controller = new AbortController();
  const slow: HookSite['run'] = (_launch, hook) => new Promise((resolve) => {
    hook.signal.addEventListener('abort', () => resolve({ kind: 'cancelled', stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }), { once: true });
    controller.abort();
  });
  const run = await asRunner(current.dir, async () => runHooks(await site(current, slow, 'run_tests', current.attempt, controller.signal), 'before'));
  assert.equal(run.kind, 'cancelled');
  assert.equal((await (await checkpointStore(current.ports, current.job)).load())!.hook_receipts, undefined);
  // During: signalled once, awaited by the adapter's end even when the adapter ended first; a failure cancels the adapter.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  const late: HookSite['run'] = async () => {
    calls += 1;
    await gate;
    return { kind: 'exited', exit_code: 1, timed_out: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  await asRunner(current.dir, async () => {
    const hooks = new AttemptHooks(await site(current, late));
    let cancelled = 0;
    hooks.onCancel(() => (cancelled += 1));
    const first = hooks.onStarted();
    assert.equal(hooks.onStarted(), first, 'signalled once');
    let settled = false;
    const end = hooks.settled().then((failed) => {
      settled = true;
      return failed;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false, 'the end waits for the started hooks');
    release();
    const stopped = await end;
    const failed = stopped?.kind === 'failed' ? stopped.receipt : undefined;
    assert.deepEqual([failed?.reason, failed?.trigger, failed?.event, cancelled, calls], ['exit_nonzero', 'during', 'started', 1, 1]);
  });
});

// The world's tests attempt bound to a published sidecar with its log as evidence: fresh, a reused
// pass (reusedFrom) or a reused proof (its command_proof's source); attempt: another attempt of the
// world's (a group's child).
async function bindSidecar(current: World, reuse: 'fresh' | 'reused' = 'fresh', attempt = current.attempt): Promise<{ sidecar: ReviewResult; evidencePath: string; ref: { attempt: string; path: string; step: 'tests'; iteration: number; sha256: string } }> {
  const evidencePath = `evidence/tests/${attempt}/output.log`;
  const sidecar: ReviewResult = commandResult('tests', 2, { status: 'pass', reason: null, classicReason: null, reusedFrom: reuse === 'reused' ? 1 : null }, {
    evidence: [{ kind: 'log', path: evidencePath, note: 'the run', producer: 'tests', created_at: STARTED }], omissions: [],
  }, { startedAt: STARTED, endedAt: STARTED }, undefined, attempt);
  await mkdir(join(current.dir, 'evidence', 'tests', attempt), { recursive: true });
  await writeFile(join(current.dir, evidencePath), 'ok\n');
  const bytes = Buffer.from(JSON.stringify(sidecar));
  const ref = { attempt, path: canonicalResultPath('tests', 2, attempt)!, step: 'tests' as const, iteration: 2, sha256: sha(bytes) };
  await writeFile(join(current.dir, ref.path), bytes);
  await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).bindResult(attempt, { adapterAttempt: attempt, resultRef: ref }));
  return { sidecar, evidencePath, ref };
}

// completeHooked of the world's tests attempt, completed by completeAttempt, the fake run given.
async function complete(current: World, plain: WorkflowResult, run: HookSite['run'], ran = true): Promise<Completion> {
  return asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    return completeHooked(current.ports, current.job, store, current.attempt, plain, ran, (hooked) => store.completeAttempt(hooked.result, {}, completion(hooked)), { root: current.root, run, hidden: [] });
  });
}

test('after hooks: the scrubbed original staged with its exact bound reference first and given as the input; evidence cited only from the attempt\'s own bound result, copied with the hook as producer at its end; the effective result routes', async () => {
  const current = await world();
  const { evidencePath, ref } = await bindSidecar(current);
  const plain: WorkflowResult = { stepId: 'run_tests', attempt: current.attempt, status: 'pass', findings: [{ severity: 'nit', path: '/etc/passwd', line: 4, text: 'Outside.', source: 'tests' }] };
  const seen: Buffer[] = [];
  const answer = JSON.stringify({ schema_version: 1, evidence: [evidencePath], findings: [{ severity: 'major', path: 'src/x.ts', line: 2, text: 'Broken.' }] });
  const done = await complete(current, plain, fakeRun(answer, seen));
  assert.equal(done.kind, 'done');
  const finished = done as Extract<Completion, { kind: 'done' }>;
  assert.equal(finished.failed, false);
  assert.equal(finished.result.status, 'findings', 'a major finding promotes a pass');
  assert.deepEqual(finished.result.findings.map((finding) => [finding.path, finding.line, finding.source]), [[null, null, 'tests'], ['src/x.ts', 2, 'lint']]);
  assert.deepEqual(finished.result.evidence!.map((entry) => [entry.path, entry.kind, entry.note, entry.producer]), [[evidencePath, 'log', 'the run', 'tests'], [evidencePath, 'log', 'the run', 'lint']]);
  // The hook read the original as the checkpoint keeps it: the withheld path, its line cleared.
  assert.deepEqual(JSON.parse(seen[0]!.toString('utf8')).result.findings, [{ severity: 'nit', path: null, line: null, text: 'Outside.', source: 'tests' }]);
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([checkpoint.hook_results![current.attempt]!.ref, checkpoint.attempts[current.attempt]!.disposition, checkpoint.results.run_tests!.status], [ref, 'completed', 'findings']);
  assert.equal(checkpoint.hook_receipts!.length, 1, 'the receipt persisted with the completion');
  // A path of no evidence of the attempt's own result is refused, and so is any citation of a result that is not citable (bound: none).
  for (const [bound, path] of [[undefined, evidencePath], [{ ...plain, evidence: [] } as unknown as ReviewResult, 'evidence/tests/other/output.log']] as const) {
    const other = await world();
    const refused = await asRunner(other.dir, async () => runHooks(await site(other, fakeRun(JSON.stringify({ schema_version: 1, evidence: [path] }))), 'after', {
      evidence: [{ kind: 'log', path: evidencePath, note: 'n', producer: 'tests', created_at: STARTED }], bound, jobDir: current.dir, result: plain, adapterAttempt: other.attempt,
    }, true));
    assert.equal(refused.kind === 'failed' && refused.receipt.reason, 'invalid_evidence');
  }
});

test('skips and reuse run no hook: a skipped or unpublished step, a reused pass (reused_from) and a carried check (sourceRef) complete as they are, their evidence never cited', async () => {
  let ran = 0;
  const counting: HookSite['run'] = async (launch, hook) => {
    ran += 1;
    return fakeRun(JSON.stringify({ schema_version: 1, findings: [{ severity: 'blocker', path: null, line: null, text: 'Never.' }] }))(launch, hook);
  };
  const plain = (current: World, status: WorkflowResult['status'] = 'pass'): WorkflowResult => ({ stepId: 'run_tests', attempt: current.attempt, status, findings: [] });
  const unpublished = await world();
  const skipped = await complete(unpublished, plain(unpublished), counting, false);
  assert.deepEqual([skipped.kind, skipped.kind === 'done' && skipped.result.status, ran], ['done', 'pass', 0]);
  const reused = await world();
  await bindSidecar(reused, 'reused');
  const fromReuse = await complete(reused, plain(reused), counting);
  assert.deepEqual([fromReuse.kind, fromReuse.kind === 'done' && fromReuse.result.status, ran], ['done', 'pass', 0]);
  const carried = await world();
  await asRunner(carried.dir, async () => (await checkpointStore(carried.ports, carried.job)).bindResult(carried.attempt, { adapterAttempt: carried.attempt, sourceRef: { iteration: 1, attempt: carried.attempt } }));
  const fromCarry = await complete(carried, plain(carried), counting);
  assert.deepEqual([fromCarry.kind, ran], ['done', 0]);
  // A step that ran: its hook runs (and its blocker routes).
  const fresh = await world();
  const routed = await complete(fresh, plain(fresh), counting);
  assert.deepEqual([routed.kind === 'done' && routed.result.status, ran], ['findings', 1]);
});

test('after hooks give the operation lock up while they run: another locked operation goes first; once taken again, a cancelled hook (the runner stopping) completes nothing and records nothing', async () => {
  const current = await world();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const inHook = new Promise<void>((resolve) => (entered = resolve));
  const slow: HookSite['run'] = async (_launch, hook) => {
    entered();
    await Promise.race([waiting, new Promise((resolve) => hook.signal.addEventListener('abort', resolve, { once: true }))]);
    return hook.signal.aborted ? { kind: 'cancelled', stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } : { kind: 'exited', exit_code: 0, timed_out: false, stdout: Buffer.from('{"schema_version":1}'), stderr: Buffer.alloc(0) };
  };
  const order: string[] = [];
  const outcome = asRunner(current.dir, () => current.core.locked(async () => {
    const store = await checkpointStore(current.ports, current.job);
    const done = await completeHooked(current.ports, current.job, store, current.attempt, { stepId: 'run_tests', attempt: current.attempt, status: 'pass', findings: [] }, true,
      (hooked) => store.completeAttempt(hooked.result, {}, completion(hooked)), { root: current.root, run: slow, hidden: [] });
    order.push('completed');
    return done;
  }));
  await inHook;
  await current.core.locked(async () => void order.push('other'));
  assert.deepEqual(order, ['other'], 'the other operation ran while the hook held no lock');
  cancelAfterHooks(current.dir);
  release();
  assert.deepEqual((await outcome).kind, 'stale');
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([checkpoint.attempts[current.attempt]!.disposition, checkpoint.hook_receipts], ['active', undefined]);
  // Outside a turn of the lock, unlocked simply runs its work.
  assert.equal(await current.core.unlocked(async () => 'ran'), 'ran');
});

test('stopping one job\'s runner cancels its own after hooks only: another job\'s hook running at the same time goes on, and its completion records its receipt and routes', async () => {
  const [stopped, other] = [await world(), await world()];
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  const entered: Array<() => void> = [];
  const both = Promise.all([0, 1].map((index) => new Promise<void>((resolve) => (entered[index] = resolve))));
  // Each job's hook waits for the release, or ends cancelled when its own signal aborts.
  const slow = (index: number): HookSite['run'] => async (_launch, hook) => {
    entered[index]!();
    await Promise.race([waiting, new Promise((resolve) => hook.signal.addEventListener('abort', resolve, { once: true }))]);
    return hook.signal.aborted ? { kind: 'cancelled', stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } : { kind: 'exited', exit_code: 0, timed_out: false, stdout: Buffer.from('{"schema_version":1}'), stderr: Buffer.alloc(0) };
  };
  const plain = (current: World): WorkflowResult => ({ stepId: 'run_tests', attempt: current.attempt, status: 'pass', findings: [] });
  const outcomes = Promise.all([complete(stopped, plain(stopped), slow(0)), complete(other, plain(other), slow(1))]);
  await both;
  // The first job's runner stops (WorkflowDispatch.stop with its arbiter's job folder).
  cancelAfterHooks(stopped.dir);
  release();
  const [cancelled, completed] = await outcomes;
  assert.deepEqual([cancelled.kind, completed.kind, completed.kind === 'done' && completed.result.status], ['stale', 'done', 'pass']);
  const left = (await (await checkpointStore(stopped.ports, stopped.job)).load())!;
  assert.deepEqual([left.attempts[stopped.attempt]!.disposition, left.hook_receipts], ['active', undefined]);
  const done = (await (await checkpointStore(other.ports, other.job)).load())!;
  assert.deepEqual([done.attempts[other.attempt]!.disposition, done.hook_receipts?.map((receipt) => [receipt.trigger, receipt.outcome])], ['completed', [['after', 'ok']]]);
});

test('a bound sidecar there but not verified (changed bytes) stops the job as invalid recovery data before any after hook runs: nothing completes, nothing routes; an absent sidecar runs the hooks with no evidence', async () => {
  let ran = 0;
  const counting: HookSite['run'] = async (launch, hook) => {
    ran += 1;
    return fakeRun('{"schema_version":1}')(launch, hook);
  };
  const changed = await world();
  const { ref } = await bindSidecar(changed);
  await writeFile(join(changed.dir, ref.path), '{"changed":true}');
  const refused = await complete(changed, { stepId: 'run_tests', attempt: changed.attempt, status: 'pass', findings: [] }, counting);
  assert.deepEqual([refused.kind, ran], ['stale', 0]);
  const job = (await changed.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.state, job.error?.code], ['needs_human', 'workflow_recovery_invalid']);
  const left = (await (await checkpointStore(changed.ports, changed.job)).load())!;
  assert.deepEqual([left.attempts[changed.attempt]!.disposition, left.hook_receipts, left.hook_results], ['active', undefined, undefined]);
  // Absent: the hooks run on no evidence, and the attempt completes.
  const absent = await world();
  const bound = await bindSidecar(absent);
  await rm(join(absent.dir, bound.ref.path));
  const completed = await complete(absent, { stepId: 'run_tests', attempt: absent.attempt, status: 'pass', findings: [] }, counting);
  assert.deepEqual([completed.kind, ran], ['done', 1]);
});

test('two siblings with after hooks: one fails while the other\'s after hook runs with the lock given up; once taken again the sibling\'s stop wins: the attempt drains without its receipt, no join decides, and the job holds on hook_failed', async () => {
  const current = await world(INFRA, 'par', [], { right: true });
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const inHook = new Promise<void>((resolve) => (entered = resolve));
  // The left sibling's hook passes, once the right one's failure was recorded.
  const slow: HookSite['run'] = async (launch, hook) => {
    entered();
    await waiting;
    return fakeRun('{"schema_version":1}')(launch, hook);
  };
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    await store.beginJoin({ groupId: 'par', groupAttempt: current.attempt, childIds: ['left', 'right'] }, STARTED, () => []);
    const children = (await store.load())!.joins![current.attempt]!.childAttempts;
    const completeChild = (stepId: 'left' | 'right', run: HookSite['run']): Promise<Completion> => current.core.locked(async () => {
      const own = await checkpointStore(current.ports, current.job);
      return completeHooked(current.ports, current.job, own, children[stepId]!, { stepId, attempt: children[stepId]!, status: 'pass', findings: [] }, true,
        (hooked) => own.completeChild(current.attempt, hooked.result, [], {}, completion(hooked)), { root: current.root, run, hidden: [] });
    });
    const left = completeChild('left', slow);
    await inHook;
    const right = await completeChild('right', fakeRun('nope'));
    assert.deepEqual([right.kind, right.kind === 'done' && right.failed], ['done', true]);
    release();
    const drained = await left;
    assert.deepEqual([drained.kind, drained.kind === 'done' && drained.failed, drained.kind === 'done' && drained.result.status], ['done', true, 'pass']);
    const checkpoint = (await store.load())!;
    // Left completed with its published original; only the right sibling's failed receipt is kept; the group is not decided.
    assert.deepEqual([checkpoint.attempts[children.left!]!.disposition, checkpoint.joins![current.attempt]!.completions.length, checkpoint.attempts[current.attempt]!.disposition, checkpoint.decisions.last],
      ['completed', 2, 'active', null]);
    assert.deepEqual(checkpoint.hook_receipts!.map((receipt) => [receipt.step_id, receipt.outcome]), [['right', 'failed']]);
    assert.equal(hookStopOf(checkpoint)?.step_id, 'right');
    // The caller publishes the run's stop (the gate's #halted, publishHalted outside it).
    await current.core.locked(() => publishHalted(current.ports, current.job, drained as Exclude<Completion, { kind: 'held' | 'stale' }>));
  });
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error], ['needs_human', { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE }]);
});

test('an unverified sidecar on the held-child completion path: a job held by a workflow decision takes workflow_recovery_invalid in place of the hold, nothing completed or routed, and it lasts (the pickup restores no hold, the request refuses none of the stop\'s actions); a job stopped for another reason is left as it is', async () => {
  for (const [code, expected] of [['decision_requested', 'workflow_recovery_invalid'], ['tests_failed', 'tests_failed']] as const) {
    const current = await world(INFRA, 'par');
    const job = { ...current.job, state: 'needs_human', error: { code, message: 'Held.' } } as Job;
    await current.core.jobs.write(job);
    let ran = 0;
    const counting: HookSite['run'] = async (launch, hook) => {
      ran += 1;
      return fakeRun('{"schema_version":1}')(launch, hook);
    };
    const outcome = await asRunner(current.dir, async () => {
      const store = await checkpointStore(current.ports, job);
      await store.beginJoin({ groupId: 'par', groupAttempt: current.attempt, childIds: ['left', 'right'] }, STARTED, () => []);
      const child = (await store.load())!.joins![current.attempt]!.childAttempts.left!;
      if (code === 'decision_requested') {
        // The hold's own request, unconsumed in the checkpoint.
        const fields = {
          workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: (await validateRecovery(current.ports, job)).snapshot.digest,
          origin: { step_id: 'par', attempt: current.attempt, iterations: 2 }, cause: { kind: 'infrastructure' as const, code: 'tests_unavailable' as const },
        };
        await store.stageDecisionRequest({
          schema_version: 1, id: requestId(fields), ...fields, category: 'infrastructure_error', binding: 'infra', mode: 'human', offers: [{ action: 'stop', handler: 'stop', payload: { type: 'null' } }],
          evidence: [], requested_at: STARTED, stop_code: 'tests_unavailable',
        });
      }
      // The child's bound sidecar is there, but its bytes are not the bound ones.
      const ref = { attempt: child, path: canonicalResultPath('tests', 2, child)!, step: 'tests' as const, iteration: 2, sha256: sha('the bound bytes') };
      await mkdir(dirname(join(current.dir, ref.path)), { recursive: true });
      await writeFile(join(current.dir, ref.path), 'changed bytes');
      await store.bindResult(child, { adapterAttempt: child, resultRef: ref });
      const done = await completeHooked(current.ports, job, store, child, { stepId: 'left', attempt: child, status: 'pass', findings: [] }, true,
        (hooked) => store.completeChild(current.attempt, hooked.result, [], {}, completion(hooked)), { root: current.root, run: counting, hidden: [] });
      const checkpoint = (await store.load())!;
      return { done, disposition: checkpoint.attempts[child]!.disposition, completions: checkpoint.joins![current.attempt]!.completions.length, receipts: checkpoint.hook_receipts };
    });
    assert.deepEqual([outcome.done.kind, ran, outcome.disposition, outcome.completions, outcome.receipts], ['stale', 0, 'active', 0, undefined], code);
    const after = (await current.core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([after.state, after.error?.code], ['needs_human', expected], code);
    if (code === 'decision_requested') {
      // sf serve's pickup restores no hold over it, and the unconsumed request refuses none of the stop's own actions.
      const picked = await current.core.locked(() => pickUpHeld(current.ports, after));
      assert.equal(picked.error?.code, 'workflow_recovery_invalid');
      assert.equal((await current.core.jobs.read('app', 'T-1'))!.error?.code, 'workflow_recovery_invalid');
      await refusePendingDecision(current.ports, picked);
      await refusePendingDecision(current.ports, picked, false, 'restart');
    }
  }
});

test('two after hooks of a sibling: a durable stop the other sibling records while the first runs starts no second hook; the drained attempt keeps its staged original\'s evidence', async () => {
  const current = await world(INFRA, 'par', [], { right: true, second: true });
  const children = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    await store.beginJoin({ groupId: 'par', groupAttempt: current.attempt, childIds: ['left', 'right'] }, STARTED, () => []);
    return (await store.load())!.joins![current.attempt]!.childAttempts;
  });
  // The left child's bound result, with its log as evidence.
  const { evidencePath } = await bindSidecar(current, 'fresh', children.left!);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const inHook = new Promise<void>((resolve) => (entered = resolve));
  const started: string[] = [];
  // The left child's hooks: its first waits for the release; its second must never start.
  const left: HookSite['run'] = async (launch, hook) => {
    started.push(JSON.parse(hook.stdin.toString('utf8')).hook_id);
    if (started.length === 1) {
      entered();
      await waiting;
    }
    return fakeRun('{"schema_version":1}')(launch, hook);
  };
  await asRunner(current.dir, async () => {
    const completeChild = (stepId: 'left' | 'right', run: HookSite['run']): Promise<Completion> => current.core.locked(async () => {
      const own = await checkpointStore(current.ports, current.job);
      return completeHooked(current.ports, current.job, own, children[stepId]!, { stepId, attempt: children[stepId]!, status: 'pass', findings: [] }, true,
        (hooked) => own.completeChild(current.attempt, hooked.result, [], {}, completion(hooked)), { root: current.root, run, hidden: [] });
    });
    const drained = completeChild('left', left);
    await inHook;
    const right = await completeChild('right', fakeRun('nope'));
    assert.deepEqual([right.kind, right.kind === 'done' && right.failed], ['done', true]);
    release();
    const done = await drained;
    assert.deepEqual(started, ['lint'], 'the second hook never started');
    assert.deepEqual([done.kind, done.kind === 'done' && done.failed], ['done', true]);
    // The published original as staged: the bound sidecar's evidence, no hook's addition.
    assert.deepEqual(done.kind === 'done' && done.result.evidence!.map((entry) => [entry.path, entry.producer]), [[evidencePath, 'tests']]);
    const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
    assert.deepEqual(checkpoint.results.left?.evidence?.map((entry) => entry.path), [evidencePath]);
    assert.deepEqual(checkpoint.hook_receipts!.map((receipt) => [receipt.step_id, receipt.hook_id, receipt.outcome]), [['right', 'lint', 'failed']]);
  });
});

test('typed stops of a hook\'s sandbox stay the step\'s guarded holds: no receipt, no hook_failed; a protected path changed during a cancelled hook too', async () => {
  for (const [ended, signalled] of [[{ kind: 'stopped', code: 'sandbox_integrity_changed', message: 'x' }, false], [{ kind: 'stopped', code: 'sandbox_integrity_changed', message: 'x' }, true], [{ kind: 'stopped', code: 'sandbox_unavailable', message: 'x' }, false]] as const) {
    const current = await world();
    const controller = new AbortController();
    // Cancelled while it ran: the change is reported all the same.
    const stopping: HookSite['run'] = async () => {
      if (signalled) {
        controller.abort();
      }
      return ended as GuardedHookResult;
    };
    const run = await asRunner(current.dir, async () => runHooks({ ...(await site(current, stopping)), signal: controller.signal }, 'during'));
    assert.deepEqual(run, { kind: 'held', held: { stop: ended.code } });
    assert.equal((await (await checkpointStore(current.ports, current.job)).load())!.hook_receipts, undefined);
    const hooks = new AttemptHooks(await site(current, fakeRun(ended as GuardedHookResult)));
    assert.equal(await asRunner(current.dir, () => hooks.before()), 'held');
    assert.deepEqual(hooks.hold(), { kind: 'needs_human', code: HOOK_HELD, message: guardedStopMessage(ended.code), held: { stop: ended.code } });
  }
  // A builtin whose before hook's sandbox changed a protected path: its own stop, published natively (no request for an integrity change).
  const current = await world();
  const hooks = new AttemptHooks(await site(current, fakeRun({ kind: 'stopped', code: 'sandbox_integrity_changed', message: 'x' })));
  const outcome = await asRunner(current.dir, () => runGuardedBuiltin({ clean: async () => ({ kind: 'pass' }) as never }, ALL_CAPABILITIES, builtinInvocation(current, hooks)));
  assert.deepEqual([outcome.kind, outcome.kind === 'refused' && outcome.code], ['refused', 'sandbox_integrity_changed']);
  assert.deepEqual(await asRunner(current.dir, () => builtinStop(current.ports, current.job, outcome as Extract<typeof outcome, { kind: 'refused' }>)), { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') });
});

test('a guarded run that rejects its script (another digest, bytes not UTF-8 or with a NUL) is a hook failure, never a hold: its failed receipt keeps its reason, and the job stops at hook_failed, where Retry is refused', async () => {
  for (const reason of ['script_changed', 'script_invalid'] as const) {
    const ended: GuardedHookResult = { kind: 'rejected', reason };
    // An after hook: the failed receipt returned for the completion, with its reason; no hold.
    const current = await world(null);
    const input = { evidence: [], bound: undefined, jobDir: current.dir, result: { stepId: 'run_tests', attempt: current.attempt, status: 'pass' as const, findings: [] }, adapterAttempt: current.attempt };
    const run = await asRunner(current.dir, async () => runHooks(await site(current, fakeRun(ended)), 'after', input, true));
    assert.deepEqual([run.kind, run.kind === 'failed' && [run.receipt.reason, run.receipt.outcome, run.receipt.trigger]], ['failed', [reason, 'failed', 'after']], reason);
    // Through the attempt's hooks: the hold is hook_failed, published as the run's durable stop.
    const hooks = new AttemptHooks(await site(current, fakeRun(ended)));
    assert.equal(await asRunner(current.dir, () => hooks.before()), 'failed', reason);
    const hold = hooks.hold()!;
    assert.deepEqual([hold.code, hold.message, 'held' in hold], [HOOK_FAILED, HOOK_FAILED_MESSAGE, false], reason);
    assert.deepEqual(hookStopOf((await (await checkpointStore(current.ports, current.job)).load())!)?.reason, reason);
    const error = (await asRunner(current.dir, () => heldError(current.ports, current.job, hold)))!;
    assert.equal(error.code, HOOK_FAILED, reason);
    const stopped = await current.core.transition(current.job, 'needs_human', 'mr_turn_end', error);
    assert.throws(() => refuseAtHookStop(stopped), (thrown: FactoryError) => thrown.code === 'invalid_state' && thrown.message === HOOK_STOP_REFUSAL, reason);
  }
});

// A builtin Clean invocation of the world's job with the hooks given.
function builtinInvocation(current: World, hooks: AttemptHooks, signal = new AbortController().signal): Parameters<typeof runGuardedBuiltin>[2] {
  const workflow = buildWorkflow('mini', JSON.stringify({
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { builtin: { kind: 'builtin', handler: 'builtin' } }, actions: { clean: { executor: 'builtin', handler: 'clean' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'clean', executor: 'builtin', action: 'clean' }] },
  })).workflow;
  return { workflow, snapshotDigest: 'd'.repeat(64), action: 'clean', stepId: 'clean', job: current.job, attempt: current.attempt, iterations: 2, current: async () => true, signal, inputs: { sensitive: [] }, hooks };
}

test('fast exits and during failures through an adapter: a builtin that ends first waits for its started hooks; a during failure cancels it, its result unpublished, hook_failed instead', async () => {
  const current = await world();
  let release!: () => void;
  const late = new Promise<void>((resolve) => (release = resolve));
  let hookDone = false;
  const during: HookSite['run'] = async () => {
    await late;
    hookDone = true;
    return { kind: 'exited', exit_code: 3, timed_out: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  // Before passes (its own receipt), during fails late.
  const site0 = await site(current, async (launch, hook) => (JSON.parse(hook.stdin.toString('utf8')).trigger === 'before' ? fakeRun('{"schema_version":1}')(launch, hook) : during(launch, hook)));
  const hooks = new AttemptHooks(site0);
  let handled = 0;
  const pending = asRunner(current.dir, () => runGuardedBuiltin({ clean: async () => (handled += 1, { kind: 'pass' }) as never }, ALL_CAPABILITIES, builtinInvocation(current, hooks)));
  for (const deadline = Date.now() + 10_000; handled < 1 && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual([handled, hookDone], [1, false], 'the handler ended first; its end waits');
  release();
  const outcome = await pending;
  assert.deepEqual([hookDone, outcome.kind, outcome.kind === 'refused' && outcome.code], [true, 'refused', HOOK_FAILED]);
});

test('an Implementer turn\'s cancellation cancels its hooks: a closed session while its before hook runs starts nothing and records nothing', async () => {
  const current = await world();
  const controller = new AbortController();
  const hanging: HookSite['run'] = (_launch, hook) => new Promise((resolve) => {
    hook.signal.addEventListener('abort', () => resolve({ kind: 'cancelled', stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }), { once: true });
    setTimeout(() => controller.abort(), 10);
  });
  const hookController = new AbortController();
  const hooks = new AttemptHooks({ ...(await site(current, hanging)), signal: hookController.signal }, hookController);
  await asRunner(current.dir, async () => {
    await assert.rejects(guardedTurn({ hooks } as unknown as AgentLaunch, [], () => true, controller.signal), (error: TurnError) => error.code === 'turn_failed' && error.diagnostics === undefined);
  });
  assert.equal((await (await checkpointStore(current.ports, current.job)).load())!.hook_receipts, undefined);
});

test('the effective result: findings in trigger order, a blocker or major promotes a pass, a nit does not; no addition leaves the original as it is', () => {
  const receipt = (trigger: HookReceiptV1['trigger'], severity: 'nit' | 'major' | 'blocker'): HookReceiptV1 => ({
    schema_version: 1, key: receiptKey('A', trigger, trigger === 'during' ? 'started' : null, `h-${trigger}`), attempt: 'A', step_id: 's', trigger, event: trigger === 'during' ? 'started' : null, hook_id: `h-${trigger}`,
    started_at: STARTED, ended_at: STARTED, outcome: 'ok', reason: null, additions: { findings: [{ severity, path: null, line: null, text: trigger, source: `h-${trigger}` }], evidence: [] },
  });
  const original = { stepId: 's', attempt: 'A', status: 'pass' as const, findings: [] };
  assert.equal(effectiveResult(original, []), original);
  assert.equal(effectiveResult(original, [receipt('after', 'nit')]).status, 'pass');
  const routed = effectiveResult(original, [receipt('after', 'nit'), receipt('during', 'nit'), receipt('before', 'blocker')]);
  assert.deepEqual([routed.status, routed.findings.map((each) => each.text)], ['findings', ['before', 'during', 'after']]);
  assert.equal(effectiveResult({ ...original, status: 'fail' }, [receipt('after', 'major')]).status, 'fail', 'a failure stays a failure');
});

test('receipts: a stale one (its attempt no longer active) and a duplicate are refused; a legacy checkpoint without hook records reads as none', async () => {
  const current = await world();
  const receipt: HookReceiptV1 = {
    schema_version: 1, key: receiptKey(current.attempt, 'before', null, 'lint'), attempt: current.attempt, step_id: 'run_tests', trigger: 'before', event: null, hook_id: 'lint',
    started_at: STARTED, ended_at: STARTED, outcome: 'ok', reason: null, additions: { findings: [], evidence: [] },
  };
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const legacy = (await store.load())!;
    assert.equal(legacy.hook_receipts, undefined);
    assert.deepEqual(parseCheckpoint(JSON.parse(JSON.stringify(legacy))), legacy);
    await store.recordHookReceipt(receipt);
    assert.equal(await errorCode(store.recordHookReceipt(receipt)), 'checkpoint_conflict', 'a duplicate');
    assert.equal(await errorCode(store.recordHookReceipt({ ...receipt, key: 'other' })), 'checkpoint_conflict', 'a key not its own');
    await store.interruptAttempt(current.attempt, {});
    assert.equal(await errorCode(store.recordHookReceipt({ ...receipt, trigger: 'after', key: receiptKey(current.attempt, 'after', null, 'lint') })), 'checkpoint_conflict', 'stale');
  });
});

test('a branch\'s failed after hook: the child completes with its original, receipt and request in one write, before the join decides; the run then publishes hook_failed and the sibling routes nothing', async () => {
  const current = await world(INFRA, 'par');
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    await store.beginJoin({ groupId: 'par', groupAttempt: current.attempt, childIds: ['left', 'right'] }, STARTED, () => []);
    const checkpoint = (await store.load())!;
    const left = checkpoint.joins![current.attempt]!.childAttempts.left!;
    const failing = await runHooks(await site(current, fakeRun('{"schema_version":2}'), 'left', left), 'after', { evidence: [], bound: undefined, jobDir: current.dir, result: { stepId: 'left', attempt: left, status: 'pass', findings: [] }, adapterAttempt: left }, true);
    assert.equal(failing.kind, 'failed');
    const failed = failing as Extract<typeof failing, { kind: 'failed' }>;
    assert.equal((await store.load())!.hook_receipts, undefined, 'kept for the completion');
    const done = await store.completeChild(current.attempt, { stepId: 'left', attempt: left, status: 'pass', findings: [] }, [], {}, { receipts: [failed.receipt], request: failed.request! });
    assert.equal(hookStopOf(done)?.key, failed.receipt.key);
    assert.equal(Object.keys(done.decision_requests!).length, 1);
    assert.equal(done.joins![current.attempt]!.completions.length, 1);
  });
  // The pickup publishes the durable stop from MR preparation (its event once), and again nothing.
  const picked = await servePickup(current.ports, current.job, false);
  assert.deepEqual([picked?.state, picked?.error], ['needs_human', { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE }]);
  const events = async (): Promise<number> => (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"decision_requested"')).length;
  assert.equal(await events(), 1);
  const again = await servePickup(current.ports, picked!, false);
  assert.deepEqual([again?.state, again?.error?.code, await events()], ['needs_human', HOOK_FAILED, 1]);
});

test('a staged request whose publication was cut off: the pickup restores the native hook_failed, never decision_requested; one already published stays as it is', async () => {
  const current = await world();
  await asRunner(current.dir, async () => runHooks(await site(current, fakeRun('nope')), 'before'));
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  await asRunner(current.dir, async () => {
    assert.equal(await restoreDecisionHold(current.ports, current.job, checkpoint), true);
  });
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error], ['needs_human', { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE }]);
  await asRunner(current.dir, async () => {
    assert.equal(await restoreDecisionHold(current.ports, held, checkpoint), true);
  });
  assert.deepEqual((await current.core.jobs.read('app', 'T-1'))!.error, { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
  assert.deepEqual(await asRunner(current.dir, () => hookStopError(current.ports, held)), { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
});

test('at the stop: Say, Go on, Retry and Accept are refused (queued or in the runner, before any command is evaluated); Restart is not refused by the hold\'s own request; the arbiter never takes it', async () => {
  for (const decisions of [INFRA, null]) {
    const current = await world(decisions);
    await asRunner(current.dir, async () => runHooks(await site(current, fakeRun('nope')), 'before'));
    const job = await current.core.transition(current.job, 'needs_human', 'mr_turn_end', { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
    assert.throws(() => refuseAtHookStop(job), (error: FactoryError) => error.code === 'invalid_state' && error.message === HOOK_STOP_REFUSAL);
    assert.equal(await errorCode(refusePendingDecision(current.ports, job)), 'invalid_state');
    await refusePendingDecision(current.ports, job, false, 'restart');
    // The runner's dispatch refuses before the workflow's command side is asked.
    let asked = 0;
    const side = { command: async () => (asked += 1, { kind: 'fallback' as const }), checkSend: async () => undefined, firstTurn: async () => undefined } as unknown as WorkflowSide;
    const dispatch = new WorkflowDispatch({ idle: true, apply: async () => 'classic', resume: async () => undefined, stop: async () => undefined, recover: async () => undefined } as never, side, () => 'workflow', async () => job);
    // Say, Go on (say "Go on.", the dashboard's goon), Retry and Accept, each also queued (lockedJob's check: refusePendingDecision).
    for (const request of [{ kind: 'say', message: 'Tell me more.' }, { kind: 'say', message: 'Go on.' }, { kind: 'retry' }, { kind: 'accept' }] as const) {
      assert.equal(await errorCode(dispatch.apply(request as never)), 'invalid_state', JSON.stringify(request));
      assert.equal(await errorCode(current.core.lockedJob({ workspace: 'app', ticket: 'T-1' }, async () => 'queued', true)), 'invalid_state', JSON.stringify(request));
    }
    assert.equal(asked, 0);
    if (decisions !== null) {
      const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
      const recovery = await validateRecovery(current.ports, job);
      const entry = Object.values(checkpoint.decision_requests!)[0]!;
      assert.deepEqual(await gatherFacts(current.ports, job, checkpoint, recovery.snapshot.payload, entry), { hold: 'A failed workflow hook is the user\'s to restart or abort.' });
      const facts = { entry, waived: [], claude: 'clean' as const, tests: [], e2e: undefined, ledger: [] };
      assert.equal(checkCandidate(recovery.snapshot.payload.workflow, facts, { decision: 'resolve', action: 'stop', payload: null, reason: 'Stop.', assessments: [] }).ok, false);
    }
  }
});

test('Abort at the stop: the request answered with the user\'s Stop and consumed, carried out once the abort is written, the worktree kept; a second Abort finds none; a Restart racing it is refused once Stop is consumed', async () => {
  const current = await world();
  await asRunner(current.dir, async () => runHooks(await site(current, fakeRun('nope')), 'before'));
  const job = await current.core.transition(current.job, 'needs_human', 'mr_turn_end', { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
  const finish = await settleHookStop(current.ports, job);
  assert.ok(finish !== undefined);
  const consumed = (await (await checkpointStore(current.ports, current.job)).load())!;
  const entry = Object.values(consumed.decision_requests!)[0]!;
  assert.deepEqual([entry.resolutions.length, entry.resolutions[0]!.actor, entry.resolutions[0]!.action, entry.consumed === entry.head, entry.continued], [1, 'user', 'stop', true, false]);
  // Restart now: the consumed Stop is no longer the hold's open request.
  assert.equal(await errorCode(refusePendingDecision(current.ports, job, false, 'restart')), 'invalid_state');
  const aborted = await current.core.transition(job, 'aborted', 'abort');
  await finish!(aborted);
  const carried = Object.values((await (await checkpointStore(current.ports, current.job)).load())!.decision_requests!)[0]!;
  assert.equal(carried.continued, true);
  assert.equal(aborted.worktree, current.job.worktree);
  assert.equal(await settleHookStop(current.ports, aborted), undefined, 'a second Abort: none eligible');
  assert.equal(carried.resolutions.length, 1);
});

test('an Abort cut between the Stop\'s consumption and the aborted state: the pickup replays it from its journal (aborted, the worktree kept, carried out once); a Restart then goes', async () => {
  const current = await world();
  await asRunner(current.dir, async () => runHooks(await site(current, fakeRun('nope')), 'before'));
  const job = await current.core.transition(current.job, 'needs_human', 'mr_turn_end', { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
  const finish = await settleHookStop(current.ports, job);
  // The process ended here: the locks go with it, the abort was never written.
  await finish!(undefined);
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.state, 'needs_human');
  const picked = await pickUpHeld(current.ports, job);
  assert.deepEqual([picked.state, picked.worktree], ['aborted', current.job.worktree]);
  const entry = Object.values((await (await checkpointStore(current.ports, current.job)).load())!.decision_requests!)[0]!;
  assert.deepEqual([entry.continued, entry.resolutions.length], [true, 1]);
  assert.equal((await pickUpHeld(current.ports, picked)).state, 'aborted', 'a second pickup adds nothing');
  const release = await restartRecheck(current.ports, picked);
  await release();
});

test('Restart rechecks under the decision lock once the runner drained: refused when the run changed or a Stop was consumed meanwhile; the hold\'s own open request lets it go', async () => {
  const current = await world();
  await asRunner(current.dir, async () => runHooks(await site(current, fakeRun('nope')), 'before'));
  const job = await current.core.transition(current.job, 'needs_human', 'mr_turn_end', { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
  const release = await restartRecheck(current.ports, job);
  // The lock is held: an Abort's settlement waits for it.
  let settled = false;
  const settling = settleHookStop(current.ports, job).then((finish) => {
    settled = true;
    return finish;
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(settled, false, 'the settlement waits for the Restart');
  await release();
  const finish = await settling;
  await finish!(undefined);
  assert.equal(await errorCode(restartRecheck(current.ports, job)), 'invalid_state', 'the Stop was consumed meanwhile');
  assert.equal(await errorCode(restartRecheck(current.ports, { ...job, created_at: '2026-12-15T11:00:00.000Z' })), 'invalid_state', 'another run');
});

test('the receipt is proved where the request is staged and at pickup: a hook_failed request of no matching failed receipt is refused, and a checkpoint holding one is invalid recovery data', async () => {
  const current = await world();
  const run = await asRunner(current.dir, async () => runHooks(await site(current, fakeRun('nope')), 'before', undefined, true));
  const failed = run as Extract<typeof run, { kind: 'failed' }>;
  const forged = { ...failed.request!, cause: { ...failed.request!.cause, receipt_sha256: 'f'.repeat(64) } as NonNullable<typeof failed.request>['cause'] };
  const relabelled = { ...forged, id: requestId(forged) };
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    assert.equal(await errorCode(store.recordHookReceipt(failed.receipt, relabelled)), 'checkpoint_malformed');
    assert.equal((await store.load())!.hook_receipts, undefined, 'nothing written');
    assert.equal(await errorCode(store.stageDecisionRequest(failed.request!)), 'checkpoint_malformed', 'no receipt to prove it yet');
    await store.recordHookReceipt(failed.receipt, failed.request);
  });
  // A checkpoint edited to hold an unproved request fails its checks: invalid recovery data at pickup.
  const path = join(current.dir, 'workflow.checkpoint.json');
  const value = JSON.parse(await readFile(path, 'utf8'));
  value.hook_receipts[0].ended_at = '2026-12-15T11:00:00.000Z';
  await writeFile(path, JSON.stringify(value));
  assert.equal(await errorCode(validateRecovery(current.ports, current.job)), 'workflow_recovery_invalid');
});

test('a failure published through its hold completes the failed attempt where it runs (needs_human): a before failure with zero usage, a during failure with what its adapter measured', async () => {
  // Before: nothing dispatched, each expected provider reads zero (complete).
  const before = await world(INFRA, 'run_tests', ['claude', 'codex']);
  await asRunner(before.dir, async () => {
    await runHooks(await site(before, fakeRun('nope')), 'before');
    assert.deepEqual(await hookStopError(before.ports, before.job, { claude: 9 }), { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
  });
  const zero = (await (await checkpointStore(before.ports, before.job)).load())!;
  assert.deepEqual([zero.attempts[before.attempt]!.disposition, zero.results.run_tests?.status], ['completed', 'needs_human']);
  assert.deepEqual(zero.usage, { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } });
  // During: the hold carries the measured usage (an agent's Codex tokens here) through heldError to the completion.
  const during = await world(INFRA, 'run_tests', ['codex']);
  await asRunner(during.dir, async () => {
    const hooks = new AttemptHooks(await site(during, fakeRun('nope')));
    await hooks.onStarted();
    const stop = await hooks.settled();
    assert.deepEqual(await heldError(during.ports, during.job, hookHold(stop!, { codex: 1234 })), { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE });
  });
  const measured = (await (await checkpointStore(during.ports, during.job)).load())!;
  assert.deepEqual([measured.attempts[during.attempt]!.disposition, measured.usage.codex_tokens], ['completed', { total: 1234, complete: true }]);
  // A during failure whose adapter reported nothing: its total stays unknown (incomplete).
  const unread = await world(INFRA, 'run_tests', ['claude']);
  await asRunner(unread.dir, async () => {
    const hooks = new AttemptHooks(await site(unread, fakeRun('nope')));
    await hooks.onStarted();
    await hookStopError(unread.ports, unread.job);
  });
  assert.deepEqual((await (await checkpointStore(unread.ports, unread.job)).load())!.usage.claude_usd, { total: 0, complete: false });
});

// A bwrap that runs the command after "--" (the wrapper's acknowledging shell, then the fake Claude Code).
async function passThroughBwrap(dir: string): Promise<string> {
  const path = join(dir, 'bwrap');
  await writeFile(path, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
  await chmod(path, 0o755);
  return path;
}

// One Implementer turn of the world's step at its attempt through its guarded launch, the fake Claude
// Code's turn given, the hooks given; resulted is told when the session got the result; streamGraceMs:
// how long a stream left open after its result is waited for.
async function hookedTurn(current: World, name: string, turn: Record<string, unknown>, hooks: AttemptHooks, resulted: () => void = () => undefined, streamGraceMs?: number): Promise<IdleOutcome> {
  const env = await newEnv(name);
  await script(env, [turn]);
  const top = dirname(current.root);
  const launch: AgentLaunch = {
    context: { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: (await validateRecovery(current.ports, current.job)).snapshot.digest, step_id: 'run_tests', attempt: current.attempt, iterations: 2, executor: { handler: '', vendor: 'claude' }, role: 'implementer' },
    jobDir: current.dir, worktree: current.job.worktree!, stateDir: join(top, 'state'), configDir: current.root, env: { ...process.env, HOME: env.home }, bwrapPath: await passThroughBwrap(top),
    sandboxOn: true, platform: 'linux', arch: process.arch, skills: [], skillSources: [], denials: { denyRead: [], denyWrite: [] }, hooks,
  };
  const saved = process.env.HOME;
  process.env.HOME = env.home;
  try {
    return await new Promise<IdleOutcome>((resolve) => {
      new ImplementerSession({ cwd: launch.worktree, maxTurns: 3, claudePath: FAKE, sandbox: undefined, agentLaunch: async () => launch, streamGraceMs }, {
        message: async (message: { type: string }) => (message.type === 'result' ? resulted() : undefined), prompt: async () => undefined, idle: async (outcome) => resolve(outcome),
      }).send('Implement it.', []);
    });
  } finally {
    process.env.HOME = saved;
  }
}

// The attempt's hooks as the dispatch builds them: the turn's cancellation (link) cancels them.
async function linkedHooks(current: World, run: HookSite['run']): Promise<AttemptHooks> {
  const controller = new AbortController();
  return new AttemptHooks({ ...(await site(current, run)), signal: controller.signal }, controller);
}

// A hook run whose before hook passes and whose during hook, still running when the session gets its
// result, ends as given delayMs after it; cancelled first, it ends as cancelled (no failure).
function duringRun(ended: GuardedHookResult, delayMs: number): { run: HookSite['run']; resulted: () => void } {
  let resulted!: () => void;
  const result = new Promise<void>((resolve) => (resulted = resolve));
  const during: NonNullable<HookSite['run']> = (_launch, hook) => new Promise((resolve) => {
    hook.signal.addEventListener('abort', () => resolve({ kind: 'cancelled', stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }), { once: true });
    void result.then(() => setTimeout(() => resolve(ended), delayMs));
  });
  return { run: async (launch, hook) => (JSON.parse(hook.stdin.toString('utf8')).trigger === 'before' ? fakeRun('{"schema_version":1}')(launch, hook) : during(launch, hook)), resulted };
}

// The turn's hold carries the result's cost, and the failed attempt completes with it.
async function assertCostedHold(current: World, outcome: IdleOutcome, cost: number): Promise<void> {
  assert.ok(!outcome.ok && outcome.code === HOOK_FAILED && outcome.hold !== undefined, outcome.ok ? 'ok' : `${outcome.code}: ${outcome.message}`);
  assert.deepEqual(outcome.hold, { kind: 'needs_human', code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE, usage: { claude: cost } });
  await asRunner(current.dir, async () => assert.deepEqual(await heldError(current.ports, current.job, outcome.hold!), { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE }));
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([checkpoint.attempts[current.attempt]!.disposition, checkpoint.usage.claude_usd], ['completed', { total: cost, complete: true }]);
}

test('an Implementer turn whose result is an error, its during hook failed: the hold carries the result\'s total_cost_usd and the failed attempt completes with that cost', async () => {
  const current = await world(INFRA, 'run_tests', ['claude']);
  // Its output is not the protocol's (invalid_output), at the result.
  const during = duringRun({ kind: 'exited', exit_code: 0, timed_out: false, stdout: Buffer.from('nope'), stderr: Buffer.alloc(0) }, 0);
  const hooks = await linkedHooks(current, during.run);
  const outcome = await asRunner(current.dir, () => hookedTurn(current, 'hooked-error-result', { subtype: 'error_during_execution', costTotal: 0.42 }, hooks, during.resulted));
  await assertCostedHold(current, outcome, 0.42);
});

test('an Implementer turn whose during hook still runs when the result arrives, then fails: the turn waits for it and ends on hook_failed with the result\'s cost', async () => {
  const current = await world(INFRA, 'run_tests', ['claude']);
  // It exits non-zero 100 ms after the result: the turn's end would cancel it, were it not waited for.
  const during = duringRun({ kind: 'exited', exit_code: 1, timed_out: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, 100);
  const hooks = await linkedHooks(current, during.run);
  const outcome = await asRunner(current.dir, () => hookedTurn(current, 'hooked-late-during', { costTotal: 0.37 }, hooks, during.resulted));
  await assertCostedHold(current, outcome, 0.37);
});

test('an Implementer stream left open after its result, its during hook still running past the grace time: the stuck stream ends, the hook does not, and its failure holds the turn with the result\'s cost', async () => {
  const current = await world(INFRA, 'run_tests', ['claude']);
  // The stream is ended 100 ms after the result; the hook fails 400 ms after it.
  const during = duringRun({ kind: 'exited', exit_code: 1, timed_out: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, 400);
  const hooks = await linkedHooks(current, during.run);
  const outcome = await asRunner(current.dir, () => hookedTurn(current, 'hooked-stuck-stream', { costTotal: 0.29, holdOpen: true }, hooks, during.resulted, 100));
  await assertCostedHold(current, outcome, 0.29);
});

test('a during hook whose receipt cannot be recorded fails closed: the turn fails with that error, never as though its hooks passed, and the attempt routes nowhere', async () => {
  const current = await world(INFRA, 'run_tests', ['claude']);
  const taken = await tryLock(lockPath(current.dir));
  assert.ok('held' in taken);
  // The during hook passes, but the runner's lock is gone before its receipt is written: the write is refused.
  const run: HookSite['run'] = async (launch, hook) => {
    if (JSON.parse(hook.stdin.toString('utf8')).trigger === 'during') {
      await taken.held.release();
    }
    return fakeRun('{"schema_version":1}')(launch, hook);
  };
  const outcome = await hookedTurn(current, 'hooked-unrecorded', { costTotal: 0.11, delayMs: 300 }, await linkedHooks(current, run));
  assert.ok(!outcome.ok && outcome.code !== HOOK_FAILED && outcome.hold === undefined, outcome.ok ? 'ok' : `${outcome.code}: ${outcome.message}`);
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([checkpoint.attempts[current.attempt]!.disposition, (checkpoint.hook_receipts ?? []).map((receipt) => receipt.trigger)], ['active', ['before']]);
});

test('a guarded stream that closes while its streamStuck write is pending, a queued turn started since: the late write leaves that turn\'s abort, and close() cancels it', async () => {
  const current = await world();
  const env = await newEnv('stuck-write-replaced');
  // The first turn's stream stays open 300 ms after its result (past the 50 ms grace), then closes;
  // the queued turn, once its prompt arrived (second-started), waits for a file never made: only its
  // turn's abort ends it.
  await script(env, [{ delayMs: 300 }, { startFile: 'second-started', waitFile: 'never-made' }]);
  const top = dirname(current.root);
  const launch: AgentLaunch = {
    context: { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: (await validateRecovery(current.ports, current.job)).snapshot.digest, step_id: 'run_tests', attempt: current.attempt, iterations: 2, executor: { handler: '', vendor: 'claude' }, role: 'implementer' },
    jobDir: current.dir, worktree: current.job.worktree!, stateDir: join(top, 'state'), configDir: current.root, env: { ...process.env, HOME: env.home }, bwrapPath: await passThroughBwrap(top),
    sandboxOn: true, platform: 'linux', arch: process.arch, skills: [], skillSources: [], denials: { denyRead: [], denyWrite: [] },
  };
  // The first turn carries the attempt's hooks (which pass), so its stuck-stream end relinks them; the
  // queued turn none (its own receipts would be duplicates).
  const hooks = await linkedHooks(current, fakeRun('{"schema_version":1}'));
  let launches = 0;
  // Each streamStuck write waits until the test lets it go.
  const writes: Array<() => void> = [];
  const saved = process.env.HOME;
  process.env.HOME = env.home;
  const taken = await tryLock(lockPath(current.dir));
  assert.ok('held' in taken);
  try {
    const session = new ImplementerSession({ cwd: launch.worktree, maxTurns: 3, claudePath: FAKE, sandbox: undefined, agentLaunch: async () => ((launches += 1) === 1 ? { ...launch, hooks } : launch), streamGraceMs: 50 }, {
      streamStuck: () => new Promise<void>((resolve) => writes.push(resolve)), message: async () => undefined, prompt: async () => undefined, idle: async () => undefined,
    });
    session.send('First.', []);
    session.send('Second.', []);
    // The queued turn runs: the first turn ended meanwhile, its streamStuck write still pending; it lands now.
    await until('the queued turn to start', async () => existsSync(join(env.home, 'second-started')));
    assert.equal(writes.length, 1, 'the first turn\'s write, still pending');
    writes[0]!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    let timer: NodeJS.Timeout | undefined;
    const closing = session.close();
    const ended = await Promise.race([closing.then(() => 'closed'), new Promise((resolve) => (timer = setTimeout(() => resolve('hung'), 5_000)))]);
    clearTimeout(timer);
    // Hung, the queued turn is let go so the session ends.
    await writeFile(join(env.home, 'never-made'), '');
    await closing;
    assert.equal(ended, 'closed', 'close() aborted the queued turn');
    assert.equal(launches, 2);
  } finally {
    process.env.HOME = saved;
    await taken.held.release();
  }
});

test('a failed hook\'s request is staged under the job\'s decision lock: a change holding it (guardedChange) comes wholly before the staging, which then refuses the next change', async () => {
  const current = await world();
  const held = await holdDecisionLock(current.core.config.stateDir, current.job);
  const staging = asRunner(current.dir, async () => runHooks(await site(current, fakeRun('nope')), 'before'));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const meanwhile = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([meanwhile.hook_receipts, meanwhile.decision_requests], [undefined, undefined], 'nothing staged while the lock is held');
  await held.release();
  assert.equal((await staging).kind, 'failed');
  const staged = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([staged.hook_receipts!.length, Object.keys(staged.decision_requests!).length], [1, 1]);
  const events = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"decision_requested"'));
  assert.equal(events.length, 1, 'its event appended with it, once');
  // A change sf serve makes after it is refused: the request is pending.
  await assert.rejects(guardedChange(current.ports, { workspace: 'app', ticket: 'T-1' }, async (read) => read()), (error: FactoryError) => error.code === 'invalid_state');
});

test('a during failure stops a builtin handler that is still running: its signal aborts, it drains, its result is unpublished and hook_failed is the stop', async () => {
  const current = await world();
  const hooks = new AttemptHooks(await site(current, async (launch, hook) => (JSON.parse(hook.stdin.toString('utf8')).trigger === 'before' ? fakeRun('{"schema_version":1}')(launch, hook) : fakeRun('nope')(launch, hook))));
  let stoppedEarly = false;
  const clean = async (_job: unknown, _sensitive: unknown, options: { signal?: AbortSignal }): Promise<never> => {
    await new Promise<void>((resolve) => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
    stoppedEarly = true;
    throw options.signal!.reason;
  };
  const outcome = await asRunner(current.dir, () => runGuardedBuiltin({ clean: clean as never }, ALL_CAPABILITIES, builtinInvocation(current, hooks)));
  assert.deepEqual([stoppedEarly, outcome.kind, outcome.kind === 'refused' && outcome.code], [true, 'refused', HOOK_FAILED]);
  // A handler's own failure is its own, never taken for the drain.
  const own = await world();
  const quiet = new AttemptHooks(await site(own, fakeRun('{"schema_version":1}')));
  await assert.rejects(asRunner(own.dir, () => runGuardedBuiltin({ clean: (async () => { throw new Error('boom'); }) as never }, ALL_CAPABILITIES, builtinInvocation(own, quiet))), /boom/);
});

test('the real bubblewrap: a hook reads its input and answers; its output over the bound is output_overflow; its limit is timeout', { skip: !bubblewrapStarts() && BWRAP_CANNOT_START }, async () => {
  const current = await world(null);
  const recovery = await validateRecovery(current.ports, current.job);
  const launch = await hookLaunch(current.ports, current.job, recovery.snapshot.digest, recovery.snapshot.payload.workflow, { stepId: 'run_tests', attempt: current.attempt }, 2);
  const script = (text: string): GuardedHook => ({
    script: Buffer.from(text), scriptSha256: scriptSha256(Buffer.from(text)), stdin: Buffer.from('{"schema_version":1}'), cwd: current.job.worktree!, hidden: [], timeoutMs: 5000,
    signal: new AbortController().signal, maxStdout: HOOK_IO_LIMIT, maxStderr: 16 * 1024,
  });
  const echoed = await runGuardedHook(launch, script('cat\n'));
  assert.deepEqual(echoed.kind === 'exited' && [echoed.exit_code, echoed.stdout.toString('utf8')], [0, '{"schema_version":1}']);
  assert.deepEqual(await runGuardedHook(launch, script(`head -c ${HOOK_IO_LIMIT + 1} /dev/zero\n`)), { kind: 'overflow', stream: 'stdout' });
  assert.deepEqual(await runGuardedHook(launch, script('head -c 20000 /dev/zero >&2\n')), { kind: 'overflow', stream: 'stderr' });
  // The limit counts from before the sandbox is prepared: 5 s leave a busy machine time to start the hook.
  const slow = await runGuardedHook(launch, { ...script('sleep 60\n'), timeoutMs: 5000 });
  assert.deepEqual(slow.kind === 'exited' && slow.timed_out, true);
});

test('budget fuse: a child that ran beside a sibling refused at its launch, held by its after hook\'s guarded stop, is still settled before the budget stop: interrupted with what it measured, nothing left active', async () => {
  const current = await world(INFRA, 'par');
  const at = '2026-12-15T10:05:00.000Z';
  // The child that ran: its record of the iteration, 0.4 USD.
  await mkdir(current.core.jobs.iterationDir('app', 'T-1', 2), { recursive: true });
  await current.core.jobs.writeReview('app', 'T-1', 2, { reviewer: 'claude', verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [], cost_usd: 0.4, started_at: at, ended_at: at });
  const held: GuardedHookResult = { kind: 'stopped', code: 'sandbox_unavailable', message: 'x' } as GuardedHookResult;
  const after = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const begun = await store.beginJoin({ groupId: 'par', groupAttempt: current.attempt, childIds: ['left', 'right'] }, STARTED, () => []);
    const { left, right } = begun.joins![current.attempt]!.childAttempts as { left: string; right: string };
    // The right sibling's launch was refused: settled as a proven zero (src/execution/workflow-stock-launch.ts).
    await store.amend((next) => (settleRefused(next, next.attempts[right]!), true));
    await settleRanReviewers(current.ports, current.job, {}, { root: current.root, run: fakeRun(held), hidden: [] });
    return { checkpoint: (await store.load())!, left, right };
  });
  const { checkpoint, left, right } = after;
  assert.deepEqual([checkpoint.attempts[left]!.disposition, checkpoint.attempts[right]!.disposition], ['interrupted', 'interrupted']);
  assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.4, complete: true });
  assert.equal(checkpoint.hook_receipts, undefined, 'a guarded hold keeps no receipt');
});

test('budget fuse: a round parking on a usage limit whose finished reviewer\'s after hook fails for good: the reviewer settled with its usage, the hook stop published, no park', async () => {
  const current = await world(INFRA, 'par');
  const at = '2026-12-15T10:05:00.000Z';
  await mkdir(current.core.jobs.iterationDir('app', 'T-1', 2), { recursive: true });
  await current.core.jobs.writeReview('app', 'T-1', 2, { reviewer: 'claude', verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [], cost_usd: 0.4, started_at: at, ended_at: at });
  const after = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const begun = await store.beginJoin({ groupId: 'par', groupAttempt: current.attempt, childIds: ['left', 'right'] }, STARTED, () => []);
    const { left, right } = begun.joins![current.attempt]!.childAttempts as { left: string; right: string };
    // The right sibling was limited and settled already; the left one finished clean and its after hook fails.
    await store.amend((next) => (settleRefused(next, next.attempts[right]!), true));
    const stopped = await settleParkedRound(current.ports, current.job, {}, { root: current.root, run: fakeRun('nope'), hidden: [] });
    return { stopped, checkpoint: (await store.load())!, left };
  });
  const { stopped, checkpoint, left } = after;
  assert.equal(stopped, true, 'the caller must not park');
  assert.equal(checkpoint.attempts[left]!.disposition, 'completed');
  assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.4, complete: true });
  assert.equal(checkpoint.hook_receipts?.length, 1, 'the failure\'s receipt is the run\'s durable stop');
  const job = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.state, job.error?.code], ['needs_human', (await hookStopError(current.ports, job)).code]);
});
