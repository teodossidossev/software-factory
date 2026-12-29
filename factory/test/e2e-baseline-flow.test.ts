// The E2E comparison against the frozen delivery target (src/execution/e2e-baseline.ts,
// src/workflow-e2e-baseline.ts): the opt-in (baseline: frozen_target only on an e2e_command binding
// that only e2e command steps run, in a template, a merged workflow and a frozen snapshot's
// validation); the target run in a detached worktree at the job's exact target commit, its leftovers
// reclaimed first, its own deadline, the job's guarded launch without its hooks, the failed specs as
// its selection, and the worktree removed however it ends (a setup failure, a cancellation, an
// integrity change of the job's worktree); every route and cap of the decision after the comparison,
// with no iteration or edge charged by its stops; the stops' codes, Accept and Retry; the
// comparison kept on the completed attempt of a real checkpoint (never a group's), verified against
// the job's target (a moved target or changed bytes prove nothing) and routed again by the recovery;
// isolation without a comparison: no field or floor credit; and the isolation of the job's e2e
// state from the run at the target, through the e2e step itself.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { comparisonText, type E2eBaselineComparison } from '../src/e2e-baseline-report.js';
import type { E2eRun } from '../src/e2e-command.js';
import { E2E_BASELINE_PREFIX, hiddenUnder, runE2eBaseline } from '../src/execution/e2e-baseline.js';
import { runE2eCommand } from '../src/e2e-command.js';
import { pathDenials } from '../src/sandbox-denials.js';
import { BWRAP_CANNOT_START, bubblewrapStarts } from './support/fake-bwrap.js';
import { comparisonStop } from '../src/execution/workflow-command-adapters.js';
import { GuardedCommand, type WorkflowCommandLaunch } from '../src/execution/workflow-command-launch.js';
import { E2E_BASELINE_INCONCLUSIVE, E2E_BASELINE_NO_FIX, E2E_BASELINE_REPRODUCED, workflowStop } from '../src/execution/workflow-dispatch.js';
import type { Job } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import { COMPARISON_NOTE, recordCommandResult } from '../src/result-evidence.js';
import { canonicalResultPath, commandClassic, readBoundResult } from '../src/review-result-store.js';
import { commandResult, commandSha256, parseResult } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { type ActionId, jobActions, NO_FACTS } from '../src/stops.js';
import { buildWorkflow, type EffectiveWorkflow, validateEffectiveWorkflow, WorkflowError } from '../src/workflow.js';
import { positionOf, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, markCompleted, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { type BaselineGiven, completionBaseline, e2eAttemptOf, fixableLabels, routeE2eBaseline, verifiedBaseline } from '../src/workflow-e2e-baseline.js';
import type { WorkflowDecision, WorkflowPosition } from '../src/workflow-evaluator.js';
import { recoverWorkflow, type RecoveryOptions } from '../src/workflow-recovery.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';

const root = await mkdtemp(join(tmpdir(), 'sf-baseline-flow-'));
after(() => rm(root, { recursive: true, force: true }));

// ---- the opt-in -----------------------------------------------------------------------------

const OPEN = { iterations: null, cost_usd: null, codex_tokens: null };
const BINDINGS = {
  executors: { claude: { kind: 'agent', handler: 'claude' }, cmd: { kind: 'command', handler: 'command' } },
  actions: { fix: { executor: 'claude', handler: 'fix' }, e2e: { executor: 'cmd', handler: 'e2e' }, smoke: { executor: 'cmd', handler: 'smoke' } },
  commands: { e2e: { setting: 'e2e_command', baseline: 'frozen_target' } },
};
// fix (the Implementer's Fix), then e2e (the command step), its failure back to fix up to 2 times.
function template(extra: { commands?: Record<string, unknown>; children?: unknown[] } = {}): Record<string, unknown> {
  return {
    schema_version: 1, id: 'mini', bindings: { ...BINDINGS, commands: extra.commands ?? BINDINGS.commands }, limits: OPEN,
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'fix', executor: 'claude', action: 'fix' }, { id: 'e2e', executor: 'cmd', action: 'e2e', command: 'e2e', lock: null, ports: [] }, ...(extra.children ?? [])] },
    transitions: [{ id: 'e2e_fix', from: { node: 'e2e', status: 'fail' }, to: 'fix', cap: 2 }],
  };
}
const build = (value: Record<string, unknown>): EffectiveWorkflow => buildWorkflow('mini', JSON.stringify(value)).workflow;
const messages = (work: () => unknown): string[] => {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof WorkflowError, String(error));
    return error.diagnostics.map((each) => `${each.path}: ${each.message}`);
  }
  assert.fail('expected a WorkflowError');
};

test('opt-in: baseline frozen_target binds only to e2e_command, and only e2e command steps may run that binding (template, merged workflow and frozen snapshot alike)', () => {
  const workflow = build(template());
  assert.deepEqual(workflow.bindings.commands?.e2e, { setting: 'e2e_command', baseline: 'frozen_target' });
  // Without baseline, nothing changes.
  assert.deepEqual(build(template({ commands: { e2e: { setting: 'e2e_command' } } })).bindings.commands?.e2e, { setting: 'e2e_command' });
  assert.ok(messages(() => build(template({ commands: { e2e: { setting: 'test_command', baseline: 'frozen_target' } } }))).length > 0);
  assert.ok(messages(() => build(template({ commands: { e2e: { shell: 'npm run e2e', baseline: 'frozen_target' } } }))).length > 0);
  assert.ok(messages(() => build(template({ commands: { e2e: { setting: 'e2e_command', baseline: 'latest_target' } } }))).length > 0);
  // A smoke step (command executor, another handler) running the same binding: refused at the binding's baseline.
  const smoke = { id: 'smoke', executor: 'cmd', action: 'smoke', command: 'e2e', lock: null, ports: [] };
  assert.deepEqual(messages(() => build(template({ children: [smoke] }))), ['bindings.commands.e2e.baseline: Only an e2e command step runs a command with a baseline.']);
  // The frozen snapshot's validation applies the same checks.
  assert.doesNotThrow(() => validateEffectiveWorkflow(JSON.parse(JSON.stringify(workflow))));
  const frozen = JSON.parse(JSON.stringify(workflow)) as { flow: { children: unknown[] } };
  frozen.flow.children.push(smoke);
  assert.ok(messages(() => validateEffectiveWorkflow(frozen)).some((line) => line.includes('Only an e2e command step runs a command with a baseline.')));
});

// ---- the target run -------------------------------------------------------------------------

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

// A checkout with a base and a target commit, the job's worktree on the base, and the factory's folders.
// The job's worktree has its dependencies (an ignored node_modules); the target commit keeps the
// base's package-lock.json unless lockChanges.
async function site(name: string, options: { lockChanges?: boolean } = {}): Promise<{ checkout: string; worktree: string; worktreeRoot: string; stateDir: string; base: string; target: string; env: NodeJS.ProcessEnv }> {
  const dir = join(root, name);
  const checkout = join(dir, 'checkout');
  await mkdir(checkout, { recursive: true });
  git(checkout, 'init', '-q', '-b', 'main');
  await writeFile(join(checkout, 'app.txt'), 'base\n');
  await writeFile(join(checkout, '.gitignore'), 'node_modules/\n');
  await writeFile(join(checkout, 'package-lock.json'), '{"lockfileVersion": 3, "packages": {"": {"name": "app"}}}\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'base');
  const base = git(checkout, 'rev-parse', 'HEAD');
  await writeFile(join(checkout, 'app.txt'), 'target\n');
  if (options.lockChanges === true) {
    await writeFile(join(checkout, 'package-lock.json'), '{"lockfileVersion": 3, "packages": {"": {"name": "app", "version": "2.0.0"}}}\n');
  }
  git(checkout, 'commit', '-q', '-am', 'target');
  const target = git(checkout, 'rev-parse', 'HEAD');
  const worktreeRoot = join(dir, 'worktrees');
  const worktree = join(worktreeRoot, 'app', 'T-1');
  await mkdir(join(worktreeRoot, 'app'), { recursive: true });
  git(checkout, 'worktree', 'add', '-q', '--detach', worktree, base);
  await mkdir(join(worktree, 'node_modules', 'cypress'), { recursive: true });
  await writeFile(join(worktree, 'node_modules', 'cypress', 'index.js'), 'module.exports = {};\n');
  // Secrets the job's own run hides (ignored files, inside node_modules), and the shared example it does not.
  await writeFile(join(worktree, 'node_modules', 'cypress', '.env'), `TOKEN=${DEPENDENCY_SECRET}\n`);
  await writeFile(join(worktree, 'node_modules', 'cypress', '.env.local'), `TOKEN=${DEPENDENCY_SECRET}\n`);
  await writeFile(join(worktree, 'node_modules', 'cypress', '.env.example'), 'TOKEN=\n');
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(dir, 'home'), { recursive: true });
  return { checkout, worktree, worktreeRoot, stateDir, base, target, env: { ...process.env, HOME: join(dir, 'home') } };
}

// A secret in the job's dependencies, and the paths the job's own e2e run hides, as E2eStep builds them (pathDenials of the job's worktree).
const DEPENDENCY_SECRET = 'dependency-secret-0123456789';
const jobHidden = async (at: Awaited<ReturnType<typeof site>>): Promise<string[]> => (await pathDenials({
  session: 'job', workspace: 'app', checkout: at.checkout, worktree: at.worktree, stateDir: at.stateDir, worktreeRoot: at.worktreeRoot, env: at.env,
})).sandbox.denyRead;

// The job's guarded launch, with hooks the target run must not get.
const HOOKS = { link: () => undefined } as unknown as NonNullable<WorkflowCommandLaunch['hooks']>;
const guard = (): GuardedCommand => new GuardedCommand({
  context: { workspace: 'app', ticket: 'T-1', created_at: '2026-12-15T09:00:00.000Z', snapshot_digest: 'd', step_id: 'e2e', attempt: null, iterations: 0, executor: { kind: 'command', handler: 'e2e' } },
  jobDir: root, stateDir: root, configDir: root, env: {}, bwrapPath: undefined, skillSources: [], credentials: [], lock: null, ports: [], resolvedPorts: [], hooks: HOOKS,
});

const specs = (rows: Array<[string, string]>): { bytes: Buffer } => ({ bytes: Buffer.from(JSON.stringify({ schema_version: 1, specs: rows.map(([id, outcome]) => ({ id, outcome })) })) });
// A stubbed target run that exited with code, its forwarder's matching ending with it.
const ran = (run: E2eRun, code: number) => ({
  aborted: false as const, ending: { kind: 'exit' as const, code },
  record: { command: run.command, started_at: new Date(run.since!).toISOString(), ended_at: new Date().toISOString(), duration_ms: 5, exit_code: code, timed_out: false, outcome: code === 0 ? 'passed' as const : 'failed' as const, output: '', output_truncated: false, ports: [...run.ports], failed_tests: [] },
});
const leftovers = (worktreeRoot: string, checkout: string): string[] => [
  ...execFileSync('ls', ['-A', join(worktreeRoot, 'app')], { encoding: 'utf8' }).split('\n').filter((name) => name.startsWith(E2E_BASELINE_PREFIX)),
  ...git(checkout, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.includes(E2E_BASELINE_PREFIX)),
];

test('target run: a detached worktree at the exact target, leftovers reclaimed first, the failed specs selected, its own deadline, the job launch without hooks; removed after', async () => {
  const at = await site('target-run');
  // An earlier comparison cut off: its folder is reclaimed before the run.
  const stale = join(at.worktreeRoot, 'app', `${E2E_BASELINE_PREFIX}T-1-0123456789ab`);
  await mkdir(stale);
  const seen: E2eRun[] = [];
  let targetDependencies = '';
  const before = Date.now();
  const outcome = await runE2eBaseline({
    job: { workspace: 'app', ticket: 'T-1', worktree: at.worktree, target_commit: at.target }, checkout: at.checkout, worktreeRoot: at.worktreeRoot, stateDir: at.stateDir,
    gitLocked: (work) => work(), command: 'npm run e2e', ports: [4200], primary: specs([['a.cy.ts', 'failed'], ['b.cy.ts', 'passed'], ['c d.cy.ts', 'failed']]), guard: guard(),
    signal: new AbortController().signal, timeoutMs: 123_456, env: at.env, primaryHidden: await jobHidden(at),
    run: async (run) => {
      seen.push(run);
      assert.equal(git(run.cwd, 'rev-parse', 'HEAD'), at.target);
      assert.equal(await readFile(join(run.cwd, 'app.txt'), 'utf8'), 'target\n');
      targetDependencies = (await readdir(join(run.cwd, 'node_modules'))).length === 0 ? 'empty folder' : 'not empty';
      run.onArtifacts!({ screenshots: [], omissions: [], specReport: specs([['a.cy.ts', 'passed'], ['c d.cy.ts', 'failed']]) });
      return ran(run, 1);
    },
  });
  assert.equal(existsSync(stale), false);
  assert.equal(seen.length, 1, JSON.stringify(outcome));
  const run = seen[0]!;
  assert.deepEqual(run.selection, ['a.cy.ts', 'c d.cy.ts']);
  assert.equal(run.specReport, true);
  assert.equal(run.baseCommit, at.target);
  assert.deepEqual(run.changed, []);
  assert.deepEqual(run.ports, [4200]);
  assert.equal(run.timeoutMs, 123_456);
  assert.ok(run.since! >= before);
  assert.equal((run.guard as GuardedCommand).launch.hooks, undefined);
  assert.ok(run.hidden.length > 0);
  // The job worktree's dependencies, bound read-only onto the target worktree's own (empty) node_modules, then the
  // job run's hides of its .env files there (ignored ones; the shared example is never hidden), each after the bind.
  const [bind, ...hides] = run.dependencyMounts!;
  assert.deepEqual(bind, { kind: 'bind', source: join(await realpath(at.worktree), 'node_modules'), target: join(run.cwd, 'node_modules') });
  assert.deepEqual(hides.map((mount) => mount.kind === 'hide' ? [mount.target, mount.directory] : mount).sort(), [
    [join(run.cwd, 'node_modules', 'cypress', '.env'), false], [join(run.cwd, 'node_modules', 'cypress', '.env.local'), false],
  ]);
  assert.equal(targetDependencies, 'empty folder');
  assert.equal(outcome.kind, 'compared');
  const comparison = (outcome as { comparison: E2eBaselineComparison }).comparison;
  assert.equal(comparison.disposition, 'fixable');
  assert.equal(comparison.target_commit, at.target);
  assert.deepEqual(comparison.pairs, [{ id: 'a.cy.ts', target: 'passed' }, { id: 'c d.cy.ts', target: 'failed' }]);
  assert.deepEqual(leftovers(at.worktreeRoot, at.checkout), []);
});

test('target run: its command\'s ending reaches the comparison; a verified SIGTERM or no ending is inconclusive before its complete mixed report, an exit of 143 is compared', async () => {
  const at = await site('target-ending');
  const verdicts: string[] = [];
  for (const ending of [{ kind: 'signal' as const, signal: 'SIGTERM' as const }, undefined, { kind: 'exit' as const, code: 143 }]) {
    const outcome = await runE2eBaseline({
      job: { workspace: 'app', ticket: 'T-1', worktree: at.worktree, target_commit: at.target }, checkout: at.checkout, worktreeRoot: at.worktreeRoot, stateDir: at.stateDir,
      gitLocked: (work) => work(), command: 'npm run e2e', ports: [], primary: specs([['a', 'failed'], ['b', 'failed']]), guard: guard(), signal: new AbortController().signal, env: at.env,
      primaryHidden: [],
      run: async (run) => {
        run.onArtifacts!({ screenshots: [], omissions: [], specReport: specs([['a', 'passed'], ['b', 'failed']]) });
        const { ending: _ending, ...result } = ran(run, 143);
        return ending === undefined ? result : { ...result, ending };
      },
    });
    assert.equal(outcome.kind, 'compared');
    const comparison = (outcome as { comparison: E2eBaselineComparison }).comparison;
    verdicts.push(`${comparison.disposition}: ${comparison.reason}`);
  }
  assert.deepEqual(verdicts, [
    'inconclusive: the run at the target ended on SIGTERM', 'inconclusive: the run at the target gave no proof that it exited normally', 'fixable: 1 of the 2 failed specs passed at the target',
  ]);
  assert.deepEqual(leftovers(at.worktreeRoot, at.checkout), []);
});

test('target run: a cancellation publishes nothing, an integrity change of the job worktree is the guard stop, a setup failure, a missing proof or a timed-out job run is inconclusive; nothing is left', async () => {
  const at = await site('target-ends');
  const job = { workspace: 'app', ticket: 'T-1', worktree: at.worktree, target_commit: at.target };
  const base = { job, checkout: at.checkout, worktreeRoot: at.worktreeRoot, stateDir: at.stateDir, gitLocked: <T>(work: () => Promise<T>) => work(), command: 'npm run e2e', ports: [], guard: guard(), env: at.env, primaryHidden: [] };
  const primary = specs([['a', 'failed']]);
  const controller = new AbortController();
  const cancelled = await runE2eBaseline({
    ...base, primary, signal: controller.signal, run: async () => {
      controller.abort();
      return { aborted: true };
    },
  });
  assert.deepEqual(cancelled, { kind: 'aborted' });
  const aborted = new AbortController();
  aborted.abort();
  let called = 0;
  assert.deepEqual(await runE2eBaseline({ ...base, primary, signal: aborted.signal, run: async (run) => (called += 1, ran(run, 1)) }), { kind: 'aborted' });
  const integrity = await runE2eBaseline({
    ...base, primary, signal: new AbortController().signal, run: async (run) => {
      await mkdir(join(at.worktree, '.claude'), { recursive: true });
      await writeFile(join(at.worktree, '.claude', 'settings.json'), '{}');
      run.onArtifacts!({ screenshots: [], omissions: [], specReport: specs([['a', 'failed']]) });
      return ran(run, 1);
    },
  });
  assert.deepEqual(integrity, { kind: 'integrity', changed: '.claude' });
  await rm(join(at.worktree, '.claude'), { recursive: true });
  // Cancelled after it changed the job's worktree: no comparison, the changed path kept for the step's integrity stop.
  const stopping = new AbortController();
  const cancelledChange = await runE2eBaseline({
    ...base, primary, signal: stopping.signal, run: async () => {
      await mkdir(join(at.worktree, '.codex'), { recursive: true });
      stopping.abort();
      return { aborted: true };
    },
  });
  assert.deepEqual(cancelledChange, { kind: 'aborted', changed: '.codex' });
  await rm(join(at.worktree, '.codex'), { recursive: true });
  // A target the checkout does not have: the worktree cannot be made; the run never starts.
  const missing = await runE2eBaseline({ ...base, job: { ...job, target_commit: 'f'.repeat(40) }, primary, signal: new AbortController().signal, run: async (run) => (called += 1, ran(run, 1)) });
  assert.equal(missing.kind, 'compared');
  assert.match((missing as { comparison: E2eBaselineComparison }).comparison.reason, /^the worktree at the target could not be set up/u);
  assert.equal((missing as { comparison: E2eBaselineComparison }).comparison.disposition, 'inconclusive');
  // No frozen target, or a job report that proves no failed spec: inconclusive before any worktree.
  const unpinned = await runE2eBaseline({ ...base, job: { ...job, target_commit: null }, primary, signal: new AbortController().signal, run: async (run) => (called += 1, ran(run, 1)) });
  assert.equal((unpinned as { comparison: E2eBaselineComparison }).comparison.reason, 'the job has no frozen delivery target');
  const unproved = await runE2eBaseline({ ...base, primary: { absent: true }, signal: new AbortController().signal, run: async (run) => (called += 1, ran(run, 1)) });
  assert.equal((unproved as { comparison: E2eBaselineComparison }).comparison.reason, "the job's run: the run left no spec report");
  // A job's run that timed out after it wrote a valid report of the specs it reached: inconclusive, nothing runs at the target.
  const timedOut = await runE2eBaseline({ ...base, primary, primaryTimedOut: true, signal: new AbortController().signal, run: async (run) => (called += 1, ran(run, 1)) });
  assert.equal((timedOut as { comparison: E2eBaselineComparison }).comparison.disposition, 'inconclusive');
  assert.equal((timedOut as { comparison: E2eBaselineComparison }).comparison.reason, "the job's run timed out, so its spec report cannot name every failed spec");
  assert.equal(called, 0);
  // A target run that left no report: inconclusive, each spec not run.
  const silent = await runE2eBaseline({ ...base, primary, signal: new AbortController().signal, run: async (run) => ran(run, 1) });
  assert.deepEqual((silent as { comparison: E2eBaselineComparison }).comparison.pairs, [{ id: 'a', target: 'not run' }]);
  assert.deepEqual(leftovers(at.worktreeRoot, at.checkout), []);
});

