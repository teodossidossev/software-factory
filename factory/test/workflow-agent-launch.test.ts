// A workflow agent step's guarded launch (src/execution/workflow-agent-launch.ts's
// prepareGuardedLaunch, src/execution/agent-runs.ts): every refusal before the provider starts is a
// typed sandbox_unavailable hold with its reason and nothing started; the wrapper's acknowledgement
// comes first or the provider never runs (an early end, a wrong line); a failed provider login is the
// workflow_auth_refresh_required hold, published with Go on and Abort and no decision request; and the
// dashboard's words of both stops.
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { authHold, claudeAuthFailed, codexAuthFailed, GuardedClaudeSpawn, runGuardedCodex, runGuardedStructured } from '../src/execution/agent-runs.js';
import { publishHold, workflowSandboxStop } from '../src/execution/agent-holds.js';
import {
  ACK_PREFIX, type AgentLaunch, AUTH_REFRESH_BUTTON, AUTH_REFRESH_INSTRUCTION, AUTH_REFRESH_REASON, type GuardedLaunch, guardedCommand, prepareGuardedLaunch, refusalHold,
  launchCurrent, launchPosition, WORKFLOW_AUTH_REFRESH_REQUIRED, WORKFLOW_SANDBOX_STOP,
} from '../src/execution/workflow-agent-launch.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { Job } from '../src/jobs.js';
import { STOPS } from '../src/stops.js';
import { GATE_TASK, MAX_PRIVATE_OUTPUT_BYTES, runCodex } from '../src/gate.js';
import { GuardRefusal } from '../src/protected-paths.js';
import { SANDBOX_RESTARTS, type SandboxRestart, sandboxRestartLine } from '../src/sandbox-restart.js';
import { runGate } from '../src/gate.js';
import { runLastReview } from '../src/last-review.js';
import { runReview } from '../src/review.js';
import { type IdleOutcome, ImplementerSession } from '../src/session.js';
import { runSimplify } from '../src/simplify.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { codexLog, codexScript, FAKE, fakeCodex, fakeLog, newEnv, reviewLog, reviewScript, script } from './support/harness.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-agent-launch-')));
  roots.push(dir);
  return dir;
}

// A launch of a review step on a job whose folder holds no snapshot (the policy then refuses).
async function launchOf(overrides: Partial<AgentLaunch> = {}, role: AgentLaunch['context']['role'] = 'review'): Promise<AgentLaunch> {
  const root = await tempDir();
  const worktree = join(root, 'worktree');
  const jobDir = join(root, 'state', 'jobs', 'app', 'T-1');
  await mkdir(worktree, { recursive: true });
  await mkdir(jobDir, { recursive: true });
  return {
    context: { workspace: 'app', ticket: 'T-1', created_at: '2026-12-14T10:00:00.000Z', snapshot_digest: 'f'.repeat(64), step_id: 'a', attempt: null, iterations: 0, executor: { handler: '', vendor: role === 'gate' ? 'codex' : 'claude' }, role },
    jobDir, worktree, stateDir: join(root, 'state'), configDir: join(root, 'config'), env: { HOME: join(root, 'home') }, bwrapPath: '/usr/bin/bwrap', sandboxOn: true, platform: 'linux', arch: 'x64',
    skills: [], skillSources: [], ...overrides,
  };
}

test('prepareGuardedLaunch refuses before anything starts: the sandbox off, a host other than Linux, no bwrap, no socket filter for Codex, a job without a verified snapshot', async () => {
  assert.deepEqual(await prepareGuardedLaunch(await launchOf({ sandboxOn: false })), { refusal: 'sandbox_disabled' });
  assert.deepEqual(await prepareGuardedLaunch(await launchOf({ platform: 'darwin' })), { refusal: 'unsupported_host' });
  assert.deepEqual(await prepareGuardedLaunch(await launchOf({ bwrapPath: undefined })), { refusal: 'bwrap_missing' });
  assert.deepEqual(await prepareGuardedLaunch(await launchOf({ arch: 'ia32' }, 'gate')), { refusal: 'seccomp_missing' });
  assert.deepEqual(await prepareGuardedLaunch(await launchOf({ arch: 'ia32' })), { refusal: 'mount_unsafe' }, 'the filter is Codex\'s alone; Claude refuses on the missing snapshot');
  // The refused attempt gave its scratch's lease back: a second attempt is refused for the same reason, not the lease.
  const launch = await launchOf();
  assert.deepEqual(await prepareGuardedLaunch(launch), { refusal: 'mount_unsafe' });
  assert.deepEqual(await prepareGuardedLaunch(launch), { refusal: 'mount_unsafe' });
});

