// A workflow agent step's guarded launch (src/execution/workflow-agent-launch.ts's
// prepareGuardedLaunch, src/execution/agent-runs.ts): every refusal before the provider starts is a
// typed sandbox_unavailable hold with its reason and nothing started; the wrapper's acknowledgement
// comes first or the provider never runs (an early end, a wrong line); a failed provider login is the
// workflow_auth_refresh_required hold, published with Go on and Abort and no decision request; and the
// dashboard's words of both stops.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { getPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { authHold, claudeAuthFailed, codexAuthFailed, GuardedClaudeSpawn, runGuardedCodex, runGuardedStructured } from '../src/execution/agent-runs.js';
import { atHeldStep, heldError, publishHold, skillHeld, workflowSandboxStop } from '../src/execution/agent-holds.js';
import { firstPrompt, implementCommand } from '../src/execution/prompts.js';
import { jobSkills, turnSkills } from '../src/skills.js';
import { frontMatter } from '../src/workflow-skills.js';
import { pinnedLaunch, trustedLaunch, SKILL_UNAVAILABLE, SKILL_UNAVAILABLE_BUTTON, SKILL_UNAVAILABLE_MESSAGE, SKILL_UNAVAILABLE_REASON, skillHold, withSkills } from '../src/execution/workflow-skill-launch.js';
import { WorkflowDispatch } from '../src/execution/workflow-dispatch.js';
import { isNoTestCommand, NO_TEST_COMMAND } from '../src/execution/workflow-dispatch-pickup.js';
import { FactoryError } from '../src/errors.js';
import { contentDigest, materializeSkillSource, openMirror, readSkillFiles } from '../src/skill-source-store.js';
import {
  ACK_PREFIX, type AgentLaunch, AUTH_REFRESH_BUTTON, AUTH_REFRESH_INSTRUCTION, AUTH_REFRESH_REASON, type GuardedLaunch, guardedCommand, prepareGuardedLaunch, refusalHold,
  launchCurrent, launchPosition, type StagedFolder, WORKFLOW_AUTH_REFRESH_REQUIRED, WORKFLOW_SANDBOX_STOP,
} from '../src/execution/workflow-agent-launch.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { type Job, JobStore } from '../src/jobs.js';
import { LastReviewStep } from '../src/execution/last-review-step.js';
import { WorkflowSteps } from '../src/execution/workflow-dispatch-steps.js';
import { recordLastReview } from '../src/execution/review-result-hooks.js';
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { Redactor } from '../src/redact.js';
import { tryLock } from '../src/pid-lock.js';
import { lockPath } from '../src/runner.js';
import { canonicalStop, STOPS } from '../src/stops.js';
import { GATE_TASK, MAX_PRIVATE_OUTPUT_BYTES, runCodex } from '../src/gate.js';
import { GuardRefusal } from '../src/protected-paths.js';
import { SANDBOX_RESTARTS, type SandboxRestart, sandboxRestartLine } from '../src/sandbox-restart.js';
import { runGate } from '../src/gate.js';
import { lastReviewPrompt, NO_SKILL_REVIEW_LINE, PINNED_REVIEW_LINE, runLastReview } from '../src/last-review.js';
import { type ReviewOptions, runReview, runStructuredSession } from '../src/review.js';
import { pathDenials } from '../src/sandbox-denials.js';
import { type IdleOutcome, ImplementerSession } from '../src/session.js';
import { runSimplify } from '../src/simplify.js';
import type { Group, Step } from '../src/workflow-schema.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { BWRAP_CANNOT_START, bubblewrapStarts } from './support/fake-bwrap.js';
import { readScripts } from './support/fake-dom.js';
import { assertRules, call, codexLog, codexScript, FAKE, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, script, serve, stop, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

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
    disposed: 0, scratch: {} as never, env: { CLAUDE_CONFIG_DIR: '/scratch/config' }, nonce, out: '/scratch/out', listed: [] as string[], skills: [] as string[],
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
  // The deadline refuses for good (Acknowledgement's expire): a line after it would count for nothing.
  const late = await spawnThrough('sleep 5', { ackMs: 200 });
  assert.deepEqual([late.ack, late.started], ['refused', false]);
  assert.ok(late.hold?.code === 'sandbox_unavailable' && late.hold.refusal.reason === 'startup_failed');
  // The right acknowledgement, for an attempt cancelled meanwhile (the session closed), from a wrapper
  // that would start the provider: refused, never approved, stopped; no hold.
  const cancelled = await spawnThrough(PASS_THROUGH, { current: () => false, cancelled: true });
  assert.deepEqual([cancelled.ack, cancelled.started, cancelled.hold, cancelled.disposed], ['refused', false, undefined, 1]);
});

// Starts a Node provider that prints one line of JSON through GuardedClaudeSpawn, which approves it:
// what it said, the process the launch knows, the attempt's abort and that process's exit code and signal.
async function startedProvider(source: string): Promise<{ said: unknown; child: import('node:child_process').ChildProcess; guarded: GuardedClaudeSpawn; abort: () => void; ended: Promise<[number | null, NodeJS.Signals | null]> }> {
  const { bwrap, provider } = await fakes(PASS_THROUGH);
  await writeFile(provider, `#!/usr/bin/env node\n${source}\n`);
  const launch = await launchOf({ bwrapPath: bwrap });
  const guarded = new GuardedClaudeSpawn(launch, preparedWith('a'.repeat(32)), () => true);
  const attempt = new AbortController();
  const child = guarded.spawn({ command: provider, args: [], cwd: launch.worktree, env: { PATH: process.env.PATH }, signal: attempt.signal }) as unknown as import('node:child_process').ChildProcess;
  const ended = new Promise<[number | null, NodeJS.Signals | null]>((settle) => child.once('close', (code, signal) => settle([code, signal])));
  let out = '';
  child.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
  await Promise.race([new Promise<void>((settle) => child.stdout!.on('data', () => out.includes('\n') && settle())), ended]);
  return { said: JSON.parse(out), child, guarded, abort: () => attempt.abort(), ended };
}

test('a provider and a command it starts run at nice 19, the provider in the process the launch knows', { skip: getPriority() < 19 ? false : 'this test runs at nice 19 already, so it cannot see the launch lower a priority' }, async () => {
  const { said, child, guarded, ended } = await startedProvider(`
    const own = require('node:os').getPriority();
    const command = Number(require('node:child_process').execFileSync('nice', { encoding: 'utf8' }));
    console.log(JSON.stringify({ own, command, pid: process.pid }));`);
  await ended;
  await guarded.dispose();
  assert.deepEqual(said, { own: 19, command: 19, pid: child.pid });
});

test('an approved provider that is still running is stopped by the attempt\'s abort and is gone afterwards', async () => {
  const { said: pid, guarded, abort, ended } = await startedProvider('console.log(process.pid); setTimeout(() => undefined, 60_000);');
  assert.equal(guarded.ack.state, 'ok');
  assert.equal(process.kill(pid as number, 0), true, 'the provider is running');
  abort();
  assert.deepEqual(await ended, [null, 'SIGTERM'], 'the abort ended it, not its own exit');
  assert.throws(() => process.kill(pid as number, 0), { code: 'ESRCH' });
  assert.equal(await guarded.hold(true), undefined);
  await guarded.dispose();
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
  // Each word stands beside the one for a step before the first change; the factory's is the other one.
  const entry = /^ {2}workflow_auth_refresh_required: \{\n {4}reason: '([^']+)', button: \(job: JobRow\) => \(job\.early_step === true \? '[^']+' : '([^']+)'\),\n {4}sentence: \(job: JobRow\) => \(job\.early_step === true \? '[^']+' : '([^']+)'\),$/m.exec(source);
  assert.ok(entry !== null, 'web/stop-words.ts has the login hold\'s words');
  assert.deepEqual(entry.slice(1), [AUTH_REFRESH_REASON, AUTH_REFRESH_BUTTON, AUTH_REFRESH_INSTRUCTION]);
  assert.match(source, new RegExp(`^const WORKFLOW_SANDBOX_STOP = '${WORKFLOW_SANDBOX_STOP}';$`, 'm'));
  assert.match(source, /The Implementer's sandbox could not start\$\{said\(job\)\}\. Fix it on this machine, then tell it to go on\./);
  assert.match(source, /function stopEntry\(code: unknown, message\?: unknown\): StopWords/);
  // The pages read a job's own stop through jobStop, which gives the message to stopEntry.
  assert.match(source, /^const jobStop = \(job: JobRow\): StopWords => .* : stopEntry\(job\.stop_code, job\.error\?\.message\)\);$/m);
  for (const file of ['board.ts', 'board-cards.ts']) {
    const page = await readFile(new URL(`../../web/${file}`, import.meta.url), 'utf8');
    assert.match(page, /\bjobStop\(job\)/, file);
    assert.doesNotMatch(page, /\bstopEntry\(/, file);
  }
  // The card of a stopped job says its own stop. Only a stop of the past reads its entry.
  const card = await readFile(new URL('../../web/job-stop.ts', import.meta.url), 'utf8');
  assert.match(card, /^function cardNodes\((?:(?!^\}).)*\bjobStop\(job\)\.reason/ms);
  assert.match(card, /^function pastStop\((?:(?!^\}).)*\bstopEntry\(entry\.stop_code, entry\.msg\)\.reason/ms);
  assert.equal(card.match(/\bstopEntry\(/g)!.length, 1);
  assert.equal(workflowSandboxStop({ code: 'sandbox_unavailable', message: `${WORKFLOW_SANDBOX_STOP}: bubblewrap (bwrap) is not installed.` }), true);
  assert.equal(workflowSandboxStop({ code: 'sandbox_unavailable', message: 'bwrap is required to run the Implementer and was not found.' }), false);
});

