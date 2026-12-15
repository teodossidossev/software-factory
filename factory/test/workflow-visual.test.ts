// The paired screenshots' runtime (src/execution/workflow-visual.ts): the overlay's opt-in, the
// frozen settings, the inputs pinned by SHA, the guarded capture from read-only exports, its
// collection and publication, the visual gate's walk to the evidence check and the commit, the
// advisory routing, the exact attempt binding, the Retry and the pickup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { checkpointStore, WorkflowRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { WorkflowSteps } from '../src/execution/workflow-dispatch-steps.js';
import { guardedRetry } from '../src/execution/workflow-guarded-retry.js';
import { WORKFLOW_COMMAND_SANDBOX_STOP } from '../src/execution/workflow-guarded-decisions.js';
import { type Captured, runWorkflowVisual, VISUAL_ENV, visualInputs, visualSettings, VisualStep } from '../src/execution/workflow-visual.js';
import type { WorkflowCommandLaunch } from '../src/execution/workflow-command-launch.js';
import { worktreeTree } from '../src/guard.js';
import type { Job } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import type { Workspace } from '../src/registry.js';
import { recordVisualResult } from '../src/result-evidence.js';
import { readCommandAttempt } from '../src/review-result-store.js';
import { lockPath } from '../src/runner.js';
import { VISUAL_REASONS } from '../src/visual-result.js';
import { evaluateSequential } from '../src/workflow-evaluator.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { requiredChecks } from '../src/execution/workflow-command-adapters.js';
import { stepHandler } from '../src/execution/workflow-dispatch-adapters.js';
import { BWRAP_CANNOT_START, bubblewrapStarts } from './support/fake-bwrap.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));
// A home of the tests' own: the job's path denials read the home's agent settings.
const HOME = await mkdtemp(join(tmpdir(), 'sf-visual-home-'));
roots.push(HOME);
process.env.HOME = HOME;

const STARTED = '2026-12-15T09:00:00.000Z';
const USAGE = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
const CONTEXT = { facts: {}, results: {}, usage: USAGE, now: 0, edgeCapSettings: {} };

// The private overlay's step and bindings, as the Task's dispatch section describes them.
const VISUAL_STEP = { id: 'visual', executor: 'command', action: 'visual', command: 'visual', timeout_ms: 30_000, lock: null, ports: [] };
const VISUAL_BINDINGS = {
  executors: { command: { kind: 'command', handler: 'command' }, builtin: { kind: 'builtin', handler: 'builtin' } },
  actions: { visual: { executor: 'command', handler: 'visual', settings: { on_unavailable: 'evidence' } }, evidence: { executor: 'builtin', handler: 'evidence' }, commit: { executor: 'builtin', handler: 'commit' } },
  commands: { visual: { shell: 'sh "$SF_VISUAL_CHANGE_DIR/capture.sh"' } },
};

// A workflow of the visual step, the evidence check and the commit; step and bindings patched.
function mini(step: Record<string, unknown> = {}, bindings: Record<string, unknown> = {}) {
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { ...VISUAL_BINDINGS, ...bindings },
    flow: { id: 'root', kind: 'sequential', children: [{ ...VISUAL_STEP, ...step }, { id: 'evidence', executor: 'builtin', action: 'evidence', floor: 'evidence' }, { id: 'commit', executor: 'builtin', action: 'commit' }] },
  };
  return buildWorkflow('mini', JSON.stringify(template)).workflow;
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

// A PNG of the given size (signature and IHDR; the factory reads no further).
function png(width: number, height: number): Buffer {
  const head = Buffer.alloc(8 + 8 + 13 + 4);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.alloc(16, 7)]);
}

// The capture script the change carries: it writes a pair, a pair with its diff and a failure, the
// environment it saw and whether the original worktree was reachable, then exits 2 (a failure).
const CAPTURE = [
  'a="$SF_VISUAL_ARTIFACT_DIR"',
  'printf "%s\\n%s\\n%s\\n%s\\n" "$SF_VISUAL_BASE_DIR" "$SF_VISUAL_CHANGE_DIR" "$a" "$(pwd)" > "$a/env.log"',
  'cat "$SF_VISUAL_BASE_DIR/page.txt" > "$a/base-page.log"; cat page.txt > "$a/change-page.log"',
  'cp "$SF_VISUAL_CHANGE_DIR/fixtures/eq.png" "$a/b1.png"; cp "$SF_VISUAL_CHANGE_DIR/fixtures/eq.png" "$a/c1.png"',
  'cp "$SF_VISUAL_CHANGE_DIR/fixtures/eq.png" "$a/b2.png"; cp "$SF_VISUAL_CHANGE_DIR/fixtures/eq.png" "$a/c2.png"; cp "$SF_VISUAL_CHANGE_DIR/fixtures/eq.png" "$a/d2.png"',
  'cp "$SF_VISUAL_CHANGE_DIR/fixtures/eq.png" "$a/f3.png"',
  `printf '%s' '${JSON.stringify({
    schema_version: 1, profile_sha256: 'a'.repeat(64), cases: [
      { id: 'board', label: 'Board', status: 'equal', base: 'b1.png', change: 'c1.png' },
      { id: 'job-page', label: 'Job page', status: 'different', base: 'b2.png', change: 'c2.png', diff: 'd2.png' },
      { id: 'goals', label: 'Goals', status: 'failed', side: 'change', reason: 'capture_failed', failure: 'f3.png' },
    ],
  })}' > "$a/visual.json"`,
  'exit 2', '',
].join('\n');