test('dependencies: no node_modules, a linked one, a lockfile missing or different at the target, or a target with its own node_modules runs no baseline: inconclusive with the reason, nothing left', async () => {
  const runOf = async (at: Awaited<ReturnType<typeof site>>): Promise<{ comparison: E2eBaselineComparison; called: number }> => {
    let called = 0;
    const outcome = await runE2eBaseline({
      job: { workspace: 'app', ticket: 'T-1', worktree: at.worktree, target_commit: at.target }, checkout: at.checkout, worktreeRoot: at.worktreeRoot, stateDir: at.stateDir,
      gitLocked: (work) => work(), command: 'npm run e2e', ports: [], primary: specs([['a', 'failed']]), guard: guard(), signal: new AbortController().signal, env: at.env, primaryHidden: [],
      run: async (run) => (called += 1, ran(run, 1)),
    });
    assert.equal(outcome.kind, 'compared');
    assert.deepEqual(leftovers(at.worktreeRoot, at.checkout), []);
    return { comparison: (outcome as { comparison: E2eBaselineComparison }).comparison, called };
  };
  const inconclusiveWith = async (at: Awaited<ReturnType<typeof site>>, reason: string): Promise<void> => {
    const { comparison, called } = await runOf(at);
    assert.deepEqual([comparison.disposition, comparison.reason, comparison.pairs, called], ['inconclusive', reason, [{ id: 'a', target: 'not run' }], 0]);
  };
  const missing = await site('deps-missing');
  await rm(join(missing.worktree, 'node_modules'), { recursive: true });
  await inconclusiveWith(missing, "the job's worktree has no node_modules to run the specs at the target with");
  const linked = await site('deps-linked');
  await rm(join(linked.worktree, 'node_modules'), { recursive: true });
  await mkdir(join(root, 'deps-linked', 'elsewhere'));
  await symlink(join(root, 'deps-linked', 'elsewhere'), join(linked.worktree, 'node_modules'));
  await inconclusiveWith(linked, "the job's worktree's node_modules is not a folder of its own");
  await inconclusiveWith(await site('deps-lock-changed', { lockChanges: true }), 'package-lock.json differs between the job\'s worktree and the target, so its node_modules may not fit the target');
  const unlocked = await site('deps-lock-missing');
  await rm(join(unlocked.worktree, 'package-lock.json'));
  await inconclusiveWith(unlocked, 'package-lock.json is missing in the job\'s worktree or at the target, so its node_modules may not fit the target');
  const linkedLock = await site('deps-lock-linked');
  await rm(join(linkedLock.worktree, 'package-lock.json'));
  await symlink(join(linkedLock.checkout, 'package-lock.json'), join(linkedLock.worktree, 'package-lock.json'));
  await inconclusiveWith(linkedLock, 'package-lock.json is missing in the job\'s worktree or at the target, so its node_modules may not fit the target');
  // A target commit that tracks a node_modules of its own: never bound over.
  const tracked = await site('deps-tracked');
  await mkdir(join(tracked.checkout, 'node_modules'));
  await writeFile(join(tracked.checkout, 'node_modules', 'vendored.js'), 'x\n');
  git(tracked.checkout, 'add', '-f', 'node_modules/vendored.js');
  git(tracked.checkout, 'commit', '-q', '-m', 'vendored');
  await inconclusiveWith({ ...tracked, target: git(tracked.checkout, 'rev-parse', 'HEAD') }, 'the target has its own node_modules');
  // The same lockfile and a folder of its own: the run goes on, with the binding.
  const bound = await runOf(await site('deps-bound'));
  assert.equal(bound.called, 1);
});

test('dependencies in the real sandbox: an .env inside the bound node_modules cannot be read in the target run, while the rest of it can', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const at = await site('deps-sandbox');
  let output = '';
  const outcome = await runE2eBaseline({
    job: { workspace: 'app', ticket: 'T-1', worktree: at.worktree, target_commit: at.target }, checkout: at.checkout, worktreeRoot: at.worktreeRoot, stateDir: at.stateDir,
    gitLocked: (work) => work(), command: 'npm run e2e', ports: [], primary: specs([['a', 'failed']]), guard: guard(), signal: new AbortController().signal, env: at.env,
    primaryHidden: await jobHidden(at), timeoutMs: 60_000,
    // The target run as it mounts, through the classic sandbox (no guarded launch here): it reads the bound files.
    run: async ({ guard: _guard, ...run }) => {
      const result = await runE2eCommand({
        ...run, command: 'cat node_modules/cypress/index.js; cat node_modules/cypress/.env; cat node_modules/cypress/.env.local; cat node_modules/cypress/.env.example; exit 1',
      });
      output = result.aborted ? '' : result.record.output;
      return result;
    },
  });
  assert.equal(outcome.kind, 'compared');
  assert.match(output, /module\.exports = \{\};/u);
  assert.match(output, /^TOKEN=$/mu);
  assert.doesNotMatch(output, new RegExp(DEPENDENCY_SECRET, 'u'));
  assert.deepEqual(leftovers(at.worktreeRoot, at.checkout), []);
});

test('dependency hides: only the job run\'s hides under its node_modules, by either spelling, once each, a folder as a folder; gone ones left out', async () => {
  const at = await site('deps-hides');
  const own = await realpath(at.worktree);
  await mkdir(join(at.worktree, 'node_modules', 'pkg', '.env.d'), { recursive: true });
  const hidden = [
    join(at.worktree, 'node_modules', 'cypress', '.env'), join(own, 'node_modules', 'cypress', '.env'), join(own, 'node_modules', 'pkg', '.env.d'),
    join(own, 'node_modules', 'cypress', '.env.gone'), join(own, '.env'), join(own, 'node_modules-other', '.env'), '/elsewhere/node_modules/.env',
  ];
  assert.deepEqual(await hiddenUnder(own, at.worktree, '/target/node_modules', hidden), [
    { kind: 'hide', target: '/target/node_modules/cypress/.env', directory: false }, { kind: 'hide', target: '/target/node_modules/pkg/.env.d', directory: true },
  ]);
  // The job run's own denials name the ignored .env files of its node_modules, not the shared example.
  const denied = await jobHidden(at);
  assert.ok(denied.some((path) => path.endsWith(join('node_modules', 'cypress', '.env'))));
  assert.ok(denied.some((path) => path.endsWith(join('node_modules', 'cypress', '.env.local'))));
  assert.equal(denied.some((path) => path.endsWith('.env.example')), false);
});

// ---- the state ------------------------------------------------------------------------------

// A bwrap that only runs the command, in its folder: the comparison's two runs need no real sandbox here.
const PLAIN_BWRAP = ['#!/bin/sh', 'dir=', 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift', 'cd "$dir" || exit 1', 'exec "$@"', ''].join('\n');

// The e2e step itself on an opted-in workflow job that keeps the state "before": its run fails and is
// compared. Each run notes the state it finds and leaves its own name as the state; refused: the
// job's run leaves a link instead; changes: the run at the target changes a watched path of the job's
// worktree; closeFails: no descriptor of a state can be closed; hostTmp: the host's temporary directory.
// What each run found, the job's state after the end, the e2e result's omissions, each state file the
// factory opened with whether the run at the target had run by then, the run directory of each run, and
// those left.
async function comparedStep(name: string, given: { refused?: boolean; changes?: boolean; closeFails?: boolean; hostTmp?: string }): Promise<{
  found: Record<string, string>; state: string; omissions: unknown[]; stopCode: string | undefined; comparison: boolean; opened: Array<[string, string]>; dirs: string[]; left: string[];
}> {
  const { Core } = await import('../src/execution/core.js');
  const { E2eStep } = await import('../src/execution/e2e-step.js');
  const { checkpointStore } = await import('../src/execution/workflow-dispatch-recovery.js');
  const { jobReviewResults } = await import('../src/review-result-store.js');
  const at = await site(name);
  const dir = join(root, name);
  const { PATH: path, HOME: home, TMPDIR: tmpBefore } = process.env;
  const opened: Array<[string, string]> = [];
  const { open } = fsPromises;
  try {
    fsPromises.open = async (...args) => {
      const file = basename(String(args[0]));
      const handle = await open(...args);
      if (file === 'state' || file === 'e2e-state') {
        opened.push([file, existsSync(join(dir, 'found-target')) ? 'after the comparison' : 'before it']);
        if (given.closeFails === true) {
          const close = handle.close.bind(handle);
          handle.close = async () => {
            await close();
            throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
          };
        }
      }
      return handle;
    };
    syncBuiltinESMExports();
    await mkdir(join(dir, 'bin'));
    await writeFile(join(dir, 'bin', 'bwrap'), PLAIN_BWRAP, { mode: 0o755 });
    process.env.PATH = `${join(dir, 'bin')}:${path ?? ''}`;
    process.env.HOME = join(dir, 'home');
    if (given.hostTmp !== undefined) {
      process.env.TMPDIR = given.hostTmp;
    }
    const report = (a: string): string => JSON.stringify({ schema_version: 1, specs: [{ id: 'a', outcome: a }, { id: 'b', outcome: 'failed' }] });
    await writeFile(join(dir, 'e2e.sh'), [
      's="$E2E_ARTIFACT_DIR/state"', 'who=job', `report='${report('failed')}'`, `if [ -n "$E2E_SPEC_SELECTION" ]; then who=target; report='${report('passed')}'; fi`,
      `if [ -e "$s" ]; then cp "$s" "${dir}/found-$who"; else printf none > "${dir}/found-$who"; fi`, 'printf "$who" > "$s"', `dirname "$E2E_ARTIFACT_DIR" > "${dir}/dir-$who"`,
      ...(given.refused === true ? ['if [ "$who" = job ]; then ln -sf /etc/hostname "$s"; fi'] : []),
      ...(given.changes === true ? [`if [ "$who" = target ]; then mkdir '${at.worktree}/.claude'; fi`] : []),
      'printf "%s" "$report" > "$E2E_ARTIFACT_DIR/spec-results.json"', 'exit 1', '',
    ].join('\n'));
    const config = { stateDir: at.stateDir, worktreeRoot: at.worktreeRoot, checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5, e2eTimeoutMs: 60_000 } as import('../src/config.js').Config;
    const workspace = { name: 'app', workCheckout: at.checkout } as import('../src/registry.js').Workspace;
    const core = new Core(config, async () => workspace, () => undefined, '', {});
    const own = {
      ...JOB, branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: at.base, target_commit: at.target, worktree: at.worktree, prepared_commit: null, mr_attempts: 1,
      mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, updated_at: JOB.created_at, mr: null, engine: 'workflow',
    } as unknown as import('../src/jobs.js').Job;
    await core.jobs.write(own);
    const jobDir = core.jobs.dir('app', 'T-1');
    await writeFile(join(jobDir, 'e2e-state'), 'before');
    await mkdir(core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
    await writeFile(join(core.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, base_commit: at.base, changed_files: [] }));
    const workflow = build(template());
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { e2e: null } };
    await writeWorkflowSnapshot(jobDir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
    const settings = { config, handbook: '', resolve: async () => workspace, maxRunning: undefined, archiveTicket: undefined };
    const taken = await tryLock(lockPath(jobDir));
    assert.ok('held' in taken);
    try {
      const store = await checkpointStore({ store: core, locks: core, settings } as unknown as import('../src/execution/workflow-dispatch-recovery.js').WorkflowPorts, own);
      await store.initialize({ stepId: 'e2e', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: ZERO, now: NOW, edgeCapSettings: {} });
    } finally {
      await taken.held.release();
    }
    const stopped = await new Promise<{ code: string } | undefined>((resolve) => {
      const store = {
        jobs: core.jobs, job: (w: string, t: string) => core.job(w, t),
        transition: async (...args: Parameters<typeof core.transition>) => {
          const next = await core.transition(...args);
          resolve(args[3]);
          return next;
        },
      };
      new E2eStep({
        store, locks: core, settings, sessions: { live: new Map(), reviews: new Map(), appendLive: async () => undefined, afterSession: async () => undefined },
        runner: { serveRunners: () => assert.fail('no runners'), runnerJob: () => ({ workspace: 'app', ticket: 'T-1' }), runners: undefined },
        stop: { isStopping: () => false, setStopping: () => undefined }, fix: async () => resolve(undefined),
      } as unknown as import('../src/execution/test-step.js').TestStepPorts).start(own, workspace, { command: `. '${join(dir, 'e2e.sh')}'`, ports: [] }, { attempts: 1, passed: () => assert.fail('the run failed') });
    });
    const found = Object.fromEntries(await Promise.all(['job', 'target'].map(async (who) => [who, await readFile(join(dir, `found-${who}`), 'utf8')] as const)));
    const dirs = await Promise.all(['job', 'target'].map(async (who) => (await readFile(join(dir, `dir-${who}`), 'utf8')).trimEnd()));
    const [result, ...more] = (await jobReviewResults(core.jobs, own)).filter((each) => each.step === 'e2e');
    assert.deepEqual(more, []);
    return {
      found, state: await readFile(join(jobDir, 'e2e-state'), 'utf8'), omissions: result!.omissions, stopCode: stopped?.code, comparison: result!.evidence.some((each) => each.kind === 'comparison'),
      opened, dirs, left: dirs.filter((each) => existsSync(each)),
    };
  } finally {
    fsPromises.open = open;
    syncBuiltinESMExports();
    process.env.PATH = path;
    process.env.HOME = home;
    if (tmpBefore === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = tmpBefore;
    }
  }
}

const LOADED = ['e2e-state', 'before it'];

test('the state with a host temporary directory outside /tmp: the step\'s runs have their directories in /tmp, which every sandbox hides, and the state goes from the job to its run and back', async () => {
  const hostTmp = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.sf-host-tmp-'));
  try {
    const { found, state, dirs, left } = await comparedStep('state-host-tmp', { hostTmp });
    assert.deepEqual([found, state, dirs.map(dirname), left], [{ job: 'before', target: 'none' }, 'job', ['/tmp', '/tmp'], []]);
  } finally {
    await rm(hostTmp, { recursive: true, force: true });
  }
});

test('the state: the comparison\'s run at the target finds none and what it leaves is never the job\'s; the job\'s own run finds the job\'s, and what it leaves is read once the comparison has ended, and replaces it', async () => {
  const { found, state, omissions, comparison, opened, left } = await comparedStep('state-compared', {});
  assert.deepEqual([found, state, omissions, comparison], [{ job: 'before', target: 'none' }, 'job', [], true]);
  assert.deepEqual([opened, left], [[LOADED, ['state', 'after the comparison']], []]);
});

test('the state after the comparison: a refused one is the job\'s run\'s one omission; a comparison that ends the run with a typed stop keeps the job\'s state, what the job\'s run left is never read, and a refused one adds no omission', async () => {
  const refused = await comparedStep('state-refused', { refused: true });
  assert.deepEqual([refused.state, refused.omissions, refused.comparison, refused.left], ['before', [{ kind: 'artifacts', reason: 'unsafe path' }], true, []]);
  for (const given of [{ changes: true }, { changes: true, refused: true }]) {
    const { found, state, omissions, stopCode, comparison, opened, left } = await comparedStep(`state-changed-${String('refused' in given)}`, given);
    assert.deepEqual([found, state, omissions, stopCode, comparison], [{ job: 'before', target: 'none' }, 'before', [], 'sandbox_integrity_changed', false], JSON.stringify(given));
    assert.deepEqual([opened, left], [[LOADED], []], JSON.stringify(given));
  }
});

test('the state when no descriptor of one can be closed: the command starts without the saved one, what it leaves is a refused one, and the run is compared as any failure', async () => {
  const { found, state, omissions, stopCode, comparison, opened } = await comparedStep('state-unclosed', { closeFails: true });
  assert.deepEqual([found, state, omissions, comparison], [{ job: 'none', target: 'none' }, 'before', [{ kind: 'artifacts', reason: 'invalid' }], true]);
  assert.notEqual(stopCode, 'e2e_unavailable');
  assert.deepEqual(opened, [LOADED, ['state', 'after the comparison']]);
});

// ---- the routes -----------------------------------------------------------------------------

const SOURCE: WorkflowPosition = { stepId: 'mr_prep', attempt: '20261215T100000000Z-0000000a', iterations: 3, edgeUses: { 4: 1 } };
const back: WorkflowDecision = { source: SOURCE, findings: [], iterationDelta: 1, incrementEdgeIndex: 4, kind: 'back', to: 'fix', rule: { kind: 'edge', edgeId: 'e2e_fix', edgeIndex: 4 } };
const capped: WorkflowDecision = { source: SOURCE, findings: [], iterationDelta: 0, kind: 'needs_human', at: 'mr_prep', reason: { code: 'edge_cap', cap: 2, edgeId: 'e2e_fix', edgeIndex: 4 } };
const advance: WorkflowDecision = { source: SOURCE, findings: [], iterationDelta: 0, kind: 'advance', to: 'mr_text', rule: { kind: 'sequential' } };
const costly: WorkflowDecision = { source: SOURCE, findings: [], iterationDelta: 0, kind: 'needs_human', at: 'mr_prep', reason: { code: 'cost_cap', usage: 'claude_usd' } };
const stopOf = (code: string, at = 'mr_prep'): WorkflowDecision => ({ source: SOURCE, findings: [], iterationDelta: 0, kind: 'needs_human', at, reason: { code } as never });

test('routes: reproduced stops, fixable keeps only the evaluator capped e2e_fix, inconclusive and unverified stop; each stop charges nothing', () => {
  assert.equal(routeE2eBaseline(back, undefined), back);
  assert.equal(routeE2eBaseline(capped, undefined), capped);
  assert.deepEqual(routeE2eBaseline(back, 'reproduced'), stopOf('e2e_baseline_reproduced'));
  assert.deepEqual(routeE2eBaseline(capped, 'reproduced'), stopOf('e2e_baseline_reproduced'));
  assert.equal(routeE2eBaseline(back, 'fixable'), back);
  assert.deepEqual(routeE2eBaseline(capped, 'fixable'), stopOf('e2e_baseline_no_fix'));
  assert.deepEqual(routeE2eBaseline(advance, 'fixable'), stopOf('e2e_baseline_no_fix'));
  const otherBack: WorkflowDecision = { ...back, rule: { kind: 'edge', edgeId: 'review_fix', edgeIndex: 1 } };
  assert.deepEqual(routeE2eBaseline(otherBack, 'fixable'), stopOf('e2e_baseline_no_fix'));
  assert.deepEqual(routeE2eBaseline(back, 'inconclusive'), stopOf('e2e_baseline_inconclusive'));
  assert.deepEqual(routeE2eBaseline(back, 'unverified'), stopOf('e2e_baseline_inconclusive'));
  for (const verdict of ['reproduced', 'fixable', 'inconclusive', 'unverified'] as const) {
    const routed = routeE2eBaseline(back, verdict);
    assert.equal(routed.iterationDelta, verdict === 'fixable' ? 1 : 0);
    assert.equal(routed.incrementEdgeIndex, verdict === 'fixable' ? 4 : undefined);
    // The run's cost stop outranks every comparison.
    assert.equal(routeE2eBaseline(costly, verdict), costly);
  }
  // A standalone step's own stop keeps its place.
  assert.deepEqual(routeE2eBaseline({ ...capped, at: 'e2e' }, 'reproduced'), stopOf('e2e_baseline_reproduced', 'e2e'));
});

test('stop table: reproduced and no Fix are e2e_failed with Accept; inconclusive is e2e_unavailable without Accept, its own reason first', () => {
  // Without the Claude review, Accept does not wait for a clean one.
  const offers = (error: { code: string; message: string }): ActionId[] => {
    const stopped = { workspace: 'app', ticket: 'T-1', state: 'needs_human', iteration: 2, claude_review: false, error } as Job;
    return jobActions(stopped, NO_FACTS, new Date()).actions.map((item) => item.action);
  };
  const reproduced = workflowStop({ code: 'e2e_baseline_reproduced' }, 'mr_prep');
  assert.ok(reproduced.kind === 'stop');
  assert.deepEqual(reproduced.error, { code: 'e2e_failed', message: E2E_BASELINE_REPRODUCED });
  assert.equal(E2E_BASELINE_REPRODUCED, 'All failed E2E specs also failed on the pinned target.');
  assert.ok(offers(reproduced.error).includes('accept'));
  const noFix = workflowStop({ code: 'e2e_baseline_no_fix' }, 'mr_prep');
  assert.ok(noFix.kind === 'stop');
  assert.deepEqual(noFix.error, { code: 'e2e_failed', message: E2E_BASELINE_NO_FIX });
  assert.equal(E2E_BASELINE_NO_FIX, 'The workflow offers no further E2E Fix.');
  assert.ok(offers(noFix.error).includes('accept'));
  const unknown = workflowStop({ code: 'e2e_baseline_inconclusive' }, 'mr_prep');
  assert.ok(unknown.kind === 'stop');
  assert.deepEqual(unknown.error, { code: 'e2e_unavailable', message: E2E_BASELINE_INCONCLUSIVE });
  assert.equal(offers(unknown.error).includes('accept'), false);
  assert.ok(offers(unknown.error).includes('retry'));
  const said = workflowStop({ code: 'e2e_baseline_inconclusive' }, 'mr_prep', { code: 'e2e_unavailable', message: 'The run at the target timed out.\nmore' });
  assert.ok(said.kind === 'stop');
  assert.equal(said.error.message, 'The run at the target timed out.\nmore');
});

// ---- the checkpoint, the proof and the recovery ---------------------------------------------

const JOB = { workspace: 'app', ticket: 'T-1', created_at: '2026-12-15T09:00:00.000Z' };
const ZERO = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const TARGET = 'b'.repeat(40);
const redactor = new Redactor({ cwd: '/wt/T-1', env: {}, home: '/home/someone', secrets: [] });
const locks: HeldLock[] = [];
after(async () => {
  for (const lock of locks) {
    await lock.release();
  }
});

let jobs = 0;
// A job held by this process as its runner, its checkpoint at the e2e step with an attempt begun.
async function job(): Promise<{ store: WorkflowCheckpointStore; dir: string; attempt: string; workflow: EffectiveWorkflow }> {
  jobs += 1;
  const dir = join(root, `job-${jobs}`);
  const workflow = build(template());
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { e2e: null } };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  locks.push(taken.held);
  const store = new WorkflowCheckpointStore(dir, JOB, redactor);
  await store.initialize({ stepId: 'e2e', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage: ZERO, now: NOW, edgeCapSettings: {} });
  const begun = await store.beginAttempt({ stepId: 'e2e', attempt: null, iterations: 0, edgeUses: {} }, new Date(NOW).toISOString(), []);
  return { store, dir, attempt: begun.position.attempt!, workflow };
}

