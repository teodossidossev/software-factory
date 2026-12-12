// SF-364: the fake Claude CLI of the tests exits when its test is gone. Started the way the harness
// points the CLI at it (FAKE, the built test/support/fake-claude.js), with a turn held on a waitFile
// that never comes: a removed HOME folder or an exited parent ends it with code 1 within 2 seconds;
// a waitFile that arrives while its parent and HOME are there still runs the turn. Every process a
// test starts is killed after it, whether its assertions passed or not.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { FAKE, temp } from './support/harness.js';

const USER_LINE = `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'the prompt' }] } })}\n`;
const EXIT_MS = 2_000;

// A fresh HOME holding one Implementer turn held on a waitFile; the fake writes its pid to "started"
// as the prompt arrives.
async function fakeHome(name: string): Promise<string> {
  const home = join(temp, name);
  await rm(home, { recursive: true, force: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'fake-claude.json'), JSON.stringify({ turns: [{ text: 'the report', waitFile: 'released', startFile: 'started' }] }));
  return home;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Polls until the check holds or the time is up; true when it held.
async function pollUntil(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(20);
  }
  return true;
}

const vanished = (error: unknown): boolean => ['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '');

// Whether the process is gone: no such pid (also when it is reaped while its proc entry is read),
// or a zombie its new parent has not reaped yet.
function gone(pid: number): boolean {
  let stat: string;
  try {
    process.kill(pid, 0);
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (vanished(error)) {
      return true;
    }
    throw error;
  }
  return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
}

// SIGKILL to a pid, or to a process group when negative; one that already ended is fine.
function kill(target: number): void {
  try {
    process.kill(target, 'SIGKILL');
  } catch (error) {
    if (!vanished(error)) {
      throw error;
    }
  }
}

// Kills the pid after the test, whatever its outcome.
function killAfter(t: TestContext, pid: () => number | undefined): void {
  t.after(() => {
    const target = pid();
    if (target !== undefined) {
      kill(target);
    }
  });
}

// The fake started directly with HOME and cwd at home, killed after the test; resolves its exit code.
function startFake(t: TestContext, home: string): { fake: ChildProcess; exited: Promise<number | null>; stdout: () => string } {
  const fake = spawn(process.execPath, [FAKE], { cwd: home, env: { HOME: home, PATH: process.env.PATH ?? '' }, stdio: ['pipe', 'pipe', 'ignore'] });
  killAfter(t, () => (fake.exitCode === null && fake.signalCode === null ? fake.pid : undefined));
  let output = '';
  fake.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => fake.on('exit', (code) => resolve(code)));
  return { fake, exited, stdout: () => output };
}

// The exit code within ms (EXIT_MS by default), or 'still running'.
const within = (exited: Promise<number | null>, ms = EXIT_MS): Promise<number | null | 'still running'> =>
  Promise.race([exited, sleep(ms).then(() => 'still running' as const)]);

for (const input of ['open', 'closed'] as const) {
  test(`a fake whose HOME folder is removed while it waits for its waitFile (input ${input}) exits within 2 seconds, with code 1`, async (t) => {
    const home = await fakeHome(`home-removed-${input}`);
    const { fake, exited } = startFake(t, home);
    fake.stdin?.write(USER_LINE);
    assert.ok(await pollUntil(() => existsSync(join(home, 'started')), 10_000), 'the fake took the prompt');
    if (input === 'closed') {
      fake.stdin?.end();
    }
    await sleep(200);
    assert.equal(fake.exitCode, null, 'the fake waits for its waitFile while HOME is there');
    await rm(home, { recursive: true, force: true });
    assert.equal(await within(exited), 1);
  });
}

type ParentExit = 'at once' | 'once the fake took the prompt';

// The parent: starts the fake, gives it the prompt, prints its pid and exits, so the fake's parent
// changes and its input closes, as when a test's runner exits. 'at once': it exits as soon as the
// prompt is written, and the fake starts 300 ms later (through sh, which execs it), so the parent is
// gone before the fake reads its parent. 'once the fake took the prompt': it exits once the fake
// waits for its waitFile. The fake's stdout is ignored, or with 'piped' Node's 'pipe' (a socket
// pair) that the parent holds.
const PARENT_SCRIPT = [
  "const { spawn } = require('node:child_process');",
  "const { existsSync } = require('node:fs');",
  'const [fake, started, line, exits, output] = process.argv.slice(1);',
  "const [command, args] = exits === 'at once' ? ['/bin/sh', ['-c', 'sleep 0.3; exec \"$0\" \"$@\"', process.execPath, fake]] : [process.execPath, [fake]];",
  "const child = spawn(command, args, { stdio: ['pipe', output === 'piped' ? 'pipe' : 'ignore', 'ignore'] });",
  "process.stdout.write(`${child.pid}\\n`);",
  "child.stdin.write(line, () => exits === 'at once' && process.exit(0));",
  "if (exits !== 'at once') setInterval(() => existsSync(started) && process.exit(0), 20);",
].join('\n');

// The fake started through the parent, which runs in a process group of its own that the fake
// joins: killing the group after the test ends the fake too, even when the test fails before the
// fake's pid is known. Resolves the parent's exit code and the fake's pid once printed.
function startThroughParent(t: TestContext, home: string, exits: ParentExit): { parentExited: Promise<number | null>; fakePid: () => Promise<number> } {
  const parent = startGroup(t, home, process.execPath, ['--input-type=commonjs', '-e', PARENT_SCRIPT, FAKE, join(home, 'started'), USER_LINE, exits, 'ignored']);
  return { parentExited: parent.exited, fakePid: parent.fakePid };
}