interface World {
  root: string;
  core: Core;
  job: Job;
  dir: string;
  worktree: string;
  ports: WorkflowPorts;
  workspace: Workspace;
  bwrap: string;
  argv: string;
  marker: string;
}

// A job on the workflow engine whose iteration 1 was published on its pinned target: a Git
// worktree with the base commit and the change, meta.json's base_commit and commit_tree, the
// snapshot of workflow and the checkpoint's cursor at the visual step with an active attempt.
async function world(workflow = mini(), options: { capture?: string; job?: Partial<Job>; meta?: Record<string, unknown> } = {}): Promise<World> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-visual-')));
  roots.push(root);
  const worktree = join(root, 'worktrees', 'app', 'T-1');
  await mkdir(worktree, { recursive: true });
  git(worktree, 'init', '-q', '-b', 'main');
  await mkdir(join(worktree, 'fixtures'));
  await writeFile(join(worktree, 'fixtures', 'eq.png'), png(4, 3));
  await writeFile(join(worktree, 'page.txt'), 'base\n');
  await writeFile(join(worktree, 'capture.sh'), options.capture ?? CAPTURE);
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '-m', 'base');
  const base = git(worktree, 'rev-parse', 'HEAD');
  await writeFile(join(worktree, 'page.txt'), 'change\n');
  await writeFile(join(worktree, '.env'), 'SECRET=1\n');
  const tree = await worktreeTree(worktree, base);
  const config = { stateDir: join(root, 'state'), worktreeRoot: join(root, 'worktrees'), review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  await mkdir(config.stateDir, { recursive: true });
  // The temporary root of the capture's folder and the guard's scratch, as os.tmpdir() is in
  // production: outside the state folder, which the job's denials hide (a read-only empty folder,
  // where the sandbox could not make its binds' mount points).
  await mkdir(join(root, 'tmp'));
  const workspace = { name: 'app', workCheckout: worktree } as Workspace;
  const core = new Core(config, async () => workspace, () => undefined, '', {});
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: base, target_commit: base, worktree,
    prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow', ...options.job,
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  await mkdir(core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  await writeFile(join(core.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, base_commit: base, commit_tree: tree, ...options.meta }));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const ports: WorkflowPorts = { store: core, locks: core, settings: core };
  await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    const position = { stepId: 'visual', attempt: null, iterations: 1, edgeUses: {} };
    await store.initialize(position, CONTEXT);
    await store.beginAttempt(position, '2026-12-15T09:30:00.000Z', []);
  });
  // A fake bwrap: it logs its argv, marks its start, enters --chdir and runs the command.
  const argv = join(root, 'argv.log');
  const marker = join(root, 'started');
  const bwrap = join(root, 'bwrap');
  await writeFile(bwrap, [
    '#!/bin/sh', `: > '${marker}'`, `printf '%s\\n' "$@" > '${argv}'`, 'dir=',
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift',
    'if [ -n "$dir" ]; then cd "$dir" || exit 1; fi', 'exec "$@"', '',
  ].join('\n'));
  await chmod(bwrap, 0o755);
  return { root, core, job, dir, worktree, ports, workspace, bwrap, argv, marker };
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

// work with PATH led by dir (the world's fake bwrap, which the launch then finds), or PATH alone.
async function onPath<T>(dir: string | null, work: () => Promise<T>): Promise<T> {
  const original = process.env.PATH;
  process.env.PATH = dir === null ? '/nonexistent' : `${dir}:${original}`;
  try {
    return await work();
  } finally {
    process.env.PATH = original;
  }
}

// The cursor's attempt.
async function cursor(w: World): Promise<string> {
  return (await (await checkpointStore(w.ports, w.job)).load())!.position.attempt!;
}

// The launch of the world's visual attempt with the fake bwrap.
async function launchOf(w: World, extra: Partial<WorkflowCommandLaunch> = {}): Promise<WorkflowCommandLaunch> {
  const snapshot = (await (await checkpointStore(w.ports, w.job)).snapshot())!;
  return {
    context: { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, step_id: 'visual', attempt: await cursor(w), iterations: 1, executor: { kind: 'command', handler: 'visual' } },
    jobDir: w.dir, stateDir: w.core.config.stateDir, configDir: join(w.root, 'config'), env: { HOME: join(w.root, 'home'), PATH: process.env.PATH }, bwrapPath: w.bwrap, platform: 'linux',
    skillSources: [], credentials: [], lock: null, ports: [], resolvedPorts: [], tmpRoot: join(w.root, 'tmp'), ...extra,
  };
}

async function capture(w: World, extra: Partial<WorkflowCommandLaunch> = {}, signal = new AbortController().signal, workspace = w.workspace): Promise<Captured> {
  return runWorkflowVisual(w.ports, { job: w.job, workspace, attempt: await cursor(w), signal, tmpRoot: join(w.root, 'tmp'), launch: await launchOf(w, extra) });
}