test('a refused structured session or Codex run starts nothing, costs nothing and ends with the typed hold of its reason and context', async () => {
  const launch = await launchOf({ sandboxOn: false });
  const signal = new AbortController().signal;
  const structured = await runGuardedStructured('prompt', { cwd: launch.worktree, claudePath: '/nonexistent/claude', sandbox: undefined, model: undefined, maxTurns: 1, signal, agentLaunch: launch }, { schema: {}, output: {} as never, noun: 'review', outputNoun: 'verdict' });
  assert.equal(structured.ok, false);
  assert.ok(!structured.ok && structured.hold?.code === 'sandbox_unavailable' && structured.hold.refusal.reason === 'sandbox_disabled');
  assert.ok(!structured.ok && structured.usage === null && structured.hold?.code === 'sandbox_unavailable' && structured.hold.refusal.context === launch.context);
  const codexLaunch = await launchOf({ bwrapPath: undefined }, 'gate');
  const codex = await runGuardedCodex('prompt', { codexPath: '/nonexistent/codex', cwd: codexLaunch.worktree, dir: codexLaunch.jobDir, model: undefined, timeoutMs: 1000, signal, wrapper: undefined, bwrapPath: undefined, agentLaunch: codexLaunch }, GATE_TASK);
  assert.ok(!codex.ok && codex.hold?.code === 'sandbox_unavailable' && codex.hold.refusal.reason === 'bwrap_missing');
  assert.deepEqual(codex.tokens, { input: 0, cached_input: 0, output: 0 });
  const hold = refusalHold(launch, 'startup_failed', 'b'.repeat(32));
  assert.ok(hold.code === 'sandbox_unavailable' && hold.message.startsWith(WORKFLOW_SANDBOX_STOP) && hold.refusal.launch_id === 'b'.repeat(32));
});

// A fake bwrap (its arguments: the wrapper, "--", the acknowledging command) and a provider that
// marks its own start.
async function fakes(bwrapBody: string): Promise<{ bwrap: string; provider: string; marker: string }> {
  const dir = await tempDir();
  const marker = join(dir, 'provider-started');
  const provider = join(dir, 'provider');
  await writeFile(provider, `#!/bin/sh\ntouch '${marker}'\nsleep 0.2\n`);
  const bwrap = join(dir, 'bwrap');
  await writeFile(bwrap, `#!/bin/sh\n${bwrapBody}\n`);
  await chmod(provider, 0o755);
  await chmod(bwrap, 0o755);
  return { bwrap, provider, marker };
}

// A prepared launch whose wrapper is fixed and whose command is the real acknowledging one.
function preparedWith(nonce: string): GuardedLaunch & { disposed: number } {
  const prepared = {
    disposed: 0, scratch: {} as never, env: { CLAUDE_CONFIG_DIR: '/scratch/config' }, nonce, out: '/scratch/out', listed: [] as string[],
    wrapper: () => ['--wrapper'],
    command: (executable: string, args: readonly string[]) => guardedCommand(nonce, executable, args),
    dispose: async () => {
      prepared.disposed += 1;
    },
  };
  return prepared;
}

// Spawns the provider through GuardedClaudeSpawn and waits for its end; the hold it decides.
async function spawnThrough(bwrapBody: string, options: { ackMs?: number; current?: () => boolean; cancelled?: boolean } = {}): Promise<{ hold: Awaited<ReturnType<GuardedClaudeSpawn['hold']>>; started: boolean; ack: string; disposed: number }> {
  const { bwrap, provider, marker } = await fakes(bwrapBody);
  const launch = await launchOf({ bwrapPath: bwrap });
  const nonce = 'c'.repeat(32);
  const prepared = preparedWith(nonce);
  const guarded = new GuardedClaudeSpawn(launch, prepared, options.current ?? (() => true), options.ackMs);
  const child = guarded.spawn({ command: provider, args: [], cwd: launch.worktree, env: { PATH: process.env.PATH }, signal: new AbortController().signal }) as unknown as import('node:child_process').ChildProcess;
  await new Promise((settle) => child.once('close', settle));
  const hold = await guarded.hold(options.cancelled ?? false);
  await guarded.dispose();
  const started = await stat(marker).then(() => true, () => false);
  return { hold, started, ack: guarded.ack.state, disposed: prepared.disposed };
}

const PASS_THROUGH = 'while [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"';