// The page's own words for a stop, from the scripts that hold them; listedActions is composer.js's and
// firstLine is core.js's.
async function pageWords(): Promise<{ parts: (code: string, message: string, actions?: string[]) => [string, string, string | null, string | null]; noTests: (message: string) => boolean }> {
  const scripts = (await readScripts()).filter(({ file }) => file === 'workflow-planning.js' || file === 'stop-words.js').map(({ source }) => source.replace(/^\s*(['"])use strict\1;/mu, ''));
  assert.equal(scripts.length, 2);
  return runInNewContext(`const listedActions = (job) => job.actions;\nconst firstLine = (text) => text.split('\\n')[0].trim();\n${scripts.join('\n')}\n({
    parts: (code, message, actions = []) => {
      const job = { workspace: 'app', ticket: 'T-1', state: 'needs_human', stop_code: code, error: { code, message }, actions: actions.map((action) => ({ action, label: action })) };
      const words = cardWords(job);
      return [jobStop(job).reason, words.happened(job), words.first?.(job) ?? null, words.aside?.(job) ?? null];
    },
    noTests: isNoTestCommand,
  })`, {}) as Awaited<ReturnType<typeof pageWords>>;
}

test('the dashboard\'s card splits the words of the login hold, the sandbox refusals and a missing pinned skill: what happened, what comes first, and what stands elsewhere', async () => {
  const { parts } = await pageWords();
  const native = `${WORKFLOW_SANDBOX_STOP}: bubblewrap (bwrap) is not installed.`;
  const rows: Array<[code: string, message: string, actions: string[], reason: string, happened: string, first: string | null, aside: string | null]> = [
    [WORKFLOW_AUTH_REFRESH_REQUIRED, 'x', ['goon', 'abort'], AUTH_REFRESH_REASON, '', 'Sign in to the agent on this machine.', null],
    ['sandbox_unavailable', native, ['goon', 'abort'], 'Workflow agent sandbox could not start', native, 'Fix it on this machine.', null],
    ['decision_requested', native, ['abort'], 'Workflow agent sandbox could not start', `${WORKFLOW_SANDBOX_STOP}.`,
      'Answer the decision with sf decision resolve (Retry or Stop): sf decision list app T-1. Or abort the ticket.', null],
    ['sandbox_unavailable', 'bwrap was not found.', ['goon', 'abort'], 'Sandbox unavailable', 'The Implementer\'s sandbox could not start: bwrap was not found.', 'Fix it on this machine.', null],
    [SKILL_UNAVAILABLE, SKILL_UNAVAILABLE_MESSAGE, ['restart', 'abort'], SKILL_UNAVAILABLE_REASON, 'A skill pinned to this ticket is missing or corrupt.', null, 'In Job ▾: restart the ticket with the current selection, or abort it.'],
  ];
  for (const [code, message, actions, ...said] of rows) {
    assert.deepEqual([...parts(code, message, actions)], said, `${code}: ${message}`);
  }
});

test('the dashboard and the factory know the stop of a missing test command by the same beginning, also in the words of an older record', async () => {
  const source = await readFile(new URL('../../web/stop-words.ts', import.meta.url), 'utf8');
  const beginning = /^const NO_TEST_COMMAND_BEGINNING = '([^']+)';$/m.exec(source)?.[1];
  assert.ok(beginning !== undefined, 'web/stop-words.ts has the beginning');
  // The two older sentences are those of technical-retry.test.ts.
  const older = ['.', ', or roll the workspace back to classic.'].map((end) => `The workspace has no test command, so the required tests check cannot be met on the workflow engine. Add a test_command to the workspace and run sf retry${end}`);
  const { noTests } = await pageWords();
  for (const message of [beginning, NO_TEST_COMMAND, ...older]) {
    assert.equal(message.startsWith(beginning), true, message);
    assert.deepEqual([noTests(message), isNoTestCommand(message)], [true, true], message);
  }
  assert.deepEqual([noTests('npm test: command not found'), isNoTestCommand('npm test: command not found')], [false, false]);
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
    if (saved === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = saved;
    }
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

test('an Implementer session asks for its system prompt before its first query and keeps it for every later one; a failure starts no provider, and the next turn asks again', async () => {
  const env = await newEnv('guarded-system-prompt');
  await script(env, [{}, {}]);
  const launch = await e2eLaunch(env.home, 'implementer', await passThroughBwrap());
  let asked = 0;
  const systemPrompt = async (): Promise<string> => {
    asked += 1;
    return asked === 1 ? Promise.reject(new Error('not readable')) : `the rules, asked ${asked}`;
  };
  let told: (outcome: IdleOutcome) => void = () => undefined;
  const session = new ImplementerSession({ cwd: launch.worktree, maxTurns: 3, claudePath: FAKE, sandbox: undefined, agentLaunch: async () => launch, systemPrompt }, {
    message: async () => undefined, prompt: async () => undefined, idle: async (outcome) => told(outcome),
  });
  const turn = (text: string): Promise<IdleOutcome> => withHome(env.home, () => new Promise<IdleOutcome>((resolve) => {
    told = resolve;
    session.send(text, []);
  }));
  const failed = await turn('Implement it.');
  assert.ok(!failed.ok && failed.code === 'session_failed' && failed.message === 'not readable', JSON.stringify(failed));
  await assert.rejects(stat(join(env.home, 'fake-claude.log')), { code: 'ENOENT' });
  for (const text of ['Implement it.', 'Go on.']) {
    const outcome = await turn(text);
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.message);
  }
  const runs = await fakeLog(env);
  assert.deepEqual([asked, runs.length, runs[1]!.sessionId], [2, 2, runs[0]!.sessionId]);
  runs.forEach((run) => assertRules(run, 'the rules, asked 2'));
  await session.close();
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

// ---------- Pinned skills at each launch (ADR 0006, Part 4B) ----------

// A source "pstack" (tdd with a support file and an executable, implement) in root's settings
// folder as a bare mirror, its pin and, when sealed, its bundle under root's state folder.
async function pstackSource(root: string, sealed = true): Promise<{ id: string; commit: string; content_sha256: string; skills: Record<string, string> }> {
  const work = join(root, 'pstack-work');
  const run = (cwd: string, ...args: string[]): string => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  await mkdir(join(work, 'skills', 'tdd'), { recursive: true });
  await mkdir(join(work, 'skills', 'implement'), { recursive: true });
  await writeFile(join(work, 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\ndisable-model-invocation: false\n---\nRed, then green.\n');
  await writeFile(join(work, 'skills', 'tdd', 'notes.md'), 'support\n');
  await writeFile(join(work, 'skills', 'tdd', 'run.sh'), '#!/bin/sh\n');
  await chmod(join(work, 'skills', 'tdd', 'run.sh'), 0o755);
  await writeFile(join(work, 'skills', 'implement', 'SKILL.md'), 'Implement it well.\n');
  run(root, 'init', '-q', work);
  run(work, 'add', '-A');
  run(work, 'commit', '-qm', 'skills');
  const commit = run(work, 'rev-parse', 'HEAD');
  const mirror = join(root, 'config', 'skill-repositories', 'pstack');
  await mkdir(join(root, 'config', 'skill-repositories'), { recursive: true });
  run(root, 'clone', '-q', '--bare', work, mirror);
  run(mirror, 'config', 'remote.origin.url', 'https://example.com/pstack');
  const skills = { tdd: 'skills/tdd', implement: 'skills/implement' };
  const pin = { id: 'pstack', commit, content_sha256: contentDigest(await readSkillFiles(await openMirror(join(root, 'config'), 'pstack'), commit, skills)), skills };
  if (sealed) {
    await materializeSkillSource(pin, { configRoot: join(root, 'config'), stateRoot: join(root, 'state') });
  }
  return pin;
}

// A prepared launch, or the test fails on its refusal.
async function preparedLaunch(launch: AgentLaunch): Promise<GuardedLaunch> {
  const guarded = await prepareGuardedLaunch(launch);
  assert.ok('wrapper' in guarded, JSON.stringify(guarded));
  return guarded;
}

// An Implementer launch whose scratch an earlier turn of the session used: its skills folder there
// holds that turn's empty mount points and a skill the session wrote itself (own).
async function usedScratch(bwrapPath: string): Promise<{ launch: AgentLaunch; folder: string; chosen: (...names: string[]) => AgentLaunch }> {
  const env = await newEnv('guarded-step-skills');
  const launch = await e2eLaunch(env.home, 'implementer', bwrapPath);
  for (const name of ['tdd', 'implement', 'grilling']) {
    await mkdir(join(launch.stateDir, 'chosen', name), { recursive: true });
    await writeFile(join(launch.stateDir, 'chosen', name, 'SKILL.md'), `The ${name} method.\n`);
  }
  const chosen = (...names: string[]): AgentLaunch => ({ ...launch, skills: names.map((name) => join(launch.stateDir, 'chosen', name)) });
  const earlier = await preparedLaunch(chosen('tdd', 'implement'));
  const folder = join(earlier.scratch.config, 'skills');
  await Promise.all(['tdd', 'implement', 'own'].map((name) => mkdir(join(folder, name))));
  await writeFile(join(folder, 'own', 'SKILL.md'), 'Left by an earlier turn.\n');
  await earlier.dispose();
  return { launch, folder, chosen };
}

test('the Implementer\'s steps share one scratch: each launch sees its skills folder as an empty read-only one with its own step\'s skills alone, whatever an earlier turn left there', async () => {
  const { launch, folder, chosen } = await usedScratch(await passThroughBwrap());
  for (const role of ['implementer', 'mr_text', 'rebase'] as const) {
    for (const names of [['grilling', 'tdd'], []]) {
      const prepared = await preparedLaunch({ ...chosen(...names), context: { ...launch.context, role } });
      assert.equal(join(prepared.scratch.config, 'skills'), folder);
      const args = prepared.wrapper('/bin/sh');
      const own = ['--tmpfs', folder, ...names.flatMap((name) => ['--ro-bind', join(launch.stateDir, 'chosen', name), join(folder, name)]), '--remount-ro', folder];
      const at = args.indexOf(folder) - 1;
      assert.deepEqual(args.slice(at, at + own.length), own, `${role}: ${names.join(', ')}`);
      // The empty folder comes after the scratch's bind, which would show the leftovers, and no later bind opens it again.
      assert.ok(at > args.lastIndexOf(prepared.scratch.dir));
      assert.equal(args.slice(at + own.length).some((arg) => arg.startsWith(folder) || prepared.scratch.config === arg), false);
      await prepared.dispose();
    }
  }
  // The host's own files stay as they were: nothing is deleted there.
  assert.deepEqual((await readdir(folder)).sort(), ['implement', 'own', 'tdd']);
  assert.deepEqual(await readdir(join(folder, 'own')), ['SKILL.md']);
});

test('real bwrap: a skill an earlier turn left in the shared scratch is not seen by the next step, which can add none', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const { folder, chosen } = await usedScratch('bwrap');
  const seen = async (launch: AgentLaunch): Promise<string[]> => {
    const prepared = await preparedLaunch(launch);
    const run = spawnSync('bwrap', [...prepared.wrapper('/bin/sh'), '/bin/sh', '-c', `cat '${folder}'/*/SKILL.md 2>/dev/null; mkdir '${folder}/new' 2>/dev/null && echo open; echo end`], { encoding: 'utf8', timeout: 30_000 });
    await prepared.dispose();
    return `${run.stdout}${run.stderr}`.trim().split('\n');
  };
  assert.deepEqual(await seen(chosen('grilling')), ['The grilling method.', 'end']);
  assert.deepEqual(await seen(chosen()), ['end']);
});

// ---------- The folders of an own step ----------

// A private folder of one launch outside the job's folders, with an input and an empty output folder.
async function stagedFolder(): Promise<Required<StagedFolder>> {
  const folder = await tempDir();
  const [files, out] = [join(folder, 'files'), join(folder, 'out')];
  await mkdir(join(files, 'route'), { recursive: true, mode: 0o700 });
  await mkdir(join(out, 'art'), { recursive: true, mode: 0o700 });
  await writeFile(join(files, 'route', 'route.txt'), 'moon');
  return { folder, files, out };
}

test('the folders of an own step: the parent and the inputs are bound read-only and the output folder writable after every denial, and the environment names them', async () => {
  const env = await newEnv('guarded-staged');
  const launch = await e2eLaunch(env.home, 'last_review', await passThroughBwrap());
  const staged = await stagedFolder();
  const { folder, files, out } = staged;
  const inputs = ['--ro-bind', folder, folder, '--ro-bind', files, files];
  for (const [given, mounts, names] of [
    [staged, [...inputs, '--bind', out, out], { SF_FILES: files, SF_OUT: out }], [{ folder, files }, inputs, { SF_FILES: files }], [undefined, [], {}],
  ] as const) {
    const prepared = await preparedLaunch({ ...launch, staged: given });
    const args = prepared.wrapper('/bin/sh');
    const at = args.indexOf(folder) - 1;
    assert.deepEqual(args.filter((arg) => arg.startsWith(folder)), mounts.filter((arg) => arg.startsWith('/')));
    if (given !== undefined) {
      assert.deepEqual(args.slice(at, at + mounts.length), mounts);
      assert.ok(at > args.lastIndexOf('--tmpfs'), 'no later mount hides them');
      assert.ok(at > args.lastIndexOf('/tmp'));
    }
    assert.deepEqual(Object.fromEntries(Object.entries(prepared.env).filter(([name]) => name.startsWith('SF_'))), names);
    // The worktree stays the working folder. An empty folder of the sandbox's own stands over the job's
    // state, and no folder of the host is writable but the session's scratch and the output folder.
    assert.equal(args[args.indexOf('--chdir') + 1], launch.worktree);
    assert.equal(args[args.indexOf(launch.stateDir) - 1], '--tmpfs');
    assert.deepEqual(args.flatMap((arg, index) => (arg === '--bind' ? [args[index + 1]] : [])), [prepared.scratch.dir, prepared.scratch.tmp, ...(given !== undefined && 'out' in given ? [out] : [])]);
    await prepared.dispose();
  }
});

test('an unsafe folder for the files of an own step refuses the launch before anything starts', async () => {
  const env = await newEnv('guarded-staged-unsafe');
  const launch = await e2eLaunch(env.home, 'last_review', await passThroughBwrap());
  const good = await stagedFolder();
  const open = await stagedFolder();
  await chmod(open.folder, 0o755);
  const links = await tempDir();
  await symlink(good.folder, join(links, 'folder'));
  await symlink(good.out, join(links, 'out'));
  await mkdir(join(links, 'files'));
  await writeFile(join(links, 'file'), '');
  const inJob = join(launch.jobDir, 'staged');
  const inTree = join(launch.worktree, 'staged');
  const parts = async (folder: string): Promise<StagedFolder> => {
    await mkdir(join(folder, 'files'), { recursive: true, mode: 0o700 });
    await mkdir(join(folder, 'out'), { mode: 0o700 });
    return { folder, files: join(folder, 'files'), out: join(folder, 'out') };
  };
  const cases: Array<[string, StagedFolder]> = [
    ['others can enter it', open],
    ['a link stands in its place', { folder: join(links, 'folder'), files: join(links, 'folder', 'files'), out: join(links, 'folder', 'out') }],
    ['its output folder is a link', { folder: links, files: join(links, 'files'), out: join(links, 'out') }],
    ['its output folder is a file', { folder: links, files: join(links, 'files'), out: join(links, 'file') }],
    ['its output folder is missing', { ...good, out: join(good.folder, 'gone') }],
    ['its output folder lies outside it', { ...good, out: open.out }],
    ['its output folder is the folder itself', { ...good, out: good.folder }],
    ['its output folder lies in the inputs', { ...good, out: join(good.files, 'route') }],
    ['the inputs lie in the output folder', { ...good, files: join(good.out, 'art') }],
    ['it lies in the job\'s folder', await parts(inJob)],
    ['it lies in the worktree', await parts(inTree)],
    ['the worktree lies in it', { folder: join(launch.worktree, '..'), files: join(launch.worktree, '..', 'state'), out: launch.worktree }],
  ];
  await chmod(join(launch.worktree, '..'), 0o700);
  for (const [why, staged] of cases) {
    assert.deepEqual(await prepareGuardedLaunch({ ...launch, staged }), { refusal: 'mount_unsafe' }, why);
  }
  const prepared = await preparedLaunch({ ...launch, staged: good });
  await prepared.dispose();
});

test('a session that leaves files has Write and Edit for its folder alone, loads no settings and needs the file-tool guard; one without keeps its options', async () => {
  const env = await newEnv('guarded-writer');
  const bwrap = await passThroughBwrap();
  const answer = { output: { summary: 'Done.', comments: [] } };
  await reviewScript(env, [answer, answer]);
  const { folder, files, out } = await stagedFolder();
  const launch = await e2eLaunch(env.home, 'last_review', bwrap);
  const denialsFor = (staged: StagedFolder | undefined): NonNullable<ReviewOptions['pathDenials']> => (sessionTmp) =>
    pathDenials({ session: 'job', workspace: 'app', checkout: join(launch.stateDir, '..', 'checkout'), worktree: launch.worktree, stateDir: launch.stateDir, worktreeRoot: join(launch.stateDir, 'worktrees'), env: { ...process.env, SF_CONFIG_DIR: launch.configDir }, sessionTmp, staged });
  const run = (staged: StagedFolder | undefined, more: Partial<ReviewOptions> = {}) => withHome(env.home, () => runLastReview('Look.', {
    cwd: launch.worktree, claudePath: FAKE, sandbox: undefined, model: undefined, maxTurns: 3, signal: new AbortController().signal, agentLaunch: { ...launch, staged }, pathDenials: denialsFor(staged), ...more,
  }));
  for (const staged of [{ folder, files, out }, { folder, files }]) {
    const outcome = await run(staged);
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
  }
  const optionsOf = (argv: string[]) => (name: string): string | undefined => {
    const at = argv.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
    return at === -1 ? undefined : argv[at]!.includes('=') ? argv[at]!.slice(name.length + 3) : argv[at + 1];
  };
  const [writer, reader] = (await reviewLog(env)).map(({ argv }) => optionsOf(argv));
  const seen = (option: typeof writer) => ['tools', 'permission-mode', 'setting-sources', 'allowedTools'].map((name) => option!(name));
  assert.deepEqual(seen(writer), ['Read,Grep,Glob,Write,Edit', 'dontAsk', '', `Read,Grep,Glob,StructuredOutput,Write(/${out}/**),Edit(/${out}/**)`]);
  assert.deepEqual(seen(reader), ['Read,Grep,Glob', 'auto', 'project', undefined]);
  const [denied, deniedReader] = [writer, reader].map((option) => option!('disallowedTools')!.split(','));
  assert.deepEqual(deniedReader!.filter((rule) => !denied!.includes(rule)), ['Edit', 'Write'], 'every other rule stays');
  assert.deepEqual(['Bash', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'mcp__*'].filter((tool) => !denied!.includes(tool)), []);
  // Without the guard of that very folder no session starts, nor where no rule can name the folder whole.
  const odd = join(await tempDir(), 'a (b), c');
  await mkdir(join(odd, 'files'), { recursive: true, mode: 0o700 });
  await mkdir(join(odd, 'out'), { mode: 0o700 });
  const other = await stagedFolder();
  const guarded = { folder, files, out };
  const guards: Array<[string, ReviewOptions['pathDenials']]> = [
    ['no guard is built', undefined],
    ['the denials have no hooks', async (sessionTmp) => ({ ...(await denialsFor(guarded)(sessionTmp)), hooks: undefined })],
    ['the hooks are empty', async (sessionTmp) => ({ ...(await denialsFor(guarded)(sessionTmp)), hooks: {} })],
    ['a hook of another kind stands there', async (sessionTmp) => ({ ...(await denialsFor(guarded)(sessionTmp)), hooks: { PreToolUse: [{ hooks: [async () => ({})] }] } })],
    ['the guard is the worktree\'s', denialsFor(undefined)],
    ['the guard has the inputs alone', denialsFor({ folder, files })],
    ['the guard is another folder\'s', denialsFor(other)],
    ['the guard is the one of the parent', denialsFor({ folder, files, out: folder })],
  ];
  const refusals: Array<[string, Awaited<ReturnType<typeof run>>]> = [['no rule can name the folder', await run({ folder: odd, files: join(odd, 'files'), out: join(odd, 'out') })]];
  for (const [why, given] of guards) {
    refusals.push([why, await run(guarded, { pathDenials: given })]);
  }
  for (const [why, refused] of refusals) {
    assert.ok(!refused.ok && refused.hold?.code === 'sandbox_unavailable' && refused.hold.refusal.reason === 'mount_unsafe', `${why}: ${JSON.stringify(refused)}`);
    assert.doesNotMatch(refused.message, /\/out/);
  }
  assert.equal((await reviewLog(env)).length, 2, 'no provider started');
  // The session itself asks for the same, whoever starts it.
  const unwrapped = (more: Partial<ReviewOptions>) => runStructuredSession('Look.', {
    cwd: launch.worktree, claudePath: FAKE, sandbox: undefined, model: undefined, maxTurns: 1, signal: new AbortController().signal, writes: out, ...more,
  }, { schema: {}, output: {} as never, noun: 'own step', outputNoun: 'answer' });
  const neverSpawned = (): never => assert.fail('a provider starts');
  for (const more of [{}, { pathDenials: denialsFor(guarded) }, { spawnClaudeCodeProcess: neverSpawned }, { spawnClaudeCodeProcess: neverSpawned, pathDenials: denialsFor(other) }]) {
    await assert.rejects(withHome(env.home, () => unwrapped(more)), /its mounts or the file-tool guard of its folder are missing/);
  }
});

test('real bwrap: a step that leaves files writes in its output folder alone and reads the inputs, and another step has no folder to write in', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const env = await newEnv('guarded-staged-real');
  const launch = await e2eLaunch(env.home, 'last_review', 'bwrap');
  await mkdir(join(launch.worktree, '.software-factory'));
  await writeFile(join(launch.worktree, '.software-factory', 'T-1.md'), 'The Task.');
  await writeFile(join(launch.jobDir, 'job.json'), '{}');
  const { folder, files, out } = await stagedFolder();
  await symlink(launch.worktree, join(out, 'tree'));
  const places = {
    out: join(out, 'route.txt'), deep: join(out, 'art', 'cover.png'), input: join(files, 'route', 'route.txt'), new_input: join(files, 'new'), parent: join(folder, 'new'), beside: `${out}/../new`,
    worktree: join(launch.worktree, 'new'), task: join(launch.worktree, '.software-factory', 'T-1.md'), link: join(out, 'tree', 'new'),
  };
  const job = join(launch.jobDir, 'job.json');
  const writes = Object.entries(places).map(([name, path]) => `(echo x >> '${path}') 2>/dev/null && echo ${name}`).join('; ');
  // The job's state is hidden, not read-only: a write there lands in the empty folder over it and ends
  // with the sandbox. So the script says that it sees none, and the host's files are what counts.
  const script = `cat '${places.input}'; echo; test -e '${job}' || echo hidden; (echo x >> '${job}') 2>/dev/null; ${writes}; mv '${out}' '${folder}/moved' 2>/dev/null && echo moved; echo end`;
  const seen = async (staged: StagedFolder): Promise<string[]> => {
    const prepared = await preparedLaunch({ ...launch, staged });
    const run = spawnSync('bwrap', [...prepared.wrapper('/bin/sh'), '/bin/sh', '-c', script], { encoding: 'utf8', timeout: 30_000 });
    await prepared.dispose();
    return `${run.stdout}${run.stderr}`.trim().split('\n');
  };
  const onHost = async (): Promise<Record<string, string | undefined>> =>
    Object.fromEntries(await Promise.all(Object.entries({ ...places, job, moved: join(folder, 'moved', 'route.txt') }).map(async ([name, path]) => [name, await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      assert.equal(error.code, 'ENOENT', name);
      return undefined;
    })])));
  const before = await onHost();
  assert.deepEqual([before.input, before.task, before.job, before.out], ['moon', 'The Task.', '{}', undefined]);
  assert.deepEqual(await seen({ folder, files }), ['moon', 'hidden', 'end']);
  assert.deepEqual(await onHost(), before, 'without an output folder nothing changes');
  assert.deepEqual(await seen({ folder, files, out }), ['moon', 'hidden', 'out', 'deep', 'end']);
  assert.deepEqual(await onHost(), { ...before, out: 'x\n', deep: 'x\n' }, 'the files in the output folder and nothing else');
});

test('a launch changes nothing behind a skills folder of its scratch that is a link: Codex\'s starts, Claude\'s refuses, and the empty folders it leads to stay', async () => {
  const bwrap = await passThroughBwrap();
  const env = await newEnv('guarded-linked-skills');
  for (const role of ['gate', 'implementer'] as const) {
    const launch = await e2eLaunch(env.home, role, bwrap);
    const first = await preparedLaunch(launch);
    await first.dispose();
    const outside = await tempDir();
    await mkdir(join(outside, 'empty'));
    await rm(join(first.scratch.config, 'skills'), { recursive: true, force: true });
    await symlink(outside, join(first.scratch.config, 'skills'));
    const again = await prepareGuardedLaunch(launch);
    assert.deepEqual('wrapper' in again ? 'prepared' : again, role === 'gate' ? 'prepared' : { refusal: 'scratch_unsafe' });
    await ('wrapper' in again ? again.dispose() : undefined);
    assert.deepEqual(await readdir(outside), ['empty'], role);
  }
});

// e2eLaunch's job made pin-bearing: its snapshot selects tdd then implement on its step, pinned.
async function pinnedE2eLaunch(home: string, role: AgentLaunch['context']['role'], bwrapPath: string | undefined, sealed = true): Promise<AgentLaunch & { root: string; bundle: string }> {
  const launch = await e2eLaunch(home, role, bwrapPath);
  const root = join(launch.stateDir, '..');
  const pin = await pstackSource(root, sealed);
  const template = { schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'implement' } } }, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think', skills: ['tdd', 'implement'] }] } };
  const pins = { pstack: { commit: pin.commit, content_sha256: pin.content_sha256, skills: pin.skills } };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, skill_pins: pins };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(launch.jobDir, Buffer.from(`${JSON.stringify({ digest, payload }, null, 2)}\n`));
  const legacy = join(launch.stateDir, 'skills', 'implement');
  await mkdir(legacy, { recursive: true });
  return {
    ...launch, context: { ...launch.context, snapshot_digest: digest }, skills: [legacy], pinned: { pins, stepId: 'a', skills: ['tdd', 'implement'] }, root,
    bundle: join(launch.stateDir, 'skill-sources', 'pstack', pin.commit, pin.content_sha256),
  };
}