// The e2e attempt's failed result, with or without a comparison, published and bound.
async function published(store: WorkflowCheckpointStore, dir: string, attempt: string, comparison?: E2eBaselineComparison): Promise<string> {
  const startedAt = new Date(NOW).toISOString();
  const adapter = await recordCommandResult({ workspace: 'app', ticket: 'T-1', stateDir: root, cwd: '/wt/T-1' }, { step: 'e2e', jobDir: dir, iteration: 1, startedAt, output: undefined, ...(comparison !== undefined ? { comparison } : {}) },
    (scrub, id, files) => commandResult('e2e', 1, { status: 'fail', reason: 'exited with 1', classicReason: null, reusedFrom: null }, files, { startedAt, endedAt: startedAt }, scrub, id,
      { command_sha256: commandSha256('npm run e2e'), started_at: startedAt, ended_at: startedAt, outcome: 'failed' }), { redactor: async () => redactor });
  assert.ok(adapter !== undefined);
  const path = canonicalResultPath('e2e', 1, adapter)!;
  const sha256 = createHash('sha256').update(await readFile(join(dir, path))).digest('hex');
  await store.bindResult(attempt, { adapterAttempt: adapter, resultRef: { attempt: adapter, path, step: 'e2e', iteration: 1, sha256 } });
  return adapter;
}

const fixable: E2eBaselineComparison = {
  disposition: 'fixable', target_commit: TARGET, started_at: '2026-12-15T11:00:00.000Z', ended_at: '2026-12-15T11:01:00.000Z', reason: '1 of the 2 failed specs passed at the target',
  pairs: [{ id: 'login.cy.ts', target: 'passed' }, { id: 'cart.cy.ts', target: 'failed' }],
};

test('proof: the comparison is kept on the completed attempt with its evidence; it verifies against the job target, and a moved target or changed bytes prove nothing', async () => {
  const { store, dir, attempt, workflow } = await job();
  const adapter = await published(store, dir, attempt, fixable);
  const result = parseResult(JSON.parse(await readFile(join(dir, canonicalResultPath('e2e', 1, adapter)!), 'utf8')));
  const entry = result?.evidence.find((each) => each.kind === 'comparison');
  assert.equal(entry?.path, `evidence/e2e/${adapter}/baseline-comparison.txt`);
  assert.equal(entry?.note, COMPARISON_NOTE);
  const kept = await readFile(join(dir, entry!.path), 'utf8');
  assert.equal(kept, comparisonText(fixable, redactor));
  const metadata = await completionBaseline(dir, store, (await store.load())!, attempt, { disposition: 'fixable', target_commit: TARGET });
  assert.deepEqual(metadata.e2eBaseline, { disposition: 'fixable', target_commit: TARGET, path: entry!.path, sha256: createHash('sha256').update(kept).digest('hex') });
  const completed = await store.completeAttempt({ stepId: 'e2e', attempt, status: 'fail', findings: [] }, {}, metadata);
  assert.deepEqual(completed.attempts[attempt]?.e2eBaseline, metadata.e2eBaseline);
  assert.equal(e2eAttemptOf(completed, workflow, attempt), attempt);
  assert.equal(await verifiedBaseline(dir, { target_commit: TARGET }, completed, attempt), 'fixable');
  // No decision taken on it yet: no Fix list.
  assert.equal(await fixableLabels(dir, { target_commit: TARGET }, completed, workflow), undefined);
  const decided = (await recoverWorkflow(store, recovery(async () => 'fixable')) as { checkpoint: WorkflowCheckpointV1 }).checkpoint;
  assert.equal(decided.decisions.last?.decision.source.attempt, attempt);
  assert.deepEqual(await fixableLabels(dir, { target_commit: TARGET }, decided, workflow), ['login.cy.ts']);
  // The job's target moved (a new Clean): the old comparison proves nothing.
  assert.equal(await verifiedBaseline(dir, { target_commit: 'c'.repeat(40) }, completed, attempt), 'unverified');
  assert.equal(await fixableLabels(dir, { target_commit: 'c'.repeat(40) }, decided, workflow), undefined);
  // An attempt without a comparison has none to route by.
  assert.equal(await verifiedBaseline(dir, { target_commit: TARGET }, completed, undefined), undefined);
  // Its bytes changed since they were bound.
  await writeFile(join(dir, entry!.path), kept.replace('passed: login', 'passed: logout'));
  assert.equal(await verifiedBaseline(dir, { target_commit: TARGET }, completed, attempt), 'unverified');
  assert.equal(await fixableLabels(dir, { target_commit: TARGET }, decided, workflow), undefined);
});

test('stale proof: a newer e2e attempt without a comparison never takes an older attempt\'s Fix list; the Retry and Accept predicate holds only for an inconclusive or unproved comparison', async () => {
  const { store, dir, attempt, workflow } = await job();
  await published(store, dir, attempt, fixable);
  const first = await store.completeAttempt({ stepId: 'e2e', attempt, status: 'fail', findings: [] }, {},
    await completionBaseline(dir, store, (await store.load())!, attempt, { disposition: 'fixable', target_commit: TARGET }));
  // A fixable verdict is neither a Retry's nor a refused Accept's comparison stop.
  assert.equal(await comparisonStop(dir, { target_commit: TARGET }, first, workflow), false);
  // Its proof lost (the target moved): it is.
  assert.equal(await comparisonStop(dir, { target_commit: 'c'.repeat(40) }, first, workflow), true);
  // Its Fix decided: the list is the first attempt's.
  const retried = await recoverWorkflow(store, recovery(async () => 'fixable'));
  assert.equal((retried as { stepId: string }).stepId, 'fix');
  const at = (retried as { checkpoint: WorkflowCheckpointV1 }).checkpoint;
  assert.deepEqual(await fixableLabels(dir, { target_commit: TARGET }, at, workflow), ['login.cy.ts']);
  // The same e2e step again, completed without a comparison (its run passed, or was not compared).
  const fixed = await store.completeAttempt({ stepId: 'fix', attempt: at.position.attempt!, status: 'pass', findings: [] }, {});
  const next = await recoverWorkflow(store, recovery(async () => undefined));
  assert.equal((next as { stepId: string }).stepId, 'e2e', JSON.stringify(fixed.position));
  const second = (next as { attempt: string }).attempt;
  await published(store, dir, second);
  const latest = await store.completeAttempt({ stepId: 'e2e', attempt: second, status: 'fail', findings: [] }, {});
  assert.equal(await comparisonStop(dir, { target_commit: TARGET }, latest, workflow), false);
  // Its own Fix decided (no comparison read): the first attempt's list never stands in for it.
  const again = (await recoverWorkflow(store, recovery()) as { checkpoint: WorkflowCheckpointV1 }).checkpoint;
  assert.equal(again.decisions.last?.decision.source.attempt, second);
  assert.equal(await fixableLabels(dir, { target_commit: TARGET }, again, workflow), undefined);
  // An inconclusive comparison on the newest attempt: the stop a Retry runs again and an Accept is refused at.
  const third = await job();
  await published(third.store, third.dir, third.attempt, { ...fixable, disposition: 'inconclusive', reason: 'the run at the target timed out' });
  const unknown = await third.store.completeAttempt({ stepId: 'e2e', attempt: third.attempt, status: 'fail', findings: [] }, {},
    await completionBaseline(third.dir, third.store, (await third.store.load())!, third.attempt, { disposition: 'inconclusive', target_commit: TARGET }));
  assert.equal(await comparisonStop(third.dir, { target_commit: TARGET }, unknown, third.workflow), true);
});

test('checkpoint: a group attempt never keeps a comparison; an evidence file that is missing is kept as unproved', async () => {
  const checkpoint = { joins: { g: {} } } as unknown as WorkflowCheckpointV1;
  const record = { stepId: 'mr_prep', startedAt: '', usageKeys: [], disposition: 'active' as const, artifacts: [] };
  assert.throws(() => markCompleted(checkpoint, record, 'g', [], { disposition: 'reproduced', target_commit: TARGET, path: null, sha256: null }), /malformed/u);
  assert.equal(record.disposition, 'active');
  markCompleted(checkpoint, record, 'g', ['a.log'], undefined);
  assert.deepEqual(record, { stepId: 'mr_prep', startedAt: '', usageKeys: [], disposition: 'completed', artifacts: ['a.log'] });
  // A comparison whose file could not be kept: its record holds nulls and never verifies.
  const { store, dir, attempt } = await job();
  await published(store, dir, attempt);
  const metadata = await completionBaseline(dir, store, (await store.load())!, attempt, { disposition: 'reproduced', target_commit: TARGET });
  assert.deepEqual(metadata.e2eBaseline, { disposition: 'reproduced', target_commit: TARGET, path: null, sha256: null });
  const completed = await store.completeAttempt({ stepId: 'e2e', attempt, status: 'fail', findings: [] }, {}, metadata);
  assert.equal(await verifiedBaseline(dir, { target_commit: TARGET }, completed, attempt), 'unverified');
  // No comparison given: nothing kept.
  assert.deepEqual(await completionBaseline(dir, store, completed, attempt, undefined), {});
});

// The options of a recovery as the job's runner, with the comparison of attempt routed by verdict.
function recovery(baseline?: RecoveryOptions['baseline']): RecoveryOptions {
  return {
    now: NOW, worktree: '/wt/T-1', usageKeys: () => [], probeSession: async () => 'usable', probeEffect: async () => ({ kind: 'absent' }), ...(baseline !== undefined ? { baseline } : {}),
  };
}

test('recovery: a completed e2e attempt awaiting its decision is routed by its verified comparison; its stops charge nothing, a fixable one takes the capped Fix', async () => {
  // Reproduced: the stop, no counter charged.
  const reproduced = await job();
  await published(reproduced.store, reproduced.dir, reproduced.attempt, { ...fixable, disposition: 'reproduced', pairs: [{ id: 'login.cy.ts', target: 'failed' }] });
  const kept = await completionBaseline(reproduced.dir, reproduced.store, (await reproduced.store.load())!, reproduced.attempt, { disposition: 'reproduced', target_commit: TARGET });
  await reproduced.store.completeAttempt({ stepId: 'e2e', attempt: reproduced.attempt, status: 'fail', findings: [] }, {}, kept);
  const asked: string[] = [];
  const stopped = await recoverWorkflow(reproduced.store, recovery(async (checkpoint, attempt) => {
    asked.push(attempt);
    return verifiedBaseline(reproduced.dir, { target_commit: TARGET }, checkpoint, e2eAttemptOf(checkpoint, reproduced.workflow, attempt));
  }));
  assert.deepEqual(asked, [reproduced.attempt]);
  assert.equal(stopped.kind, 'human_stop');
  const decision = (stopped as { decision: WorkflowDecision }).decision;
  assert.ok(decision.kind === 'needs_human');
  assert.deepEqual(decision.reason, { code: 'e2e_baseline_reproduced' });
  assert.equal(decision.iterationDelta, 0);
  const position = positionOf((stopped as { checkpoint: WorkflowCheckpointV1 }).checkpoint);
  assert.equal(position.iterations, 0);
  assert.deepEqual(position.edgeUses, {});
  // A second recovery holds the same stop, deciding nothing again.
  const again = await recoverWorkflow(reproduced.store, recovery(async () => 'reproduced'));
  assert.equal(again.kind, 'human_stop');
  assert.equal((again as { checkpoint: WorkflowCheckpointV1 }).checkpoint.decisions.last?.id, (stopped as { checkpoint: WorkflowCheckpointV1 }).checkpoint.decisions.last?.id);
  // Fixable and verified: the capped Fix goes on (one traversal of e2e_fix charged by the evaluator).
  const fix = await job();
  await published(fix.store, fix.dir, fix.attempt, fixable);
  await fix.store.completeAttempt({ stepId: 'e2e', attempt: fix.attempt, status: 'fail', findings: [] }, {},
    await completionBaseline(fix.dir, fix.store, (await fix.store.load())!, fix.attempt, { disposition: 'fixable', target_commit: TARGET }));
  const fixing = await recoverWorkflow(fix.store, recovery(async (checkpoint, attempt) => verifiedBaseline(fix.dir, { target_commit: TARGET }, checkpoint, e2eAttemptOf(checkpoint, fix.workflow, attempt))));
  assert.equal(fixing.kind, 'ready');
  assert.equal((fixing as { stepId: string }).stepId, 'fix');
  assert.equal(positionOf((fixing as { checkpoint: WorkflowCheckpointV1 }).checkpoint).iterations, 1);
  // Fixable, but its proof lost (the target moved since): inconclusive, no Fix.
  const lost = await job();
  await published(lost.store, lost.dir, lost.attempt, fixable);
  await lost.store.completeAttempt({ stepId: 'e2e', attempt: lost.attempt, status: 'fail', findings: [] }, {},
    await completionBaseline(lost.dir, lost.store, (await lost.store.load())!, lost.attempt, { disposition: 'fixable', target_commit: TARGET }));
  const held = await recoverWorkflow(lost.store, recovery(async (checkpoint, attempt) => verifiedBaseline(lost.dir, { target_commit: 'd'.repeat(40) }, checkpoint, e2eAttemptOf(checkpoint, lost.workflow, attempt))));
  assert.equal(held.kind, 'human_stop');
  assert.deepEqual(((held as { decision: WorkflowDecision }).decision as { reason: unknown }).reason, { code: 'e2e_baseline_inconclusive' });
  // Without comparison evidence, the evaluator takes the ordinary Fix.
  const classic = await job();
  await published(classic.store, classic.dir, classic.attempt);
  await classic.store.completeAttempt({ stepId: 'e2e', attempt: classic.attempt, status: 'fail', findings: [] }, {});
  assert.equal((await classic.store.load())!.attempts[classic.attempt]?.e2eBaseline, undefined);
  const plain = await recoverWorkflow(classic.store, recovery());
  assert.equal((plain as { stepId: string }).stepId, 'fix');
});

test('a run without a comparison keeps no comparison evidence, and its file name is not evidence of any other step', async () => {
  const { store, dir, attempt } = await job();
  const adapter = await published(store, dir, attempt);
  const result = parseResult(JSON.parse(await readFile(join(dir, canonicalResultPath('e2e', 1, adapter)!), 'utf8')));
  assert.deepEqual(result?.evidence, []);
  assert.equal(existsSync(join(dir, 'evidence', 'e2e', adapter, 'baseline-comparison.txt')), false);
  // A tests result that names a comparison does not read back; nor does an e2e one under another name.
  const startedAt = new Date(NOW).toISOString();
  const forged = (step: 'tests' | 'e2e', name: string) => ({
    ...commandResult(step, 1, { status: 'fail', reason: null, classicReason: null, reusedFrom: null }, { evidence: [], omissions: [] }, { startedAt, endedAt: startedAt }, undefined, adapter),
    evidence: [{ kind: 'comparison', path: `evidence/${step}/${adapter}/${name}`, note: COMPARISON_NOTE, producer: step, created_at: startedAt }],
  });
  assert.equal(parseResult(forged('tests', 'baseline-comparison.txt')), undefined);
  assert.equal(parseResult(forged('e2e', 'other.txt')), undefined);
  assert.ok(parseResult(forged('e2e', 'baseline-comparison.txt')) !== undefined);
  assert.equal(commandClassic(dir, 'e2e', 1), join(dir, 'e2e-1.json'));
});

test('Retry pin: Clean\'s checks run but no target is resolved (no fetch): a pinned Retry prepares on the stored target where an unpinned one cannot reach origin; only an opted-in e2e_unavailable stop is pinned', async () => {
  const at = await site('pinned-retry');
  git(at.worktree, 'checkout', '-q', '-b', 'T-1-x');
  const config = join(root, 'pinned-retry', 'config');
  await mkdir(config, { recursive: true });
  const saved = { dir: process.env.SF_CONFIG_DIR, env: process.env.SF_ENV_FILE };
  process.env.SF_CONFIG_DIR = config;
  process.env.SF_ENV_FILE = '';
  try {
    const { prepareWorkflowClean } = await import('../src/execution/mr-guards.js');
    const { JobStore } = await import('../src/jobs.js');
    const jobs = new JobStore(at.stateDir);
    const checks: string[] = [];
    const deps = {
      store: { jobs }, locks: { gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() },
      settings: { config: { stateDir: at.stateDir }, resolve: async () => ({ name: 'app', workCheckout: at.checkout }) }, sessions: { live: new Map() },
      checkPrepare: () => false, checkRetry: () => void checks.push('retry checks'), unaccepted: async () => (checks.push('sensitive paths'), []), stagedFix: async () => (checks.push('staged fix'), false),
    } as unknown as Parameters<typeof prepareWorkflowClean>[0];
    const job = {
      workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', base_commit: at.base, target_commit: at.target, builds_on: null, builds_on_commit: null, worktree: at.worktree,
      mr_attempts: 1, iteration: 1, state: 'needs_human', error: { code: 'e2e_unavailable', message: 'x' }, engine: 'workflow', created_at: '2026-12-15T09:00:00.000Z',
    } as unknown as import('../src/jobs.js').Job;
    const pin = { ref: 'main', commit: at.target, onPart: false };
    const pinned = await prepareWorkflowClean(deps, job, [], { retry: true, pinned: pin });
    assert.equal(pinned.kind, 'pass');
    assert.deepEqual((pinned as { target: unknown }).target, pin);
    assert.deepEqual(checks, ['retry checks', 'sensitive paths', 'staged fix']);
    // Unpinned, Clean resolves the target on origin again (here its main is still the base): never the stored one.
    const origin = join(root, 'pinned-retry', 'origin.git');
    git(root, 'init', '-q', '--bare', origin);
    git(at.checkout, 'remote', 'add', 'origin', origin);
    git(at.checkout, 'push', '-q', 'origin', `${at.base}:refs/heads/main`);
    const resolved = await prepareWorkflowClean(deps, job, [], { retry: true });
    assert.equal((resolved as { target: { commit: string } }).target.commit, at.base);
    // Pinned again with origin there: still the stored target, nothing resolved.
    assert.deepEqual((await prepareWorkflowClean(deps, job, [], { retry: true, pinned: pin }) as { target: unknown }).target, pin);
    // Only a readable, opted-in workflow at e2e_unavailable can use the stored target.
    const { e2eRetryPin } = await import('../src/execution/e2e-baseline.js');
    const ports = { store: { jobs }, locks: {}, settings: { config: { stateDir: at.stateDir } } } as unknown as import('../src/execution/workflow-dispatch-recovery.js').WorkflowPorts;
    assert.equal(await e2eRetryPin(ports, { ...job, engine: 'classic' } as typeof job), undefined);
    assert.equal(await e2eRetryPin(ports, { ...job, error: { code: 'tests_unavailable', message: 'x' } } as typeof job), undefined);
    // A workflow claim whose snapshot cannot be read proves no opt-in: no pin.
    assert.equal(await e2eRetryPin(ports, job), undefined);
  } finally {
    process.env.SF_CONFIG_DIR = saved.dir;
    process.env.SF_ENV_FILE = saved.env;
    if (saved.dir === undefined) delete process.env.SF_CONFIG_DIR;
    if (saved.env === undefined) delete process.env.SF_ENV_FILE;
  }
});

// ---- the gate of a join: MR preparation's e2e child on the classic template, opted in --------

const CLASSIC = buildWorkflow('classic', await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8')).workflow;
const INFRA = { infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } } };

// The classic template with its e2e binding opted in (and, with requests, the infrastructure category bound for the user).
// noRetry: without the stock retry_e2e_unavailable edge (no declared Retry route at an e2e_unavailable stop).
function optedIn(requests: boolean, noRetry = false): EffectiveWorkflow {
  const value = structuredClone(CLASSIC) as unknown as { bindings: { commands: Record<string, unknown>; decisions?: Record<string, unknown> }; transitions?: { id: string }[] };
  value.bindings.commands.e2e = { setting: 'e2e_command', baseline: 'frozen_target' };
  if (noRetry) {
    value.transitions = value.transitions?.filter((transition) => transition.id !== 'retry_e2e_unavailable');
  }
  if (requests) {
    value.bindings.decisions = { ...(value.bindings.decisions ?? {}), ...INFRA };
  }
  return validateEffectiveWorkflow(value) as EffectiveWorkflow;
}