test('the acknowledgement comes before the provider: a wrapper that acknowledges runs it; an early end or a wrong line is a refusal and the provider never started', async () => {
  const ok = await spawnThrough(PASS_THROUGH);
  assert.deepEqual([ok.ack, ok.started, ok.hold, ok.disposed], ['ok', true, undefined, 1]);
  const early = await spawnThrough('exit 1');
  assert.deepEqual([early.ack, early.started], ['waiting', false]);
  assert.ok(early.hold?.code === 'sandbox_unavailable' && early.hold.refusal.reason === 'startup_failed' && early.hold.refusal.launch_id === 'c'.repeat(32));
  // A wrong or malformed first line, from a wrapper that then runs the acknowledging command (which
  // would start the provider): the host never approves, so the provider never starts.
  const wrong = await spawnThrough(`echo '${ACK_PREFIX} ${'d'.repeat(32)}' >&2\n${PASS_THROUGH}`);
  assert.deepEqual([wrong.ack, wrong.started], ['refused', false]);
  assert.ok(wrong.hold?.code === 'sandbox_unavailable' && wrong.hold.refusal.reason === 'startup_failed');
  const malformed = await spawnThrough(`printf 'garbage that is longer than the acknowledgement line itself\\n' >&2\n${PASS_THROUGH}`);
  assert.deepEqual([malformed.ack, malformed.started], ['refused', false]);
});

test('no acknowledgement within its deadline: the wrapper is stopped, the provider never started, a refusal; an acknowledgement after the attempt was cancelled runs nothing and holds nothing', async () => {
  const late = await spawnThrough('sleep 5', { ackMs: 200 });
  assert.deepEqual([late.ack, late.started], ['waiting', false]);
  assert.ok(late.hold?.code === 'sandbox_unavailable' && late.hold.refusal.reason === 'startup_failed');
  // The right acknowledgement, for an attempt cancelled meanwhile (the session closed), from a wrapper
  // that would start the provider: refused, never approved, stopped; no hold.
  const cancelled = await spawnThrough(PASS_THROUGH, { current: () => false, cancelled: true });
  assert.deepEqual([cancelled.ack, cancelled.started, cancelled.hold, cancelled.disposed], ['refused', false, undefined, 1]);
});

// A fake Codex that answers its output file as asked (kind), and runCodex reading it as a guarded run does.
async function codexAnswering(kind: 'plain' | 'link' | 'hard' | 'big'): Promise<Awaited<ReturnType<typeof runCodex<unknown>>>> {
  const dir = await tempDir();
  const codex = join(dir, 'codex');
  const answer = kind === 'big' ? `head -c ${MAX_PRIVATE_OUTPUT_BYTES + 1} /dev/zero | tr '\\0' ' ' > "$out"`
    : kind === 'link' ? `ln -s '${join(dir, 'elsewhere.json')}' "$out"` : kind === 'hard' ? `ln '${join(dir, 'elsewhere.json')}' "$out"` : 'echo \'{"verdict":"clean"}\' > "$out"';
  await writeFile(join(dir, 'elsewhere.json'), '{"verdict":"clean"}');
  await writeFile(codex, `#!/bin/sh\ncat > /dev/null\nwhile [ "$1" != "--output-last-message" ]; do shift; done\nout="$2"\n${answer}\n`);
  await chmod(codex, 0o755);
  const task = { noun: 'check', schema: {}, schemaFile: 'schema.json', outputFile: 'output.json', parse: (json: unknown) => ({ ok: true as const, output: json }) };
  return runCodex('prompt', { codexPath: codex, cwd: dir, dir, model: undefined, timeoutMs: 10_000, signal: new AbortController().signal, wrapper: undefined, bwrapPath: undefined, env: { PATH: process.env.PATH }, privateOutput: true }, task);
}

test('a guarded Codex run reads its private answer only as a bounded regular file of one link, never through a link', async () => {
  const plain = await codexAnswering('plain');
  assert.ok(plain.ok);
  for (const kind of ['link', 'hard', 'big'] as const) {
    const refused = await codexAnswering(kind);
    assert.ok(!refused.ok && /output was refused/.test(refused.message), `${kind}: ${refused.ok ? 'ok' : refused.message}`);
  }
});