// A process started in a session and process group of its own (detached), with HOME and cwd at
// home, whose group is SIGKILLed after the test, whatever its outcome. The fake's pid is the first
// line of its stdout; printed() is all of it.
function startGroup(t: TestContext, home: string, command: string, args: string[]): { exited: Promise<number | null>; fakePid: () => Promise<number>; printed: () => string } {
  const child = spawn(command, args, { cwd: home, env: { HOME: home, PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  const group = child.pid;
  killAfter(t, () => (group === undefined ? undefined : -group));
  let printed = '';
  child.stdout?.on('data', (chunk: Buffer) => (printed += chunk.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const fakePid = async (): Promise<number> => {
    assert.ok(await pollUntil(() => /^\d+\n/.test(printed), 10_000), 'the parent started the fake');
    return Number(printed.split('\n')[0]);
  };
  return { exited, fakePid, printed: () => printed };
}

// A subreaper in the fake's own session (python3, prctl PR_SET_CHILD_SUBREAPER): it leads the
// session, starts the parent ('at once', the fake's stdout piped to the parent) in it, and reaps
// every orphan of its own, printing "reaped <pid> <exit code>" for each (minus the signal for a
// killed one), until none is left; exit 3 when it cannot become a subreaper.
const SUBREAPER_SCRIPT = [
  'import ctypes, os, subprocess, sys',
  'if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:',
  '    sys.exit(3)',
  'subprocess.Popen(sys.argv[1:])',
  'while True:',
  '    try:',
  '        pid, status = os.wait()',
  '    except ChildProcessError:',
  '        break',
  '    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)',
  "    print(f'reaped {pid} {code}', flush=True)",
].join('\n');

const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const noPython = python.error !== undefined || python.status !== 0 ? 'python3 is not available: no subreaper can be started here' : false;

test('a fake whose parent exits while it waits for its waitFile exits within 2 seconds', async (t) => {
  const home = await fakeHome('parent-exited');
  const { parentExited, fakePid } = startThroughParent(t, home, 'once the fake took the prompt');
  const pid = await fakePid();
  assert.equal(await within(parentExited, 10_000), 0, 'the parent exits once the fake took the prompt');
  assert.equal(await readFile(join(home, 'started'), 'utf8'), String(pid));
  assert.ok(await pollUntil(() => gone(pid), EXIT_MS), 'the fake exits within 2 seconds of its parent');
  assert.ok(existsSync(home), 'HOME is still there: the changed parent alone ended the fake');
});

test('a fake whose parent exited before the fake started exits within 2 seconds of taking its prompt', async (t) => {
  const home = await fakeHome('parent-exited-at-once');
  const started = join(home, 'started');
  const { parentExited, fakePid } = startThroughParent(t, home, 'at once');
  const pid = await fakePid();
  assert.equal(await within(parentExited, 10_000), 0, 'the parent exits at once');
  assert.ok(!existsSync(started), 'the parent exited before the fake took the prompt');
  assert.ok(await pollUntil(() => existsSync(started), 10_000), 'the fake took the prompt');
  assert.equal(await readFile(started, 'utf8'), String(pid));
  assert.ok(await pollUntil(() => gone(pid), EXIT_MS), 'the fake exits within 2 seconds of taking its prompt');
  assert.ok(existsSync(home), 'HOME is still there: the exited parent alone ended the fake');
});

// The parent exits before the fake starts and the subreaper, in the fake's session, adopts it: the
// fake takes the subreaper for its starter, and only its closed output tells that its test is gone.
test('a fake adopted by a subreaper of its own session before it started exits within 2 seconds of taking its prompt', { skip: noPython }, async (t) => {
  const home = await fakeHome('parent-exited-subreaper');
  const started = join(home, 'started');
  const subreaper = startGroup(t, home, 'python3', ['-c', SUBREAPER_SCRIPT, process.execPath, '--input-type=commonjs', '-e', PARENT_SCRIPT, FAKE, started, USER_LINE, 'at once', 'piped']);
  const pid = await subreaper.fakePid();
  assert.ok(await pollUntil(() => subreaper.printed().split('\n').length > 2, 10_000), 'the subreaper reaped the parent');
  assert.ok(!existsSync(started), 'the parent exited before the fake took the prompt');
  assert.ok(await pollUntil(() => existsSync(started), 10_000), 'the fake took the prompt');
  assert.equal(await readFile(started, 'utf8'), String(pid));
  assert.ok(await pollUntil(() => gone(pid), EXIT_MS), 'the fake exits within 2 seconds of taking its prompt');
  assert.equal(await within(subreaper.exited, 10_000), 0, 'the subreaper ends once it has reaped every orphan');
  assert.ok(subreaper.printed().includes(`reaped ${pid} 1\n`), `the subreaper adopted the fake, which exited with code 1: ${subreaper.printed()}`);
  assert.ok(existsSync(home), 'HOME is still there: the exited parent alone ended the fake');
});

for (const input of ['open', 'closed'] as const) {
  test(`a waitFile that arrives while the parent and HOME are there runs the turn (input ${input})`, async (t) => {
    const home = await fakeHome(`released-${input}`);
    const { fake, exited, stdout } = startFake(t, home);
    fake.stdin?.write(USER_LINE);
    assert.ok(await pollUntil(() => existsSync(join(home, 'started')), 10_000), 'the fake took the prompt');
    if (input === 'closed') {
      fake.stdin?.end();
    }
    await sleep(200);
    assert.equal(fake.exitCode, null, 'the fake waits for its waitFile');
    assert.ok(!stdout().includes('"type":"result"'), stdout());
    await writeFile(join(home, 'released'), '');
    assert.ok(await pollUntil(() => stdout().includes('"type":"result"'), 10_000), stdout());
    assert.ok(stdout().includes('the report'), stdout());
    fake.stdin?.end();
    assert.equal(await within(exited), 0);
  });
}