let gates = 0;
// A preparing job of the opted-in classic workflow at MR preparation's join (tests passed), its e2e run failed and compared
// (comparison: its evidence; given: what the run hands its gate) and the gate at the e2e boundary; what it answered and left.
async function gateAt(given: { disposition: 'reproduced' | 'fixable' | 'inconclusive'; target_commit: string }, comparison: E2eBaselineComparison, options: { requests?: boolean; target?: string; noRetry?: boolean; testsBound?: boolean } = {}) {
  const { WorkflowSteps } = await import('../src/execution/workflow-dispatch-steps.js');
  const { job, store, ports, transitions, jobs, dir, workflow, group, child, adapter } = await atJoin(comparison, options);
  const answer = await new WorkflowSteps(ports).gate(job, 'e2e', { status: 'fail', e2eBaseline: given }, { failedMessage: 'The e2e specs still fail.', expect: ['fix'] });
  const checkpoint = (await store.load())!;
  return { answer, checkpoint, transitions, job: (await jobs.read('app', 'G-1'))!, dir, workflow, group, child, adapter, ports, jobs, store };
}

// A preparing job of the opted-in classic workflow at MR preparation's join (tests passed), its e2e run failed and compared
// (comparison: its evidence, published and attached to the e2e record), with the ports a gate or a recovery runs on.
// unavailable: the e2e run could not run (a needs_human result, its proof and record unavailable), nothing compared.
// passed: the e2e run passed (a pass result, its proof and record passed), nothing compared.
// testsBound: the passing tests child's own result published and bound to it.
async function atJoin(comparison: E2eBaselineComparison, options: { requests?: boolean; target?: string; noRetry?: boolean; unavailable?: boolean; passed?: boolean; testsBound?: boolean } = {}) {
  gates += 1;
  const root = join(root0, `gate-${gates}`);
  const { JobStore } = await import('../src/jobs.js');
  const jobs = new JobStore(root);
  const workflow = optedIn(options.requests === true, options.noRetry === true);
  const dir = jobs.dir('app', 'G-1');
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'classic', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  const at = '2026-12-15T10:00:00.000Z';
  const job = {
    workspace: 'app', ticket: 'G-1', branch: 'G-1-x', base: 'main', base_commit: null, target_commit: options.target ?? TARGET, worktree: '/work/app', prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false,
    state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: at, updated_at: at, mr: null, engine: 'workflow',
  } as unknown as import('../src/jobs.js').Job;
  await jobs.write(job);
  await mkdir(jobs.iterationDir('app', 'G-1', 1), { recursive: true });
  await writeFile(join(jobs.iterationDir('app', 'G-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, changed_files: [{ path: 'src/a.ts', added: 1, removed: 0 }] }));
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  locks.push(held.held);
  const store = new WorkflowCheckpointStore(dir, job, redactor);
  const position = { stepId: 'mr_prep', attempt: null, iterations: 0, edgeUses: {} };
  // As the factory starts a run whose workspace has both commands set.
  await store.initialize(position, { facts: { tests_configured: true, e2e_configured: true }, results: {}, usage: ZERO, now: 0, edgeCapSettings: {} });
  const group = (await store.beginAttempt(position, at, [])).position.attempt!;
  const joined = await store.beginJoin({ groupId: 'mr_prep', groupAttempt: group, childIds: ['tests', 'e2e'] }, at, () => []);
  const startedAt = '2026-12-15T10:05:00.000Z';
  const tests = options.testsBound === true ? await recordCommandResult({ workspace: 'app', ticket: 'G-1', stateDir: root, cwd: '/work/app' }, { step: 'tests', jobDir: dir, iteration: 1, startedAt, output: undefined },
    (scrub, id, files) => commandResult('tests', 1, { status: 'pass', reason: 'exited with 0', classicReason: null, reusedFrom: null }, files, { startedAt, endedAt: startedAt }, scrub, id,
      { command_sha256: commandSha256('npm test'), started_at: startedAt, ended_at: startedAt, outcome: 'passed' }), { redactor: async () => redactor }) : undefined;
  if (tests !== undefined) {
    const path = canonicalResultPath('tests', 1, tests)!;
    const sha256 = createHash('sha256').update(await readFile(join(dir, path))).digest('hex');
    await store.bindResult(joined.joins![group]!.childAttempts.tests!, { adapterAttempt: tests, resultRef: { attempt: tests, path, step: 'tests', iteration: 1, sha256 } });
  }
  await store.completeChild(group, { stepId: 'tests', attempt: joined.joins![group]!.childAttempts.tests!, status: 'pass', findings: [] }, [], {});
  const down = options.unavailable === true;
  const passed = options.passed === true;
  const reason = down ? 'port 4200 did not answer' : passed ? null : 'exited with 1';
  const outcome = down ? 'unavailable' : passed ? 'passed' : 'failed';
  const adapter = await recordCommandResult({ workspace: 'app', ticket: 'G-1', stateDir: root, cwd: '/work/app' }, { step: 'e2e', jobDir: dir, iteration: 1, startedAt, output: undefined, ...(down || passed ? {} : { comparison }) },
    (scrub, id, files) => commandResult('e2e', 1, { status: down ? 'needs_human' : passed ? 'pass' : 'fail', reason, classicReason: null, reusedFrom: null }, files, { startedAt, endedAt: startedAt }, scrub, id,
      { command_sha256: commandSha256('npm run e2e'), started_at: startedAt, ended_at: startedAt, outcome }), { redactor: async () => redactor });
  await writeFile(join(dir, 'e2e-1.json'), JSON.stringify({
    command: 'npm run e2e', started_at: startedAt, ended_at: startedAt, duration_ms: 1, exit_code: down ? null : passed ? 0 : 1, timed_out: false, outcome, ...(down ? { reason } : {}), output: '', output_truncated: false, ports: [], failed_tests: [], workflow_result: { attempt: adapter },
  }));
  const transitions: string[] = [];
  const ports = {
    store: {
      jobs, job: async (workspace: string, ticket: string) => (await jobs.read(workspace, ticket))!,
      transition: async (current: import('../src/jobs.js').Job, to: import('../src/jobs.js').Job['state'], action: string, error?: { code: string; message: string }) => {
        transitions.push(`${to} ${action} ${error?.code}`);
        const next = { ...current, state: to, ...(error !== undefined ? { error } : {}) } as import('../src/jobs.js').Job;
        await jobs.write(next);
        return next;
      },
    },
    locks: { locked: <T>(work: () => Promise<T>) => work(), gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() },
    settings: { config: { stateDir: root, maxIterations: 8, gateMaxRounds: 5, review: true, gate: { on: true } }, resolve: async () => ({ name: 'app', testCommand: 'npm test', e2eCommand: 'npm run e2e' }) },
  } as unknown as import('../src/execution/workflow-dispatch-recovery.js').WorkflowPorts;
  assert.ok(adapter !== undefined);
  return { job, store, ports, transitions, jobs, dir, workflow, group, child: joined.joins![group]!.childAttempts.e2e!, adapter };
}
const root0 = join(root, 'gates');

const reproducedComparison: E2eBaselineComparison = { ...fixable, disposition: 'reproduced', reason: 'every failed spec also failed at the target', pairs: [{ id: 'login.cy.ts', target: 'failed' }] };
const inconclusiveComparison: E2eBaselineComparison = { ...fixable, disposition: 'inconclusive', reason: 'the run at the target timed out', pairs: [{ id: 'login.cy.ts', target: 'not run' }] };

test('join gate: the e2e child keeps the comparison (never the group); reproduced stops at e2e_failed after the join, charging nothing', async () => {
  const gated = await gateAt({ disposition: 'reproduced', target_commit: TARGET }, reproducedComparison);
  assert.equal(gated.answer.go, false);
  assert.deepEqual(gated.job.error, { code: 'e2e_failed', message: E2E_BASELINE_REPRODUCED });
  assert.deepEqual(gated.transitions, ['needs_human tests e2e_failed']);
  const kept = gated.checkpoint.attempts[gated.child]!.e2eBaseline!;
  assert.deepEqual([kept.disposition, kept.target_commit, kept.path], ['reproduced', TARGET, `evidence/e2e/${gated.adapter}/baseline-comparison.txt`]);
  assert.match(kept.sha256!, /^[0-9a-f]{64}$/u);
  assert.equal(gated.checkpoint.attempts[gated.group]!.e2eBaseline, undefined);
  assert.equal(gated.checkpoint.attempts[gated.group]!.disposition, 'completed');
  const decision = gated.checkpoint.decisions.last!.decision;
  assert.ok(decision.kind === 'needs_human');
  assert.deepEqual(decision.reason, { code: 'e2e_baseline_reproduced' });
  assert.deepEqual([gated.checkpoint.counters.iterations, gated.checkpoint.counters.edgeUses], [0, {}]);
  // The join's result stays fail: the e2e_failed stop's Accept (accept_e2e_failed) reads it.
  assert.equal(gated.checkpoint.results.mr_prep?.status, 'fail');
});

test('join gate: fixable takes the evaluator capped e2e_fix (its Fix list the verified passing specs); a moved pin proves nothing: its inconclusive decision is never applied, the guarded recovery stop taken', async () => {
  const gated = await gateAt({ disposition: 'fixable', target_commit: TARGET }, fixable);
  assert.equal(gated.answer.go, true);
  const decision = gated.checkpoint.decisions.last!.decision;
  assert.ok(decision.kind === 'back' && decision.rule.kind === 'edge');
  assert.equal(decision.rule.edgeId, 'e2e_fix');
  assert.equal(gated.checkpoint.counters.iterations, 1);
  assert.deepEqual(await fixableLabels(gated.dir, gated.job, gated.checkpoint, gated.workflow), ['login.cy.ts']);
  // The comparison ran at another commit than the job's target now: unverified.
  const moved = await gateAt({ disposition: 'fixable', target_commit: TARGET }, fixable, { target: 'c'.repeat(40) });
  assert.equal(moved.answer.go, false);
  assert.equal(moved.job.error?.code, 'workflow_recovery_invalid');
  assert.equal(moved.checkpoint.decisions.last, null);
  assert.deepEqual((moved.checkpoint.decisions.pending!.decision as { reason: unknown }).reason, { code: 'e2e_baseline_inconclusive' });
});

// The job's checkpoint file rewritten by edit, as a loss of one record leaves it (a join's completion, an attempt's comparison).
async function editCheckpoint(dir: string, edit: (checkpoint: WorkflowCheckpointV1) => void): Promise<void> {
  const path = join(dir, CHECKPOINT_FILE);
  const checkpoint = JSON.parse(await readFile(path, 'utf8')) as WorkflowCheckpointV1;
  edit(checkpoint);
  await writeFile(path, `${JSON.stringify(checkpoint, null, 2)}\n`);
}
// The edit that drops the join completion of stepId from group's join (exactly one), keeping everything else.
const dropCompletion = (group: string, stepId: string) => (checkpoint: WorkflowCheckpointV1): void => {
  const join = checkpoint.joins![group]!;
  const kept = join.completions.filter((done) => done.result.stepId !== stepId);
  assert.equal(kept.length, join.completions.length - 1);
  join.completions = kept;
};
// The edit that drops an attempt's kept comparison record (it must have one), keeping its completion and bound result.
const dropBaseline = (attempt: string) => (checkpoint: WorkflowCheckpointV1): void => {
  assert.ok(checkpoint.attempts[attempt]!.e2eBaseline !== undefined);
  delete checkpoint.attempts[attempt]!.e2eBaseline;
};

// The loss that leaves an attempt's bound result readable as a failure without its command proof, as commandResult publishes
// one whose proof does not read back (out of order, say): the failure and its evidence kept, no command_proof; the attempt's
// bound reference rehashed to the new bytes, so the result still reads back.
async function dropProof(dir: string, attempt: string): Promise<void> {
  const ref = (JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1).attempts[attempt]!.resultRef!;
  const result = JSON.parse(await readFile(join(dir, ref.path), 'utf8')) as { command_proof?: unknown };
  assert.ok(result.command_proof !== undefined);
  delete result.command_proof;
  const bytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(dir, ref.path), bytes);
  await editCheckpoint(dir, (checkpoint) => void (checkpoint.attempts[attempt]!.resultRef!.sha256 = sha256));
  const read = await readBoundResult(dir, { ...ref, sha256 });
  assert.ok(read !== undefined && read.status === 'fail' && !('command_proof' in read && read.command_proof !== undefined));
}

// The edit that drops a group attempt's whole join record (it must have one), keeping its attempts and results.
const dropJoin = (group: string) => (checkpoint: WorkflowCheckpointV1): void => {
  assert.ok(checkpoint.joins?.[group] !== undefined);
  delete checkpoint.joins![group];
};

// The guarded stop of a lost proof: the job at workflow_recovery_invalid on its iteration, the decision id still pending
// (undefined: none staged) and none applied, the counters as they were (charged), and no Fix (transitions: the recover one alone).
function guardedStop(job: import('../src/jobs.js').Job, checkpoint: WorkflowCheckpointV1, id: string | undefined, charged: WorkflowCheckpointV1['counters'], transitions?: string[]): void {
  assert.equal(job.state, 'needs_human');
  assert.equal(job.error?.code, 'workflow_recovery_invalid');
  assert.equal(job.iteration, 1);
  assert.equal(checkpoint.decisions.pending?.id, id);
  if (id === undefined) {
    assert.equal(checkpoint.decisions.pending, null);
  } else {
    assert.equal(checkpoint.decisions.last, null);
  }
  assert.deepEqual([checkpoint.counters.iterations, checkpoint.counters.edgeUses], [charged.iterations, charged.edgeUses]);
  if (transitions !== undefined) {
    assert.deepEqual(transitions, ['needs_human recover workflow_recovery_invalid']);
  }
}
const UNCHARGED = { iterations: 0, edgeUses: {} };

// A preparing job of twoE2e's sequence at its opted-in e2e_compared step (standalone), its run failed and published with its
// comparison (bound, attached to the e2e record), and the real gate at the e2e boundary given baseline (none: no comparison).
async function standaloneGate(baseline: BaselineGiven | undefined) {
  const { WorkflowSteps } = await import('../src/execution/workflow-dispatch-steps.js');
  const { jobs, store, dir, job, attempt } = await twoJob(twoE2e(false), 'e2e_compared');
  const adapter = await published(store, dir, attempt, fixable);
  await writeFile(join(dir, 'e2e-1.json'), JSON.stringify({ command: 'npm run e2e', started_at: '', ended_at: '', duration_ms: 1, exit_code: 1, timed_out: false, outcome: 'failed', output: '', output_truncated: false, ports: [], failed_tests: [], workflow_result: { attempt: adapter } }));
  await mkdir(jobs.iterationDir('app', 'M-1', 1), { recursive: true });
  await writeFile(join(jobs.iterationDir('app', 'M-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, changed_files: [{ path: 'src/a.ts', added: 1, removed: 0 }] }));
  const transitions: string[] = [];
  const ports = gatePorts(jobs, transitions);
  const answer = await new WorkflowSteps(ports).gate(job, 'e2e', { status: 'fail', stepId: 'e2e_compared', ...(baseline !== undefined ? { e2eBaseline: baseline } : {}) }, { failedMessage: 'The e2e specs still fail.', expect: ['fix'] });
  return { answer, checkpoint: (await store.load())!, job: (await jobs.read('app', 'M-1'))!, attempt, transitions };
}

// The ports a gate runs on over a real job store, each transition kept as `<state> <action> <code>`.
function gatePorts(jobs: import('../src/jobs.js').JobStore, transitions: string[]): import('../src/execution/workflow-dispatch-recovery.js').WorkflowPorts {
  return {
    store: {
      jobs, job: async (workspace: string, ticket: string) => (await jobs.read(workspace, ticket))!,
      transition: async (current: import('../src/jobs.js').Job, to: import('../src/jobs.js').Job['state'], action: string, error?: { code: string; message: string }) => {
        transitions.push(`${to} ${action} ${error?.code}`);
        const next = { ...current, state: to, ...(error !== undefined ? { error } : {}) } as import('../src/jobs.js').Job;
        await jobs.write(next);
        return next;
      },
    },
    locks: { locked: <T>(work: () => Promise<T>) => work(), gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() },
    settings: { config: { stateDir: root0, maxIterations: 8, gateMaxRounds: 5, review: true, gate: { on: true } }, resolve: async () => ({ name: 'app', e2eCommand: 'npm run e2e' }) },
  } as unknown as import('../src/execution/workflow-dispatch-recovery.js').WorkflowPorts;
}

test('join and standalone gate: a bound opted-in failure whose comparison does not verify, or whose outcome carries none, stops at the guarded recovery stop; its decision left pending, nothing charged, no Fix', async () => {
  const { WorkflowSteps } = await import('../src/execution/workflow-dispatch-steps.js');
  // Unverifiable: the run's comparison names another target than the job's; none: the gate's outcome carries no comparison.
  for (const baseline of [{ disposition: 'fixable' as const, target_commit: 'c'.repeat(40) }, undefined]) {
    const label = baseline === undefined ? 'no comparison' : 'unverifiable';
    const at = await atJoin(fixable);
    const answer = await new WorkflowSteps(at.ports).gate(at.job, 'e2e', { status: 'fail', ...(baseline !== undefined ? { e2eBaseline: baseline } : {}) }, { failedMessage: 'The e2e specs still fail.', expect: ['fix'] });
    const checkpoint = (await at.store.load())!;
    assert.equal(answer.go, false, label);
    assert.equal(checkpoint.attempts[at.child]?.disposition, 'completed');
    assert.equal(checkpoint.attempts[at.child]?.e2eBaseline?.target_commit, baseline?.target_commit);
    guardedStop((await at.jobs.read('app', 'G-1'))!, checkpoint, `join:${at.group}`, UNCHARGED, at.transitions);
    assert.deepEqual((checkpoint.decisions.pending!.decision as { reason: unknown }).reason, { code: 'e2e_baseline_inconclusive' });
    const standalone = await standaloneGate(baseline);
    assert.equal(standalone.answer.go, false, label);
    assert.equal(standalone.checkpoint.attempts[standalone.attempt]?.disposition, 'completed');
    guardedStop(standalone.job, standalone.checkpoint, `result:${standalone.attempt}`, UNCHARGED, standalone.transitions);
    assert.deepEqual((standalone.checkpoint.decisions.pending!.decision as { reason: unknown }).reason, { code: 'e2e_baseline_inconclusive' });
  }
  // The standalone step's verified comparison: its capped e2e_fix goes on.
  const intact = await standaloneGate({ disposition: 'fixable', target_commit: TARGET });
  assert.equal(intact.answer.go, true);
  assert.equal(intact.checkpoint.decisions.pending, null);
  assert.equal(intact.checkpoint.decisions.last?.id, `result:${intact.attempt}`);
  assert.equal(intact.checkpoint.counters.iterations, 1);
});

test('live gate: an e2e child completed on its failed run whose join completion is gone stops the join at the guarded recovery stop; nothing staged, nothing charged, no Fix', async () => {
  const { WorkflowSteps } = await import('../src/execution/workflow-dispatch-steps.js');
  const at = await atJoin(fixable);
  const path = canonicalResultPath('e2e', 1, at.adapter)!;
  await at.store.bindResult(at.child, { adapterAttempt: at.adapter, resultRef: { attempt: at.adapter, path, step: 'e2e', iteration: 1, sha256: createHash('sha256').update(await readFile(join(at.dir, path))).digest('hex') } });
  await at.store.completeChild(at.group, { stepId: 'e2e', attempt: at.child, status: 'fail', findings: [] }, [], {},
    await completionBaseline(at.dir, at.store, (await at.store.load())!, at.child, { disposition: 'fixable', target_commit: TARGET }));
  await editCheckpoint(at.dir, dropCompletion(at.group, 'e2e'));
  const answer = await new WorkflowSteps(at.ports).gate(at.job, 'e2e', { status: 'fail', e2eBaseline: { disposition: 'fixable', target_commit: TARGET } }, { failedMessage: 'The e2e specs still fail.', expect: ['fix'] });
  assert.equal(answer.go, false);
  assert.equal(answer.job.error?.code, 'workflow_recovery_invalid');
  const checkpoint = (await at.store.load())!;
  assert.equal(checkpoint.attempts[at.group]?.disposition, 'active');
  assert.equal(checkpoint.attempts[at.child]?.e2eBaseline?.disposition, 'fixable');
  guardedStop((await at.jobs.read('app', 'G-1'))!, checkpoint, undefined, UNCHARGED, at.transitions);
  assert.equal(checkpoint.decisions.last, null);
});

test('fix launch: the compared E2E Fix reads the pin back from job.json just before it verifies; a pin changed since the decision, a job that cannot be read or another run gives no Fix', async () => {
  const { baselineFixContent } = await import('../src/execution/e2e-baseline.js');
  const gated = await gateAt({ disposition: 'fixable', target_commit: TARGET }, fixable);
  const record = { command: 'npm run e2e', started_at: '2026-12-15T10:05:00.000Z', ended_at: '2026-12-15T10:05:00.000Z', duration_ms: 1, exit_code: 1, timed_out: false, outcome: 'failed' as const, output: 'TAIL', output_truncated: false, ports: [], failed_tests: [] };
  // The decision applied (the capped e2e_fix), the job as the step held it: the Fix lists the specs that passed at the stored target.
  const content = await baselineFixContent(gated.ports, gated.job, record);
  assert.ok(content !== undefined);
  assert.match(content, new RegExp(`at the delivery target ${TARGET}`, 'u'));
  assert.match(content, /login\.cy\.ts/u);
  // job.json's pin changed since (the caller's copy still names the old one): no Fix, the caller takes the guarded recovery stop.
  await gated.jobs.write({ ...gated.job, target_commit: 'd'.repeat(40) });
  assert.equal(await baselineFixContent(gated.ports, gated.job, record), undefined);
  // No pin stored, or another run of the ticket.
  await gated.jobs.write({ ...gated.job, target_commit: null });
  assert.equal(await baselineFixContent(gated.ports, gated.job, record), undefined);
  await gated.jobs.write({ ...gated.job, created_at: '2026-12-15T11:00:00.000Z' });
  assert.equal(await baselineFixContent(gated.ports, gated.job, record), undefined);
  // The stored pin back as it was: the Fix again.
  await gated.jobs.write(gated.job);
  assert.ok((await baselineFixContent(gated.ports, gated.job, record)) !== undefined);
});

test('join gate: an inconclusive comparison is the e2e_unavailable stop; with the infrastructure category bound, a request bound to the e2e attempt, its sidecar and comparison digest, offering Retry and Stop', async () => {
  const native = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison);
  assert.deepEqual(native.job.error, { code: 'e2e_unavailable', message: E2E_BASELINE_INCONCLUSIVE });
  const requested = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison, { requests: true });
  assert.equal(requested.job.error?.code, 'decision_requested');
  const [entry] = Object.values(requested.checkpoint.decision_requests ?? {});
  assert.ok(entry !== undefined);
  const { request } = entry;
  assert.deepEqual([request.stop_code, request.category, request.cause], ['e2e_unavailable', 'infrastructure_error', { kind: 'infrastructure', code: 'e2e_unavailable' }]);
  assert.deepEqual(request.offers.map((offer) => offer.handler).sort(), ['retry', 'stop']);
  assert.deepEqual(request.origin, { step_id: 'e2e', attempt: requested.child, iterations: 0 });
  const sidecar = canonicalResultPath('e2e', 1, requested.adapter)!;
  const kept = requested.checkpoint.attempts[requested.child]!.e2eBaseline!;
  assert.deepEqual(request.evidence.filter((item) => item.path === sidecar || item.path === kept.path).map((item) => item.path).sort(), [sidecar, kept.path!].sort());
  assert.equal(request.evidence.find((item) => item.path === kept.path)?.sha256, kept.sha256);
  const { comparisonRequest } = await import('../src/workflow-e2e-baseline.js');
  assert.equal(comparisonRequest(request), true);
  // A reproduced stop is no comparison request: e2e_failed keeps its native routing.
  const reproduced = await gateAt({ disposition: 'reproduced', target_commit: TARGET }, reproducedComparison, { requests: true });
  assert.equal(reproduced.job.error?.code, 'e2e_failed');
});

test('pickup: an e2e run that could not run, its child completed when the runner ended, is published by the recovery as e2e_unavailable with the run\'s message, never workflow_result_needs_human; nothing compared', async () => {
  const { discoverResult } = await import('../src/execution/workflow-dispatch-hooks.js');
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  for (const requests of [false, true]) {
    const at = await atJoin(inconclusiveComparison, { unavailable: true, requests });
    // The child bound and completed as the gate does it; the runner ends before the join is completed and anything published.
    const found = await discoverResult(at.jobs, at.job, at.dir, at.workflow, (await at.store.load())!, at.child, 'e2e', at.adapter);
    assert.ok(found !== undefined && found !== null);
    await at.store.bindResult(at.child, found);
    await at.store.completeChild(at.group, { stepId: 'e2e', attempt: at.child, status: 'needs_human', findings: [] }, [], {});
    const side = new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined);
    await side.recover();
    const stopped = (await at.jobs.read('app', 'G-1'))!;
    const checkpoint = (await at.store.load())!;
    assert.equal(checkpoint.attempts[at.child]?.e2eBaseline, undefined);
    if (!requests) {
      assert.equal(stopped.error?.code, 'e2e_unavailable');
      assert.match(stopped.error!.message, /^port 4200 did not answer\.\nThe workspace's e2e command/u);
      assert.deepEqual(at.transitions, ['needs_human mr_turn_end e2e_unavailable']);
      continue;
    }
    // With the infrastructure category bound: its request, offering the stock Retry and Stop.
    assert.equal(stopped.error?.code, 'decision_requested');
    const [entry] = Object.values(checkpoint.decision_requests ?? {});
    assert.deepEqual([entry?.request.stop_code, entry?.request.cause], ['e2e_unavailable', { kind: 'infrastructure', code: 'e2e_unavailable' }]);
    assert.deepEqual(entry!.request.offers.map((offer) => offer.handler).sort(), ['retry', 'stop']);
  }
});

test('pickup: an opted-in e2e run that passed, its child completed when the runner ended, advances without a comparison; no recovery stop', async () => {
  const { discoverResult } = await import('../src/execution/workflow-dispatch-hooks.js');
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const at = await atJoin(fixable, { passed: true });
  const found = await discoverResult(at.jobs, at.job, at.dir, at.workflow, (await at.store.load())!, at.child, 'e2e', at.adapter);
  assert.ok(found !== undefined && found !== null);
  await at.store.bindResult(at.child, found);
  await at.store.completeChild(at.group, { stepId: 'e2e', attempt: at.child, status: 'pass', findings: [] }, [], {});
  const replayed: string[] = [];
  await new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined, () => undefined, {
    replayPreparation: async () => void replayed.push('preparation'), replayCheckFix: async () => void replayed.push('fix'),
  } as unknown as ConstructorParameters<typeof WorkflowRecovery>[4]).recover();
  const checkpoint = (await at.store.load())!;
  assert.equal(checkpoint.attempts[at.child]?.e2eBaseline, undefined);
  const last = checkpoint.decisions.last!;
  assert.equal(last.id, `join:${at.group}`);
  assert.equal(last.decision.kind, 'advance');
  assert.equal(checkpoint.decisions.pending, null);
  assert.notEqual((await at.jobs.read('app', 'G-1'))!.error?.code, 'workflow_recovery_invalid');
  assert.ok(!replayed.includes('fix'));
});

test('request offers: an opted-in step whose workflow declares no matching Retry route offers Stop alone; a Retry answer is refused before anything is consumed, the request still open', async () => {
  const { checkAnswer } = await import('../src/execution/workflow-decisions.js');
  const requested = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison, { requests: true, noRetry: true });
  assert.equal(requested.job.error?.code, 'decision_requested');
  const [entry] = Object.values(requested.checkpoint.decision_requests ?? {});
  assert.ok(entry !== undefined);
  assert.deepEqual(entry.request.offers.map((offer) => offer.handler), ['stop']);
  assert.throws(() => checkAnswer(requested.checkpoint, { request: entry.request.id, action: 'retry', payload: {} }), (error: Error & { code?: string }) => error.code === 'decision_action_unknown');
  assert.equal(entry.consumed, null);
  const stop = entry.request.offers[0]!;
  assert.equal(checkAnswer(requested.checkpoint, { request: entry.request.id, action: stop.action, payload: null }).offer.handler, 'stop');
});

test('Retry pin after the stop: the stored pin of the comparison\'s target is the pin; one lost or replaced since the stop was published is refused before any target is resolved', async () => {
  const { e2eRetryPin, E2E_RETRY_PIN_LOST } = await import('../src/execution/e2e-baseline.js');
  const native = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison);
  assert.equal(native.job.error?.code, 'e2e_unavailable');
  assert.deepEqual(await e2eRetryPin(native.ports, native.job), { ref: 'main', commit: TARGET, onPart: false });
  const lost = { ...native.job, target_commit: null };
  await native.jobs.write(lost);
  await assert.rejects(e2eRetryPin(native.ports, lost), (error: Error & { code?: string }) => error.code === 'invalid_state' && error.message === E2E_RETRY_PIN_LOST);
  const replaced = { ...native.job, target_commit: 'c'.repeat(40) };
  await native.jobs.write(replaced);
  await assert.rejects(e2eRetryPin(native.ports, replaced), (error: Error & { code?: string }) => error.code === 'invalid_state');
});