test('opt-in: the classic template has no visual step; the private overlay inserts it after the last review, its settings frozen; incompatible ones are refused before anything runs', async () => {
  const classic = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
  const plain = buildWorkflow('classic', classic).workflow;
  assert.equal(stepHandler(plain, 'visual'), undefined);
  const overlay = [
    'schema_version: 1', 'extends: classic', 'bindings:', '  actions:', '    visual: {executor: command, handler: visual, settings: {on_unavailable: evidence}}',
    '  commands:', '    visual: {shell: "sh capture.sh"}', 'insert_after:', '  - after: last_review',
    '    step: {id: visual, executor: command, action: visual, command: visual, timeout_ms: 600000, lock: null, ports: []}', '',
  ].join('\n');
  const loaded = buildWorkflow('classic', classic, { workspace: 'app', text: overlay });
  const delivery = JSON.stringify(loaded.workflow.flow);
  assert.ok(delivery.indexOf('"id":"last_review"') < delivery.indexOf('"id":"visual"') && delivery.indexOf('"id":"visual"') < delivery.indexOf('"id":"evidence"'));
  assert.deepEqual(visualSettings(loaded.workflow, 'visual'), { command: 'sh capture.sh', timeoutMs: 600000 });
  // No quality-floor credit: the visual step is no required check.
  assert.equal(requiredChecks({ workflow: loaded.workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, schema_version: 1, template_id: 'classic' } as WorkflowSnapshotV1, (id) => stepHandler(loaded.workflow, id)).some((check) => check.id === 'visual'), false);
  // Each incompatible setting is its own refusal reason.
  assert.equal(visualSettings(mini({}, { commands: { visual: { shell: 'x', credentials: { TOKEN: { env: 'TOKEN' } } } } }), 'visual'), 'credentials_pending');
  assert.equal(visualSettings(mini({ lock: 'e2e' }), 'visual'), 'lock_unsupported');
  assert.equal(visualSettings(mini({ ports: [3000] }), 'visual'), 'ports_unsupported');
  // The lock must be null and the ports none, explicitly: the schema refuses an omitted lock, and the
  // capture refuses an omitted declaration of either in any workflow that reaches it unvalidated.
  assert.throws(() => mini({ lock: undefined }), /requires lock/);
  for (const field of ['lock', 'ports'] as const) {
    const loose = mini();
    delete (loose.flow.children[0] as Record<string, unknown>)[field];
    assert.equal(visualSettings(loose, 'visual'), 'preparation_failed', field);
  }
  assert.equal(visualSettings(mini({ timeout_ms: null }), 'visual'), 'preparation_failed');
  assert.equal(visualSettings(mini({}, { commands: { visual: { setting: 'e2e_command' } } }), 'visual'), 'preparation_failed');
  assert.equal(visualSettings(mini({}, { actions: { ...VISUAL_BINDINGS.actions, visual: { executor: 'command', handler: 'visual' } } }), 'visual'), 'preparation_failed');
});

test('advisory routing: an ordinary needs_human of the visual step advances to the evidence check (a replay too); findings, a missing setting or a branch stop as before; a pass advances', () => {
  const workflow = mini();
  const position = { stepId: 'visual', attempt: 'A', iterations: 1, edgeUses: {} };
  const go = (status: 'pass' | 'needs_human', findings: never[] = [], at = workflow) => evaluateSequential(at, position, { stepId: 'visual', attempt: 'A', status, findings }, CONTEXT);
  for (const decision of [go('needs_human'), go('needs_human'), go('pass')]) {
    assert.deepEqual([decision.kind, decision.kind === 'advance' ? decision.to : null], ['advance', 'evidence']);
  }
  const finding = { severity: 'major', path: null, line: null, text: 'x', source: 'hook' } as never;
  assert.equal(go('needs_human', [finding]).kind, 'needs_human');
  const plain = mini({}, { actions: { ...VISUAL_BINDINGS.actions, visual: { executor: 'command', handler: 'visual' } } });
  assert.equal(go('needs_human', [], plain).kind, 'needs_human');
});

test('inputs: resolved by the pinned SHA whatever the moved ref says; a stale base, a mismatched meta or tree, or a target that does not resolve is unavailable', async () => {
  const w = await world();
  // The branch moves on after Clean: the pinned SHA still resolves the same trees.
  git(w.worktree, 'commit', '-q', '--allow-empty', '-m', 'moved');
  const inputs = await visualInputs(w.ports, w.job);
  assert.ok('baseTree' in inputs);
  assert.equal(inputs.targetCommit, w.job.target_commit);
  // Any target advance between Start and Clean: base_commit is not the target.
  assert.ok(!('baseTree' in (await visualInputs(w.ports, { ...w.job, base_commit: 'f'.repeat(40) }))));
  const stale = await world(mini(), { meta: { base_commit: 'e'.repeat(40) } });
  assert.deepEqual(await visualInputs(stale.ports, stale.job), { target_commit: stale.job.target_commit, change_tree: (await stale.core.jobs.readMeta('app', 'T-1', 1)).commit_tree });
  // The worktree changed after the iteration was published: its tree no longer verifies.
  const edited = await world();
  await writeFile(join(edited.worktree, 'page.txt'), 'edited\n');
  assert.ok(!('baseTree' in (await visualInputs(edited.ports, edited.job))));
  const unknown = await world(mini(), { job: { target_commit: 'd'.repeat(40), base_commit: 'd'.repeat(40) }, meta: { base_commit: 'd'.repeat(40) } });
  assert.ok(!('baseTree' in (await visualInputs(unknown.ports, unknown.job))));
  // Unavailable inputs spawn nothing and say so.
  assert.deepEqual(await capture(stale), { kind: 'reason', compared: { target_commit: stale.job.target_commit, change_tree: (await stale.core.jobs.readMeta('app', 'T-1', 1)).commit_tree }, reason: VISUAL_REASONS.inputs });
  assert.equal(existsSync(stale.marker), false);
});