const MOUNTED = ['/tmp/sf-pinned-skills/1-tdd/SKILL.md', '/tmp/sf-pinned-skills/2-implement/SKILL.md'];
const unseal = (path: string): void => {
  spawnSync('chmod', ['-R', 'u+w', path]);
};

test('pinnedLaunch: the step dispatch began (a parallel child its own), an Implementer turn at a stop the newest Implementer step, MR rewrites and conflict turns the MR text step; pinless and unselected launches', () => {
  const template = {
    schema_version: 1, id: 'sel', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } },
      actions: { implement: { executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, review: { executor: 'claude', handler: 'claude_review' }, gate: { executor: 'codex', handler: 'codex_gate' }, text: { executor: 'claude', handler: 'mr_text' } },
    },
    flow: {
      id: 'root', kind: 'sequential', children: [
        { id: 'implement', executor: 'claude', action: 'implement', skills: ['tdd', 'implement'] }, { id: 'fix', executor: 'claude', action: 'fix', skills: ['implement'] },
        { id: 'round', kind: 'parallel', children: [{ id: 'r', executor: 'claude', action: 'review', skills: ['code-review'] }, { id: 'g', executor: 'codex', action: 'gate' }] },
        { id: 'mr_text', executor: 'claude', action: 'text', skills: ['writing'] },
      ],
    },
  };
  const workflow = buildWorkflow('sel', JSON.stringify(template)).workflow;
  const snapshot = { digest: 'f'.repeat(64), payload: { schema_version: 1, template_id: 'sel', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, skill_pins: { s: { commit: 'a'.repeat(40), content_sha256: 'b'.repeat(64), skills: { tdd: 't', implement: 'i', 'code-review': 'c', writing: 'w' } } } } } as never;
  const checkpoint = {
    position: { stepId: 'round', attempt: 'A2' }, joins: { A2: { childAttempts: { r: 'A3', g: 'A4' } } },
    attempts: { A0: { stepId: 'implement', startedAt: '2026-12-14T10:00:00.000Z', disposition: 'completed' }, A1: { stepId: 'fix', startedAt: '2026-12-14T11:00:00.000Z', disposition: 'completed' }, A2: { stepId: 'round', startedAt: '2026-12-14T12:00:00.000Z', disposition: 'active' }, A3: { stepId: 'r', startedAt: '2026-12-14T12:00:00.000Z', disposition: 'active' }, A4: { stepId: 'g', startedAt: '2026-12-14T12:00:00.000Z', disposition: 'active' } },
  } as unknown as WorkflowCheckpointV1;
  const at = (role: AgentLaunch['context']['role']) => pinnedLaunch({ snapshot, checkpoint }, role, launchPosition(checkpoint, workflow, role));
  assert.deepEqual([at('review')?.stepId, at('review')?.skills], ['r', ['code-review']]);
  assert.deepEqual([at('gate')?.stepId, at('gate')?.skills], ['g', []], 'a child without a list loads none');
  assert.deepEqual([at('implementer')?.stepId, at('implementer')?.skills], ['fix', ['implement']], 'a Say at the round: the newest Implementer attempt');
  assert.deepEqual([at('mr_text')?.stepId, at('rebase')?.stepId, at('rebase')?.skills], ['mr_text', 'mr_text', ['writing']]);
  assert.deepEqual(at('simplify'), { pins: (snapshot as { payload: { skill_pins: unknown } }).payload.skill_pins, stepId: undefined, skills: [] });
  const resumed = { ...checkpoint, position: { stepId: 'implement', attempt: 'A0' }, joins: {} } as unknown as WorkflowCheckpointV1;
  assert.deepEqual(pinnedLaunch({ snapshot, checkpoint: resumed }, 'implementer', launchPosition(resumed, workflow, 'implementer'))?.skills, ['tdd', 'implement'], 'the step the job resumed at');
  const pinless = { digest: 'f'.repeat(64), payload: { ...(snapshot as { payload: object }).payload, skill_pins: undefined } } as never;
  assert.equal(pinnedLaunch({ snapshot: pinless, checkpoint }, 'review', { stepId: 'r' }), undefined);
  assert.equal(pinnedLaunch(undefined, 'review', undefined), undefined);
});