// An inconclusive comparison's e2e_unavailable request for the user, its Retry's other checks passing (the job's worktree on
// disk, the iteration's clean review and gate), with the runner's admission (Execution.admission) and the batch member of its Retry.
async function batchedRetry(options: { testsBound?: boolean } = {}) {
  const { Execution } = await import('../src/execution.js');
  const requested = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison, { requests: true, ...options });
  const [entry] = Object.values(requested.checkpoint.decision_requests ?? {});
  const retry = entry!.request.offers.find((offer) => offer.handler === 'retry')!;
  // The job's worktree on disk and the iteration's clean review and gate: the Retry's other checks pass.
  const worktree = await mkdtemp(join(root, 'worktree-'));
  await requested.jobs.write({ ...(await requested.jobs.read('app', 'G-1'))!, worktree });
  const at = { started_at: '2026-12-15T10:00:00.000Z', ended_at: '2026-12-15T10:00:00.000Z' };
  await requested.jobs.writeReview('app', 'G-1', 1, { reviewer: 'claude', verdict: 'clean', summary: 'Read.', items: [], accepted_sensitive: [], cost_usd: 0.1, ...at });
  await requested.jobs.writeGate('app', 'G-1', 1, { reviewer: 'codex', verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [], tokens: { input: 1, cached_input: 0, output: 1 }, ...at });
  const config = (requested.ports.settings as unknown as { config: { stateDir: string } }).config;
  const workspace = { name: 'app', testCommand: 'npm test', e2eCommand: 'npm run e2e', readCheckout: worktree, workCheckout: worktree };
  const admit = new Execution({ ...config, worktreeRoot: join(config.stateDir, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5 } as never, async () => workspace as never, () => undefined, '', { runner: { workspace: 'app', ticket: 'G-1' } }).admission;
  const member = { request_id: entry!.request.id, head: null, action: retry.action, payload: null, reason: 'Run it again.', evidence: entry!.request.evidence, attempt: 1, vendor: 'codex' };
  return { requested, entry: entry!, admit, member };
}

test('a batched Retry of an opted-in e2e_unavailable request is admitted with its stored pin (MrPart.admitRetry): a pin lost or replaced after freezing refuses the Yes\'s preflight in the Retry\'s words, no checkpoint byte changed; a takeover finds it so (admitReplayed) and refuses it too', async () => {
  const { E2E_RETRY_PIN_LOST } = await import('../src/execution/e2e-baseline.js');
  const { preflight, admitReplayed } = await import('../src/execution/workflow-batch-admission.js');
  const { validateRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const { requested, entry, admit, member } = await batchedRetry();
  const checks = async (target: string | null) => {
    const job = { ...(await requested.jobs.read('app', 'G-1'))!, target_commit: target };
    await requested.jobs.write(job);
    const recovery = await validateRecovery(requested.ports, job);
    const checkpoint = (await requested.store.load())!;
    return {
      preflight: await preflight(requested.ports, job, { ...recovery, checkpoint }, [member as never], admit),
      replayed: await admitReplayed(requested.ports, job, checkpoint, requested.workflow, entry.request, 'retry', null, admit),
    };
  };
  assert.deepEqual(await checks(TARGET), { preflight: undefined, replayed: undefined }, 'the stored pin intact: admitted');
  const bytes = await readFile(join(requested.dir, 'workflow.checkpoint.json'));
  for (const target of [null, 'c'.repeat(40)]) {
    const refused = await checks(target);
    for (const refusal of [refused.preflight, refused.replayed]) {
      assert.deepEqual([refusal?.code, refusal?.message], ['invalid_state', E2E_RETRY_PIN_LOST], `target ${target}`);
    }
    assert.deepEqual(await readFile(join(requested.dir, 'workflow.checkpoint.json')), bytes, `target ${target}`);
  }
});

test('a batched Retry the workflow\'s own Retry route carries is admitted by that route\'s proof too: the passing tests child\'s bound result gone after freezing refuses the Yes\'s preflight as WorkflowRecovery.command refuses it (workflow_recovery_invalid), no checkpoint byte changed and the job left at its decision; a committed Yes the takeover finds so stays unconsumed with its receipt; the result back, the takeover consumes it once', async () => {
  const { preflight } = await import('../src/execution/workflow-batch-admission.js');
  const { replayConfirmed } = await import('../src/execution/workflow-confirmation.js');
  const { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, validateRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const { batchId } = await import('../src/workflow-decision-records.js');
  const { requested, entry, admit, member } = await batchedRetry({ testsBound: true });
  const frozen = (await requested.store.load())!;
  const testsAttempt = frozen.joins![requested.group]!.childAttempts.tests!;
  const ref = frozen.attempts[testsAttempt]!.resultRef!;
  assert.equal(ref.step, 'tests', 'the tests child carries its own bound result');
  const job = (await requested.jobs.read('app', 'G-1'))!;
  const preflighted = async () => preflight(requested.ports, job, { ...(await validateRecovery(requested.ports, job)), checkpoint: (await requested.store.load())! }, [member as never], admit);
  assert.equal(await preflighted(), undefined, 'every bound result there at the freeze: admitted');
  const fields = { workspace: 'app', ticket: 'G-1', created_at: job.created_at, snapshot_digest: frozen.snapshot_digest, kind: 'urgent' as const, manual: false, members: [member] };
  const batch = { schema_version: 1 as const, id: batchId(fields as never), ...fields, frozen_at: '2026-12-15T10:10:00.000Z', receipt: null };
  await requested.store.stageDecisionBatch(batch as never);
  // The tests child's result removed after the freeze: the Yes is refused before its receipt, nothing written, the job not stopped.
  const result = await readFile(join(requested.dir, ref.path));
  await rm(join(requested.dir, ref.path));
  const bytes = await readFile(join(requested.dir, 'workflow.checkpoint.json'));
  const refusal = await preflighted();
  assert.deepEqual([refusal?.code, refusal?.message], [RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE]);
  assert.deepEqual(await readFile(join(requested.dir, 'workflow.checkpoint.json')), bytes);
  const stopped = (await requested.jobs.read('app', 'G-1'))!;
  assert.deepEqual([stopped.state, stopped.error?.code], [job.state, job.error?.code]);
  // A Yes committed before a cut: the takeover admits its Retry again and leaves it unconsumed, its receipt kept.
  await requested.store.answerDecisionBatch(batch.id, 'yes', '2026-12-15T10:11:00.000Z');
  const committed = (await requested.store.load())!;
  const state = (checkpoint: typeof committed) => ({ receipt: checkpoint.decision_batches?.[batch.id]?.receipt?.answer, consumed: checkpoint.decision_requests?.[entry.request.id]?.consumed, resolutions: checkpoint.decision_requests?.[entry.request.id]?.resolutions.length });
  assert.deepEqual(state(committed), { receipt: 'yes', consumed: null, resolutions: 1 });
  assert.equal(await replayConfirmed(requested.ports, job, committed, admit), false);
  const left = (await requested.store.load())!;
  assert.deepEqual([state(left), left.position, left.counters, left.continuations ?? {}], [state(committed), committed.position, committed.counters, committed.continuations ?? {}]);
  // The result back: the takeover consumes it, once.
  await writeFile(join(requested.dir, ref.path), result);
  assert.equal(await replayConfirmed(requested.ports, job, (await requested.store.load())!, admit), true);
  const consumed = (await requested.store.load())!;
  assert.equal(state(consumed).consumed, consumed.decision_requests?.[entry.request.id]?.head);
  assert.equal(await replayConfirmed(requested.ports, job, consumed, admit), false);
});

// A pin read back as the stagedProofHolds check reads it (storedPin's place).
const pinOf = (pin: string | null | undefined) => async (): Promise<string | null | undefined> => pin;

test('staged decisions: a routed decision whose proof changed between staging and applying is not applied (proof_lost); a command decision is never rechecked', async () => {
  const { stagedProofHolds } = await import('../src/workflow-e2e-baseline.js');
  const gated = await gateAt({ disposition: 'reproduced', target_commit: TARGET }, reproducedComparison);
  const last = gated.checkpoint.decisions.last!;
  assert.equal(await stagedProofHolds(gated.dir, pinOf(TARGET), gated.workflow, gated.checkpoint, last.id, last.decision), true);
  // The pin moved, could not be read back, or the comparison's bytes changed, since it was staged.
  assert.equal(await stagedProofHolds(gated.dir, pinOf('c'.repeat(40)), gated.workflow, gated.checkpoint, last.id, last.decision), false);
  assert.equal(await stagedProofHolds(gated.dir, pinOf(undefined), gated.workflow, gated.checkpoint, last.id, last.decision), false);
  assert.equal(await stagedProofHolds(gated.dir, pinOf(null), gated.workflow, gated.checkpoint, last.id, last.decision), false);
  const kept = gated.checkpoint.attempts[gated.child]!.e2eBaseline!;
  await writeFile(join(gated.dir, kept.path!), 'changed');
  assert.equal(await stagedProofHolds(gated.dir, pinOf(TARGET), gated.workflow, gated.checkpoint, last.id, last.decision), false);
  assert.equal(await stagedProofHolds(gated.dir, pinOf(TARGET), gated.workflow, gated.checkpoint, `command:retry:${gated.group}`, last.decision), true);
  // The recovery's step 2: a pending decision whose proof no longer holds ends it as proof_lost, nothing applied.
  const { store, dir, attempt, workflow } = await job();
  await published(store, dir, attempt, reproducedComparison);
  await store.completeAttempt({ stepId: 'e2e', attempt, status: 'fail', findings: [] }, {},
    await completionBaseline(dir, store, (await store.load())!, attempt, { disposition: 'reproduced', target_commit: TARGET }));
  const routed = routeE2eBaseline({ source: positionOf((await store.load())!), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'e2e', reason: { code: 'unhandled_result' } }, 'reproduced');
  await store.stageDecision(`result:${attempt}`, routed);
  const holds: RecoveryOptions['holds'] = (checkpoint, id, decision) => stagedProofHolds(dir, pinOf('c'.repeat(40)), workflow, checkpoint, id, decision);
  const lost = await recoverWorkflow(store, { ...recovery(), holds });
  assert.equal(lost.kind, 'proof_lost');
  assert.equal((await store.load())!.decisions.pending?.id, `result:${attempt}`);
  const applied = await recoverWorkflow(store, { ...recovery(), holds: (checkpoint, id, decision) => stagedProofHolds(dir, pinOf(TARGET), workflow, checkpoint, id, decision) });
  assert.equal(applied.kind, 'human_stop');
});

// MR preparation's join completed on its e2e child's failed run and comparison (bound, kept with its evidence), its decision not taken yet.
async function joinCompleted(comparison: E2eBaselineComparison, options: { target?: string } = {}) {
  const at = await atJoin(comparison, options);
  const path = canonicalResultPath('e2e', 1, at.adapter)!;
  const sha256 = createHash('sha256').update(await readFile(join(at.dir, path))).digest('hex');
  await at.store.bindResult(at.child, { adapterAttempt: at.adapter, resultRef: { attempt: at.adapter, path, step: 'e2e', iteration: 1, sha256 } });
  const kept = await completionBaseline(at.dir, at.store, (await at.store.load())!, at.child, { disposition: comparison.disposition, target_commit: TARGET });
  assert.ok(kept.e2eBaseline?.sha256 !== null);
  await at.store.completeChild(at.group, { stepId: 'e2e', attempt: at.child, status: 'fail', findings: [] }, [], {}, kept);
  const completed = await at.store.completeAttempt({ stepId: 'mr_prep', attempt: at.group, status: 'fail', findings: [] }, {});
  return { at, completed };
}

test('pickup: a compared e2e child completed when the runner ended (its join not yet completed, or completed too) is routed on pickup by its verified comparison: reproduced is e2e_failed, inconclusive e2e_unavailable; nothing is run again', async () => {
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const cases = [[reproducedComparison, 'e2e_failed', E2E_BASELINE_REPRODUCED], [inconclusiveComparison, 'e2e_unavailable', E2E_BASELINE_INCONCLUSIVE]] as const;
  for (const [comparison, code, message] of cases) {
    for (const joined of [false, true]) {
      const at = await atJoin(comparison);
      const path = canonicalResultPath('e2e', 1, at.adapter)!;
      await at.store.bindResult(at.child, { adapterAttempt: at.adapter, resultRef: { attempt: at.adapter, path, step: 'e2e', iteration: 1, sha256: createHash('sha256').update(await readFile(join(at.dir, path))).digest('hex') } });
      const kept = await completionBaseline(at.dir, at.store, (await at.store.load())!, at.child, { disposition: comparison.disposition, target_commit: TARGET });
      await at.store.completeChild(at.group, { stepId: 'e2e', attempt: at.child, status: 'fail', findings: [] }, [], {}, kept);
      if (joined) {
        await at.store.completeAttempt({ stepId: 'mr_prep', attempt: at.group, status: 'fail', findings: [] }, {});
      }
      const replayed: string[] = [];
      const side = new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined, () => undefined, {
        replayPreparation: async () => void replayed.push('preparation'), replayCheckFix: async () => void replayed.push('fix'),
      } as unknown as ConstructorParameters<typeof WorkflowRecovery>[4]);
      await side.recover();
      const stopped = (await at.jobs.read('app', 'G-1'))!;
      assert.equal(stopped.error?.code, code, `${comparison.disposition}, join ${joined ? 'completed' : 'open'}`);
      assert.ok(stopped.error!.message.includes(message));
      assert.deepEqual(replayed, []);
      assert.equal((await at.store.load())!.attempts[at.child]?.e2eBaseline?.disposition, comparison.disposition);
    }
  }
  // The child completed on its failed run but its join completion gone before anything was staged (the group open, or
  // completed): the join cannot finish on its proof; nothing staged, no preparation replayed, the guarded recovery stop.
  for (const joined of [false, true]) {
    const at = await atJoin(fixable);
    const path = canonicalResultPath('e2e', 1, at.adapter)!;
    await at.store.bindResult(at.child, { adapterAttempt: at.adapter, resultRef: { attempt: at.adapter, path, step: 'e2e', iteration: 1, sha256: createHash('sha256').update(await readFile(join(at.dir, path))).digest('hex') } });
    await at.store.completeChild(at.group, { stepId: 'e2e', attempt: at.child, status: 'fail', findings: [] }, [], {},
      await completionBaseline(at.dir, at.store, (await at.store.load())!, at.child, { disposition: 'fixable', target_commit: TARGET }));
    if (joined) {
      await at.store.completeAttempt({ stepId: 'mr_prep', attempt: at.group, status: 'fail', findings: [] }, {});
    }
    await editCheckpoint(at.dir, dropCompletion(at.group, 'e2e'));
    const replayed: string[] = [];
    await new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined, () => undefined, {
      replayPreparation: async () => void replayed.push('preparation'), replayCheckFix: async () => void replayed.push('fix'),
    } as unknown as ConstructorParameters<typeof WorkflowRecovery>[4]).recover();
    const checkpoint = (await at.store.load())!;
    guardedStop((await at.jobs.read('app', 'G-1'))!, checkpoint, undefined, UNCHARGED, at.transitions);
    assert.equal(checkpoint.decisions.last, null, `join ${joined ? 'completed' : 'open'}`);
    assert.equal(checkpoint.attempts[at.group]?.disposition, joined ? 'completed' : 'active');
    assert.deepEqual(replayed, []);
  }
});