test('a cancelled attempt is reaped and never held; a wrapper that cannot be built is a refusal of its reason', async () => {
  const { bwrap, provider } = await fakes('exit 1');
  const launch = await launchOf({ bwrapPath: bwrap });
  const prepared = preparedWith('e'.repeat(32));
  const guarded = new GuardedClaudeSpawn(launch, prepared, () => true);
  const child = guarded.spawn({ command: provider, args: [], cwd: launch.worktree, env: {}, signal: new AbortController().signal }) as unknown as import('node:child_process').ChildProcess;
  await new Promise((settle) => child.once('close', settle));
  assert.equal(await guarded.hold(true), undefined);
  const broken = new GuardedClaudeSpawn(launch, { ...prepared, wrapper: () => {
    throw new GuardRefusal('mount_unsafe', 'gone');
  } }, () => true);
  assert.throws(() => broken.spawn({ command: provider, args: [], cwd: launch.worktree, env: {}, signal: new AbortController().signal }));
  const hold = await broken.hold(false);
  assert.ok(hold?.code === 'sandbox_unavailable' && hold.refusal.reason === 'mount_unsafe');
});

test('a failed provider login: Claude\'s authentication_failed, Codex\'s 401 or refresh failure; nothing else', () => {
  assert.equal(claudeAuthFailed({ type: 'assistant', error: 'authentication_failed', message: {} }), true);
  assert.equal(claudeAuthFailed({ type: 'assistant', error: 'rate_limit', message: {} }), false);
  assert.equal(claudeAuthFailed({ type: 'result', error: 'authentication_failed' }), false);
  assert.equal(codexAuthFailed({ type: 'error', message: 'unexpected status 401 Unauthorized' }), true);
  assert.equal(codexAuthFailed({ type: 'turn.failed', error: { message: 'Failed to refresh token: invalid_grant' } }), true);
  assert.equal(codexAuthFailed({ type: 'error', message: 'stream disconnected before completion' }), false);
  assert.equal(codexAuthFailed({ type: 'item.completed', message: '401' }), false);
  assert.deepEqual(authHold('codex'), { kind: 'needs_human', code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION, vendor: 'codex' });
});

test('the login hold publishes its native stop at once, with no decision request and no step result; an outcome without a hold is not one', async () => {
  const transitions: Array<{ to: string; action: string; error: unknown }> = [];
  const ports = { store: { transition: async (job: Job, to: string, action: string, error: unknown) => {
    transitions.push({ to, action, error });
    return job;
  } }, locks: {}, settings: { config: {} } } as never;
  const job = { workspace: 'app', ticket: 'T-1', state: 'awaiting_review' } as Job;
  assert.equal(await publishHold(ports, job, { ok: true }, { action: 'verdict' }), false);
  assert.equal(await publishHold(ports, job, { ok: false, hold: authHold('claude') }, { action: 'verdict' }), true);
  assert.equal(await publishHold(ports, { ...job, state: 'working' }, { ok: false, hold: authHold('codex') }, { action: 'publish' }), true);
  assert.deepEqual(transitions, [
    { to: 'needs_human', action: 'verdict', error: { code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION } },
    { to: 'needs_human', action: 'publish', error: { code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION } },
  ]);
  assert.deepEqual(STOPS.workflow_auth_refresh_required.actions.map((action) => action.label), ['Tell it to go on', 'Abort…']);
});

test('the dashboard\'s words: the login hold\'s reason, button and instruction are the factory\'s; a workflow sandbox refusal has its own words for the native stop and the request, the classic copy stays', async () => {
  const source = await readFile(new URL('../../web/stop-words.ts', import.meta.url), 'utf8');
  const entry = /^ {2}workflow_auth_refresh_required: \{\n {4}reason: '([^']+)', button: \(\) => '([^']+)',\n {4}sentence: \(\) => '([^']+)',$/m.exec(source);
  assert.ok(entry !== null, 'web/stop-words.ts has the login hold\'s words');
  assert.deepEqual(entry.slice(1), [AUTH_REFRESH_REASON, AUTH_REFRESH_BUTTON, AUTH_REFRESH_INSTRUCTION]);
  assert.match(source, new RegExp(`^const WORKFLOW_SANDBOX_STOP = '${WORKFLOW_SANDBOX_STOP}';$`, 'm'));
  assert.match(source, /The Implementer's sandbox could not start\$\{said\(job\)\}\. Fix it on this machine, then tell it to go on\./);
  assert.match(source, /function stopEntry\(code: unknown, message\?: unknown\): StopWords/);
  for (const file of ['board.ts', 'board-cards.ts']) {
    assert.match(await readFile(new URL(`../../web/${file}`, import.meta.url), 'utf8'), /stopEntry\(job\.stop_code, job\.error\?\.message\)/, file);
  }
  assert.match(await readFile(new URL('../../web/job-screens.ts', import.meta.url), 'utf8'), /stopEntry\(entry\.stop_code, entry\.msg\) : stopEntry\(job\.stop_code, job\.error\?\.message\)/);
  assert.equal(workflowSandboxStop({ code: 'sandbox_unavailable', message: `${WORKFLOW_SANDBOX_STOP}: bubblewrap (bwrap) is not installed.` }), true);
  assert.equal(workflowSandboxStop({ code: 'sandbox_unavailable', message: 'bwrap is required to run the Implementer and was not found.' }), false);
});