test('the capture: from the change export, the base export beside it, the original worktree hidden, only its root node_modules bound read-only into both; a pair, a diff and a failure collected; nothing left behind', async () => {
  const w = await world();
  await mkdir(join(w.worktree, 'node_modules', 'pkg'), { recursive: true });
  const captured = await capture(w);
  assert.equal(captured.kind, 'collected');
  const { collection, compared } = captured as Extract<Captured, { kind: 'collected' }>;
  assert.deepEqual(compared, { target_commit: w.job.target_commit, change_tree: (await w.core.jobs.readMeta('app', 'T-1', 1)).commit_tree });
  assert.deepEqual(collection.cases!.map((entry) => [entry.id, entry.status, Object.keys(entry.pngs).sort()]), [['board', 'equal', ['base', 'change']], ['job-page', 'different', ['base', 'change', 'diff']], ['goals', 'failed', ['failure']]]);
  assert.deepEqual([collection.complete, collection.reason], [false, VISUAL_REASONS.incomplete]);
  const argv = (await readFile(w.argv, 'utf8')).split('\n');
  const at = (flag: string, path: string): boolean => argv.some((arg, index) => arg === flag && argv[index + 1] === path);
  const chdir = argv[argv.indexOf('--chdir') + 1]!;
  const folder = join(chdir, '..');
  assert.ok(chdir.endsWith('/change'));
  // The original worktree is hidden (here by the worktree root the job's denials hide, which holds it).
  assert.ok(argv.some((arg, index) => arg === '--tmpfs' && (w.worktree === argv[index + 1] || w.worktree.startsWith(`${argv[index + 1]}/`))), 'the original worktree is hidden');
  assert.ok(!argv.some((arg, index) => arg === '--bind' && argv[index + 1] === w.worktree), 'the worktree is never bound');
  assert.ok(at('--ro-bind', join(folder, 'base')));
  assert.ok(at('--bind', join(folder, 'artifacts')));
  assert.ok(argv.some((arg, index) => arg === '--ro-bind' && argv[index + 1] === join(w.worktree, 'node_modules') && argv[index + 2] === join(folder, 'base', 'node_modules')));
  assert.ok(argv.some((arg, index) => arg === '--ro-bind' && argv[index + 1] === join(w.worktree, 'node_modules') && argv[index + 2] === join(folder, 'change', 'node_modules')));
  // The change export is read-only: re-bound so over the guard's binds.
  assert.ok(at('--ro-bind', chdir));
  assert.equal(argv.includes(VISUAL_ENV.base), false, 'the variables go by the environment, not the argv');
  // The private folder went, with every export and log in it.
  assert.equal(existsSync(folder), false);
});

// The denied files of a world's worktree: a .env at its root and one under node_modules, which the
// Git export never holds (node_modules is ignored) but the node_modules bind shows.
async function deniedFiles(w: World): Promise<void> {
  await writeFile(join(w.worktree, '.gitignore'), 'node_modules/\n');
  await mkdir(join(w.worktree, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(w.worktree, 'node_modules', 'pkg', 'index.js'), 'ok\n');
  await writeFile(join(w.worktree, 'node_modules', 'pkg', '.env'), 'SECRET=1\n');
}

test('denials over the binds: a denied file under node_modules is hidden in both exports after the node_modules bind, though the export itself never holds it', async () => {
  const w = await world();
  await deniedFiles(w);
  // The meta's tree as the worktree is now (.gitignore added).
  await writeFile(join(w.core.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, base_commit: w.job.base_commit, commit_tree: await worktreeTree(w.worktree, w.job.base_commit!) }));
  assert.equal((await capture(w)).kind, 'collected');
  const argv = (await readFile(w.argv, 'utf8')).split('\n');
  const folder = join(argv[argv.indexOf('--chdir') + 1]!, '..');
  for (const side of ['base', 'change']) {
    const bound = argv.findIndex((arg, index) => arg === '--ro-bind' && argv[index + 1] === join(w.worktree, 'node_modules') && argv[index + 2] === join(folder, side, 'node_modules'));
    const hidden = argv.findIndex((arg, index) => arg === '--ro-bind' && argv[index + 1] === '/dev/null' && argv[index + 2] === join(folder, side, 'node_modules', 'pkg', '.env'));
    assert.ok(bound >= 0 && hidden > bound, `${side}: the denied file is hidden after its node_modules bind`);
    // The last mount on that path is the hiding one.
    assert.equal(argv.lastIndexOf(join(folder, side, 'node_modules', 'pkg', '.env')), hidden + 2, side);
  }
});

test('the real bubblewrap: a denied file stays unreadable in both exports, under the node_modules bind too', { skip: !bubblewrapStarts() && BWRAP_CANNOT_START }, async () => {
  // The capture exits 0 (all equal, complete) only when neither copy of the denied file is readable.
  const probe = [
    'a="$SF_VISUAL_ARTIFACT_DIR"', 'cp fixtures/eq.png "$a/b.png"; cp fixtures/eq.png "$a/c.png"',
    `printf '%s' '${JSON.stringify({ schema_version: 1, profile_sha256: 'a'.repeat(64), cases: [{ id: 'board', label: 'Board', status: 'equal', base: 'b.png', change: 'c.png' }] })}' > "$a/visual.json"`,
    'for f in node_modules/pkg/.env "$SF_VISUAL_BASE_DIR/node_modules/pkg/.env"; do if grep -q SECRET "$f" 2>/dev/null; then exit 3; fi; done',
    'test -e node_modules/pkg/index.js || exit 4', 'exit 0', '',
  ].join('\n');
  const w = await world(mini(), { capture: probe });
  await deniedFiles(w);
  await writeFile(join(w.core.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, base_commit: w.job.base_commit, commit_tree: await worktreeTree(w.worktree, w.job.base_commit!) }));
  const captured = await capture(w, { bwrapPath: execFileSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).trim() });
  assert.deepEqual(captured.kind === 'collected' ? [captured.collection.complete, captured.collection.reason] : captured, [true, null]);
});