test('arbiter Retry: at an inconclusive comparison stop the arbiter\'s Retry goes on through the stock edge\'s continuation (the classic Retry its adapter), never a fallback', async () => {
  const { answerRoute } = await import('../src/execution/workflow-decision-continue.js');
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const gated = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison);
  assert.equal(gated.job.error?.code, 'e2e_unavailable');
  const side = new WorkflowRecovery(gated.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined);
  const replayed: string[] = [];
  const route = answerRoute((job, request, kind) => side.command(job, request, kind), async (_job, key, request) => (replayed.push(`${key} ${request.kind}`), { state: 'preparing_mr' }));
  assert.deepEqual(await route(gated.job, 'decision:x', 'retry'), { state: 'preparing_mr' });
  assert.deepEqual(replayed, [`command:retry:${gated.group} retry`]);
  const staged = (await gated.store.load())!.continuations![`command:retry:${gated.group}`]!;
  assert.deepEqual([staged.action, staged.route], ['retry', 'workflow']);
});

test('gate recheck: a decision whose comparison proof does not verify when it is applied (lost after routing, the stored pin changed, or unverifiable from the start) is left pending, the guarded recovery stop taken', async () => {
  const { stagedApply } = await import('../src/execution/e2e-baseline.js');
  const { routedDecision } = await import('../src/workflow-e2e-baseline.js');
  // The join's evaluator decision, routed as the gate routes it (routedDecision), then staged and applied as #follow does (stagedApply).
  const follow = async (options: { target?: string }, lose: (at: Awaited<ReturnType<typeof atJoin>>) => Promise<void>) => {
    const { at, completed } = await joinCompleted(reproducedComparison, options);
    const evaluated: WorkflowDecision = { source: positionOf(completed), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'mr_prep', reason: { code: 'unhandled_result' } };
    const decision = await routedDecision(at.dir, at.job, at.workflow, completed, at.group, evaluated);
    await lose(at);
    const id = `join:${at.group}`;
    const checkpoint = await stagedApply(at.ports, at.job, at.store, at.workflow, id, decision);
    return { decision, checkpoint, id, job: (await at.jobs.read('app', 'G-1'))! };
  };
  const intact = await follow({}, async () => undefined);
  assert.deepEqual((intact.decision as { reason: unknown }).reason, { code: 'e2e_baseline_reproduced' });
  assert.equal(intact.checkpoint.decisions.pending, null);
  assert.equal(intact.checkpoint.decisions.last?.id, intact.id);
  const pending = (lost: Awaited<ReturnType<typeof follow>>): void => {
    assert.equal(lost.checkpoint.decisions.pending?.id, lost.id);
    assert.equal(lost.checkpoint.decisions.last, null);
    assert.equal(lost.job.error?.code, 'workflow_recovery_invalid');
  };
  // Lost between routing and application: the comparison's bytes, the bound result, or the pin job.json stores (the
  // in-memory job the gate routed with still names the old one: the check reads it back).
  for (const lose of [
    async (at: Awaited<ReturnType<typeof atJoin>>) => rm(join(at.dir, (await at.store.load())!.attempts[at.child]!.e2eBaseline!.path!)),
    async (at: Awaited<ReturnType<typeof atJoin>>) => rm(join(at.dir, canonicalResultPath('e2e', 1, at.adapter)!)),
    async (at: Awaited<ReturnType<typeof atJoin>>) => at.jobs.write({ ...(await at.jobs.read('app', 'G-1'))!, target_commit: 'd'.repeat(40) }),
  ]) {
    pending(await follow({}, lose));
  }
  // Unverifiable from the start (its pin moved before the gate): routed to the inconclusive stop, which is not applied either.
  const unverifiable = await follow({ target: 'c'.repeat(40) }, async () => undefined);
  assert.deepEqual((unverifiable.decision as { reason: unknown }).reason, { code: 'e2e_baseline_inconclusive' });
  pending(unverifiable);
});

test('recovery recheck: a decision the recovery evaluates and routes whose comparison proof does not verify when it is applied (lost after routing, the stored pin changed, or unverifiable from the start) is left pending: the recovery ends as proof_lost', async () => {
  const { stagedProofHolds } = await import('../src/workflow-e2e-baseline.js');
  // A completed e2e attempt with its reproduced comparison; the recovery routes it with the pin routing reads, and rechecks
  // it with the pin as it is stored at the check (stored), after lose ran between the two.
  const evaluate = async (routing: string, lose: (dir: string, path: string, stored: { pin: string }) => Promise<void>) => {
    const { store, dir, attempt, workflow } = await job();
    await published(store, dir, attempt, reproducedComparison);
    await store.completeAttempt({ stepId: 'e2e', attempt, status: 'fail', findings: [] }, {},
      await completionBaseline(dir, store, (await store.load())!, attempt, { disposition: 'reproduced', target_commit: TARGET }));
    const path = (await store.load())!.attempts[attempt]!.e2eBaseline!.path!;
    const stored = { pin: routing };
    const outcome = await recoverWorkflow(store, {
      ...recovery(async (checkpoint, at) => {
        const verdict = await verifiedBaseline(dir, { target_commit: routing }, checkpoint, e2eAttemptOf(checkpoint, workflow, at));
        await lose(dir, path, stored);
        return verdict;
      }),
      holds: (checkpoint, id, decision) => stagedProofHolds(dir, async () => stored.pin, workflow, checkpoint, id, decision),
    });
    assert.equal(outcome.kind, 'proof_lost');
    const checkpoint = (await store.load())!;
    assert.equal(checkpoint.decisions.pending?.id, `result:${attempt}`);
    assert.equal(checkpoint.decisions.last, null);
    return (checkpoint.decisions.pending?.decision as { reason: unknown }).reason;
  };
  // Routed on a verified comparison; its bytes gone right after, or the stored pin changed (before the decision is applied).
  assert.deepEqual(await evaluate(TARGET, async (dir, path) => rm(join(dir, path))), { code: 'e2e_baseline_reproduced' });
  assert.deepEqual(await evaluate(TARGET, async (_dir, _path, stored) => void (stored.pin = 'd'.repeat(40))), { code: 'e2e_baseline_reproduced' });
  // Unverifiable from the start (the pin moved already): routed to the inconclusive stop, which is not applied either.
  const moved = 'c'.repeat(40);
  assert.deepEqual(await evaluate(moved, async (_dir, _path, stored) => void (stored.pin = moved)), { code: 'e2e_baseline_inconclusive' });
});

test('staged recheck: an e2e_baseline_inconclusive stop staged on a verified comparison whose proof is then lost (its comparison bytes, its bound result or the pin) is the guarded recovery stop, nothing applied; with its proof intact it is applied', async () => {
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const { stagedProofHolds } = await import('../src/workflow-e2e-baseline.js');
  // MR preparation's join completed on an inconclusive comparison, its stop staged and not applied (a runner cut between them);
  // then lose (its proof), and the runner's pickup recovers.
  const pickup = async (lose: (at: Awaited<ReturnType<typeof atJoin>>) => Promise<void>) => {
    const { at, completed } = await joinCompleted(inconclusiveComparison);
    const id = `join:${at.group}`;
    const decision: WorkflowDecision = { source: positionOf(completed), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'mr_prep', reason: { code: 'e2e_baseline_inconclusive' } };
    await at.store.stageDecision(id, decision);
    assert.equal(await stagedProofHolds(at.dir, pinOf(TARGET), at.workflow, (await at.store.load())!, id, decision), true);
    await lose(at);
    await new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined).recover();
    return { job: (await at.jobs.read('app', 'G-1'))!, checkpoint: (await at.store.load())!, id };
  };
  // Intact: the staged stop is applied and published (e2e_unavailable).
  const intact = await pickup(async () => undefined);
  assert.equal(intact.job.error?.code, 'e2e_unavailable');
  assert.equal(intact.checkpoint.decisions.pending, null);
  assert.equal(intact.checkpoint.decisions.last?.id, intact.id);
  const lostWith = async (lose: (at: Awaited<ReturnType<typeof atJoin>>) => Promise<void>): Promise<void> => {
    const lost = await pickup(lose);
    assert.equal(lost.job.state, 'needs_human');
    assert.equal(lost.job.error?.code, 'workflow_recovery_invalid');
    assert.equal(lost.checkpoint.decisions.pending?.id, lost.id);
  };
  // The comparison's bytes gone, then changed.
  await lostWith(async (at) => rm(join(at.dir, (await at.store.load())!.attempts[at.child]!.e2eBaseline!.path!)));
  await lostWith(async (at) => writeFile(join(at.dir, (await at.store.load())!.attempts[at.child]!.e2eBaseline!.path!), 'changed\n'));
  // The bound result gone.
  await lostWith(async (at) => rm(join(at.dir, canonicalResultPath('e2e', 1, at.adapter)!)));
  // The pin moved (a target the comparison did not run at).
  await lostWith(async (at) => at.jobs.write({ ...(await at.jobs.read('app', 'G-1'))!, target_commit: 'c'.repeat(40) }));
});

test('staged recheck: a staged e2e_fix whose e2e completion, whose comparison record, or whose group\'s whole join record is gone from the checkpoint, or whose bound result reads back without its command proof, stays pending at pickup, the guarded recovery stop taken; nothing charged, no Fix', async () => {
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  // The evaluator's capped e2e_fix as the gate takes it on a verified fixable comparison (its edge index the workflow's).
  const reference = (await gateAt({ disposition: 'fixable', target_commit: TARGET }, fixable)).checkpoint.decisions.last!.decision;
  assert.ok(reference.kind === 'back' && reference.rule.kind === 'edge' && reference.rule.edgeId === 'e2e_fix');
  // Lost: the e2e child's join completion; its comparison record; or the group attempt's whole join record (its children's
  // attempts kept), so nothing names the e2e child it ran; or the command proof of its bound result (the failure and its
  // comparison kept); or the staged decision's source attempt, made null or another attempt (the child's own) than the group
  // attempt its ID names (its failure, comparison and join all kept).
  for (const lose of ['completion', 'baseline', 'join', 'proof', 'null source', 'other source'] as const) {
    const { at, completed } = await joinCompleted(fixable);
    const id = `join:${at.group}`;
    await at.store.stageDecision(id, { ...reference, source: positionOf(completed) });
    assert.equal(positionOf(completed).attempt, at.group);
    if (lose === 'proof') {
      await dropProof(at.dir, at.child);
    } else if (lose === 'null source' || lose === 'other source') {
      await editCheckpoint(at.dir, (checkpoint) => void (checkpoint.decisions.pending!.decision.source.attempt = lose === 'null source' ? null : at.child));
    } else {
      await editCheckpoint(at.dir, lose === 'completion' ? dropCompletion(at.group, 'e2e') : lose === 'baseline' ? dropBaseline(at.child) : dropJoin(at.group));
    }
    const replayed: string[] = [];
    await new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined, () => undefined, {
      replayPreparation: async () => void replayed.push('preparation'), replayCheckFix: async () => void replayed.push('fix'),
    } as unknown as ConstructorParameters<typeof WorkflowRecovery>[4]).recover();
    guardedStop((await at.jobs.read('app', 'G-1'))!, (await at.store.load())!, id, UNCHARGED, at.transitions);
    assert.deepEqual(replayed, [], lose);
  }
});

test('join replay: a join\'s applied e2e_fix replayed on its verified comparison and the iteration\'s record of that run is the compared Fix; with the group\'s join record gone since, the guarded recovery stop and no Fix, nothing charged', async () => {
  const { replayCheckFix } = await import('../src/execution/e2e-baseline.js');
  for (const lose of [false, true]) {
    // The gate applied the capped e2e_fix (charged once); atJoin wrote the iteration's failed e2e record of the bound run.
    const gated = await gateAt({ disposition: 'fixable', target_commit: TARGET }, fixable);
    assert.equal(gated.answer.go, true);
    const decided = (await gated.store.load())!;
    assert.equal(decided.decisions.last?.id, `join:${gated.group}`);
    if (lose) {
      await editCheckpoint(gated.dir, dropJoin(gated.group));
    }
    const transitions = gated.transitions.length;
    const launched: string[] = [];
    await replayCheckFix(gated.ports, gated.job, async (_job, content) => void launched.push(content));
    const checkpoint = (await gated.store.load())!;
    assert.deepEqual([checkpoint.counters.iterations, checkpoint.counters.edgeUses], [decided.counters.iterations, decided.counters.edgeUses]);
    assert.equal(checkpoint.decisions.last?.id, `join:${gated.group}`);
    if (!lose) {
      assert.equal(launched.length, 1);
      assert.match(launched[0]!, /login\.cy\.ts/u);
      assert.doesNotMatch(launched[0]!, /cart\.cy\.ts/u);
      continue;
    }
    assert.deepEqual(launched, []);
    const stopped = (await gated.jobs.read('app', 'G-1'))!;
    assert.deepEqual([stopped.state, stopped.error?.code, stopped.iteration], ['needs_human', 'workflow_recovery_invalid', 1]);
    assert.deepEqual(gated.transitions.slice(transitions), ['needs_human recover workflow_recovery_invalid']);
  }
});

// A reproduced opted-in failure at MR preparation's join (gateAt), the user's Accept of its e2e_failed stop staged and applied
// through the stock accept_e2e_failed edge (its workflow continuation), the next preparation attempt begun as its destination
// with its join, and its e2e child carried as carryProvedChecks carries it (bound to the accepted attempt's failed result,
// completed as pass); the tests child left active. The job back at preparing_mr, as the Accept's handler leaves it.
async function acceptedCarry() {
  const gated = await gateAt({ disposition: 'reproduced', target_commit: TARGET }, reproducedComparison);
  assert.equal(gated.job.error?.code, 'e2e_failed');
  const accept = { at: '2026-12-15T10:10:00.000Z', code: 'e2e_failed', targetAttempt: gated.adapter };
  const { key, group, tests, e2e, carried } = await reenter(gated.store, gated.workflow, gated.child, { code: 'e2e_failed', message: E2E_BASELINE_REPRODUCED }, '2026-12-15T10:11:00.000Z', accept);
  const { error: _error, ...rest } = gated.job;
  await gated.jobs.write({ ...rest, state: 'preparing_mr' } as typeof gated.job);
  // The ports of the Accept's own handler: its continuation the one in flight (the gate's reconciliation leaves it open).
  const ports = { ...gated.ports, locks: { ...gated.ports.locks, inFlight: () => key } } as typeof gated.ports;
  return { gated, carried, group, tests, e2e, ports, job: (await gated.jobs.read('app', 'G-1'))! };
}

// MR preparation re-entered from the cursor's failed preparation attempt by the user's Accept of stop (staged with accept, when
// given) through its stock accept edge, the new attempt begun at begunAt as its destination with its join, and its e2e child
// carried from the earlier e2e child from (as carryProvedChecks carries it: bound to from's adapter attempt and result,
// completed as pass); its tests child left active.
async function reenter(store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, from: string, stop: { code: 'e2e_failed' | 'tests_failed'; message: string }, begunAt: string, accept?: { at: string; code: string; targetAttempt: string }) {
  const { evaluateCommand } = await import('../src/workflow-evaluator.js');
  const { contextOf } = await import('../src/execution/workflow-dispatch-recovery.js');
  const stopped = (await store.load())!;
  const evaluated = evaluateCommand(workflow, positionOf(stopped), 'accept', { ...contextOf(stopped, NOW, undefined), facts: { ...stopped.context.facts, [stop.code]: true } }, stopped.results.mr_prep);
  assert.ok(evaluated.kind === 'decision' && evaluated.decision.kind === 'retry' && evaluated.decision.rule.kind === 'edge' && evaluated.decision.rule.edgeId === `accept_${stop.code}`);
  const key = `command:accept:${stopped.position.attempt!}`;
  await store.stageContinuation(key, { action: 'accept', original_stop: stop, continued_at: null, route: 'workflow', decision: evaluated.decision, destination_attempt: null }, accept);
  const applied = await store.applyDecision(key);
  const group = (await store.beginAttempt(positionOf(applied), begunAt, [])).position.attempt!;
  await store.setContinuationDestination(key, group);
  const joined = await store.beginJoin({ groupId: 'mr_prep', groupAttempt: group, childIds: ['tests', 'e2e'] }, begunAt, () => []);
  const { tests, e2e } = joined.joins![group]!.childAttempts as { tests: string; e2e: string };
  const earlier = joined.attempts[from]!;
  await store.bindResult(e2e, { adapterAttempt: earlier.adapterAttempt!, resultRef: earlier.resultRef! });
  const carried = await store.completeChild(group, { stepId: 'e2e', attempt: e2e, status: 'pass', findings: [] }, [], {});
  return { key, group, tests, e2e, carried };
}