test('a parallel round\'s launch is bound to the refusing child: its own step and attempt, which stay current while the child is active', () => {
  const template = {
    schema_version: 1, id: 'par', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } }, actions: { review: { executor: 'claude', handler: 'claude_review' }, gate: { executor: 'codex', handler: 'codex_gate' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'round', kind: 'parallel', children: [{ id: 'r', executor: 'claude', action: 'review' }, { id: 'g', executor: 'codex', action: 'gate' }] }] },
  };
  const workflow = buildWorkflow('par', JSON.stringify(template)).workflow;
  const checkpoint = {
    position: { stepId: 'round', attempt: 'A0' }, joins: { A0: { childAttempts: { r: 'A1', g: 'A2' } } },
    attempts: { A0: { stepId: 'round', disposition: 'active' }, A1: { stepId: 'r', disposition: 'active' }, A2: { stepId: 'g', disposition: 'completed' } },
  } as unknown as WorkflowCheckpointV1;
  assert.deepEqual(launchPosition(checkpoint, workflow, 'review'), { stepId: 'r', attempt: 'A1' });
  assert.deepEqual(launchPosition(checkpoint, workflow, 'gate'), { stepId: 'round', attempt: 'A0' }, 'a completed child is no launch: the cursor');
  assert.deepEqual(launchPosition(checkpoint, workflow, 'implementer'), { stepId: 'round', attempt: 'A0' });
  assert.equal(launchCurrent(checkpoint, { step_id: 'r', attempt: 'A1' }), true);
  assert.equal(launchCurrent(checkpoint, { step_id: 'round', attempt: 'A0' }), true);
  assert.equal(launchCurrent(checkpoint, { step_id: 'g', attempt: 'A2' }), false, 'a completed child is stale');
  assert.equal(launchCurrent(checkpoint, { step_id: 'g', attempt: 'A1' }), false, 'another step\'s attempt');
});

// ---------- Each adapter's run end to end through its guarded launch ----------
// The real run functions (an Implementer session in its three roles, the Claude review, Simplify, the
// last review, the Codex gate) with the fake Claude Code or Codex, through a bwrap that runs the
// acknowledging command after "--" (the mounts themselves are the real-bwrap tests').

// A launch of a job with a verified snapshot (the policy's required source), for a role, through bwrap.
async function e2eLaunch(home: string, role: AgentLaunch['context']['role'], bwrapPath: string | undefined): Promise<AgentLaunch> {
  const root = await tempDir();
  const worktree = join(root, 'worktree');
  const jobDir = join(root, 'state', 'jobs', 'app', 'T-1');
  await mkdir(worktree, { recursive: true });
  await mkdir(jobDir, { recursive: true });
  const template = { schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } }, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] } };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(jobDir, Buffer.from(`${JSON.stringify({ digest, payload }, null, 2)}\n`));
  return {
    context: { workspace: 'app', ticket: 'T-1', created_at: '2026-12-14T10:00:00.000Z', snapshot_digest: digest, step_id: 'a', attempt: null, iterations: 0, executor: { handler: '', vendor: role === 'gate' ? 'codex' : 'claude' }, role },
    jobDir, worktree, stateDir: join(root, 'state'), configDir: join(root, 'config'), env: { ...process.env, HOME: home }, bwrapPath, sandboxOn: true, platform: 'linux', arch: process.arch,
    skills: [], skillSources: [], denials: { denyRead: [], denyWrite: [] },
  };
}

// A bwrap that runs the command after "--" (the wrapper's acknowledging shell and the provider).
async function passThroughBwrap(): Promise<string> {
  const path = join(await tempDir(), 'bwrap');
  await writeFile(path, `#!/bin/sh\n${PASS_THROUGH}\n`);
  await chmod(path, 0o755);
  return path;
}

async function withHome<T>(home: string, work: () => Promise<T>): Promise<T> {
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    return await work();
  } finally {
    process.env.HOME = saved;
  }
}