test('a pin-bearing launch: the step\'s skills copied in order with model invocation off, bodies and support files kept, told first in every adapter\'s prompt, no recorded skill restored, the copies gone after', async () => {
  const env = await newEnv('pinned-adapters');
  const bwrap = await passThroughBwrap();
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [] } }]);
  await codexScript(env, [{}]);
  await script(env, [{}]);
  const launch = await pinnedE2eLaunch(env.home, 'review', bwrap);
  const prepared = await prepareGuardedLaunch(launch);
  assert.ok('scratch' in prepared);
  assert.deepEqual(prepared.skills, MOUNTED);
  const copies = join(launch.jobDir, 'skill-copies');
  const [attempt] = await readdir(copies);
  const tdd = await readFile(join(copies, attempt!, '1-tdd', 'SKILL.md'), 'utf8');
  assert.equal(tdd, '---\nname: tdd\ndisable-model-invocation: true\n---\nRed, then green.\n');
  assert.equal(await readFile(join(copies, attempt!, '2-implement', 'SKILL.md'), 'utf8'), '---\ndisable-model-invocation: true\n---\nImplement it well.\n');
  assert.equal(await readFile(join(copies, attempt!, '1-tdd', 'notes.md'), 'utf8'), 'support\n');
  assert.equal((await stat(join(copies, attempt!, '1-tdd', 'run.sh'))).mode & 0o777, 0o500);
  const args = prepared.wrapper('/bin/sh');
  assert.ok(args.join('\0').includes(['--ro-bind', join(copies, attempt!), '/tmp/sf-pinned-skills'].join('\0')), 'the copies mounted read-only in the wrapper\'s /tmp');
  assert.ok(!args.some((arg) => arg.endsWith(join('skills', 'implement')) && arg.startsWith(launch.stateDir)), 'no recorded skill restored');
  await prepared.dispose();
  assert.deepEqual(await readdir(copies), []);
  const signal = new AbortController().signal;
  const options = (agentLaunch: AgentLaunch) => ({ cwd: agentLaunch.worktree, claudePath: FAKE, sandbox: undefined, model: undefined, maxTurns: 3, signal, agentLaunch });
  const told = (prompt: string, original: string): void => {
    assert.equal(prompt, withSkills(original, MOUNTED));
    assert.ok(prompt.startsWith('<skills>\n') && prompt.includes(`1. ${MOUNTED[0]}\n2. ${MOUNTED[1]}\n</skills>\n\n`) && prompt.endsWith(original), prompt);
  };
  await withHome(env.home, async () => {
    assert.equal((await runReview('Review this.', options(launch))).ok, true);
    const gate = await runGate('Gate this.', { codexPath: fakeCodex, cwd: launch.worktree, dir: launch.jobDir, model: undefined, timeoutMs: 30_000, signal, wrapper: ['--unused'], bwrapPath: bwrap, agentLaunch: { ...launch, context: { ...launch.context, role: 'gate', executor: { handler: '', vendor: 'codex' } } } });
    assert.ok(gate.ok, gate.ok ? '' : gate.message);
  });
  told((await reviewLog(env))[0]!.prompt, 'Review this.');
  told((await codexLog(env))[0]!.prompt, 'Gate this.');
  const outcome = await withHome(env.home, () => new Promise<IdleOutcome>((resolve) => {
    new ImplementerSession({ cwd: launch.worktree, maxTurns: 3, claudePath: FAKE, sandbox: undefined, agentLaunch: async () => ({ ...launch, context: { ...launch.context, role: 'implementer' } }) }, {
      message: async () => undefined, prompt: async () => undefined, idle: async (ended) => resolve(ended),
    }).send('Implement it.', []);
  }));
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.message);
  told((await fakeLog(env))[0]!.prompt, 'Implement it.');
  assert.deepEqual(await readdir(copies), [], 'each attempt\'s copies removed at its end');
  assert.equal(withSkills('Plain.', []), 'Plain.');
  unseal(launch.root);
});