test('bridges: the workspace\'s e2e ports take the e2e lock and the runner\'s bridges; a bridge that cannot be set up is "Visual capture is unavailable." and the lock is released', async () => {
  const w = await world();
  // A socket path past the limit: the bridges cannot open.
  const deep = join(w.root, 'tmp', 'x'.repeat(120));
  await mkdir(deep, { recursive: true });
  const captured = await runWorkflowVisual(w.ports, { job: w.job, workspace: { ...w.workspace, e2ePorts: [45_123] }, attempt: await cursor(w), signal: new AbortController().signal, tmpRoot: deep, launch: await launchOf(w) });
  assert.deepEqual(captured.kind === 'reason' ? captured.reason : captured.kind, VISUAL_REASONS.unavailable);
  assert.equal(existsSync(w.marker), false, 'nothing spawned');
  // The lock was let go: the next taker gets it at once.
  const { takeE2eLock } = await import('../src/e2e-lock.js');
  const lock = await takeE2eLock({ file: join(w.core.config.stateDir, 'e2e.lock'), holder: 'test', signal: AbortSignal.timeout(5_000) });
  assert.ok(lock !== undefined);
  await lock.release();
});

test('guard denial: a host without bwrap, a credential or a named lock is the step\'s sandbox_unavailable before any lock, probe or spawn', async () => {
  const w = await world();
  const refused = await capture(w, { bwrapPath: undefined });
  assert.deepEqual(refused.kind === 'held' ? [refused.stop, refused.refusal?.reason, refused.refusal?.context.attempt] : refused, ['sandbox_unavailable', 'bwrap_missing', await cursor(w)]);
  assert.equal(existsSync(w.marker), false);
  const locked = await world(mini({ lock: 'e2e' }));
  const held = await capture(locked);
  assert.deepEqual(held.kind === 'held' ? held.refusal?.reason : held, 'lock_unsupported');
  assert.equal(existsSync(locked.marker), false);
});

test('timeout and cancellation: a run past its limit is "Visual capture timed out."; a cancelled one publishes nothing and leaves nothing', async () => {
  const slow = await world(mini({ timeout_ms: 300 }), { capture: 'sleep 5\n' });
  const timed = await capture(slow);
  assert.deepEqual(timed.kind === 'collected' ? [timed.collection.reason, timed.collection.complete] : timed, [VISUAL_REASONS.timedOut, false]);
  const cancelled = await world(mini(), { capture: 'sleep 5\n' });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  assert.deepEqual(await capture(cancelled, {}, controller.signal), { kind: 'cancelled' });
  assert.deepEqual((await readdir(join(cancelled.root, 'tmp'))).filter((name) => name.startsWith('sf-visual-') || name.startsWith('sf-command-')), []);
});

// The visual step's ports with a recording gate in place of the workflow's: each gate call, and a
// promise of the step's end (its gate, or its stop).
function stepPorts(w: World, go = false) {
  const gates: Array<{ boundary: string; outcome: Record<string, unknown> }> = [];
  let ended!: () => void;
  const done = new Promise<void>((resolve) => (ended = resolve));
  const store = {
    jobs: w.core.jobs, job: w.core.job.bind(w.core),
    transition: async (...args: Parameters<Core['transition']>) => {
      const next = await w.core.transition(...args);
      ended();
      return next;
    },
  };
  const settings = Object.assign(Object.create(w.core) as Core, {
    steps: { gate: async (job: Job, boundary: string, outcome: Record<string, unknown>) => (gates.push({ boundary, outcome }), ended(), { go, job }), override: async () => undefined },
  });
  const reviews = new Map();
  return { gates, done, reviews, ports: { store, locks: w.core, sessions: { reviews, live: new Map() }, runner: { runnerJob: () => ({ workspace: 'app', ticket: 'T-1' }) }, settings, stop: { isStopping: () => false } } as never };
}