test('the Claude review, Simplify and the last review run through their guarded launch to their answer; a refused launch starts no provider and ends on its hold', async () => {
  const env = await newEnv('guarded-structured');
  const bwrap = await passThroughBwrap();
  await reviewScript(env, [
    { output: { verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [] } },
    { output: { summary: 'Nothing to simplify.', suggestions: [] } },
    { output: { summary: 'Nothing stands out.', comments: [] } },
  ]);
  const signal = new AbortController().signal;
  const options = (launch: AgentLaunch) => ({ cwd: launch.worktree, claudePath: FAKE, sandbox: undefined, model: undefined, maxTurns: 3, signal, agentLaunch: launch });
  await withHome(env.home, async () => {
    const review = await runReview('Review this.', options(await e2eLaunch(env.home, 'review', bwrap)));
    const simplify = await runSimplify('Simplify this.', options(await e2eLaunch(env.home, 'simplify', bwrap)));
    const last = await runLastReview('Read this.', options(await e2eLaunch(env.home, 'last_review', bwrap)));
    assert.deepEqual([review.ok, simplify.ok, last.ok], [true, true, true]);
  });
  // Each ran in its scratch configuration folder, not the host's.
  const runs = await reviewLog(env);
  assert.equal(runs.length, 3);
  for (const run of runs) {
    assert.ok(run.env.includes('CLAUDE_CONFIG_DIR'), 'the scratch configuration folder');
  }
  for (const [role, run] of [['review', runReview], ['simplify', runSimplify], ['last_review', runLastReview]] as const) {
    const refused = await withHome(env.home, async () => run('Look.', options(await e2eLaunch(env.home, role, undefined))));
    assert.ok(!refused.ok && refused.hold?.code === 'sandbox_unavailable' && refused.hold.refusal.reason === 'bwrap_missing', role);
  }
  assert.equal((await reviewLog(env)).length, 3, 'no provider started');
});

test('the Codex gate runs through its guarded launch with its private answer; a refusal starts nothing; a 401 ends on the login hold', async () => {
  const env = await newEnv('guarded-gate');
  const bwrap = await passThroughBwrap();
  await codexScript(env, [{}, { error: 'unexpected status 401 Unauthorized' }]);
  const signal = new AbortController().signal;
  const gateOptions = (launch: AgentLaunch) => ({ codexPath: fakeCodex, cwd: launch.worktree, dir: launch.jobDir, model: undefined, timeoutMs: 30_000, signal, wrapper: ['--unused'], bwrapPath: bwrap, agentLaunch: launch });
  const clean = await runGate('Gate this.', gateOptions(await e2eLaunch(env.home, 'gate', bwrap)));
  assert.ok(clean.ok, clean.ok ? '' : clean.message);
  const [run] = await codexLog(env);
  assert.ok(run !== undefined && run.env.includes('CODEX_HOME'));
  assert.ok(!run.argv.some((arg) => arg.startsWith(join(env.home, '.codex'))), 'never the host\'s Codex home');
  const login = await runGate('Gate this.', gateOptions(await e2eLaunch(env.home, 'gate', bwrap)));
  assert.ok(!login.ok && login.hold?.code === WORKFLOW_AUTH_REFRESH_REQUIRED, login.ok ? 'ok' : login.message);
  const refused = await runGate('Gate this.', gateOptions(await e2eLaunch(env.home, 'gate', undefined)));
  assert.ok(!refused.ok && refused.hold?.code === 'sandbox_unavailable' && refused.hold.refusal.reason === 'bwrap_missing');
  assert.equal((await codexLog(env)).length, 2, 'no provider started for the refusal');
});

test('an Implementer session runs its turns through the guarded launch in each writing role; a refused launch fails the turn with its hold and starts no provider', async () => {
  const env = await newEnv('guarded-implementer');
  const bwrap = await passThroughBwrap();
  await script(env, [{}, {}, {}]);
  const turn = (launch: AgentLaunch): Promise<IdleOutcome> => withHome(env.home, () => new Promise<IdleOutcome>((resolve) => {
    new ImplementerSession({ cwd: launch.worktree, maxTurns: 3, claudePath: FAKE, sandbox: undefined, agentLaunch: async () => launch }, {
      message: async () => undefined, prompt: async () => undefined, idle: async (outcome) => resolve(outcome),
    }).send('Implement it.', []);
  }));
  for (const role of ['implementer', 'mr_text', 'rebase'] as const) {
    const outcome = await turn(await e2eLaunch(env.home, role, bwrap));
    assert.equal(outcome.ok, true, `${role}: ${outcome.ok ? '' : outcome.message}`);
  }
  const runs = await fakeLog(env);
  assert.equal(runs.length, 3);
  assert.ok(runs.every((run) => run.env.includes('CLAUDE_CONFIG_DIR')));
  const refused = await turn(await e2eLaunch(env.home, 'implementer', undefined));
  assert.ok(!refused.ok && refused.code === 'sandbox_unavailable' && refused.hold?.code === 'sandbox_unavailable' && refused.hold.refusal.reason === 'bwrap_missing');
  assert.equal((await fakeLog(env)).length, 3, 'no provider started');
});