test('a missing or corrupt pinned skill is the skill_unavailable hold before any provider starts (no credit, no Fix); an absent bundle is rebuilt from the mirror; the guard\'s refusals stay sandbox_unavailable and come first', async () => {
  const env = await newEnv('pinned-holds');
  const bwrap = await passThroughBwrap();
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [] } }]);
  // Absent: rebuilt from the mirror's local objects, then sealed and used.
  const rebuilt = await pinnedE2eLaunch(env.home, 'review', bwrap, false);
  const prepared = await prepareGuardedLaunch(rebuilt);
  assert.ok('scratch' in prepared);
  assert.equal((await stat(rebuilt.bundle)).mode & 0o777, 0o555);
  await prepared.dispose();
  // Corrupt: the hold, nothing left behind, the scratch's lease back (the next attempt holds the same).
  unseal(rebuilt.bundle);
  await writeFile(join(rebuilt.bundle, 'tdd', 'SKILL.md'), 'tampered\n');
  assert.deepEqual(await prepareGuardedLaunch(rebuilt), { hold: skillHold() });
  assert.deepEqual(await prepareGuardedLaunch(rebuilt), { hold: skillHold() });
  assert.deepEqual(await readdir(join(rebuilt.jobDir, 'skill-copies')), []);
  const signal = new AbortController().signal;
  const structured = await withHome(env.home, () => runReview('Review this.', { cwd: rebuilt.worktree, claudePath: FAKE, sandbox: undefined, model: undefined, maxTurns: 3, signal, agentLaunch: rebuilt }));
  assert.ok(!structured.ok && structured.hold?.code === SKILL_UNAVAILABLE && structured.hold.message === SKILL_UNAVAILABLE_MESSAGE);
  const codex = await runGuardedCodex('Gate.', { codexPath: fakeCodex, cwd: rebuilt.worktree, dir: rebuilt.jobDir, model: undefined, timeoutMs: 1000, signal, wrapper: undefined, bwrapPath: bwrap, agentLaunch: { ...rebuilt, context: { ...rebuilt.context, role: 'gate', executor: { handler: '', vendor: 'codex' } } } }, GATE_TASK);
  assert.ok(!codex.ok && codex.hold?.code === SKILL_UNAVAILABLE);
  assert.deepEqual(codex.tokens, { input: 0, cached_input: 0, output: 0 });
  const turn = await withHome(env.home, () => new Promise<IdleOutcome>((resolve) => {
    new ImplementerSession({ cwd: rebuilt.worktree, maxTurns: 3, claudePath: FAKE, sandbox: undefined, agentLaunch: async () => ({ ...rebuilt, context: { ...rebuilt.context, role: 'implementer' } }) }, {
      message: async () => undefined, prompt: async () => undefined, idle: async (ended) => resolve(ended),
    }).send('Implement it.', []);
  }));
  assert.ok(!turn.ok && turn.code === SKILL_UNAVAILABLE && turn.hold?.code === SKILL_UNAVAILABLE);
  await assert.rejects(readFile(join(env.home, 'fake-review.log')), 'no provider started');
  // Missing: no bundle and no mirror.
  const missing = await pinnedE2eLaunch(env.home, 'review', bwrap, false);
  await rm(join(missing.root, 'config', 'skill-repositories'), { recursive: true, force: true });
  assert.deepEqual(await prepareGuardedLaunch(missing), { hold: skillHold() });
  // The guard first: the sandbox off refuses before any skill is read; a discovery folder that leads to / is unsafe.
  assert.deepEqual(await prepareGuardedLaunch({ ...missing, sandboxOn: false }), { refusal: 'sandbox_disabled' });
  const rooted = await pinnedE2eLaunch(env.home, 'review', bwrap);
  await mkdir(join(rooted.worktree, '.claude'), { recursive: true });
  await symlink('/', join(rooted.worktree, '.claude', 'skills'));
  assert.deepEqual(await prepareGuardedLaunch(rooted), { refusal: 'mount_unsafe' });
  for (const launch of [rebuilt, missing, rooted]) {
    unseal(launch.root);
  }
});