test('accept carry: the e2e child an Accept over a reproduced opted-in failure carries into the next preparation (completed as pass on the accepted failed result) is no new failure: the join advances live and on pickup, and again after a second re-entry; a pass there without that Accept leaves the join unable to finish on its proof (unverified)', async () => {
  const { WorkflowSteps } = await import('../src/execution/workflow-dispatch-steps.js');
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const { comparedFailure, failureVerdict, lostJoinProof } = await import('../src/workflow-e2e-baseline.js');
  const carry = await acceptedCarry();
  // Its sibling still running: the join waits, nothing lost; the carried child is no failure the join turns on.
  assert.equal(await lostJoinProof(carry.gated.dir, carry.gated.workflow, carry.carried, carry.group), false);
  assert.equal(await comparedFailure(carry.gated.dir, carry.gated.workflow, carry.carried, carry.group), undefined);
  assert.equal(await failureVerdict(carry.gated.dir, carry.job, carry.gated.workflow, carry.carried, carry.group), undefined);
  // Live: the tests child completed, the preparation's gate (its continuation's destination) decides the join and applies its
  // advance, the cursor on to the MR text (whose launch this fixture's ports cannot serve: no recovery stop is what counts).
  await carry.gated.store.completeChild(carry.group, { stepId: 'tests', attempt: carry.tests, status: 'pass', findings: [] }, [], {});
  await new WorkflowSteps(carry.ports).gate(carry.job, 'prepare', { status: 'pass' }, { expect: ['tests', 'e2e', 'mr_text'] });
  const live = (await carry.gated.store.load())!;
  assert.deepEqual([live.decisions.pending, live.decisions.last?.id, live.decisions.last?.decision.kind, live.position.stepId, live.attempts[carry.group]?.disposition],
    [null, `join:${carry.group}`, 'advance', 'mr_text', 'completed']);
  assert.equal(carry.gated.transitions.some((each) => each.endsWith('workflow_recovery_invalid')), false);
  // Pickup: the same carry with both children completed when the runner ended; the recovery decides the join and goes on.
  const picked = await acceptedCarry();
  await picked.gated.store.completeChild(picked.group, { stepId: 'tests', attempt: picked.tests, status: 'pass', findings: [] }, [], {});
  const replayed: string[] = [];
  await new WorkflowRecovery(picked.gated.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined, () => undefined, {
    replayPreparation: async () => void replayed.push('preparation'), replayCheckFix: async () => void replayed.push('fix'),
  } as unknown as ConstructorParameters<typeof WorkflowRecovery>[4]).recover();
  const recovered = (await picked.gated.store.load())!;
  assert.deepEqual([recovered.decisions.pending, recovered.decisions.last?.id], [null, `join:${picked.group}`]);
  assert.notEqual((await picked.gated.jobs.read('app', 'G-1'))!.error?.code, 'workflow_recovery_invalid');
  // Gone on: the MR text's preparation replayed, never a Fix.
  assert.deepEqual(replayed, ['preparation']);
  // The same pass without the Accept it stands on (the earlier group attempt's Accept gone): a completed child whose bound
  // run failed lacks its failed completion, so the join cannot finish on its proof.
  const unexplained = await acceptedCarry();
  await editCheckpoint(unexplained.gated.dir, (checkpoint) => void delete checkpoint.attempts[unexplained.gated.group]!.accept);
  const without = (await unexplained.gated.store.load())!;
  assert.equal(await lostJoinProof(unexplained.gated.dir, unexplained.gated.workflow, without, unexplained.group), true);
  assert.equal(await failureVerdict(unexplained.gated.dir, unexplained.job, unexplained.gated.workflow, without, unexplained.group), 'unverified');
  // A second re-entry: the next preparation stopped on its tests (its e2e child the carried pass), that stop's own Accept
  // began a third one, whose e2e child is carried again from the second's, still bound to the first Accept's failed result.
  const twice = await acceptedCarry();
  await twice.gated.store.completeChild(twice.group, { stepId: 'tests', attempt: twice.tests, status: 'fail', findings: [] }, [], {});
  await twice.gated.store.completeAttempt({ stepId: 'mr_prep', attempt: twice.group, status: 'fail', findings: [] }, {});
  const third = await reenter(twice.gated.store, twice.gated.workflow, twice.e2e, { code: 'tests_failed', message: 'The tests failed.' }, '2026-12-15T10:20:00.000Z');
  assert.equal(await lostJoinProof(twice.gated.dir, twice.gated.workflow, third.carried, third.group), false);
  assert.equal(await failureVerdict(twice.gated.dir, twice.job, twice.gated.workflow, third.carried, third.group), undefined);
});

// ---- more than one e2e step -----------------------------------------------------------------

// fix, then two e2e steps (plain: not opted in; compared: opted in), one after the other or as a parallel group's children.
function twoE2e(parallel: boolean): EffectiveWorkflow {
  const steps = [
    { id: 'e2e_plain', executor: 'cmd', action: 'e2e', command: 'plain', lock: null, ports: [] },
    { id: 'e2e_compared', executor: 'cmd', action: 'e2e', command: 'compared', lock: null, ports: [] },
  ];
  return build({
    schema_version: 1, id: 'mini', limits: OPEN,
    bindings: { ...BINDINGS, commands: { plain: { setting: 'e2e_command' }, compared: { setting: 'e2e_command', baseline: 'frozen_target' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'fix', executor: 'claude', action: 'fix' }, ...(parallel ? [{ id: 'checks', kind: 'parallel', join: 'all_pass', children: steps }] : steps)] },
    transitions: [
      { id: 'e2e_fix', from: { node: parallel ? 'checks' : 'e2e_compared', status: 'fail' }, to: 'fix', cap: 2 },
      ...(parallel ? [] : [{ id: 'plain_fix', from: { node: 'e2e_plain', status: 'fail' }, to: 'fix', cap: 2 }]),
    ],
  });
}

// A preparing workflow job on a real store (job.json and its snapshot) at stepId of workflow, its attempt begun; the ports its readers take.
async function twoJob(workflow: EffectiveWorkflow, stepId: string, error?: { code: string; message: string }) {
  const { JobStore } = await import('../src/jobs.js');
  gates += 1;
  const base = join(root0, `two-${gates}`);
  const jobs = new JobStore(base);
  const dir = jobs.dir('app', 'M-1');
  const fingerprints = Object.fromEntries(Object.entries(workflow.bindings.commands ?? {}).filter(([, binding]) => 'setting' in binding).map(([id]) => [id, null]));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: fingerprints };
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  const created = '2026-12-15T09:00:00.000Z';
  const job = {
    workspace: 'app', ticket: 'M-1', branch: 'M-1-x', base: 'main', created_at: created, updated_at: created, engine: 'workflow', state: error === undefined ? 'preparing_mr' : 'needs_human', iteration: 1,
    worktree: '/work/app', target_commit: TARGET, base_commit: null, prepared_commit: null, mr_attempts: 1, mr: null, session_id: null, ...(error !== undefined ? { error } : {}),
  } as unknown as import('../src/jobs.js').Job;
  await jobs.write(job);
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  locks.push(held.held);
  const store = new WorkflowCheckpointStore(dir, { workspace: 'app', ticket: 'M-1', created_at: created }, redactor);
  const position = { stepId, attempt: null, iterations: 0, edgeUses: {} };
  await store.initialize(position, { facts: {}, results: {}, usage: ZERO, now: NOW, edgeCapSettings: {} });
  const attempt = (await store.beginAttempt(position, new Date(NOW).toISOString(), [])).position.attempt!;
  const ports = {
    store: { jobs, job: async (workspace: string, ticket: string) => (await jobs.read(workspace, ticket))! }, locks: { locked: <T>(work: () => Promise<T>) => work() },
    settings: { config: { stateDir: base } },
  } as unknown as import('../src/execution/workflow-dispatch-recovery.js').WorkflowPorts;
  return { jobs, store, dir, job, ports, attempt };
}

const A = (n: number): string => `20261215T10000000${n}Z-0000000${n}`;
// A checkpoint as e2eStepOf and e2eAttemptOf read it: the cursor, its join (children by id to attempts, in plan order), each attempt's record.
function at(stepId: string, attempt: string, records: Record<string, { stepId: string; disposition: string; e2eBaseline?: unknown }>, join?: { children: Record<string, string>; completions?: Array<{ stepId: string; status: string }> }): WorkflowCheckpointV1 {
  return {
    position: { stepId, attempt }, attempts: records,
    joins: join === undefined ? undefined : {
      [attempt]: { plan: { groupId: stepId, groupAttempt: attempt, childIds: Object.keys(join.children) }, childAttempts: join.children, completions: (join.completions ?? []).map((each) => ({ result: each })) },
    },
  } as unknown as WorkflowCheckpointV1;
}

test('more than one e2e step: the opt-in is the running e2e step\'s (the cursor\'s own, or the join\'s first unfinished e2e child), then the stopped or compared one\'s; routing reads the exact compared child', async () => {
  const { e2eStepOf, stepOptsIn } = await import('../src/workflow-e2e-baseline.js');
  const sequence = twoE2e(false);
  assert.equal(stepOptsIn(sequence, 'e2e_plain'), false);
  assert.equal(stepOptsIn(sequence, 'e2e_compared'), true);
  assert.equal(stepOptsIn(sequence, 'fix'), false);
  assert.equal(stepOptsIn(sequence, undefined), false);
  // One after the other: the cursor's own e2e step decides, whichever comes first in the flow.
  assert.equal(e2eStepOf(at('e2e_plain', A(1), { [A(1)]: { stepId: 'e2e_plain', disposition: 'active' } }), sequence), 'e2e_plain');
  assert.equal(e2eStepOf(at('e2e_compared', A(2), { [A(2)]: { stepId: 'e2e_compared', disposition: 'active' } }), sequence), 'e2e_compared');
  const compared = at('e2e_compared', A(2), { [A(2)]: { stepId: 'e2e_compared', disposition: 'completed', e2eBaseline: {} } });
  assert.equal(e2eAttemptOf(compared, sequence, A(2)), A(2));
  assert.equal(e2eAttemptOf(compared, sequence, null), undefined);
  // Before the first attempt: the flow's first e2e step.
  assert.equal(e2eStepOf(undefined, sequence), 'e2e_plain');
  // A parallel group: the first e2e child not completed runs (the plain one passed, the compared one runs).
  const group = twoE2e(true);
  const records = (plain: string, comparedState: string, baseline?: unknown) => ({
    [A(0)]: { stepId: 'checks', disposition: 'active' }, [A(1)]: { stepId: 'e2e_plain', disposition: plain }, [A(2)]: { stepId: 'e2e_compared', disposition: comparedState, ...(baseline !== undefined ? { e2eBaseline: baseline } : {}) },
  });
  const children = { e2e_plain: A(1), e2e_compared: A(2) };
  assert.equal(e2eStepOf(at('checks', A(0), records('completed', 'active'), { children, completions: [{ stepId: 'e2e_plain', status: 'pass' }] }), group), 'e2e_compared');
  assert.equal(e2eStepOf(at('checks', A(0), records('active', 'active'), { children }), group), 'e2e_plain');
  // Both settled: the one that carries a comparison, else the one that did not pass.
  const settled = at('checks', A(0), records('completed', 'completed', {}), { children, completions: [{ stepId: 'e2e_plain', status: 'pass' }, { stepId: 'e2e_compared', status: 'fail' }] });
  assert.equal(e2eStepOf(settled, group), 'e2e_compared');
  assert.equal(e2eAttemptOf(settled, group, A(0)), A(2));
  const plainFailed = at('checks', A(0), records('completed', 'completed'), { children, completions: [{ stepId: 'e2e_plain', status: 'needs_human' }, { stepId: 'e2e_compared', status: 'skipped' }] });
  assert.equal(e2eStepOf(plainFailed, group), 'e2e_plain');
  // No child carries a comparison: the join's decision turns on none (never the first e2e child by default).
  assert.equal(e2eAttemptOf(plainFailed, group, A(0)), undefined);
});

test('more than one e2e step: baselineOptIn reads the running step of a real checkpoint, or the step it is given', async () => {
  const { baselineOptIn } = await import('../src/execution/e2e-baseline.js');
  const workflow = twoE2e(false);
  const optIn = async (stepId: 'e2e_plain' | 'e2e_compared', given?: string): Promise<boolean> => {
    const { ports, job } = await twoJob(workflow, stepId);
    return baselineOptIn(ports, job, given);
  };
  assert.equal(await optIn('e2e_plain'), false);
  assert.equal(await optIn('e2e_compared'), true);
  // The step the pickup replaces, given: its own binding decides.
  assert.equal(await optIn('e2e_plain', 'e2e_compared'), true);
  assert.equal(await optIn('e2e_compared', 'e2e_plain'), false);
});

test('more than one e2e step: a replayed Fix, after its decision moved the cursor to the Fix step, is the compared one only for the opted-in e2e attempt whose run failed; its comparison record lost, the guarded recovery stop and no Fix', async () => {
  const { replayCheckFix } = await import('../src/execution/e2e-baseline.js');
  const { e2eFixContent } = await import('../src/e2e-command.js');
  const workflow = twoE2e(false);
  // The iteration's failed e2e record of the published run (its command, times and attachment: published's).
  const ran = new Date(NOW).toISOString();
  const record = { command: 'npm run e2e', started_at: ran, ended_at: ran, duration_ms: 1, exit_code: 1, timed_out: false, outcome: 'failed' as const, output: 'TAIL', output_truncated: false, ports: [], failed_tests: [] };
  type Written = typeof record & { workflow_result?: { attempt: string } };
  // The e2e step's run failed (with its comparison for the opted-in one), the recovery applied its Fix decision (the cursor at
  // the Fix step) and the iteration's failed e2e record was written (written: from the run's adapter attempt); then lose ran,
  // and the replay with a launcher spy.
  const replayAt = async (stepId: 'e2e_plain' | 'e2e_compared', lose?: (dir: string, attempt: string) => Promise<void>, written: (adapter: string) => Written = (adapter) => ({ ...record, workflow_result: { attempt: adapter } })) => {
    const { jobs, store, dir, job, attempt } = await twoJob(workflow, stepId);
    const adapter = await published(store, dir, attempt, stepId === 'e2e_compared' ? fixable : undefined);
    const kept = stepId === 'e2e_compared' ? await completionBaseline(dir, store, (await store.load())!, attempt, { disposition: 'fixable', target_commit: TARGET }) : {};
    await store.completeAttempt({ stepId, attempt, status: 'fail', findings: [] }, {}, kept);
    const outcome = await recoverWorkflow(store, recovery(async (checkpoint, at) => verifiedBaseline(dir, { target_commit: TARGET }, checkpoint, e2eAttemptOf(checkpoint, workflow, at))));
    assert.equal((outcome as { stepId: string }).stepId, 'fix');
    const decided = (await store.load())!;
    assert.equal(decided.position.stepId, 'fix');
    assert.equal(decided.decisions.last?.decision.source.attempt, attempt);
    assert.equal(decided.decisions.last?.id, `result:${attempt}`);
    await jobs.writeTests('app', 'M-1', 1, written(adapter), 'e2e');
    await lose?.(dir, attempt);
    const damaged = (await store.load())!;
    const transitions: string[] = [];
    const launched: Array<{ content: string; options: unknown; note: unknown }> = [];
    await replayCheckFix(gatePorts(jobs, transitions), job, async (_job, content, options, note) => void launched.push({ content, options, note }));
    const checkpoint = (await store.load())!;
    // The replay charges nothing: the counters stay as the applied decision left them.
    assert.deepEqual([checkpoint.counters.iterations, checkpoint.counters.edgeUses], [decided.counters.iterations, decided.counters.edgeUses]);
    return { launched, transitions, job: (await jobs.read('app', 'M-1'))!, checkpoint, decided, damaged };
  };
  // The compared step's verified fixable comparison: its E2E Fix lists the specs that passed at the target, no output tail.
  const compared = await replayAt('e2e_compared');
  assert.equal(compared.launched.length, 1);
  const [launch] = compared.launched;
  assert.match(launch!.content, new RegExp(`at the delivery target ${TARGET}`, 'u'));
  assert.match(launch!.content, /login\.cy\.ts/u);
  assert.doesNotMatch(launch!.content, /cart\.cy\.ts|TAIL/u);
  assert.deepEqual([launch!.options, launch!.note], [{ title: 'E2E', fromTests: true }, { results: ['e2e-1.json'] }]);
  assert.deepEqual(compared.transitions, []);
  // The plain step (not opted in, first in the flow): the ordinary E2E Fix of its record.
  const plain = await replayAt('e2e_plain');
  assert.deepEqual(plain.launched, [{ content: e2eFixContent(record), options: { title: 'E2E', fromTests: true }, note: { results: ['e2e-1.json'] } }]);
  // The applied ID's decision entry gone (decisions.last cleared, the ID still applied): the plain step's replay stays the
  // ordinary E2E Fix (its ID turns on no opted-in failure).
  const clearLast = (dir: string): Promise<void> => editCheckpoint(dir, (checkpoint) => void (checkpoint.decisions.last = null));
  const plainCleared = await replayAt('e2e_plain', clearLast);
  assert.equal(plainCleared.checkpoint.decisions.last, null);
  assert.deepEqual(plainCleared.launched, plain.launched);
  // The mirror, the applied ID removed (decisions.last kept): the plain step's replay stays the ordinary E2E Fix too.
  const dropApplied = (dir: string, attempt: string): Promise<void> => editCheckpoint(dir, (checkpoint) => {
    assert.ok(checkpoint.decisions.applied.includes(`result:${attempt}`));
    checkpoint.decisions.applied = checkpoint.decisions.applied.filter((id) => id !== `result:${attempt}`);
  });
  const plainDropped = await replayAt('e2e_plain', dropApplied);
  assert.equal(plainDropped.checkpoint.decisions.last?.id, plainDropped.decided.decisions.last?.id);
  assert.deepEqual(plainDropped.launched, plain.launched);
  // No Fix of either kind, the guarded recovery stop, the applied decision as it was and nothing charged: the compared step's
  // comparison record gone from the checkpoint (its bound failure kept); its whole attempt record gone (its failure still
  // among the checkpoint's results, the applied decision's source naming its step); its bound result read back without its
  // command proof (the comparison kept); the applied decision's source attempt made null or another attempt than the one its
  // ID names (all proof kept); its decision entry cleared or made another ID's (its ID still applied, all proof kept), or the mirror,
  // its applied ID removed or made another (decisions.last kept, all proof kept); its applied ID no longer the latest (another ID
  // applied after it) with decisions.last cleared; or the iteration's record another failed run's: its attachment naming another
  // adapter attempt, null or not an object, or (none attached) another start or another command than the bound result's.
  const cases: Array<[string, Parameters<typeof replayAt>[1], Parameters<typeof replayAt>[2]]> = [
    ['comparison record lost', (dir, attempt) => editCheckpoint(dir, dropBaseline(attempt)), undefined],
    ['attempt record lost', (dir, attempt) => editCheckpoint(dir, (checkpoint) => {
      assert.deepEqual([checkpoint.results['e2e_compared']?.attempt, checkpoint.results['e2e_compared']?.status], [attempt, 'fail']);
      delete checkpoint.attempts[attempt];
    }), undefined],
    ['command proof dropped', (dir, attempt) => dropProof(dir, attempt), undefined],
    ['null source attempt', (dir) => editCheckpoint(dir, (checkpoint) => void (checkpoint.decisions.last!.decision.source.attempt = null)), undefined],
    ['source names another attempt', (dir) => editCheckpoint(dir, (checkpoint) => void (checkpoint.decisions.last!.decision.source.attempt = A(9))), undefined],
    ['decision entry lost', clearLast, undefined],
    ['decision entry another ID\'s', (dir) => editCheckpoint(dir, (checkpoint) => void (checkpoint.decisions.last!.id = `release:${A(9)}`)), undefined],
    ['applied ID removed', dropApplied, undefined],
    ['applied ID another', (dir, attempt) => editCheckpoint(dir, (checkpoint) => {
      checkpoint.decisions.applied = checkpoint.decisions.applied.map((id) => id === `result:${attempt}` ? `release:${A(9)}` : id);
    }), undefined],
    ['applied ID earlier, last cleared', (dir, attempt) => editCheckpoint(dir, (checkpoint) => {
      assert.equal(checkpoint.decisions.applied.at(-1), `result:${attempt}`);
      checkpoint.decisions.applied = [...checkpoint.decisions.applied, `release:${A(9)}`];
      checkpoint.decisions.last = null;
    }), undefined],
    ['another attempt attached', undefined, () => ({ ...record, workflow_result: { attempt: A(9) } })],
    ['null attachment', undefined, () => ({ ...record, workflow_result: null } as unknown as Written)],
    ['attachment not an object', undefined, (adapter) => ({ ...record, workflow_result: [adapter] } as unknown as Written)],
    ['another start', undefined, () => ({ ...record, started_at: '2026-12-15T10:05:00.000Z' })],
    ['another command', undefined, () => ({ ...record, command: 'npm run e2e:ci' })],
  ];
  for (const [label, lose, written] of cases) {
    const lost = await replayAt('e2e_compared', lose, written);
    assert.deepEqual(lost.launched, [], label);
    assert.equal(lost.checkpoint.decisions.pending, null);
    // The replay leaves the decisions as it found them (damaged or not).
    assert.deepEqual(lost.checkpoint.decisions, lost.damaged.decisions, label);
    guardedStop(lost.job, lost.checkpoint, undefined, lost.decided.counters, lost.transitions);
  }
});