// SF-448: a bwrap whose first `fails` starts fail as bwrap does on a hidden entry gone since (the
// path in <dir>/current, which the test's denials write), then runs the command; and the denials,
// each build listing a new gone entry (<dir>/gone <n>, a space in its name) and naming it current.
async function vanishing(fails: number): Promise<{ bwrap: string; denials: () => Promise<{ denyRead: string[]; denyWrite: string[] }>; built: () => number; gone: (n: number) => string }> {
  const dir = await tempDir();
  const counter = join(dir, 'fails');
  const current = join(dir, 'current');
  await writeFile(counter, `${fails}\n`);
  const bwrap = join(dir, 'bwrap');
  await writeFile(bwrap, [
    '#!/bin/sh',
    `left=$(cat '${counter}')`,
    'if [ "$left" -gt 0 ]; then',
    `  echo $((left - 1)) > '${counter}'`,
    `  printf "bwrap: Can't mkdir %s: Read-only file system\\n" "$(cat '${current}')" >&2`,
    '  exit 1',
    'fi',
    PASS_THROUGH,
    '',
  ].join('\n'));
  await chmod(bwrap, 0o755);
  const gone = (n: number): string => join(dir, `gone ${n}`);
  let built = 0;
  const denials = async (): Promise<{ denyRead: string[]; denyWrite: string[] }> => {
    const entry = gone(built);
    built += 1;
    await writeFile(current, entry);
    return { denyRead: [entry], denyWrite: [] };
  };
  return { bwrap, denials, built: () => built, gone };
}

const restartLines = (calls: ReadonlyArray<{ arguments: unknown[] }>): string[] => calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('vanished'));
const logOf = async <T>(read: () => Promise<T[]>): Promise<T[]> => read().catch(() => []);

test('SF-448: a guarded gate whose wrapper fails on a listed entry gone since starts its own guarded launch again with denials built anew, never the classic wrapper; at most twice; a started Codex is never started again', async (t) => {
  const env = await newEnv('guarded-gate-vanished');
  await codexScript(env, [{}, {}]);
  const signal = new AbortController().signal;
  let rewraps = 0;
  // The classic wrapper's restart, as the review pipeline passes it: a guarded run never takes it.
  const classic = { listed: ['/never'], rewrap: async () => ((rewraps += 1), { wrapper: ['--classic'], listed: ['/never'] }) };
  // lines: the restarts written to onRestart (the job's log), as lines; stderr: those on stderr.
  const gate = async (fails: number): Promise<{ outcome: Awaited<ReturnType<typeof runGate>>; built: number; lines: string[]; stderr: string[]; gone: (n: number) => string }> => {
    const { bwrap, denials, built, gone } = await vanishing(fails);
    const launch = { ...(await e2eLaunch(env.home, 'gate', bwrap)), denials: await denials(), denialsAgain: denials };
    const logged = t.mock.method(console, 'error', () => undefined);
    const restarts: SandboxRestart[] = [];
    const onRestart = async (restart: SandboxRestart): Promise<void> => void restarts.push(restart);
    const outcome = await runGate('Gate this.', { codexPath: fakeCodex, cwd: launch.worktree, dir: launch.jobDir, model: undefined, timeoutMs: 30_000, signal, wrapper: ['--classic'], bwrapPath: bwrap, agentLaunch: launch, onRestart, ...classic });
    logged.mock.restore();
    return { outcome, built: built(), lines: restarts.map(sandboxRestartLine), stderr: restartLines(logged.mock.calls), gone };
  };
  const once = await gate(1);
  assert.ok(once.outcome.ok, once.outcome.ok ? '' : once.outcome.message);
  assert.equal(once.built, 2, 'the denials built anew for the second attempt');
  assert.deepEqual(once.stderr, []);
  assert.deepEqual(once.lines, [`The gate's sandbox did not start: ${JSON.stringify(once.gone(0))}, a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again (restart 1 of ${SANDBOX_RESTARTS}).`]);
  const [run] = await codexLog(env);
  assert.ok(run !== undefined && run.env.includes('CODEX_HOME'), 'Codex ran in the guarded launch');
  const always = await gate(3);
  assert.ok(!always.outcome.ok && always.outcome.hold?.code === 'sandbox_unavailable' && always.outcome.hold.refusal.reason === 'startup_failed', JSON.stringify(always.outcome));
  assert.equal(always.built, 1 + SANDBOX_RESTARTS);
  assert.equal(always.lines.length, SANDBOX_RESTARTS);
  assert.equal((await codexLog(env)).length, 1, 'Codex never started under the failing wrappers');
  assert.equal(rewraps, 0, 'the classic wrapper never replaced the guarded one');
  // A Codex that started (its acknowledgement accepted) and fails writing bwrap's very line: no restart.
  const started = await vanishing(0);
  const bwrapLine = join(await tempDir(), 'codex');
  await writeFile(bwrapLine, `#!/bin/sh\nprintf "bwrap: Can't mkdir %s: Read-only file system\\n" '${started.gone(0)}' >&2\nexit 1\n`);
  await chmod(bwrapLine, 0o755);
  const launch = { ...(await e2eLaunch(env.home, 'gate', started.bwrap)), denials: await started.denials(), denialsAgain: started.denials };
  const failed = await runGate('Gate this.', { codexPath: bwrapLine, cwd: launch.worktree, dir: launch.jobDir, model: undefined, timeoutMs: 30_000, signal, wrapper: undefined, bwrapPath: started.bwrap, agentLaunch: launch });
  assert.ok(!failed.ok && failed.hold === undefined, JSON.stringify(failed));
  assert.equal(started.built(), 1, 'no denials built again');
});