test('trusted launch: dispatch\'s one running attempt of the role\'s handler wins over the checkpoint\'s guess; the last review takes its own step begun or next in the flow; rewrites and conflict turns their newest MR text step', async () => {
  const template = {
    schema_version: 1, id: 'late', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' } },
      actions: { text: { executor: 'claude', handler: 'mr_text' }, last: { executor: 'claude', handler: 'last_review' }, review: { executor: 'claude', handler: 'claude_review' } },
    },
    flow: {
      id: 'root', kind: 'sequential', children: [
        { id: 'text_a', executor: 'claude', action: 'text', skills: ['a'] },
        { id: 'delivery', kind: 'sequential', children: [{ id: 'text_b', executor: 'claude', action: 'text', skills: ['b'] }, { id: 'last', executor: 'claude', action: 'last' }] },
        { id: 'round', kind: 'parallel', children: [{ id: 'r1', executor: 'claude', action: 'review', skills: ['r'] }, { id: 'r2', executor: 'claude', action: 'review', skills: ['r'] }] },
      ],
    },
  };
  const workflow = buildWorkflow('late', JSON.stringify(template)).workflow;
  // A list at the last review, which a pinned snapshot of an earlier factory may hold and no layer takes now.
  const last = ((workflow.flow.children[1] as Group).children as Step[]).find(({ id }) => id === 'last')!;
  last.skills = ['l'];
  const snapshot = { digest: 'f'.repeat(64), payload: { workflow, skill_pins: { s: { commit: 'a'.repeat(40), content_sha256: 'b'.repeat(64), skills: { a: 'a', b: 'b', l: 'l', r: 'r' } } } } } as never;
  const attempt = (stepId: string, startedAt: string, disposition = 'completed') => ({ stepId, startedAt, disposition });
  // The cursor at the delivery group, text_b begun after text_a: a rewrite and a conflict turn take text_b; the last review, not begun, its own next step.
  const checkpoint = { position: { stepId: 'delivery', attempt: 'D' }, joins: {}, attempts: { A: attempt('text_a', '2026-12-14T10:00:00.000Z'), B: attempt('text_b', '2026-12-14T11:00:00.000Z'), D: attempt('delivery', '2026-12-14T11:00:00.000Z', 'active') } } as never;
  for (const role of ['mr_text', 'rebase'] as const) {
    assert.deepEqual(pinnedLaunch({ snapshot, checkpoint }, role, { stepId: 'delivery' })?.skills, ['b'], role);
  }
  assert.deepEqual(pinnedLaunch({ snapshot, checkpoint }, 'last_review', { stepId: 'delivery' })?.stepId, 'last');
  const early = { ...(checkpoint as object), position: { stepId: 'text_a', attempt: 'A' }, attempts: { A: attempt('text_a', '2026-12-14T10:00:00.000Z', 'active') } } as never;
  assert.deepEqual(pinnedLaunch({ snapshot, checkpoint: early }, 'mr_text', { stepId: 'text_a' })?.skills, ['a'], 'the running one');
  assert.deepEqual(pinnedLaunch({ snapshot, checkpoint: early }, 'last_review', { stepId: 'text_a' })?.skills, ['l'], 'beside MR preparation, before its attempt');
  // Dispatch's trusted step: asked per handler of the role; none or two running (undefined) leaves the checkpoint's.
  const asked: string[] = [];
  const steps = (answers: Record<string, { stepId: string; attempt: string } | undefined>) => ({ override: async (_job: Job, handler: string) => {
    asked.push(handler);
    return answers[handler] === undefined ? undefined : { launch: answers[handler]! };
  } });
  const job = { workspace: 'app', ticket: 'T-1' } as Job;
  assert.deepEqual(await trustedLaunch(steps({ fix: { stepId: 'fix', attempt: 'F1' } }), job, 'implementer'), { stepId: 'fix', attempt: 'F1' });
  assert.deepEqual(asked, ['implement', 'fix']);
  assert.deepEqual(await trustedLaunch(steps({ claude_review: { stepId: 'r2', attempt: 'R2' } }), job, 'review'), { stepId: 'r2', attempt: 'R2' });
  assert.equal(await trustedLaunch(steps({}), job, 'review'), undefined);
  assert.equal(await trustedLaunch(undefined, job, 'review'), undefined, 'a launch without dispatch');
  assert.deepEqual(pinnedLaunch({ snapshot, checkpoint }, 'review', { stepId: 'r2' })?.skills, ['r'], 'same-handler siblings carry one list (src/workflow-graph.ts)');
});

test('a writable worktree\'s missing discovery folders are made and masked, their parents read-only again; a read-only worktree is left as it is; an unterminated front matter is refused', async () => {
  const env = await newEnv('pinned-masks');
  const bwrap = await passThroughBwrap();
  const writing = await pinnedE2eLaunch(env.home, 'implementer', bwrap);
  const prepared = await prepareGuardedLaunch({ ...writing, context: { ...writing.context, role: 'implementer' } });
  assert.ok('scratch' in prepared);
  const args = prepared.wrapper('/bin/sh').join('\0');
  for (const name of ['.claude/skills', '.agents/skills', '.codex/skills']) {
    const path = join(writing.worktree, name);
    assert.equal((await stat(path)).isDirectory(), true, name);
    assert.ok(args.includes(['--tmpfs', path, '--remount-ro', path].join('\0')), `${name} masked`);
  }
  assert.ok(args.includes(['--ro-bind', join(writing.worktree, '.agents'), join(writing.worktree, '.agents')].join('\0')), '.agents read-only again: it cannot be renamed away');
  for (const name of ['.claude/skills', '.agents/skills', '.codex/skills', 'config/skills', 'home/.claude/skills']) {
    assert.ok(args.includes(join(prepared.scratch.dir, name)), `the scratch's ${name} masked`);
  }
  await prepared.dispose();
  const reading = await pinnedE2eLaunch(env.home, 'review', bwrap);
  const readOnly = await prepareGuardedLaunch(reading);
  assert.ok('scratch' in readOnly);
  await assert.rejects(stat(join(reading.worktree, '.agents')), 'nothing made in a read-only worktree');
  await readOnly.dispose();
  assert.throws(() => frontMatter('---\nname: x\nNo closing line.\n'), /unterminated/);
  assert.throws(() => frontMatter('---\nname: x\nmore ---\n'), /unterminated/, 'a line that only ends in ---');
  assert.deepEqual(frontMatter('No front matter.\n').fields, undefined);
  // An alias without its anchor parses without an error and fails only when resolved: refused here.
  assert.throws(() => frontMatter('---\nname: *missing\n---\nBody\n'), /malformed front matter/);
  assert.deepEqual(frontMatter('---\nbase: &a x\nname: *a\n---\nBody\n').fields, { base: 'x', name: 'x' });
  assert.equal(frontMatter('---\nname: x\n---\nBody\n').body, 'Body\n');
  // A discovery parent reached through a link (here to a folder outside the worktree without skills):
  // a writing role refuses before anything is mounted, a read-only role (which cannot replace it) runs.
  const outside = join(writing.root, 'outside-agents');
  await mkdir(outside, { recursive: true });
  const linked = await pinnedE2eLaunch(env.home, 'implementer', bwrap);
  await symlink(outside, join(linked.worktree, '.agents'));
  assert.deepEqual(await prepareGuardedLaunch({ ...linked, context: { ...linked.context, role: 'implementer' } }), { refusal: 'mount_unsafe' });
  assert.deepEqual(await readdir(outside), [], 'nothing made through the link');
  const linkedReading = await pinnedE2eLaunch(env.home, 'review', bwrap);
  await symlink(outside, join(linkedReading.worktree, '.agents'));
  const allowed = await prepareGuardedLaunch(linkedReading);
  assert.ok('scratch' in allowed);
  await allowed.dispose();
  for (const launch of [writing, reading, linked, linkedReading]) {
    unseal(launch.root);
  }
});