test('publication: the capture is published under the checkpoint\'s attempt, the gate settles it; a failed publication rolls back and publishes no cases with the unsaved reason; a second failure completes with no result; the notice once', async () => {
  const w = await world();
  const attempt = await cursor(w);
  const { gates, done, ports } = stepPorts(w);
  await asRunner(w.dir, () => onPath(w.root, async () => {
    new VisualStep(ports).start(w.job, w.workspace, { id: attempt, startedAt: STARTED }, async () => assert.fail('the recording gate never lets it go on'));
    await done;
  }));
  assert.deepEqual(gates.map((gate) => [gate.boundary, gate.outcome]), [['visual', { status: 'needs_human', attempt }]]);
  const published = await readCommandAttempt(w.core.jobs, w.job, 'visual', 1, attempt);
  assert.deepEqual([published?.findings, published?.reason, published?.visual?.cases?.map((entry) => entry.status)], [[], VISUAL_REASONS.incomplete, ['equal', 'different', 'failed']]);
  assert.equal((published?.evidence ?? []).length, 6);

  // The evidence folder is taken: rolled back, the result with no cases and the unsaved reason instead.
  const taken = await world();
  const takenAttempt = await cursor(taken);
  await mkdir(join(taken.dir, 'evidence', 'visual', takenAttempt), { recursive: true });
  const second = stepPorts(taken);
  await asRunner(taken.dir, () => onPath(taken.root, async () => {
    new VisualStep(second.ports).start(taken.job, taken.workspace, { id: takenAttempt, startedAt: STARTED }, async () => undefined);
    await second.done;
  }));
  const fallback = await readCommandAttempt(taken.core.jobs, taken.job, 'visual', 1, takenAttempt);
  assert.deepEqual([fallback?.status, fallback?.reason, fallback?.visual?.cases, fallback?.evidence], ['needs_human', VISUAL_REASONS.unsaved, null, []]);
  assert.deepEqual(second.gates[0]!.outcome, { status: 'needs_human', attempt: takenAttempt });

  // The result's own name is taken too: no result, the attempt completes as an advisory needs_human with none.
  const lost = await world();
  const lostAttempt = await cursor(lost);
  await mkdir(join(lost.dir, 'evidence', 'visual', lostAttempt), { recursive: true });
  await writeFile(join(lost.dir, `visual-1.result-${lostAttempt}.json`), 'taken');
  const third = stepPorts(lost);
  await asRunner(lost.dir, () => onPath(lost.root, async () => {
    new VisualStep(third.ports).start(lost.job, lost.workspace, { id: lostAttempt, startedAt: STARTED }, async () => undefined);
    await third.done;
  }));
  assert.deepEqual(third.gates[0]!.outcome, { status: 'needs_human', unpublished: true });
  const events = (await readFile(lost.core.jobs.eventsPath('app', 'T-1'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string; attempt?: string });
  assert.deepEqual(events.filter((event) => event.type === 'visual_unsaved').map((event) => event.attempt), [lostAttempt]);
});

test('a cancelled capture (the user\'s abort, the runner\'s stop) publishes nothing and reaches no gate', async () => {
  const w = await world();
  const attempt = await cursor(w);
  const { gates, ports, reviews } = stepPorts(w);
  await asRunner(w.dir, async () => {
    new VisualStep(ports).start(w.job, w.workspace, { id: attempt, startedAt: STARTED }, async () => undefined);
    // Abort while it runs (the user's abort, the runner's stop).
    const running = [...(reviews as Map<string, { controller: AbortController }>).values()][0]!;
    running.controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  assert.deepEqual(gates, []);
  assert.equal(await readCommandAttempt(w.core.jobs, w.job, 'visual', 1, attempt), undefined);
});

test('a typed stop of the guard holds the job at its native stop (Retry and Abort); the guarded Retry begins a fresh attempt at the exact cursor and captures again', async () => {
  const w = await world();
  const attempt = await cursor(w);
  const { done, ports } = stepPorts(w);
  // A host without bwrap: the launch (commandLaunchFor's own) finds none on PATH.
  const step = new VisualStep(ports);
  await asRunner(w.dir, () => onPath(null, async () => {
    step.start(w.job, w.workspace, { id: attempt, startedAt: STARTED }, async () => assert.fail('held'));
    await done;
  }));
  const held = (await w.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error?.code, held.error?.message], ['needs_human', 'sandbox_unavailable', WORKFLOW_COMMAND_SANDBOX_STOP]);
  assert.equal(await readCommandAttempt(w.core.jobs, w.job, 'visual', 1, attempt), undefined);
  const replayed: Job[] = [];
  const answer = await asRunner(w.dir, () => guardedRetry({ ...w.ports, replay: async () => assert.fail('no check'), visual: async (next) => void replayed.push(next), handover: async () => assert.fail('no hand-over') }, held, async () => assert.fail('no Clean')));
  assert.equal(answer.state, 'preparing_mr');
  const checkpoint = (await (await checkpointStore(w.ports, w.job)).load())!;
  assert.notEqual(checkpoint.position.attempt, attempt);
  assert.deepEqual([checkpoint.position.stepId, checkpoint.attempts[attempt]!.disposition, checkpoint.attempts[checkpoint.position.attempt!]!.disposition, replayed.length], ['visual', 'interrupted', 'active', 1]);
});

test('the visual gate: the exact attempt\'s published result bound, the evidence check run before the commit\'s attempt begins; an incomplete capture goes on too; another attempt\'s result binds nothing', async () => {
  for (const complete of [true, false]) {
    const w = await world();
    const attempt = await cursor(w);
    const pair = { base: png(4, 3), change: png(4, 3), diff: png(4, 3) };
    const cases = [{ index: 1, id: 'board', label: 'Board', status: 'different' as const, side: null, reason: null, pngs: pair }];
    await recordVisualResult(w.core.jobs, w.job, attempt, STARTED, { target_commit: w.job.target_commit, change_tree: null }, { complete, profile_sha256: 'a'.repeat(64), cases, reason: complete ? null : VISUAL_REASONS.incomplete, omissions: [] });
    const steps = new WorkflowSteps(w.ports);
    // The MR text's gate with the capture published: it settles at the visual gate and walks on.
    const answer = await asRunner(w.dir, () => steps.gate(w.job, 'mr_text', { status: 'pass' }, { expect: ['commit'] }));
    assert.equal(answer.go, true, JSON.stringify((await w.core.jobs.read('app', 'T-1'))?.error));
    const checkpoint = (await (await checkpointStore(w.ports, w.job)).load())!;
    assert.equal(checkpoint.position.stepId, 'commit');
    assert.deepEqual(answer.attempt?.id, checkpoint.position.attempt);
    assert.deepEqual([checkpoint.results.visual?.status, checkpoint.results.visual?.findings, checkpoint.attempts[attempt]!.resultRef?.attempt, checkpoint.results.evidence?.status], [complete ? 'pass' : 'needs_human', [], attempt, 'pass']);
    // The evidence check completed before the commit's attempt began.
    const evidence = Object.values(checkpoint.attempts).find((each) => each.stepId === 'evidence')!;
    assert.ok(evidence.startedAt <= checkpoint.attempts[checkpoint.position.attempt!]!.startedAt);
  }
  // A result published under another attempt id: nothing binds, the job stops (workflow_result_mismatch).
  const w = await world();
  const other = '20261215T093100000Z-0000beef';
  await recordVisualResult(w.core.jobs, w.job, other, STARTED, { target_commit: null, change_tree: null }, { complete: false, profile_sha256: null, cases: null, reason: VISUAL_REASONS.inputs, omissions: [] });
  const stopped = await asRunner(w.dir, () => new WorkflowSteps(w.ports).gate(w.job, 'visual', { status: 'needs_human', attempt: other }, { expect: ['commit'] }));
  assert.equal(stopped.go, false);
  assert.equal((await w.core.jobs.read('app', 'T-1'))!.error?.code, 'workflow_result_mismatch');
});

test('the MR text\'s gate at the visual cursor with nothing published waits for the capture (wait: visual, its attempt); a classic claim runs the classic continuation and never captures', async () => {
  const w = await world();
  const attempt = await cursor(w);
  const answer = await asRunner(w.dir, () => new WorkflowSteps(w.ports).gate(w.job, 'mr_text', { status: 'pass' }, { expect: ['commit'] }));
  assert.deepEqual([answer.go, answer.wait, answer.attempt?.id], [false, 'visual', attempt]);
  // Rolled back to classic: the gate lets the classic continuation run, and no capture starts.
  const classic = await world(mini(), { job: { engine: 'classic' } as Partial<Job> });
  assert.equal((await new WorkflowSteps(classic.ports).gate(classic.job, 'mr_text', { status: 'pass' })).go, true);
  assert.deepEqual(await runWorkflowVisual(classic.ports, { job: classic.job, workspace: classic.workspace, attempt: await cursor(classic), signal: new AbortController().signal }), { kind: 'cancelled' });
});

test('pickup: a published capture is replayed without capturing again; an interrupted one is replaced and captured again; neither writes the MR draft again', async () => {
  for (const published of [true, false]) {
    const w = await world();
    const attempt = await cursor(w);
    if (published) {
      await recordVisualResult(w.core.jobs, w.job, attempt, STARTED, { target_commit: null, change_tree: null }, { complete: false, profile_sha256: null, cases: null, reason: VISUAL_REASONS.inputs, omissions: [] });
    }
    const replayed: string[] = [];
    const recovery = new WorkflowRecovery(w.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined, () => undefined, {
      replayVisual: async (job) => void replayed.push((await (await checkpointStore(w.ports, job)).load())!.position.attempt!),
      replayPreparation: async () => assert.fail('no MR preparation again'),
    });
    await asRunner(w.dir, () => recovery.recover());
    const checkpoint = (await (await checkpointStore(w.ports, w.job)).load())!;
    assert.deepEqual([replayed.length, checkpoint.position.stepId], [1, 'visual']);
    assert.equal(replayed[0] === attempt, published);
    assert.equal(checkpoint.attempts[attempt]!.disposition, published ? 'active' : 'interrupted');
  }
});

// ---------- The visual step's hooks ----------

// A hook that answers with nothing to add, and one that fails.
const QUIET = '#!/bin/sh\ncat > /dev/null\necho \'{"schema_version":1}\'\n';
const FAILING = '#!/bin/sh\ncat > /dev/null\nexit 1\n';
// An after hook that cites the first of the visual result's own evidence and adds a nit naming it.
const CITING = [
  '#!/bin/sh',
  'p=$(sed -n \'s/.*"evidence_paths":\\["\\([^"]*\\)".*/\\1/p\')',
  'printf \'{"schema_version":1,"evidence":["%s"],"findings":[{"severity":"nit","path":null,"line":null,"text":"cited %s"}]}\\n\' "$p" "$p"', '',
].join('\n');
// A capture that completes with a difference (exit 1): one equal pair, one pair with its diff.
const DIFFERENT = [
  'a="$SF_VISUAL_ARTIFACT_DIR"',
  'for n in b1 c1 b2 c2 d2; do cp fixtures/eq.png "$a/$n.png"; done',
  `printf '%s' '${JSON.stringify({
    schema_version: 1, profile_sha256: 'a'.repeat(64), cases: [
      { id: 'board', label: 'Board', status: 'equal', base: 'b1.png', change: 'c1.png' },
      { id: 'job-page', label: 'Job page', status: 'different', base: 'b2.png', change: 'c2.png', diff: 'd2.png' },
    ],
  })}' > "$a/visual.json"`,
  'exit 1', '',
].join('\n');

// A world whose visual step runs the registered hooks (each script by its ID, in a settings folder
// of the test's own: SF_CONFIG_DIR) on the given triggers.
async function hookWorld(scripts: Record<string, string>, hooks: Record<string, unknown>, captureScript: string): Promise<World> {
  const config = await realpath(await mkdtemp(join(tmpdir(), 'sf-visual-config-')));
  roots.push(config);
  await mkdir(join(config, 'hooks'), { mode: 0o700 });
  const bindings: Record<string, unknown> = {};
  for (const [id, text] of Object.entries(scripts)) {
    await writeFile(join(config, 'hooks', `${id}.sh`), text, { mode: 0o700 });
    bindings[id] = { script: id, sha256: createHash('sha256').update(text).digest('hex'), timeout_ms: 30_000 };
  }
  process.env.SF_CONFIG_DIR = config;
  return world(mini({ hooks }, { hooks: bindings }), { capture: captureScript });
}

// The step started on the world's attempt with the workflow's own gate; resolves 'next' when the gate
// lets the job go on to the commit, 'stopped' at the first stop.
async function runStep(w: World): Promise<'next' | 'stopped'> {
  let ended!: (how: 'next' | 'stopped') => void;
  const done = new Promise<'next' | 'stopped'>((resolve) => (ended = resolve));
  const transition = w.core.transition.bind(w.core);
  Object.assign(w.core, { transition: async (...args: Parameters<Core['transition']>) => ((await transition(...args)), ended('stopped'), w.core.jobs.read('app', 'T-1')) });
  const settings = Object.assign(Object.create(w.core) as Core, { steps: new WorkflowSteps(w.ports) });
  const ports = { store: w.core, locks: w.core, sessions: { reviews: new Map(), live: new Map() }, runner: { runnerJob: () => ({ workspace: 'app', ticket: 'T-1' }) }, settings, stop: { isStopping: () => false } } as never;
  const attempt = await cursor(w);
  return asRunner(w.dir, () => onPath(w.root, async () => {
    new VisualStep(ports).start(w.job, w.workspace, { id: attempt, startedAt: STARTED }, async () => ended('next'));
    return done;
  }));
}

after(() => void delete process.env.SF_CONFIG_DIR);

test('hooks: the before hook runs before the capture, the during.started hook at its handshake, the after hook on the published result citing its own evidence; its nit stays in the effective result and the walk goes on', async () => {
  const w = await hookWorld({ pre: QUIET, boot: QUIET, cite: CITING }, { before: ['pre'], during: { started: ['boot'] }, after: ['cite'] }, DIFFERENT);
  const attempt = await cursor(w);
  assert.equal(await runStep(w), 'next');
  const checkpoint = (await (await checkpointStore(w.ports, w.job)).load())!;
  const receipts = (checkpoint.hook_receipts ?? []).filter((receipt) => receipt.attempt === attempt);
  assert.deepEqual(receipts.map((receipt) => [receipt.step_id, receipt.trigger, receipt.event, receipt.hook_id, receipt.outcome]), [['visual', 'before', null, 'pre', 'ok'], ['visual', 'during', 'started', 'boot', 'ok'], ['visual', 'after', null, 'cite', 'ok']]);
  // The after hook cited the bound result's own first PNG, exactly.
  const published = (await readCommandAttempt(w.core.jobs, w.job, 'visual', 1, attempt))!;
  const first = published.evidence[0]!.path;
  assert.equal(first, `evidence/visual/${attempt}/base-1.png`);
  assert.deepEqual(receipts[2]!.additions?.evidence.map((entry) => entry.path), [first]);
  assert.equal(checkpoint.attempts[attempt]!.resultRef?.attempt, attempt);
  // Its finding is the effective result's; a nit on a pass advances to the evidence check and the commit.
  assert.deepEqual(checkpoint.results.visual?.findings.map((finding) => [finding.severity, finding.text, finding.source]), [['nit', `cited ${first}`, 'cite']]);
  assert.deepEqual([checkpoint.results.visual?.status, checkpoint.results.evidence?.status, checkpoint.position.stepId], ['pass', 'pass', 'commit']);
});

test('hooks: an after hook\'s finding on an incomplete capture is kept, so the advisory needs_human stops instead of going on to the evidence check', async () => {
  const w = await hookWorld({ cite: CITING }, { after: ['cite'] }, CAPTURE);
  assert.equal(await runStep(w), 'stopped');
  const checkpoint = (await (await checkpointStore(w.ports, w.job)).load())!;
  assert.deepEqual([checkpoint.results.visual?.status, checkpoint.results.visual?.findings.length, checkpoint.results.evidence], ['needs_human', 1, undefined]);
  assert.equal((await w.core.jobs.read('app', 'T-1'))!.state, 'needs_human');
});

test('hooks: a failed before hook starts no capture and publishes nothing; a failed after hook stops the advisory step too; both are the run\'s hook_failed stop', async () => {
  for (const [hooks, trigger] of [[{ before: ['bad'] }, 'before'], [{ after: ['bad'] }, 'after']] as const) {
    const w = await hookWorld({ bad: FAILING }, hooks, DIFFERENT);
    const attempt = await cursor(w);
    assert.equal(await runStep(w), 'stopped', trigger);
    const job = (await w.core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([job.state, job.error?.code], ['needs_human', 'hook_failed'], trigger);
    const checkpoint = (await (await checkpointStore(w.ports, w.job)).load())!;
    assert.deepEqual((checkpoint.hook_receipts ?? []).map((receipt) => [receipt.trigger, receipt.outcome]), [[trigger, 'failed']], trigger);
    assert.equal(checkpoint.position.stepId, 'visual', trigger);
    assert.equal((await readCommandAttempt(w.core.jobs, w.job, 'visual', 1, attempt)) === undefined, trigger === 'before', trigger);
  }
});