test('more than one e2e step: a join whose compared child completed on its failed run without its join completion ends the recovery (proof_lost) before its unfinished sibling is left running or replaced', async () => {
  const { lostJoinProof } = await import('../src/workflow-e2e-baseline.js');
  const workflow = twoE2e(true);
  const { store, dir, attempt: group } = await twoJob(workflow, 'checks');
  const joined = await store.beginJoin({ groupId: 'checks', groupAttempt: group, childIds: ['e2e_plain', 'e2e_compared'] }, new Date(NOW).toISOString(), () => []);
  const plain = joined.joins![group]!.childAttempts.e2e_plain!;
  const compared = joined.joins![group]!.childAttempts.e2e_compared!;
  const adapter = await published(store, dir, compared, fixable);
  await store.completeChild(group, { stepId: 'e2e_compared', attempt: compared, status: 'fail', findings: [] }, [], {},
    await completionBaseline(dir, store, (await store.load())!, compared, { disposition: 'fixable', target_commit: TARGET }));
  const options = { ...recovery(), lostJoinProof: (checkpoint: WorkflowCheckpointV1, at: string) => lostJoinProof(dir, workflow, checkpoint, at) };
  // With its completion recorded, the join waits for the sibling owned by another runner.
  assert.equal(await lostJoinProof(dir, workflow, (await store.load())!, group), false);
  assert.equal((await recoverWorkflow(store, { ...options, ownedElsewhere: true })).kind, 'running');
  await editCheckpoint(dir, dropCompletion(group, 'e2e_compared'));
  assert.equal(await lostJoinProof(dir, workflow, (await store.load())!, group), true);
  // An attempt that is not a join's group has none to lose.
  assert.equal(await lostJoinProof(dir, workflow, (await store.load())!, compared), false);
  for (const ownedElsewhere of [true, false]) {
    const outcome = await recoverWorkflow(store, { ...options, ownedElsewhere });
    assert.equal(outcome.kind, 'proof_lost', String(ownedElsewhere));
    const checkpoint = (await store.load())!;
    assert.equal(checkpoint.joins![group]!.childAttempts.e2e_plain, plain);
    assert.equal(checkpoint.attempts[plain]?.disposition, 'active');
    assert.deepEqual([checkpoint.decisions.pending, checkpoint.decisions.last], [null, null]);
  }
  // Without the option the recovery goes on as before: the sibling left running.
  assert.equal((await recoverWorkflow(store, { ...recovery(), ownedElsewhere: true })).kind, 'running');
  // Its bound result unreadable and its comparison record gone too: the step's result of that attempt still records the failure.
  await rm(join(dir, canonicalResultPath('e2e', 1, adapter)!));
  await editCheckpoint(dir, dropBaseline(compared));
  assert.equal((await store.load())!.results.e2e_compared?.attempt, compared);
  assert.equal(await lostJoinProof(dir, workflow, (await store.load())!, group), true);
  // With no record of the failure left at all, nothing tells it failed: the join waits as before.
  await editCheckpoint(dir, (checkpoint) => void delete checkpoint.results.e2e_compared);
  assert.equal(await lostJoinProof(dir, workflow, (await store.load())!, group), false);
});

test('more than one e2e step: the guarded launch runs the step that runs now (the cursor\'s own, or the first active child of its join of that handler)', async () => {
  const { commandPosition } = await import('../src/execution/workflow-command-launch.js');
  const sequence = twoE2e(false);
  assert.deepEqual(commandPosition(at('e2e_compared', A(2), { [A(2)]: { stepId: 'e2e_compared', disposition: 'active' } }), sequence, 'e2e'), { stepId: 'e2e_compared', attempt: A(2) });
  assert.deepEqual(commandPosition(at('e2e_plain', A(1), { [A(1)]: { stepId: 'e2e_plain', disposition: 'active' } }), sequence, 'e2e'), { stepId: 'e2e_plain', attempt: A(1) });
  assert.deepEqual(commandPosition(undefined, sequence, 'e2e'), { stepId: 'e2e_plain', attempt: null });
  assert.deepEqual(commandPosition(at('fix', A(3), { [A(3)]: { stepId: 'fix', disposition: 'active' } }), sequence, 'e2e'), { stepId: 'e2e_plain', attempt: null });
  const group = twoE2e(true);
  const children = { e2e_plain: A(1), e2e_compared: A(2) };
  const records = (plain: string) => ({ [A(0)]: { stepId: 'checks', disposition: 'active' }, [A(1)]: { stepId: 'e2e_plain', disposition: plain }, [A(2)]: { stepId: 'e2e_compared', disposition: 'active' } });
  assert.deepEqual(commandPosition(at('checks', A(0), records('completed'), { children }), group, 'e2e'), { stepId: 'e2e_compared', attempt: A(2) });
  assert.deepEqual(commandPosition(at('checks', A(0), records('active'), { children }), group, 'e2e'), { stepId: 'e2e_plain', attempt: A(1) });
});

test('opted-in Retry: with no declared route it is refused before any classic fallback; a request of the opted-in step goes the workflow route, a comparison or not', async () => {
  const { WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const { workflowRetryRequest } = await import('../src/execution/e2e-baseline.js');
  const stopped = { code: 'e2e_unavailable', message: 'The run at the target timed out.' };
  // The opted-in Retry is refused because the workflow declares no command edge.
  const opted = await twoJob(build(template()), 'e2e', stopped);
  const side = new WorkflowRecovery(opted.ports, () => ({ workspace: 'app', ticket: 'M-1' }), async () => undefined);
  await assert.rejects(side.command(opted.job, { kind: 'retry' }, 'retry'), (error: Error & { code?: string }) => error.code === 'invalid_state' && /declares from this step/u.test(error.message));
  assert.equal((await opted.store.load())!.superseded, undefined);
  // Without opt-in, dispatch returns fallback.
  const plain = await twoJob(build(template({ commands: { e2e: { setting: 'e2e_command' } } })), 'e2e', stopped);
  const plainSide = new WorkflowRecovery(plain.ports, () => ({ workspace: 'app', ticket: 'M-1' }), async () => undefined);
  assert.deepEqual(await plainSide.command(plain.job, { kind: 'retry' }, 'retry'), { kind: 'fallback' });
  // A request's Retry: an opted-in step's e2e_unavailable request goes the workflow route even without a comparison (its primary run could not run).
  const infra = { cause: { kind: 'infrastructure' as const, code: 'e2e_unavailable' as const }, evidence: [] };
  assert.equal(await workflowRetryRequest(opted.ports, opted.job, infra), true);
  assert.equal(await workflowRetryRequest(plain.ports, plain.job, infra), false);
  assert.equal(await workflowRetryRequest(plain.ports, plain.job, { ...infra, evidence: [{ path: 'evidence/e2e/x/baseline-comparison.txt', sha256: 'a'.repeat(64) }] }), true);
  assert.equal(await workflowRetryRequest(opted.ports, opted.job, { cause: { kind: 'infrastructure', code: 'tests_unavailable' }, evidence: [] }), false);
});

test('declared standalone Retry: an opted-in e2e step\'s own Retry edge is refused through the runner\'s Retry (sf retry\'s, the dashboard\'s) before anything is staged, telling the user to restart or abort; job.json and the checkpoint unchanged; a request offers no Retry there', async () => {
  const { Execution } = await import('../src/execution.js');
  const { retryOffered, STANDALONE_RETRY_REFUSAL } = await import('../src/execution/e2e-baseline.js');
  const value = template();
  value.facts = ['command_retry'];
  value.transitions = [...(value.transitions as unknown[]), { id: 'e2e_again', from: { node: 'e2e', status: 'needs_human' }, to: 'e2e', when: { all: [{ fact: 'command_retry', equals: true }] }, cap: null }];
  const at = await twoJob(build(value), 'e2e', { code: 'e2e_unavailable', message: 'port 4200 did not answer.' });
  // The primary could not run: its needs_human result (proof unavailable) bound to the e2e attempt, completed; nothing compared.
  const startedAt = new Date(NOW).toISOString();
  const adapter = (await recordCommandResult({ workspace: 'app', ticket: 'M-1', stateDir: root, cwd: '/work/app' }, { step: 'e2e', jobDir: at.dir, iteration: 1, startedAt, output: undefined },
    (scrub, id, files) => commandResult('e2e', 1, { status: 'needs_human', reason: 'port 4200 did not answer', classicReason: null, reusedFrom: null }, files, { startedAt, endedAt: startedAt }, scrub, id,
      { command_sha256: commandSha256('npm run e2e'), started_at: startedAt, ended_at: startedAt, outcome: 'unavailable' }), { redactor: async () => redactor }))!;
  await writeFile(join(at.dir, 'e2e-1.json'), JSON.stringify({
    command: 'npm run e2e', started_at: startedAt, ended_at: startedAt, duration_ms: 1, exit_code: null, timed_out: false, outcome: 'unavailable', reason: 'port 4200 did not answer', output: '', output_truncated: false, ports: [], failed_tests: [], workflow_result: { attempt: adapter },
  }));
  const path = canonicalResultPath('e2e', 1, adapter)!;
  await at.store.bindResult(at.attempt, { adapterAttempt: adapter, resultRef: { attempt: adapter, path, step: 'e2e', iteration: 1, sha256: createHash('sha256').update(await readFile(join(at.dir, path))).digest('hex') } });
  const checkpoint = await at.store.completeAttempt({ stepId: 'e2e', attempt: at.attempt, status: 'needs_human', findings: [] }, {});
  const files = async (): Promise<string[]> => Promise.all(['job.json', 'workflow.checkpoint.json'].map((name) => readFile(join(at.dir, name), 'utf8')));
  const before = await files();
  // The runner's own entry for a queued Retry (Execution.apply: WorkflowDispatch, then WorkflowRecovery.command).
  const stateDir = (at.ports.settings.config as { stateDir: string }).stateDir;
  const execution = new Execution({ stateDir, worktreeRoot: join(stateDir, 'worktrees'), review: true, gate: { on: true } } as import('../src/config.js').Config,
    async () => ({ name: 'app', e2eCommand: 'npm run e2e' }) as never, () => undefined, '', { runner: { workspace: 'app', ticket: 'M-1' } });
  await assert.rejects(execution.apply({ kind: 'retry' }), (error: Error & { code?: string }) => error.code === 'invalid_state' && error.message === STANDALONE_RETRY_REFUSAL);
  assert.match(STANDALONE_RETRY_REFUSAL, /sf restart.*sf abort/u);
  assert.deepEqual(await files(), before);
  // A decision request at this stop leaves Retry out (it would be refused); the stock Retry of MR preparation is still offered (the join gate tests).
  const snapshot = (await at.store.snapshot())!;
  assert.equal(await retryOffered(at.ports, at.job, snapshot.payload, checkpoint), false);
});

test('inconclusive comparison stop: the arbiter admits the Retry route as the command evaluates it (projected as needs_human); Accept is refused even once the sidecar is gone, nothing written', async () => {
  const { commandRouted, comparisonRetryFrom } = await import('../src/execution/workflow-dispatch-adapters.js');
  const { contextOf, WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const gated = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison);
  assert.equal(gated.job.error?.code, 'e2e_unavailable');
  const payload = { template_id: 'classic', workflow: gated.workflow };
  const context = contextOf(gated.checkpoint, Date.now(), undefined);
  // The join's result is fail: unprojected, the stock retry_e2e_unavailable (from needs_human) does not match.
  assert.equal(commandRouted(payload, gated.checkpoint, 'retry', 'e2e_unavailable', context), false);
  const from = await comparisonRetryFrom(gated.dir, gated.job, gated.checkpoint, gated.workflow, 'retry', 'e2e_unavailable');
  assert.equal(from?.status, 'needs_human');
  assert.equal(commandRouted(payload, gated.checkpoint, 'retry', 'e2e_unavailable', context, from), true);
  assert.equal(await comparisonRetryFrom(gated.dir, gated.job, gated.checkpoint, gated.workflow, 'accept', 'e2e_unavailable'), undefined);
  // The primary sidecar removed after the stop was published: Accept is still refused, and nothing (no waiver, no pin) is written.
  await rm(join(gated.dir, canonicalResultPath('e2e', 1, gated.adapter)!));
  const record = await readFile(join(gated.dir, 'e2e-1.json'), 'utf8');
  const side = new WorkflowRecovery(gated.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined);
  await assert.rejects(side.command(gated.job, { kind: 'accept' }, 'accept'), (error: Error & { code?: string }) => error.code === 'invalid_state' && /proved nothing/u.test(error.message));
  assert.equal(await readFile(join(gated.dir, 'e2e-1.json'), 'utf8'), record);
  assert.equal((await gated.jobs.read('app', 'G-1'))!.workflow_superseded, undefined);
});

test('inconclusive comparison stop: an owned Say matches the stock say_e2e_unavailable edge on the projected result and goes on through its workflow continuation', async () => {
  const { commandRouted, comparisonRetryFrom } = await import('../src/execution/workflow-dispatch-adapters.js');
  const { contextOf, WorkflowRecovery } = await import('../src/execution/workflow-dispatch-recovery.js');
  const gated = await gateAt({ disposition: 'inconclusive', target_commit: TARGET }, inconclusiveComparison);
  assert.equal(gated.job.error?.code, 'e2e_unavailable');
  // The change is the Implementer's: its bound attempt is the newest of the Implementer steps (the ownership fact).
  const owned = await gated.store.amend((next) => {
    const { e2eBaseline: _kept, ...record } = structuredClone(next.attempts[gated.child]!);
    next.attempts['20261215T095900000Z-00000001'] = { ...record, stepId: 'implement' };
    return true;
  });
  const payload = { template_id: 'classic', workflow: gated.workflow };
  const context = contextOf(owned, Date.now(), undefined);
  const say ={ ...context, facts: { ...context.facts, command_say: true } };
  assert.equal(commandRouted(payload, owned, 'say', 'e2e_unavailable', say), false);
  const from = await comparisonRetryFrom(gated.dir, gated.job, owned, gated.workflow, 'say', 'e2e_unavailable');
  assert.equal(from?.status, 'needs_human');
  assert.equal(commandRouted(payload, owned, 'say', 'e2e_unavailable', say, from), true);
  // Say on a held queue request stages the stock edge's continuation.
  const requestId = '001765792800000-000000001-0a1b2c3d';
  await mkdir(join(gated.dir, 'queue'), { recursive: true });
  await writeFile(join(gated.dir, 'queue', `.say-${requestId}.json`), JSON.stringify({ kind: 'say', message: 'The target server was down; run it again.' }));
  const side = new WorkflowRecovery(gated.ports, () => ({ workspace: 'app', ticket: 'G-1' }), async () => undefined);
  const routed = await side.command(gated.job, { kind: 'say', message: 'The target server was down; run it again.' }, 'say', requestId);
  assert.deepEqual(routed, { kind: 'continue', key: `command:say:${gated.group}` });
  const staged = (await gated.store.load())!.continuations![`command:say:${gated.group}`]!;
  assert.deepEqual([staged.action, staged.route, staged.input?.request_id], ['say', 'workflow', requestId]);
  assert.ok(staged.route === 'workflow' && staged.decision.kind === 'back' && staged.decision.to === 'implement');
});

test('Fix rounds: a compared run\'s Fix is never stopped by the classic E2E_FIX_ROUNDS; the workflow\'s own cap (here 3) decides, past it e2e_baseline_no_fix', async () => {
  const { classicRoundsStop } = await import('../src/execution/e2e-step.js');
  const { E2E_FIX_ROUNDS } = await import('../src/e2e-command.js');
  assert.equal(E2E_FIX_ROUNDS, 2);
  // Third failure: the classic bound would stop an uncompared run, never a compared one.
  assert.equal(classicRoundsStop(false, 3), true);
  assert.equal(classicRoundsStop(true, 3), false);
  assert.equal(classicRoundsStop(false, 2), false);
  // A workflow whose e2e_fix cap is 3: the third failure still takes the capped Fix; the fourth stops at the cap, which the comparison turns into no_fix.
  const workflow = build({ ...template(), transitions: [{ id: 'e2e_fix', from: { node: 'e2e', status: 'fail' }, to: 'fix', cap: 3 }] });
  const { evaluateSequential } = await import('../src/workflow-evaluator.js');
  const context = { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: NOW, edgeCapSettings: {} };
  const decide = (uses: number): WorkflowDecision => routeE2eBaseline(evaluateSequential(workflow, { stepId: 'e2e', attempt: A(1), iterations: uses, edgeUses: { 0: uses } },
    { stepId: 'e2e', attempt: A(1), status: 'fail', findings: [] }, context), 'fixable');
  const third = decide(2);
  assert.ok(third.kind === 'back' && third.rule.kind === 'edge' && third.rule.edgeId === 'e2e_fix');
  assert.deepEqual((decide(3) as { reason: unknown }).reason, { code: 'e2e_baseline_no_fix' });
});

test('target run: a cancelled guarded run\'s own protected-path change is kept for the integrity stop; its post-failure probes count against its deadline', async () => {
  const at = await site('target-cancel-changed');
  const controller = new AbortController();
  const outcome = await runE2eBaseline({
    job: { workspace: 'app', ticket: 'T-1', worktree: at.worktree, target_commit: at.target }, checkout: at.checkout, worktreeRoot: at.worktreeRoot, stateDir: at.stateDir,
    gitLocked: (work) => work(), command: 'npm run e2e', ports: [], primary: specs([['a', 'failed']]), guard: guard(), signal: controller.signal, env: at.env, primaryHidden: [],
    run: async (run) => {
      assert.equal(run.boundedProbes, true);
      controller.abort();
      return { aborted: true, changed: '.mcp.json' };
    },
  });
  assert.deepEqual(outcome, { kind: 'aborted', changed: '.mcp.json' });
  assert.deepEqual(leftovers(at.worktreeRoot, at.checkout), []);
  // The deadline spent before or during the probes: timed out (the comparison reads it as inconclusive); time left: unchanged.
  const { deadlineSpent } = await import('../src/e2e-command.js');
  const failedRecord = { command: 'x', started_at: '', ended_at: '', duration_ms: 1, exit_code: 1, timed_out: false, outcome: 'failed' as const, output: '', output_truncated: false, ports: [4200], failed_tests: [] };
  assert.deepEqual(deadlineSpent(failedRecord, () => 0), { ...failedRecord, timed_out: true });
  assert.deepEqual(deadlineSpent(failedRecord, () => -5), { ...failedRecord, timed_out: true });
  assert.equal(deadlineSpent(failedRecord, () => 1), undefined);
  const { compareTarget } = await import('../src/e2e-baseline-report.js');
  assert.equal(compareTarget(['a'], { ...failedRecord, timed_out: true }, specs([['a', 'failed']]), TARGET).reason, 'the run at the target timed out');
});

// A join of two e2e children (e2e_plain passed already, e2e_compared's run failed and compared, its result published and
// attached to the e2e record), and the real gate at the e2e boundary with stepId (the run's own step) or without it.
async function gateTwo(stepId: string | undefined) {
  const { WorkflowSteps } = await import('../src/execution/workflow-dispatch-steps.js');
  const workflow = twoE2e(true);
  const { jobs, store, dir, job, attempt: group } = await twoJob(workflow, 'checks');
  const joined = await store.beginJoin({ groupId: 'checks', groupAttempt: group, childIds: ['e2e_plain', 'e2e_compared'] }, new Date(NOW).toISOString(), () => []);
  const plain = joined.joins![group]!.childAttempts.e2e_plain!;
  const compared = joined.joins![group]!.childAttempts.e2e_compared!;
  await store.completeChild(group, { stepId: 'e2e_plain', attempt: plain, status: 'pass', findings: [] }, [], {});
  const adapter = await published(store, dir, compared, fixable);
  // published bound the result to the child already (the gate keeps a bound one); the e2e record names it too, as the step writes it.
  await writeFile(join(dir, 'e2e-1.json'), JSON.stringify({ command: 'npm run e2e', started_at: '', ended_at: '', duration_ms: 1, exit_code: 1, timed_out: false, outcome: 'failed', output: '', output_truncated: false, ports: [], failed_tests: [], workflow_result: { attempt: adapter } }));
  await mkdir(jobs.iterationDir('app', 'M-1', 1), { recursive: true });
  await writeFile(join(jobs.iterationDir('app', 'M-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, changed_files: [{ path: 'src/a.ts', added: 1, removed: 0 }] }));
  const ports = {
    store: {
      jobs, job: async (workspace: string, ticket: string) => (await jobs.read(workspace, ticket))!,
      transition: async (current: import('../src/jobs.js').Job, to: import('../src/jobs.js').Job['state'], _action: string, error?: { code: string; message: string }) => {
        const next = { ...current, state: to, ...(error !== undefined ? { error } : {}) } as import('../src/jobs.js').Job;
        await jobs.write(next);
        return next;
      },
    },
    locks: { locked: <T>(work: () => Promise<T>) => work(), gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() },
    settings: { config: { stateDir: root0, maxIterations: 8, gateMaxRounds: 5, review: true, gate: { on: true } }, resolve: async () => ({ name: 'app', e2eCommand: 'npm run e2e' }) },
  } as unknown as import('../src/execution/workflow-dispatch-recovery.js').WorkflowPorts;
  const answer = await new WorkflowSteps(ports).gate(job, 'e2e', { status: 'fail', e2eBaseline: { disposition: 'fixable', target_commit: TARGET }, ...(stepId !== undefined ? { stepId } : {}) }, { expect: ['fix'] });
  return { answer, checkpoint: (await store.load())!, plain, compared };
}

test('join gate with no child named e2e: the run\'s own child (e2e_compared) is completed with its comparison and routed, the other child kept as it settled, never skipped', async () => {
  for (const stepId of ['e2e_compared', undefined]) {
    const { answer, checkpoint, plain, compared } = await gateTwo(stepId);
    assert.equal(answer.go, true, String(stepId));
    assert.equal(checkpoint.attempts[compared]?.disposition, 'completed');
    assert.equal(checkpoint.attempts[compared]?.e2eBaseline?.disposition, 'fixable');
    assert.match(checkpoint.attempts[compared]!.e2eBaseline!.sha256!, /^[0-9a-f]{64}$/u);
    assert.equal(checkpoint.attempts[plain]?.disposition, 'completed');
    const completions = Object.values(checkpoint.joins ?? {})[0]!.completions.map((done) => [done.result.stepId, done.result.status]);
    assert.deepEqual(completions, [['e2e_plain', 'pass'], ['e2e_compared', 'fail']]);
    const decision = checkpoint.decisions.last!.decision;
    assert.ok(decision.kind === 'back' && decision.rule.kind === 'edge' && decision.rule.edgeId === 'e2e_fix');
  }
});