// A workflow job in MR preparation, its flow text (MR text), last (last review, its when given), commit;
// the checkpoint's cursor active at the MR text step; dispatch's gate at the MR text's boundary, its
// transitions, the checkpoint, and a last review's record and unified result written as one that ran.
async function atLastReview(when: object): Promise<{ gate: () => Promise<{ go: boolean; wait?: string; attempt?: { startedAt: string } }>; checkpoint: () => Promise<WorkflowCheckpointV1>; transitions: string[]; reviewed: (pass: boolean, started?: string) => Promise<void> }> {
  const state = await tempDir();
  const jobs = new JobStore(state);
  const at = '2026-12-14T10:00:00.000Z';
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', base_commit: null, target_commit: null, worktree: '/work/app', prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false,
    state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: at, updated_at: at, mr: null, engine: 'workflow',
  } as unknown as Job;
  const template = {
    schema_version: 1, id: 'lr', facts: ['last_review_configured'], limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' }, builtin: { kind: 'builtin', handler: 'builtin' } }, actions: { text: { executor: 'claude', handler: 'mr_text' }, last: { executor: 'claude', handler: 'last_review' }, commit: { executor: 'builtin', handler: 'commit' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'text', executor: 'claude', action: 'text' }, { id: 'last', executor: 'claude', action: 'last', when }, { id: 'commit', executor: 'builtin', action: 'commit' }] },
  };
  const dir = jobs.dir('app', 'T-1');
  const payload = { schema_version: 1, template_id: 'lr', workflow: buildWorkflow('lr', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, skill_pins: {} } as WorkflowSnapshotV1;
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  await jobs.write(job);
  await mkdir(jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  const store = new WorkflowCheckpointStore(dir, job, new Redactor({ cwd: dir, env: {}, secrets: [] }));
  const atText = { stepId: 'text', attempt: null, iterations: 0, edgeUses: {} };
  await store.initialize(atText, { facts: { last_review_configured: true }, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} } as never);
  await store.beginAttempt(atText, at, []);
  const transitions: string[] = [];
  const ports = {
    store: {
      jobs, job: async (workspace: string, ticket: string) => (await jobs.read(workspace, ticket))!,
      transition: async (current: Job, to: Job['state'], action: string, error?: { code: string; message: string }) => {
        transitions.push(`${to} ${action} ${error?.code}`);
        const next = { ...current, state: to, ...(error !== undefined ? { error } : {}) } as Job;
        await jobs.write(next);
        return next;
      },
    },
    locks: { locked: <T>(work: () => Promise<T>) => work(), gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() },
    settings: { config: { stateDir: state, review: true, gate: { on: false } }, resolve: async () => ({ name: 'app', lastReviewSkill: '/skills/last' }) },
  } as never;
  after(() => held.held.release());
  return {
    // The MR text valid (its turn ended), unpublished: its pass is the boundary's, no result to bind.
    gate: async () => new WorkflowSteps(ports).gate((await jobs.read('app', 'T-1')) ?? job, 'mr_text', { status: 'pass', unpublished: true }, { expect: ['commit'] }),
    checkpoint: async () => (await store.load())!,
    transitions,
    // A review that ran, started now (after the attempt the gate began) unless started is given.
    reviewed: async (pass, started = new Date().toISOString()) => {
      const ended = { usage: null, model: null, startedAt: started, endedAt: started };
      await jobs.writeLastReview('app', 'T-1', 1, pass ? { reviewer: 'claude', summary: 'Fine.', comments: [], dropped: 0, skill: null, cost_usd: null, model: null, started_at: started, ended_at: started }
        : { reviewer: 'claude', error: 'It broke.', timed_out: false, skill: null, started_at: started, ended_at: started });
      await recordLastReview(jobs, job, 1, (pass ? { ok: true, output: { summary: 'Fine.', comments: [] }, ...ended } : { ok: false, message: 'It broke.', ...ended }) as never, { reviewModel: undefined, reviewEffort: undefined } as never);
    },
  };
}

test('an eligible last_review step dispatch reaches: the boundary waits and launches the review (no stop), and only its pass lets the step pass', async () => {
  const at = await atLastReview({ result: 'text', status: 'pass' });
  const waiting = await at.gate();
  assert.deepEqual([waiting.go, waiting.wait, at.transitions], [false, 'last_review', []], 'wait: the boundary launches the review');
  const checkpoint = await at.checkpoint();
  assert.equal(checkpoint.position.stepId, 'last', 'dispatch itself is at the last review, its attempt begun');
  assert.equal(checkpoint.results.last, undefined);
  // The review ran and passed: the next gate passes the step and goes on to the commit.
  await at.reviewed(true);
  const passed = await at.gate();
  assert.equal(passed.go, true);
  assert.equal((await at.checkpoint()).results.last?.status, 'pass');
  assert.equal((await at.checkpoint()).position.stepId, 'commit');
  assert.deepEqual(at.transitions, []);
});

test('a last_review step dispatch finds ineligible is skipped by dispatch\'s own rules: no wait, no launch, the flow goes on to the commit', async () => {
  const at = await atLastReview({ result: 'text', status: 'fail' });
  const answer = await at.gate();
  assert.deepEqual([answer.go, answer.wait], [true, undefined]);
  assert.equal((await at.checkpoint()).results.last, undefined, 'skipped: no result');
  assert.equal((await at.checkpoint()).position.stepId, 'commit');
  assert.deepEqual(at.transitions, []);
});

test('a last_review step with no launched review never passes: each gate waits again and stops with nothing; a review that ran and failed is the classic stop', async () => {
  const at = await atLastReview({ fact: 'last_review_configured', equals: true });
  for (let round = 0; round < 2; round += 1) {
    const answer = await at.gate();
    assert.deepEqual([answer.go, answer.wait], [false, 'last_review'], `round ${round}`);
    assert.notEqual((await at.checkpoint()).results.last?.status, 'pass');
  }
  assert.deepEqual(at.transitions, [], 'never last_review_failed for a review nobody launched');
  await at.reviewed(false);
  const failed = await at.gate();
  assert.equal(failed.go, false);
  assert.deepEqual(at.transitions, ['needs_human mr_turn_end last_review_failed']);
  assert.notEqual((await at.checkpoint()).results.last?.status, 'pass');
});

test('a last review record from before the last_review attempt dispatch began is no result for it: the gate waits again (a fresh review launches), never passes on it', async () => {
  const at = await atLastReview({ fact: 'last_review_configured', equals: true });
  assert.equal((await at.gate()).wait, 'last_review');
  const begun = (await at.checkpoint()).attempts[(await at.checkpoint()).position.attempt!]!.startedAt;
  // A passing record of a review that started before this attempt (an earlier attempt's, or a repeated step's).
  await at.reviewed(true, '2026-01-01T00:00:00.000Z');
  const again = await at.gate();
  assert.deepEqual([again.go, again.wait, again.attempt?.startedAt], [false, 'last_review', begun]);
  assert.notEqual((await at.checkpoint()).results.last?.status, 'pass');
  // The review of this attempt passes it.
  await at.reviewed(true);
  assert.equal((await at.gate()).go, true);
  assert.equal((await at.checkpoint()).results.last?.status, 'pass');
});