test('SF-448: a guarded Implementer turn whose wrapper fails on a listed entry gone since starts again with its launch and denials built anew; three failures in a row end on the hold as today', async (t) => {
  const env = await newEnv('guarded-implementer-vanished');
  await script(env, [{}]);
  // lines: the restarts the session's sandboxRestarted hook got (the job's log), as lines; stderr: those on stderr.
  const turn = async (fails: number): Promise<{ outcome: IdleOutcome; launches: number; lines: string[]; stderr: string[]; gone: (n: number) => string }> => {
    const { bwrap, denials, gone } = await vanishing(fails);
    const base = await e2eLaunch(env.home, 'implementer', bwrap);
    let launches = 0;
    const logged = t.mock.method(console, 'error', () => undefined);
    const restarts: SandboxRestart[] = [];
    const outcome = await withHome(env.home, () => new Promise<IdleOutcome>((resolve) => {
      new ImplementerSession({ cwd: base.worktree, maxTurns: 3, claudePath: FAKE, sandbox: undefined, agentLaunch: async () => ((launches += 1), { ...base, denials: await denials() }) }, {
        message: async () => undefined, prompt: async () => undefined, idle: async (idle) => resolve(idle), sandboxRestarted: async (restart) => void restarts.push(restart),
      }).send('Implement it.', []);
    }));
    logged.mock.restore();
    return { outcome, launches, lines: restarts.map(sandboxRestartLine), stderr: restartLines(logged.mock.calls), gone };
  };
  const once = await turn(1);
  assert.equal(once.outcome.ok, true, once.outcome.ok ? '' : once.outcome.message);
  assert.equal(once.launches, 2, 'the launch and its denials built anew for the second start');
  assert.deepEqual(once.stderr, []);
  assert.deepEqual(once.lines, [`The Implementer's sandbox did not start: ${JSON.stringify(once.gone(0))}, a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again (restart 1 of ${SANDBOX_RESTARTS}).`]);
  assert.equal((await logOf(() => fakeLog(env))).length, 1);
  const always = await turn(3);
  assert.ok(!always.outcome.ok && always.outcome.code === 'sandbox_unavailable' && always.outcome.hold?.code === 'sandbox_unavailable' && always.outcome.hold.refusal.reason === 'startup_failed', JSON.stringify(always.outcome));
  assert.equal(always.launches, 1 + SANDBOX_RESTARTS);
  assert.equal(always.lines.length, SANDBOX_RESTARTS);
  assert.equal((await logOf(() => fakeLog(env))).length, 1, 'Claude Code never started under the failing wrappers');
});
