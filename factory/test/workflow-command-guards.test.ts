// The guarded launch of a workflow claim's command steps (src/execution/workflow-command-launch.ts):
// its prelaunch refusals (none of which starts anything), its records and typed stops, the integrity
// check after an exit or a cancellation, its scratch cleanup, its hooks, its mounts, and that the
// classic runTestCommand hands a guarded run to its guard. The spawn paths run under a minimal fake
// bwrap (it skips bwrap's options and execs the command in --chdir); the mounts themselves are
// checked in the real bubblewrap where it starts (bubblewrapStarts), else skipped with BWRAP_CANNOT_START.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  commandGuardFor, type CommandRefusal, commandPosition, GuardedCommand, guardMounts, launchRefusal, runGuardedCommand, runGuardedHook, type WorkflowCommandLaunch,
} from '../src/execution/workflow-command-launch.js';
import { bwrapArgs, runTestCommand, type TestRun, type TestsResult } from '../src/test-command.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import type { Job } from '../src/jobs.js';
import { BWRAP_CANNOT_START, bubblewrapStarts } from './support/fake-bwrap.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

// A workflow with a tests step of a command executor (its binding named by the step's command).
const TEMPLATE = {
  schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
  bindings: { executors: { command: { kind: 'command', handler: 'command' } }, actions: { tests: { executor: 'command', handler: 'tests' } }, commands: { tests: { setting: 'test_command' } } },
  flow: { id: 'root', kind: 'sequential', children: [{ id: 'run_tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] }] },
};
const WORKFLOW = buildWorkflow('mini', JSON.stringify(TEMPLATE)).workflow;

interface Fixture {
  root: string;
  worktree: string;
  tmpRoot: string;
  marker: string;
  launch: WorkflowCommandLaunch;
}

// A job's folders (the worktree inside the state folder, the job's folder with its verified
// snapshot), a scratch root, and a fake bwrap that marks each start.
async function fixture(extra: Partial<WorkflowCommandLaunch> = {}, snapshot = true): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-command-guards-')));
  roots.push(root);
  const home = join(root, 'home');
  const stateDir = join(home, '.local', 'state', 'software-factory');
  const worktree = join(stateDir, 'worktrees', 'app', 'T-1');
  const jobDir = join(stateDir, 'jobs', 'app', 'T-1');
  const configDir = join(home, '.config', 'software-factory');
  const tmpRoot = join(root, 'tmp');
  for (const dir of [join(worktree, 'factory', 'workflows'), join(worktree, 'src'), jobDir, configDir, tmpRoot, join(worktree, '.claude')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(worktree, '.claude', 'settings.json'), '{}\n');
  await writeFile(join(worktree, 'factory', 'workflows', 'a.yaml'), 'a\n');
  if (snapshot) {
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: WORKFLOW, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null } };
    await writeWorkflowSnapshot(jobDir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  }
  const marker = join(root, 'started');
  const bwrap = join(root, 'bwrap');
  await writeFile(bwrap, [
    '#!/bin/sh', `: > '${marker}'`, 'dir=',
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift',
    'if [ -n "$dir" ]; then cd "$dir" || exit 1; fi', 'exec "$@"', '',
  ].join('\n'));
  await chmod(bwrap, 0o755);
  const launch: WorkflowCommandLaunch = {
    context: { workspace: 'app', ticket: 'T-1', created_at: '2026-12-14T09:00:00.000Z', snapshot_digest: 'd'.repeat(64), step_id: 'run_tests', attempt: null, iterations: 0, executor: { kind: 'command', handler: 'tests' } },
    jobDir, stateDir, configDir, env: { HOME: home, PATH: process.env.PATH }, bwrapPath: bwrap, platform: 'linux', skillSources: [], credentials: [], lock: undefined, ports: undefined, resolvedPorts: [], tmpRoot, ...extra,
  };
  return { root, worktree, tmpRoot, marker, launch };
}

// A guarded run of command in the fixture's worktree, with the refusal it saw.
async function guarded(f: Fixture, command: string, extra: Partial<TestRun> = {}): Promise<{ result: TestsResult; refusal: CommandRefusal | undefined }> {
  let refusal: CommandRefusal | undefined;
  const result = await runGuardedCommand(f.launch, { command, cwd: f.worktree, hidden: [], timeoutMs: 30_000, signal: new AbortController().signal, env: { PATH: process.env.PATH, HOME: f.root }, ...extra }, (seen) => (refusal = seen));
  return { result, refusal };
}

const recordOf = (result: TestsResult) => {
  assert.equal(result.aborted, false);
  return (result as Extract<TestsResult, { aborted: false }>).record;
};

test('launchRefusal: a credential mapping, a named lock and a port declaration other than the runner\'s exact e2e_ports refuse first; then the host and bwrap; SF_SANDBOX plays no part', async () => {
  const { launch } = await fixture();
  assert.equal(launchRefusal(launch), undefined);
  assert.equal(launchRefusal({ ...launch, credentials: ['NPM_TOKEN'] }), 'credentials_pending');
  assert.equal(launchRefusal({ ...launch, credentials: ['NPM_TOKEN'], lock: 'db' }), 'credentials_pending');
  assert.equal(launchRefusal({ ...launch, lock: 'db' }), 'lock_unsupported');
  assert.equal(launchRefusal({ ...launch, lock: null }), undefined, 'a null lock is none');
  assert.equal(launchRefusal({ ...launch, ports: [3000] }), 'ports_unsupported', 'ports on the tests binding');
  assert.equal(launchRefusal({ ...launch, ports: [] }), undefined, 'an empty declaration');
  const e2e = { ...launch, context: { ...launch.context, executor: { kind: 'command' as const, handler: 'e2e' } } };
  assert.equal(launchRefusal({ ...e2e, ports: [3000, 8080], resolvedPorts: [3000, 8080] }), undefined, 'the exact runner ports on the e2e binding');
  assert.equal(launchRefusal({ ...e2e, ports: [8080, 3000], resolvedPorts: [3000, 8080] }), 'ports_unsupported', 'another order');
  assert.equal(launchRefusal({ ...e2e, ports: [3000], resolvedPorts: [3000, 8080] }), 'ports_unsupported', 'a subset');
  assert.equal(launchRefusal({ ...e2e, ports: [65535], resolvedPorts: [65535] }), undefined, 'the largest port');
  assert.equal(launchRefusal({ ...launch, platform: 'darwin' }), 'unsupported_host');
  assert.equal(launchRefusal({ ...launch, bwrapPath: undefined }), 'bwrap_missing');
  assert.equal(launchRefusal({ ...launch, env: { ...launch.env, SF_SANDBOX: 'off' } }), undefined);
});

test('prelaunch refusals: sandbox_unavailable records, unavailable and not timed out, no output; the typed reason only in the refusal; nothing starts and no scratch is left', async () => {
  const cases: Array<[string, (f: Fixture) => Promise<Partial<WorkflowCommandLaunch> | void>, string]> = [
    ['credentials', async () => ({ credentials: ['NPM_TOKEN'] }), 'credentials_pending'],
    ['lock', async () => ({ lock: 'database' }), 'lock_unsupported'],
    ['dangling watched link', async (f) => void (await symlink(join(f.root, 'nowhere'), join(f.worktree, '.mcp.json'))), 'watched_path_unsafe'],
    ['watched link', async (f) => {
      await rm(join(f.worktree, '.claude'), { recursive: true });
      await mkdir(join(f.root, 'real-claude'));
      await symlink(join(f.root, 'real-claude'), join(f.worktree, '.claude'));
    }, 'watched_path_unsafe'],
    ['bwrap missing', async () => ({ bwrapPath: undefined }), 'bwrap_missing'],
  ];
  for (const [name, setUp, reason] of cases) {
    const f = await fixture();
    const changed = await setUp(f);
    if (changed !== undefined) {
      f.launch = { ...f.launch, ...changed };
    }
    const { result, refusal } = await guarded(f, 'echo ran > ran.txt');
    const record = recordOf(result);
    assert.deepEqual([record.outcome, record.exit_code, record.timed_out, record.reason, record.stop_code, record.output, record.output_truncated], ['unavailable', null, false, 'sandbox_unavailable', 'sandbox_unavailable', '', false], name);
    assert.equal(refusal?.reason, reason, name);
    assert.match(refusal!.launch_id, /^[0-9a-f]{32}$/u, name);
    assert.equal(existsSync(f.marker), false, `${name}: zero refused starts`);
    assert.equal(existsSync(join(f.worktree, 'ran.txt')), false, name);
    assert.deepEqual(await readdir(f.tmpRoot), [], `${name}: no scratch left`);
  }
  // A run whose preparation failed before the guard (the job's path denials could not be built):
  // the guard's own prelaunch refusal, preparation_failed, its record the typed stop without the
  // failure's diagnostics; nothing starts. A launch refused already keeps its own reason.
  const unprepared = await fixture();
  const guard = new GuardedCommand(unprepared.launch);
  const stopped = recordOf(await guard.refuse({ command: 'echo ran > ran.txt', cwd: unprepared.worktree, hidden: [], timeoutMs: 0, signal: new AbortController().signal }));
  assert.deepEqual([stopped.outcome, stopped.reason, stopped.stop_code, stopped.output, guard.refusal?.reason], ['unavailable', 'sandbox_unavailable', 'sandbox_unavailable', '', 'preparation_failed']);
  assert.deepEqual([existsSync(unprepared.marker), existsSync(join(unprepared.worktree, 'ran.txt'))], [false, false]);
  const pending = new GuardedCommand({ ...unprepared.launch, credentials: ['TOKEN'] });
  await pending.refuse({ command: 'true', cwd: unprepared.worktree, hidden: [], timeoutMs: 0, signal: new AbortController().signal });
  assert.equal(pending.refusal?.reason, 'credentials_pending');
  // Without a verified snapshot the policy refuses (fail closed).
  const bare = await fixture({}, false);
  const { result, refusal } = await guarded(bare, 'true');
  assert.equal(recordOf(result).stop_code, 'sandbox_unavailable');
  assert.equal(refusal?.reason, 'mount_unsafe');
  assert.equal(existsSync(bare.marker), false);
  // The limit used up by the preparation: refused before the handshake, never timed out.
  const late = await fixture();
  let tick = 0;
  const out = await guarded(late, 'true', { timeoutMs: 1, now: () => (tick += 10) });
  assert.deepEqual([recordOf(out.result).timed_out, recordOf(out.result).stop_code, out.refusal?.reason], [false, 'sandbox_unavailable', 'deadline_before_start']);
  assert.equal(existsSync(late.marker), false);
});

test('after the handshake: a pass, a genuine failure and a timeout keep their classic outcomes; exit 126 and 127 are command_unavailable with their reasons; worktree writes are allowed', async () => {
  const f = await fixture();
  const pass = recordOf((await guarded(f, 'echo hello && echo kept > src/out.txt')).result);
  assert.deepEqual([pass.outcome, pass.exit_code, pass.stop_code, pass.output], ['passed', 0, undefined, 'hello\n']);
  assert.equal(await readFile(join(f.worktree, 'src', 'out.txt'), 'utf8'), 'kept\n');
  const failed = recordOf((await guarded(f, 'exit 3')).result);
  assert.deepEqual([failed.outcome, failed.exit_code, failed.timed_out, failed.stop_code, failed.reason], ['failed', 3, false, undefined, undefined]);
  for (const [code, reason] of [[127, 'the command was not found (exit 127)'], [126, 'the command could not be executed (exit 126)']] as const) {
    const unavailable = recordOf((await guarded(f, `exit ${code}`)).result);
    assert.deepEqual([unavailable.outcome, unavailable.exit_code, unavailable.timed_out, unavailable.stop_code, unavailable.reason], ['unavailable', code, false, 'command_unavailable', reason]);
  }
  const slow = recordOf((await guarded(f, 'sleep 5', { timeoutMs: 300 })).result);
  assert.deepEqual([slow.outcome, slow.timed_out, slow.stop_code], ['failed', true, undefined]);
  assert.deepEqual(await readdir(f.tmpRoot), [], 'every scratch folder removed');
});

test('integrity: a changed watched path, or one absent before and created, is sandbox_integrity_changed whatever the exit; a cancellation carries the change; a cancellation without one carries nothing', async () => {
  const f = await fixture();
  const changed = recordOf((await guarded(f, 'echo x > .claude/settings.json')).result);
  assert.deepEqual([changed.outcome, changed.exit_code, changed.timed_out, changed.stop_code, changed.reason], ['unavailable', 0, false, 'sandbox_integrity_changed', 'sandbox_integrity_changed']);
  const created = recordOf((await guarded(f, 'echo "{}" > .mcp.json; exit 1')).result);
  assert.deepEqual([created.stop_code, created.exit_code], ['sandbox_integrity_changed', 1]);
  const protectedFile = recordOf((await guarded(f, 'echo b > factory/workflows/a.yaml')).result);
  assert.equal(protectedFile.stop_code, 'sandbox_integrity_changed', 'a protected workflow file');
  const controller = new AbortController();
  const cancelled = guarded(f, 'echo y > .codex; sleep 5', { signal: controller.signal });
  setTimeout(() => controller.abort(), 400);
  assert.deepEqual((await cancelled).result, { aborted: true, changed: '.codex' });
  const quiet = new AbortController();
  const plain = guarded(f, 'sleep 5', { signal: quiet.signal });
  setTimeout(() => quiet.abort(), 300);
  assert.deepEqual((await plain).result, { aborted: true });
  assert.deepEqual(await readdir(f.tmpRoot), []);
});

test('a sandbox that ends before its handshake is refused (startup_failed), its diagnostics and paths not kept; runTestCommand hands a guarded run to its guard', async () => {
  const f = await fixture();
  const broken = join(f.root, 'broken-bwrap');
  await writeFile(broken, `#!/bin/sh\necho "bwrap: Can't mount ${f.worktree}" >&2\nexit 1\n`);
  await chmod(broken, 0o755);
  f.launch = { ...f.launch, bwrapPath: broken };
  const { result, refusal } = await guarded(f, 'true');
  const record = recordOf(result);
  assert.deepEqual([record.stop_code, record.output, refusal?.reason], ['sandbox_unavailable', '', 'startup_failed']);
  assert.ok(!JSON.stringify(record).includes(f.worktree));
  // The classic runner's delegation.
  const seen: TestRun[] = [];
  const stub = { run: async (run: TestRun): Promise<TestsResult> => (seen.push(run), { aborted: true }), refuse: async (): Promise<TestsResult> => assert.fail('no refusal') };
  assert.deepEqual(await runTestCommand({ command: 'true', cwd: f.worktree, hidden: [], timeoutMs: 1000, signal: new AbortController().signal, guard: stub }), { aborted: true });
  assert.equal(seen.length, 1);
  const guard = new GuardedCommand({ ...f.launch, credentials: ['TOKEN'] });
  await runTestCommand({ command: 'true', cwd: f.worktree, hidden: [], timeoutMs: 1000, signal: new AbortController().signal, guard });
  assert.equal(guard.refusal?.reason, 'credentials_pending');
});

test('nothing bwrap says before the handshake reaches the caller\'s reader (records, sidecars, progress); after it, the output reaches it in order', async () => {
  const f = await fixture();
  const noisy = join(f.root, 'noisy-bwrap');
  await writeFile(noisy, `#!/bin/sh\necho "bwrap: Can't bind ${f.worktree}" >&2\nexit 1\n`);
  await chmod(noisy, 0o755);
  const seen: string[] = [];
  f.launch = { ...f.launch, bwrapPath: noisy };
  const refused = await guarded(f, 'true', { onOutput: (chunk) => void seen.push(chunk.toString()) });
  assert.deepEqual([recordOf(refused.result).stop_code, seen], ['sandbox_unavailable', []]);
  const g = await fixture();
  const ran = await guarded(g, 'echo one; echo two >&2', { onOutput: (chunk) => void seen.push(chunk.toString()) });
  assert.equal(recordOf(ran.result).outcome, 'passed');
  assert.deepEqual(seen.join('').split('\n').filter((line) => line !== '').sort(), ['one', 'two']);
});

test('a guarded e2e run: its artifact folder writable; a port that stops answering after the handshake is command_unavailable (its reason, timed_out kept as the run ended)', async () => {
  const { createServer } = await import('node:net');
  const { runE2eCommand } = await import('../src/e2e-command.js');
  const f = await fixture();
  // A fake bwrap that also leaves the forwarder out (the host's port is the backend itself here).
  const plain = join(f.root, 'plain-bwrap');
  await writeFile(plain, ['#!/bin/sh', 'dir=', 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift',
    'while [ "$#" -gt 0 ] && [ "$1" != /bin/sh ]; do shift; done', 'if [ -n "$dir" ]; then cd "$dir" || exit 1; fi', 'exec "$@"', ''].join('\n'));
  await chmod(plain, 0o755);
  const guard = new GuardedCommand({ ...f.launch, bwrapPath: plain, context: { ...f.launch.context, executor: { kind: 'command', handler: 'e2e' } } });
  const artifacts: unknown[] = [];
  const base = { cwd: f.worktree, hidden: [], ports: [], changed: ['src/a.ts'], baseCommit: 'b'.repeat(40), timeoutMs: 30_000, signal: new AbortController().signal, env: { PATH: process.env.PATH, HOME: f.root }, tmp: f.tmpRoot, guard };
  const passed = await runE2eCommand({ ...base, command: 'echo shot > "$E2E_ARTIFACT_DIR/shot.txt"', onArtifacts: (report) => void artifacts.push(report) });
  assert.equal(passed.aborted ? 'aborted' : passed.record.outcome, 'passed');
  assert.equal(artifacts.length, 1);
  // A backend that answers the probe before the run, then goes away.
  const server = createServer((socket) => {
    socket.destroy();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const lost = await runE2eCommand({ ...base, ports: [port], command: 'sleep 0.3; exit 1' });
  assert.ok(!lost.aborted);
  assert.deepEqual([lost.record.outcome, lost.record.stop_code, lost.record.reason, lost.record.timed_out], ['unavailable', 'command_unavailable', 'an E2E port stopped answering during the run', false]);
});

test('guardMounts: the scratch as /tmp first; the worktree\'s protected folders and watched paths read-only; a hook\'s worktree read-only with its denials hidden again', async () => {
  const f = await fixture();
  const cwd = f.worktree;
  // A hidden root outside /tmp (here a system folder stands for the settings), one under the host's
  // /tmp (the private /tmp covers it: no mount), and the state folder holding the worktree (kept).
  const settings = '/etc/ssl';
  const underTmp = join(f.root, 'home', '.config', 'software-factory');
  const policy = { worktree: cwd, writable: true, hidden: [settings, underTmp, f.launch.stateDir], protectedInWorktree: [join(cwd, 'factory', 'workflows')], readOnlyAgain: [], restore: [], grants: [], scratch: join(f.tmpRoot, 's') };
  const command = guardMounts({ cwd, hidden: [], policy, scratch: policy.scratch }, true);
  // The scratch at its own path: the run's /tmp stays the classic private tmpfs, mounted before the
  // worktree, so a worktree or an e2e folder under the host's /tmp is never covered.
  assert.deepEqual(command.slice(0, 3), ['--bind', policy.scratch, policy.scratch]);
  assert.ok(!command.includes('/tmp'), 'nothing is mounted over /tmp');
  const full = bwrapArgs({ command: 'true', cwd, hidden: [], mounts: [...command, '--bind', '/tmp/sf-e2e-x/artifacts', '/tmp/sf-e2e-x/artifacts'] });
  assert.ok(full.indexOf('/tmp') < full.indexOf(cwd), 'the private /tmp comes before the worktree');
  assert.ok(full.lastIndexOf('/tmp/sf-e2e-x/artifacts') > full.indexOf(policy.scratch), 'the e2e binds come after the guard');
  if (existsSync(settings)) {
    assert.ok(command.join(' ').includes(`--tmpfs ${settings} --remount-ro ${settings}`), 'the settings hidden and read-only');
  }
  assert.ok(!command.includes(f.launch.stateDir), 'the folder that holds the worktree is not hidden over it');
  assert.ok(underTmp.startsWith('/tmp/') ? !command.includes(underTmp) : true);
  assert.ok(command.join(' ').includes(`--ro-bind ${join(cwd, 'factory', 'workflows')} ${join(cwd, 'factory', 'workflows')}`));
  assert.ok(command.join(' ').includes(`--ro-bind ${join(cwd, '.claude')} ${join(cwd, '.claude')}`));
  assert.ok(!command.includes(join(cwd, '.mcp.json')), 'an absent watched path needs no mount');
  assert.ok(!command.join(' ').includes(`--ro-bind ${cwd} ${cwd}`), 'a command writes its worktree');
  const secret = join(cwd, '.env');
  const hook = guardMounts({ cwd, hidden: [{ path: secret, directory: false }], policy, scratch: policy.scratch }, false);
  assert.ok(hook.join(' ').includes(`--ro-bind ${cwd} ${cwd}`), 'a hook reads its worktree');
  assert.ok(hook.indexOf(secret) > hook.indexOf(cwd), 'its denials hidden again over its read-only worktree');
  // A denied file inside a protected folder (its .env): hidden again after that folder's bind, for a
  // command and a hook alike, so the bind never brings it back.
  const workflows = join(cwd, 'factory', 'workflows');
  const inside = join(workflows, '.env');
  const deniedDir = join(workflows, 'secrets');
  for (const writable of [true, false]) {
    const mounts = guardMounts({ cwd, hidden: [{ path: inside, directory: false }, { path: deniedDir, directory: true }], policy, scratch: policy.scratch }, writable);
    const bound = mounts.lastIndexOf(workflows);
    assert.ok(mounts.join(' ').includes(`--ro-bind /dev/null ${inside}`) && mounts.lastIndexOf(inside) > bound, `${writable ? 'command' : 'hook'}: the denied file after the protected bind`);
    assert.ok(mounts.join(' ').includes(`--tmpfs ${deniedDir} --remount-ro ${deniedDir}`) && mounts.indexOf(deniedDir) > bound, `${writable ? 'command' : 'hook'}: the denied folder after the protected bind`);
  }
});

test('runGuardedHook: /bin/sh with the verified script and its stdin, raw output buffers on exit; script bytes its own check rejects run nothing (rejected, never a typed stop); a cancellation before the start runs nothing', async () => {
  const f = await fixture();
  const script = Buffer.from('cat; echo done >&2; exit 4\n');
  const digest = createHash('sha256').update(script).digest('hex');
  const hook = { script, scriptSha256: digest, stdin: Buffer.from('{"a":1}'), cwd: f.worktree, hidden: [], timeoutMs: 30_000, signal: new AbortController().signal };
  const ran = await runGuardedHook(f.launch, hook);
  assert.deepEqual(ran.kind === 'exited' ? [ran.exit_code, ran.timed_out, ran.stdout.toString(), ran.stderr.toString()] : ran, [4, false, '{"a":1}', 'done\n']);
  // Another digest: script_changed; bytes that hold a NUL, or are not UTF-8, under their own digest: script_invalid.
  await rm(f.marker, { force: true });
  assert.deepEqual(await runGuardedHook(f.launch, { ...hook, scriptSha256: 'e'.repeat(64) }), { kind: 'rejected', reason: 'script_changed' });
  for (const bytes of [Buffer.from('echo a\0b\n'), Buffer.from([0x65, 0x63, 0x68, 0x6f, 0x20, 0xff, 0x0a])]) {
    assert.deepEqual(await runGuardedHook(f.launch, { ...hook, script: bytes, scriptSha256: createHash('sha256').update(bytes).digest('hex') }), { kind: 'rejected', reason: 'script_invalid' });
  }
  assert.equal(existsSync(f.marker), false, 'no sandbox started for a rejected script');
  const aborted = new AbortController();
  aborted.abort();
  const before = existsSync(f.marker);
  assert.equal((await runGuardedHook(f.launch, { ...hook, signal: aborted.signal })).kind, 'cancelled');
  assert.equal(existsSync(f.marker), before);
  const refused = await runGuardedHook({ ...f.launch, credentials: ['T'] }, hook);
  assert.deepEqual(refused.kind === 'stopped' ? [refused.code, refused.message, refused.refusal?.reason] : refused, ['sandbox_unavailable', 'The workflow command sandbox could not start.', 'credentials_pending']);
  const touching = Buffer.from('echo x > .claude/settings.json\n');
  const touched = await runGuardedHook(f.launch, { ...hook, script: touching, scriptSha256: createHash('sha256').update(touching).digest('hex') });
  // A changed protected path is still the typed stop, with its words.
  assert.deepEqual(touched.kind === 'stopped' ? [touched.code, touched.message] : touched.kind, ['sandbox_integrity_changed', 'The hook changed a protected file.']);
  assert.deepEqual(await readdir(f.tmpRoot), []);
});

test('commandGuardFor: none for a classic claim; a workflow claim whose launch cannot be built gets a guard that refuses every run (fail closed), never the classic sandbox', async () => {
  const job = { workspace: 'app', ticket: 'T-1', created_at: '2026-12-14T09:00:00.000Z', engine: 'workflow', worktree: '/wt' } as unknown as Job;
  // Ports whose store cannot be read: building the launch throws.
  const broken = { store: {}, locks: {}, settings: { config: {} } } as unknown as WorkflowPorts;
  assert.equal(await commandGuardFor(broken, { ...job, engine: 'classic' } as Job, 'tests'), undefined);
  const original = console.error;
  console.error = () => undefined;
  let guard: GuardedCommand | undefined;
  try {
    guard = await commandGuardFor(broken, job, 'e2e');
  } finally {
    console.error = original;
  }
  assert.equal(guard?.launch.refused, 'preparation_failed');
  assert.equal(launchRefusal(guard!.launch), 'preparation_failed');
  const result = await guard!.run({ command: 'true', cwd: '/wt', hidden: [], timeoutMs: 1000, signal: new AbortController().signal });
  assert.equal(recordOf(result).stop_code, 'sandbox_unavailable');
  assert.deepEqual([guard!.refusal?.reason, guard!.refusal?.context.executor], ['preparation_failed', { kind: 'command', handler: 'e2e' }]);
});

test('commandPosition: the frozen step that runs the handler, at the cursor, as an active child of its join, or at the prelaunch position', () => {
  assert.deepEqual(commandPosition(undefined, WORKFLOW, 'tests'), { stepId: 'run_tests', attempt: null });
  assert.equal(commandPosition(undefined, WORKFLOW, 'e2e'), undefined);
  const at = (position: { stepId: string; attempt: string | null }, extra: Partial<WorkflowCheckpointV1> = {}): WorkflowCheckpointV1 => ({ position, attempts: {}, ...extra }) as unknown as WorkflowCheckpointV1;
  assert.deepEqual(commandPosition(at({ stepId: 'run_tests', attempt: 'a1' }), WORKFLOW, 'tests'), { stepId: 'run_tests', attempt: 'a1' });
  const joined = at({ stepId: 'prep', attempt: 'p1' }, { joins: { p1: { childAttempts: { run_tests: 'c1' } } }, attempts: { c1: { stepId: 'run_tests', disposition: 'active' } } } as unknown as Partial<WorkflowCheckpointV1>);
  assert.deepEqual(commandPosition(joined, WORKFLOW, 'tests'), { stepId: 'run_tests', attempt: 'c1' });
  const done = at({ stepId: 'prep', attempt: 'p1' }, { joins: { p1: { childAttempts: { run_tests: 'c1' } } }, attempts: { c1: { stepId: 'run_tests', disposition: 'completed' } } } as unknown as Partial<WorkflowCheckpointV1>);
  assert.deepEqual(commandPosition(done, WORKFLOW, 'tests'), { stepId: 'run_tests', attempt: null });
});

test('the real bubblewrap: a detached merge worktree and an e2e artifact folder under the host\'s /tmp stay reachable and writable; the scratch never covers them', { skip: !bubblewrapStarts() && BWRAP_CANNOT_START }, async () => {
  const f = await fixture({ bwrapPath: spawnSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).stdout.trim() });
  // A merge worktree outside the job's (the test step's .tests-merge-<ticket>-<hex>), under /tmp.
  const merge = await realpath(await mkdtemp(join(tmpdir(), 'sf-tests-merge-')));
  roots.push(merge);
  await mkdir(join(merge, 'src'));
  const artifacts = await realpath(await mkdtemp(join(tmpdir(), 'sf-e2e-artifacts-')));
  roots.push(artifacts);
  const record = recordOf((await guarded(f, `echo merged > src/m.txt && echo shot > '${artifacts}/a.txt' && echo t > /tmp/x.txt`, {
    cwd: merge, hidden: [f.launch.stateDir], mounts: ['--bind', artifacts, artifacts],
  })).result);
  assert.deepEqual([record.outcome, record.stop_code], ['passed', undefined]);
  assert.equal(await readFile(join(merge, 'src', 'm.txt'), 'utf8'), 'merged\n');
  assert.equal(await readFile(join(artifacts, 'a.txt'), 'utf8'), 'shot\n');
  assert.equal(existsSync('/tmp/x.txt') && (await readFile('/tmp/x.txt', 'utf8')) === 't\n', false, 'the run\'s /tmp is its own');
});

test('the real bubblewrap: the command writes its worktree and its private /tmp, never .git, its agent configuration or a protected workflow file; the job folder and the settings stay hidden', { skip: !bubblewrapStarts() && BWRAP_CANNOT_START }, async () => {
  const f = await fixture({ bwrapPath: spawnSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).stdout.trim() });
  await mkdir(join(f.worktree, '.git'));
  // A denied file inside a protected folder: the folder's read-only bind must not bring it back.
  const denied = join(f.worktree, 'factory', 'workflows', '.env');
  await writeFile(denied, 'SECRET=1\n');
  const script = [
    'echo ok > src/written.txt', 'echo t > /tmp/scratch.txt',
    'if grep -q SECRET factory/workflows/.env 2>/dev/null; then echo denied-read; fi',
    // Each refused write's own shell message silenced with it (a redirection after a failed one never applies).
    'if { echo x > .claude/settings.json; } 2>/dev/null; then echo claude-written; fi',
    'if { echo x > .git/HEAD; } 2>/dev/null; then echo git-written; fi',
    'if { echo x > factory/workflows/a.yaml; } 2>/dev/null; then echo template-written; fi',
    `if [ -e '${join(f.launch.jobDir, 'workflow.snapshot.json')}' ]; then echo snapshot-seen; fi`,
  ].join('; ');
  // The job's path denials as the classic sandbox gets them: the state and settings folders.
  const record = recordOf((await guarded(f, script, { hidden: [f.launch.stateDir, f.launch.configDir, denied] })).result);
  assert.deepEqual([record.outcome, record.stop_code, record.output], ['passed', undefined, '']);
  assert.equal(await readFile(join(f.worktree, 'src', 'written.txt'), 'utf8'), 'ok\n');
  assert.equal(await readFile(join(f.worktree, '.claude', 'settings.json'), 'utf8'), '{}\n');
  // A hook (its worktree read-only) never reads that denied file either.
  const hookScript = Buffer.from('if grep -q SECRET factory/workflows/.env 2>/dev/null; then echo denied-read; else echo hidden; fi\n');
  const hook = await runGuardedHook(f.launch, {
    script: hookScript, scriptSha256: createHash('sha256').update(hookScript).digest('hex'), stdin: Buffer.from(''), cwd: f.worktree,
    hidden: [f.launch.stateDir, f.launch.configDir, denied], timeoutMs: 30_000, signal: new AbortController().signal,
  });
  assert.deepEqual(hook.kind === 'exited' ? [hook.exit_code, hook.stdout.toString()] : hook, [0, 'hidden\n']);
});