test('LastReviewStep on a workflow run: no launch before dispatch reaches the step; reached, a launch even without last_review_skill on a pin-bearing job, none on a pinless one; a record from before the attempt is replaced, one since it is kept', async () => {
  const state = await tempDir();
  const jobs = new JobStore(state);
  const at = '2026-12-14T10:00:00.000Z';
  const job = { workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', iteration: 1, created_at: at, updated_at: at, worktree: state, engine: 'workflow', state: 'preparing_mr' } as unknown as Job;
  const write = async (pins: object | undefined): Promise<void> => {
    const template = { schema_version: 1, id: 'lr', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { last: { executor: 'claude', handler: 'last_review' } } }, flow: { id: 'root', kind: 'sequential', children: [{ id: 'last', executor: 'claude', action: 'last' }] } };
    const payload = { schema_version: 1, template_id: 'lr', workflow: buildWorkflow('lr', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, ...(pins === undefined ? {} : { skill_pins: pins }) } as WorkflowSnapshotV1;
    await writeWorkflowSnapshot(jobs.dir('app', 'T-1'), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  };
  await mkdir(jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  const step = new LastReviewStep({
    store: { jobs, job: async () => job, transition: async (current: Job) => current }, locks: { locked: <T>(work: () => Promise<T>) => work() }, sessions: { afterSession: async () => undefined },
    runner: { runnerJob: () => undefined }, stop: { isStopping: () => false },
    settings: { config: { stateDir: state, reviewModel: undefined, reviewMaxTurns: 1, claudePath: '/nonexistent/claude', sandbox: undefined }, resolve: async () => ({ name: 'app', workCheckout: state }) },
  } as never);
  const holds = async (reached?: string): Promise<boolean> => {
    const held = await step.holds(job, async () => undefined, true, reached);
    await step.stopAll(); // the launched run cancelled: its end is never applied
    return held;
  };
  await write({});
  assert.equal(await holds(undefined), false, 'not reached: nothing starts, the setting or not');
  assert.equal(await holds(at), true, 'reached on a pin-bearing job without the setting: the review starts, MR preparation waits');
  await write(undefined);
  assert.equal(await holds(at), false, 'a pinless job without last_review_skill: nothing starts (MR preparation stops, naming it)');
  await write({});
  await jobs.writeLastReview('app', 'T-1', 1, { reviewer: 'claude', summary: 'Fine.', comments: [], dropped: 0, skill: null, cost_usd: null, model: null, started_at: '2026-12-14T09:00:00.000Z', ended_at: '2026-12-14T09:00:00.000Z' });
  assert.equal(await holds(at), true, 'a record from before the attempt: a fresh review starts');
  await jobs.writeLastReview('app', 'T-1', 1, { reviewer: 'claude', summary: 'Fine.', comments: [], dropped: 0, skill: null, cost_usd: null, model: null, started_at: '2026-12-14T10:01:00.000Z', ended_at: '2026-12-14T10:02:00.000Z' });
  assert.equal(await holds(at), false, 'a record since the attempt: no second run');
});

test('a pin-bearing job: the last review reviews by its pinned skills or, without any, by the Task and the rules; Start, a fresh Resume and a Fix carry no /implement', () => {
  const input = { ticket: 'T-1', iteration: 2, task: 'The task.', patch: Buffer.from('+a\n'), patchTruncated: false };
  const legacy = lastReviewPrompt({ ...input, method: { text: 'The method.', omitted: [] } });
  assert.ok(legacy.includes('<review_method>\nThe method.\n</review_method>') && legacy.includes('the way the review method below says'));
  const none = lastReviewPrompt({ ...input, method: { pinned: 0 } });
  assert.ok(!none.includes('<review_method>') && none.split('\n')[2] === NO_SKILL_REVIEW_LINE, none);
  assert.equal(none.split('\n')[3], '- Do not spawn sub-agents and ask nothing.', 'no method to read instead');
  assert.equal(NO_SKILL_REVIEW_LINE, 'Review the Patch and changed files against the Task and repository rules. Give concrete advice anchored to lines on the Patch\'s added side.');
  const pinned = lastReviewPrompt({ ...input, method: { pinned: 2 } });
  assert.ok(!pinned.includes('<review_method>') && pinned.split('\n')[2] === PINNED_REVIEW_LINE, pinned);
  assert.ok(pinned.split('\n')[3]!.includes('Where a skill says to run a command'));
  assert.equal(firstPrompt('T-1', [], []), '.software-factory/T-1.md');
  assert.equal(firstPrompt('T-1', []), '/implement .software-factory/T-1.md', 'classic: its default');
  assert.equal(implementCommand('T-1', [], 3), '.software-factory/T-1.md Fix 3');
});

test('a job\'s command follows the skills its start recorded for the step of the turn: /implement where that step\'s list has implement, else the Task file\'s path alone', async () => {
  const root = await tempDir();
  const commands = async (steps: Record<string, string[]>): Promise<string[]> => {
    const events = join(root, 'events.jsonl');
    await writeFile(events, `${JSON.stringify({ type: 'skills', versions: { implement: 'implement-1', tdd: 'tdd-1' }, steps })}\n`);
    const skills = await jobSkills(root, events);
    return [firstPrompt('T-1', [], turnSkills(skills, 'implement')), implementCommand('T-1', turnSkills(skills, 'fix'), 3)];
  };
  const [path, command] = ['.software-factory/T-1.md', '/implement .software-factory/T-1.md'];
  assert.deepEqual(await commands({ implement: ['implement', 'tdd'], fix: ['implement'] }), [command, `${command} Fix 3`]);
  assert.deepEqual(await commands({ implement: ['implement'], fix: ['tdd'] }), [command, `${path} Fix 3`]);
  assert.deepEqual(await commands({ implement: ['tdd'], fix: ['implement'] }), [path, `${command} Fix 3`]);
  assert.deepEqual(await commands({}), [path, `${path} Fix 3`]);
});

test('Start and Fix of a real job each take the command from their own step\'s skills: implement chosen at Implement and not at Fix', async () => {
  const env = await newEnv('launch-step-command');
  const repo = await newRepo(env, 'launch-step-command-repo', false);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  fix: {skills: []}\n');
  await putTask(env, repo, 'C-1', 'Commands');
  await script(env, [{ write: { 'README.md': 'one\n' } }, { write: { 'README.md': 'two\n' } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'C-1' });
    await waitFor(served, 'C-1', 'awaiting_review', 1);
    await call(served, 'request_fix', { workspace: 'app', ticket: 'C-1', content: '1. README.md: again.' });
    await waitFor(served, 'C-1', 'awaiting_review', 2);
  } finally {
    await stop(served);
  }
  assert.deepEqual((await fakeLog(env)).map((run) => run.prompt.split('\n')[0]), ['/implement .software-factory/C-1.md', '.software-factory/C-1.md Fix 1']);
});

test('the skill hold publishes its native stop (Restart or Abort, ungrouped, no request); it is no held step and every routed command is refused before dispatch', async () => {
  const transitions: Array<{ to: string; action: string; error: unknown }> = [];
  const ports = { store: { transition: async (job: Job, to: string, action: string, error: unknown) => {
    transitions.push({ to, action, error });
    return job;
  } }, locks: {}, settings: { config: {} } } as never;
  const job = { workspace: 'app', ticket: 'T-1', state: 'working' } as Job;
  assert.equal(await publishHold(ports, job, { ok: false, hold: skillHold() }, { action: 'publish' }), true);
  assert.deepEqual(await heldError(ports, job, skillHold()), { code: SKILL_UNAVAILABLE, message: SKILL_UNAVAILABLE_MESSAGE });
  assert.deepEqual(transitions, [{ to: 'needs_human', action: 'publish', error: { code: 'skill_unavailable', message: 'A skill pinned to this job is missing or corrupt. Restart with the current selection, or abort.' } }]);
  const held = { state: 'needs_human', error: { code: SKILL_UNAVAILABLE, message: SKILL_UNAVAILABLE_MESSAGE } } as Job;
  assert.equal(atHeldStep(held), false);
  assert.equal(skillHeld(held), true);
  assert.equal(skillHeld({ ...held, state: 'aborted' }), false);
  assert.deepEqual([STOPS.skill_unavailable.kind, STOPS.skill_unavailable.group, STOPS.skill_unavailable.actions.map((action) => action.id)], ['error', null, ['restart', 'abort']]);
  assert.equal(canonicalStop(SKILL_UNAVAILABLE, SKILL_UNAVAILABLE_MESSAGE, new Date()), 'skill_unavailable');
  const source = await readFile(new URL('../../web/stop-words.ts', import.meta.url), 'utf8');
  const entry = /^ {2}skill_unavailable: \{\n {4}reason: '([^']+)', button: \(\) => '([^']+)',\n {4}sentence: \(\) => '([^']+)',$/m.exec(source);
  assert.ok(entry !== null, 'web/stop-words.ts has the skill hold\'s words');
  assert.deepEqual(entry.slice(1), [SKILL_UNAVAILABLE_REASON, SKILL_UNAVAILABLE_BUTTON, SKILL_UNAVAILABLE_MESSAGE.replace('this job', 'this ticket')]);
  assert.deepEqual([SKILL_UNAVAILABLE_REASON, SKILL_UNAVAILABLE_BUTTON], ['Pinned skill unavailable', 'Open the job']);
  // Every command a runner applies is refused at the hold, before the workflow routes it.
  const applied: string[] = [];
  const work = { apply: async (request: { kind: string }) => applied.push(request.kind), resume: async () => undefined } as never;
  const dispatch = new WorkflowDispatch(work, { firstTurn: async () => applied.push('firstTurn'), checkResume: async () => undefined, checkSend: async () => undefined, command: async () => ({ kind: 'fallback' }) } as never, async () => ({ ...held, workspace: 'app', ticket: 'T-1', engine: 'workflow' }) as Job);
  for (const request of [{ kind: 'say', message: 'Go on.' }, { kind: 'retry' }, { kind: 'accept' }, { kind: 'resume', message: '' }, { kind: 'turn', prompt: 'x' }] as const) {
    await assert.rejects(dispatch.apply(request), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && /restart the job with the current selection, or abort it/.test(error.message), request.kind);
  }
  assert.deepEqual(applied, []);
});
