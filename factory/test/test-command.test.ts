// The workspace's test command (SF-128, src/test-command.ts): the run in a real bubblewrap sandbox
// (pass, fail, a timeout (also under the job's path denials, SF-152) and an abort that leave no
// process, a parent killed with SIGKILL that leaves none either and nothing of its private /tmp on
// the host, the path denials hidden, no SF_* variable, no network but loopback, exit 127, the capped
// tail), the limit by the clock across a suspend (SF-152), and the text the factory makes of a run.
// The sandbox tests skip where the real bubblewrap cannot start (bubblewrapStarts,
// test/support/harness.ts); nothing here runs the command outside one, but the suspend test, which
// runs its sleep in the harness's fake bwrap there.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testHeapMb } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { saveRegistry } from '../src/registry.js';
import { pathDenials } from '../src/sandbox-denials.js';
import {
  bwrapArgs, checksLine, configChangedReason, configFingerprint, durationText, firstChange, HeapWatch, hiddenMounts, inlineCommand, KeptOutput, lastLines, MAX_TESTS_OUTPUT_BYTES, MAX_TESTS_OUTPUT_HEAD_BYTES, NODE_HEAP_REASON, nodeOptions, reusableRun, runTestCommand, testEnvironment,
  type TestsRecord, testsFixContent, WATCHED_PATH_UNSAFE, watchedPaths,
} from '../src/test-command.js';

const SELF = fileURLToPath(import.meta.url);
// The child mode of the SIGKILL test: this file runs one command and waits.
const CHILD = 'SF_TEST_COMMAND_CHILD';

// The pids of the processes whose argv is exactly argv.
async function processesOf(argv: string[]): Promise<number[]> {
  const wanted = `${argv.join('\0')}\0`;
  const pids: number[] = [];
  for (const name of await readdir('/proc')) {
    if (/^\d+$/.test(name) && (await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')) === wanted) {
      pids.push(Number(name));
    }
  }
  return pids;
}

// Waits until test is true, polling; fails after ms.
async function until(test: () => Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// The paths named name under the host's /tmp and temporary directory: a file the run wrote to its
// own /tmp must be in none of them.
function hostCopies(name: string): string[] {
  const found = spawnSync('find', ['/tmp', tmpdir(), '-name', name], { encoding: 'utf8' }).stdout;
  return [...new Set(found.split('\n').filter((line) => line !== ''))];
}

// A sleep only this test starts: its argv names a duration nobody else uses.
const uniqueSleep = (): string[] => ['sleep', String(9_000_000 + Math.floor(Math.random() * 999_999))];

if (process.env[CHILD] !== undefined) {
  // The child: runs the command in its worktree until it is killed.
  const { command, cwd } = JSON.parse(process.env[CHILD]) as { command: string; cwd: string };
  await runTestCommand({ command, cwd, hidden: [], timeoutMs: 600_000, signal: new AbortController().signal });
} else {
  // Imported here, not above: the harness registers before and after hooks, which the child above
  // (a plain node run killed with SIGKILL) must not run.
  const harness = await import('./support/harness.js');
  const { BWRAP_CANNOT_START, bubblewrapStarts } = harness;
  harness.wholeFlow();
  // The tests that run the command in the real bubblewrap: skipped where it cannot start (inside
  // another sandbox).
  const sandboxTest = (name: string, body: () => Promise<void>): void => {
    test(name, { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, body);
  };
  let root: string;
  let worktree: string;

  before(async () => {
    // Outside /tmp, so the private /tmp of a run does not hide it: the hidden mounts must.
    root = await realpath(await mkdtemp(join(dirname(SELF), '.sf128-')));
    worktree = join(root, 'worktree');
    await mkdir(worktree);
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const run = (command: string, extra: Partial<Parameters<typeof runTestCommand>[0]> = {}) =>
    runTestCommand({ command, cwd: worktree, hidden: [], timeoutMs: 60_000, signal: new AbortController().signal, ...extra });

  const recordOf = async (command: string, extra: Partial<Parameters<typeof runTestCommand>[0]> = {}): Promise<TestsRecord> => {
    const result = await run(command, extra);
    assert.equal(result.aborted, false);
    return (result as { record: TestsRecord }).record;
  };

  sandboxTest('a command that exits 0 passed, in the worktree, with its output', async () => {
    const record = await recordOf('pwd; echo out; echo err >&2; touch made.txt');
    assert.equal(record.outcome, 'passed');
    assert.equal(record.exit_code, 0);
    assert.equal(record.timed_out, false);
    assert.equal(record.output, `${worktree}\nout\nerr\n`);
    assert.equal(record.output_truncated, false);
    assert.ok(record.duration_ms >= 0 && Date.parse(record.ended_at) >= Date.parse(record.started_at));
    assert.ok((await stat(join(worktree, 'made.txt'))).isFile());
  });

  // A worktree of its own, linked to Git by a .git file as a job's is.
  const freshWorktree = async (name: string): Promise<string> => {
    const dir = join(root, name);
    await mkdir(dir);
    await writeFile(join(dir, '.git'), 'gitdir: /nowhere/.git/worktrees/x\n');
    return dir;
  };
  // The environment of a run in the real bubblewrap where it starts, else in the harness's fake one
  // (an exec of the command, no sandbox): the fingerprint is the runner's, not the sandbox's.
  const anyBwrap = (): NodeJS.ProcessEnv => (bubblewrapStarts() ? process.env : { PATH: `${harness.fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`, HOME: root });
  const fakeBwrap = (): NodeJS.ProcessEnv => ({ PATH: `${harness.fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`, HOME: root });

  sandboxTest("the worktree's .git is read-only in the sandbox: writing it fails, and the run is as before", async () => {
    const own = await freshWorktree('git-read-only');
    const record = await recordOf("if echo 'gitdir: /tmp/evil' > .git 2>err.txt; then echo WROTE; exit 1; fi; cat err.txt; touch dist.txt", { cwd: own });
    assert.equal(record.outcome, 'passed', record.output);
    assert.match(record.output, /Read-only file system/u);
    assert.equal(await readFile(join(own, '.git'), 'utf8'), 'gitdir: /nowhere/.git/worktrees/x\n');
    assert.ok((await stat(join(own, 'dist.txt'))).isFile());
  });

  sandboxTest('a run in a folder without .git still runs', async () => {
    const record = await recordOf('echo ok');
    assert.deepEqual([record.outcome, record.output], ['passed', 'ok\n']);
  });

  for (const [what, command, changed] of [
    ['creates .claude/settings.json', 'mkdir -p .claude && echo \'{"hooks":{}}\' > .claude/settings.json', '.claude'],
    ['creates .mcp.json', 'echo {} > .mcp.json', '.mcp.json'],
    ['creates .codex/config.toml', 'mkdir .codex && echo x > .codex/config.toml', '.codex'],
  ] as const) {
    test(`a run that exits 0 but ${what} failed, with the reason`, async () => {
      const own = await freshWorktree(`config-${changed}`);
      const record = await recordOf(`${command}; echo done`, { cwd: own, env: anyBwrap() });
      assert.deepEqual([record.outcome, record.exit_code, record.reason], ['failed', 0, configChangedReason(changed)], record.output);
      assert.equal(record.reason, `the test run changed ${changed}: the factory does not let a test run change .git, .claude, .mcp.json or .codex`);
      assert.equal(record.output, 'done\n');
      assert.ok(testsFixContent(record).includes(`It exited with 0. It failed because the test run changed ${changed}: the factory`), testsFixContent(record));
      assert.equal(checksLine(record, 'tests'), '- Tests: failed.');
      // Nothing is put back.
      assert.equal(existsSync(join(own, changed)), true);
    });
  }

  test('a run where a watched path (.git, .claude, .mcp.json, .codex) is a link does not start and failed, naming it', async () => {
    for (const name of ['.git', '.claude', '.mcp.json', '.codex']) {
      const own = await freshWorktree(`linked${name}`);
      await mkdir(join(own, 'innocent'));
      await rm(join(own, '.git'));
      await writeFile(join(own, 'git-file'), 'gitdir: /nowhere\n');
      await symlink(name === '.git' ? 'git-file' : 'innocent', join(own, name));
      const record = await recordOf('touch ran.txt', { cwd: own, env: anyBwrap() });
      assert.deepEqual([record.outcome, record.exit_code, record.timed_out, record.reason], ['failed', null, false, `the test run did not start: ${name} is a link`]);
      assert.equal(existsSync(join(own, 'ran.txt')), false);
      assert.equal(checksLine(record, 'tests'), '- Tests: failed.');
    }
  });

  test('watchedPaths: the four paths, absolute; nothing is made for a missing one', async () => {
    const own = join(root, 'watched');
    await mkdir(own);
    assert.deepEqual(await watchedPaths(own), ['.git', '.claude', '.mcp.json', '.codex'].map((name) => join(own, name)));
    assert.deepEqual(await readdir(own), []);
    // A link that leads nowhere (or a loop) cannot be denied: refused, for each watched path, .git too.
    for (const name of ['.git', '.claude', '.mcp.json', '.codex']) {
      const dangling = join(root, `watched-dangling${name}`);
      await mkdir(dangling);
      await symlink(join(dangling, 'nowhere'), join(dangling, name));
      await assert.rejects(watchedPaths(dangling), (error: { code?: string; message?: string }) => error.code === WATCHED_PATH_UNSAFE && error.message!.includes(join(dangling, name)));
    }
  });

  test('a run that changes .git (no sandbox holds it here: the fake bwrap) failed, whatever its exit', async () => {
    const own = await freshWorktree('git-changed');
    const record = await recordOf("echo 'gitdir: /tmp/evil' > .git; exit 3", { cwd: own, env: fakeBwrap() });
    assert.deepEqual([record.outcome, record.exit_code, record.reason], ['failed', 3, configChangedReason('.git')]);
    // Nothing is put back.
    assert.equal(await readFile(join(own, '.git'), 'utf8'), 'gitdir: /tmp/evil\n');
  });

  test('a run that changes nothing of the agent configuration is as before, writing dist/, caches and coverage', async () => {
    const own = await freshWorktree('unchanged');
    await mkdir(join(own, '.claude'));
    await writeFile(join(own, '.claude', 'settings.json'), '{}\n');
    const record = await recordOf('mkdir -p dist coverage node_modules/.cache && touch dist/a.js coverage/lcov.info node_modules/.cache/x && cat .claude/settings.json', { cwd: own, env: anyBwrap() });
    assert.deepEqual([record.outcome, record.exit_code, record.reason, record.output], ['passed', 0, undefined, '{}\n']);
  });

  test('the fingerprint of the agent configuration: absence counts, a file by size, mtime and content, a link followed only into the worktree, the first change by path', async () => {
    const own = await freshWorktree('fingerprint');
    const empty = await configFingerprint(own);
    assert.deepEqual([...empty.keys()], ['.git', '.claude', '.mcp.json', '.codex']);
    assert.deepEqual([empty.get('.claude'), empty.get('.mcp.json'), empty.get('.codex')], ['absent', 'absent', 'absent']);
    assert.match(empty.get('.git')!, /^file 34 \S+ [0-9a-f]{64}$/u);
    assert.equal(firstChange(empty, await configFingerprint(own)), undefined);

    await mkdir(join(own, '.claude', 'skills', 'x'), { recursive: true });
    await writeFile(join(own, '.claude', 'skills', 'x', 'SKILL.md'), 'one\n');
    const made = await configFingerprint(own);
    assert.equal(firstChange(empty, made), '.claude');
    assert.deepEqual([...made.keys()].filter((key) => key.startsWith('.claude')), ['.claude', '.claude/skills', '.claude/skills/x', '.claude/skills/x/SKILL.md']);

    // The same size and mtime, another content.
    const skill = join(own, '.claude', 'skills', 'x', 'SKILL.md');
    const { atime, mtime } = await stat(skill);
    await writeFile(skill, 'two\n');
    await utimes(skill, atime, mtime);
    assert.equal(firstChange(made, await configFingerprint(own)), '.claude/skills/x/SKILL.md');

    // A link: its target, and what it leads to in the worktree; one out of it by its target only.
    await mkdir(join(own, 'innocent'));
    await writeFile(join(own, 'innocent', 'servers.json'), '{}\n');
    await symlink('innocent/servers.json', join(own, '.mcp.json'));
    await symlink(dirname(root), join(own, '.codex'));
    const linked = await configFingerprint(own);
    assert.match(linked.get('.mcp.json')!, /^link innocent\/servers\.json file 3 /u);
    assert.equal(linked.get('.codex'), `link ${dirname(root)}`);
    await writeFile(join(own, 'innocent', 'servers.json'), '{"x":1}\n');
    assert.equal(firstChange(linked, await configFingerprint(own)), '.mcp.json');

    // An unreadable folder is a change of its own, never an error.
    if (process.getuid?.() !== 0) {
      const before = await configFingerprint(own);
      await chmod(join(own, '.claude', 'skills'), 0o000);
      try {
        const after = await configFingerprint(own);
        assert.equal(after.get('.claude/skills'), 'folder unreadable EACCES');
        assert.equal(firstChange(before, after), '.claude/skills');
      } finally {
        await chmod(join(own, '.claude', 'skills'), 0o755);
      }
    }
  });

  sandboxTest('a non-zero exit failed, with its exit code', async () => {
    const record = await recordOf('echo broken; exit 3');
    assert.equal(record.outcome, 'failed');
    assert.equal(record.exit_code, 3);
    assert.equal(record.output, 'broken\n');
  });

  sandboxTest('exit 127 (a command not found) and exit 126 are unavailable, never failed', async () => {
    const missing = await recordOf('no-such-command-sf128');
    assert.equal(missing.outcome, 'unavailable');
    assert.equal(missing.exit_code, 127);
    assert.equal(missing.reason, 'the command was not found (exit 127)');
    const denied = await recordOf('exit 126');
    assert.equal(denied.outcome, 'unavailable');
    assert.equal(denied.reason, 'the command could not be executed (exit 126)');
  });

  sandboxTest('a timeout fails the run and leaves no process of it', async () => {
    const sleep = uniqueSleep();
    const record = await recordOf(`echo before; ${sleep.join(' ')}`, { timeoutMs: 1000 });
    assert.equal(record.outcome, 'failed');
    assert.equal(record.timed_out, true);
    assert.equal(record.exit_code, null);
    assert.equal(record.output, 'before\n');
    await until(async () => (await processesOf(sleep)).length === 0, 'the sleep to end');
  });

  sandboxTest("a timeout under the job's path denials ends the run within seconds and leaves no process of it", async () => {
    const config = join(root, 'timeout-config');
    const state = join(root, 'timeout-state');
    const worktreeRoot = join(state, 'worktrees');
    const own = join(worktreeRoot, 'app', 'T-2');
    await mkdir(config, { recursive: true });
    await mkdir(join(state, 'jobs'), { recursive: true });
    await mkdir(own, { recursive: true });
    await writeFile(join(config, 'secrets.env'), 'GITHUB_TOKEN=sf152-secret-value\n');
    await writeFile(join(state, 'jobs', 'job.json'), '{}\n');
    const denials = await pathDenials({
      session: 'job', workspace: 'app', checkout: worktree, worktree: own, stateDir: state, worktreeRoot, configDir: config,
      env: { HOME: join(root, 'home'), SF_CONFIG_DIR: config },
    });
    // The state directory is denied whole (SF-336), its jobs/ with it.
    assert.ok(denials.sandbox.denyRead.includes(state), denials.sandbox.denyRead.join(' '));
    // A sleep of ten minutes only this test starts.
    const sleep = ['sleep', `600.${String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')}`];
    const started = Date.now();
    // The job's state is hidden (an empty folder) while the run sleeps past its limit.
    const record = await recordOf(`if [ -e '${join(state, 'jobs', 'job.json')}' ]; then echo JOBS; fi; echo before; ${sleep.join(' ')}`, {
      cwd: own, hidden: denials.sandbox.denyRead, timeoutMs: 2000,
    });
    assert.ok(Date.now() - started < 10_000, `the run took ${Date.now() - started} ms`);
    assert.deepEqual([record.outcome, record.timed_out, record.exit_code], ['failed', true, null]);
    assert.equal(record.output, 'before\n');
    assert.ok(record.duration_ms >= 2000 && record.duration_ms < 10_000, String(record.duration_ms));
    assert.ok(testsFixContent(record).includes('It timed out after 2 s and was stopped.'), testsFixContent(record));
    await until(async () => (await processesOf(sleep)).length === 0, 'the sleep to end', 5000);
  });

  // SF-152's incident: the machine was suspended 30 s after the run started and resumed 7 hours
  // later; Node's timers stand still while it sleeps, so a timer of 30 minutes had not fired. The
  // clock here jumps 7 hours forward half a second into the run, as the clock does at a resume. The
  // limit is the runner's, not the sandbox's: where the real bubblewrap cannot start, the harness's
  // fake one (an exec of the command) runs it.
  test('a run the machine slept through past its limit ends within seconds of the resume as timed out, with no process left', async () => {
    const sleep = uniqueSleep();
    const slept = 7 * 60 * 60_000;
    const begun = Date.now();
    const now = (): number => Date.now() + (Date.now() - begun > 500 ? slept : 0);
    const env = bubblewrapStarts() ? process.env : { PATH: `${harness.fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`, HOME: root };
    const record = await recordOf(`echo before; ${sleep.join(' ')}`, { timeoutMs: 30 * 60_000, now, env });
    assert.ok(Date.now() - begun < 10_000, `the run took ${Date.now() - begun} ms`);
    assert.deepEqual([record.outcome, record.timed_out, record.exit_code, record.output], ['failed', true, null, 'before\n']);
    assert.ok(record.duration_ms >= slept, String(record.duration_ms));
    assert.ok(testsFixContent(record).includes('It timed out after 7 h and was stopped.'), testsFixContent(record));
    await until(async () => (await processesOf(sleep)).length === 0, 'the sleep to end', 5000);
  });

  test('the limit counts from the call, or from since: a preparation that took it all, or a limit already spent, does not start the sandbox and is timed out', async () => {
    const env = bubblewrapStarts() ? process.env : { PATH: `${harness.fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`, HOME: root };
    // The clock jumps the whole limit after its first reading (the record's start): the check
    // before the spawn finds the limit spent.
    let readings = 0;
    const now = (): number => Date.now() + (readings++ >= 1 ? 60_000 : 0);
    const prepared = await recordOf('touch prepared-past-limit', { timeoutMs: 60_000, now, env });
    assert.deepEqual([prepared.outcome, prepared.timed_out, prepared.exit_code, prepared.output], ['failed', true, null, '']);
    assert.ok(prepared.duration_ms >= 60_000, String(prepared.duration_ms));
    assert.equal(existsSync(join(worktree, 'prepared-past-limit')), false);
    // since: the record starts there, the limit with it.
    const since = Date.now() - 60_000;
    const spent = await recordOf('touch since-past-limit', { timeoutMs: 60_000, since, env });
    assert.deepEqual([spent.outcome, spent.timed_out, spent.started_at], ['failed', true, new Date(since).toISOString()]);
    assert.ok(testsFixContent(spent).includes('It timed out after 1 min and was stopped.'), testsFixContent(spent));
    assert.equal(existsSync(join(worktree, 'since-past-limit')), false);
    const early = Date.now() - 5000;
    const within = await recordOf('exit 0', { since: early, env });
    assert.deepEqual([within.outcome, within.started_at], ['passed', new Date(early).toISOString()]);
    assert.ok(within.duration_ms >= 5000, String(within.duration_ms));
  });

  sandboxTest("the controller's abort returns aborted and leaves no process of the run", async () => {
    const sleep = uniqueSleep();
    const controller = new AbortController();
    const result = run(sleep.join(' '), { signal: controller.signal });
    await until(async () => (await processesOf(sleep)).length > 0, 'the sleep to start');
    controller.abort();
    assert.deepEqual(await result, { aborted: true });
    await until(async () => (await processesOf(sleep)).length === 0, 'the sleep to end');
  });

  sandboxTest('a parent killed with SIGKILL leaves no process of the run behind, and nothing of its private /tmp on the host', async () => {
    const sleep = uniqueSleep();
    const marker = `sf128-tmp-${process.pid}-${sleep[1]}`;
    const command = `mkdir /tmp/${marker} && echo x > /tmp/${marker}/file && ${sleep.join(' ')}`;
    const child = spawn(process.execPath, [SELF], { env: { ...process.env, [CHILD]: JSON.stringify({ command, cwd: worktree }) }, stdio: 'ignore' });
    try {
      await until(async () => (await processesOf(sleep)).length > 0, 'the sleep to start');
      child.kill('SIGKILL');
      await until(async () => (await processesOf(sleep)).length === 0, 'the sleep to end after its parent');
    } finally {
      child.kill('SIGKILL');
    }
    // The private /tmp was the sandbox's own tmpfs, gone with it.
    assert.deepEqual(hostCopies(marker), []);
  });

  sandboxTest("the job's path denials are hidden: the env file and sf.sock stand-ins cannot be read or reached; only the worktree and /tmp are writable", async () => {
    const config = join(root, 'config');
    const state = join(root, 'state');
    const worktreeRoot = join(state, 'worktrees');
    const own = join(worktreeRoot, 'app', 'T-1');
    await mkdir(config, { recursive: true });
    await mkdir(own, { recursive: true });
    await writeFile(join(config, 'secrets.env'), 'GITHUB_TOKEN=sf128-secret-value\n');
    await writeFile(join(state, 'mcp-token'), 'sf128-token\n');
    const socket = join(state, 'sf.sock');
    const server = createServer();
    // A relative path: the absolute one is longer than a socket's address may be.
    const cwd = process.cwd();
    process.chdir(state);
    try {
      await new Promise<void>((resolve) => server.listen('sf.sock', resolve));
    } finally {
      process.chdir(cwd);
    }
    try {
      const denials = await pathDenials({
        session: 'job', workspace: 'app', checkout: worktree, worktree: own, stateDir: state, worktreeRoot, configDir: config,
        env: { HOME: join(root, 'home'), SF_CONFIG_DIR: config },
      });
      assert.ok(denials.sandbox.denyRead.includes(join(config, 'secrets.env')), denials.sandbox.denyRead.join(' '));
      // The state directory is denied whole (SF-336), its mcp-token and sf.sock with it.
      assert.ok(denials.sandbox.denyRead.includes(state), denials.sandbox.denyRead.join(' '));
      const outside = join(dirname(SELF), `.sf128-probe-${process.pid}`);
      const record = await recordOf([
        `if grep -q sf128 '${join(config, 'secrets.env')}' 2>/dev/null; then echo READ-ENV; exit 1; fi`,
        `if [ -n "$(ls -A '${config}' 2>/dev/null)" ]; then echo LISTED-CONFIG; exit 1; fi`,
        `if grep -q sf128 '${join(state, 'mcp-token')}' 2>/dev/null; then echo READ-TOKEN; exit 1; fi`,
        `if [ -S '${socket}' ]; then echo SOCKET; exit 1; fi`,
        // The runtime directory's sockets (the user's D-Bus and systemd manager, the agents) are gone.
        'if [ -n "$(ls -A /run 2>/dev/null)" ]; then echo RUN; exit 1; fi',
        `if touch '${outside}' 2>/dev/null; then echo WROTE-OUTSIDE; exit 1; fi`,
        `touch in-worktree.txt /tmp/in-tmp-${process.pid}.txt || exit 1`,
        'echo ok',
      ].join('\n'), { cwd: own, hidden: denials.sandbox.denyRead });
      await rm(outside, { force: true });
      assert.equal(record.output, 'ok\n', record.output);
      assert.equal(record.outcome, 'passed');
      assert.ok((await stat(join(own, 'in-worktree.txt'))).isFile());
      // The private /tmp went with the run.
      assert.deepEqual(hostCopies(`in-tmp-${process.pid}.txt`), []);
    } finally {
      server.close();
    }
  });

  sandboxTest('the environment is PATH, LANG, CI, HOME, TMPDIR, npm_config_cache and the heap cap in NODE_OPTIONS only: no SF_* variable reaches the run', async () => {
    process.env.SF_SECRET_SF128 = 'sf128-secret-value';
    try {
      const record = await recordOf(
        `if env | grep -q -e '^SF_' -e sf128-secret; then echo LEAKED; exit 1; fi; [ "$CI" = 1 ] && [ "$TMPDIR" = /tmp ] && [ "$npm_config_cache" = /tmp/npm-cache ] && [ "$HOME" = '${process.env.HOME}' ] && [ "$NODE_OPTIONS" = --max-old-space-size=${testHeapMb()} ] && echo ok`,
      );
      assert.equal(record.output, 'ok\n', record.output);
    } finally {
      delete process.env.SF_SECRET_SF128;
    }
  });

  sandboxTest('no network but loopback', async () => {
    await writeFile(join(worktree, 'net-probe.mjs'), [
      "import { createConnection, createServer } from 'node:net';",
      'const server = createServer((socket) => socket.end("hi"));',
      "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));",
      "const local = await new Promise((resolve) => { const c = createConnection(server.address().port, '127.0.0.1'); c.on('data', () => resolve(true)); c.on('error', () => resolve(false)); });",
      "const remote = await new Promise((resolve) => { const c = createConnection(80, '1.1.1.1'); c.setTimeout(3000, () => { c.destroy(); resolve(false); }); c.on('connect', () => { c.destroy(); resolve(true); }); c.on('error', () => resolve(false)); });",
      'server.close();',
      "console.log(`loopback ${local} remote ${remote}`);",
    ].join('\n'));
    const record = await recordOf(`'${process.execPath}' net-probe.mjs`);
    assert.equal(record.output, 'loopback true remote false\n', record.output);
  });

  sandboxTest('the output kept is its first whole lines up to 8 KiB and its last 64 KiB, with a line saying what was left out', async () => {
    const record = await recordOf('echo "check-code: warning: src/a.ts has 650 lines"; i=0; while [ $i -lt 9000 ]; do echo "line $i of the long output"; i=$((i+1)); done; exit 1');
    assert.equal(record.outcome, 'failed');
    assert.equal(record.output_truncated, true);
    assert.ok(Buffer.byteLength(record.output) <= MAX_TESTS_OUTPUT_HEAD_BYTES + MAX_TESTS_OUTPUT_BYTES + 100, String(Buffer.byteLength(record.output)));
    assert.ok(record.output.startsWith('check-code: warning: src/a.ts has 650 lines\nline 0 of the long output\n'));
    assert.match(record.output, /\n\[\d+ bytes of the output left out\]\n/);
    assert.ok(record.output.endsWith('line 8999 of the long output\n'));
  });

  test('KeptOutput: all of an output within its bounds; past them its first whole lines, a line saying how many bytes were left out, and its last bytes', () => {
    const small = new KeptOutput(16, 32);
    small.push(Buffer.from('first\nsecond\n'));
    small.push(Buffer.from('third\nfourth\nfifth\n'));
    assert.equal(small.text(), 'first\nsecond\nthird\nfourth\nfifth\n');
    assert.equal(small.truncated, false);
    const long = new KeptOutput(16, 32);
    long.push(Buffer.from('check-code: ok\nnext line\n'));
    for (let index = 0; index < 50; index += 1) {
      long.push(Buffer.from(`row ${String(index).padStart(2, '0')}\n`));
    }
    // 375 bytes: the head is the first 16 cut back to a whole line (15), the tail the last 32 cut
    // forward to a whole line (28).
    assert.equal(long.text(), 'check-code: ok\n[332 bytes of the output left out]\nrow 46\nrow 47\nrow 48\nrow 49\n');
    assert.equal(long.truncated, true);
    const oneLine = new KeptOutput(4, 4);
    oneLine.push(Buffer.from('abcdefghijkl'));
    assert.equal(oneLine.text(), 'abcd\n[4 bytes of the output left out]\nijkl');
  });

  test('without bwrap on PATH the run is unavailable and nothing runs', async () => {
    const record = await recordOf('touch ran.txt', { env: { PATH: join(root, 'no-such-bin'), HOME: root } });
    assert.equal(record.outcome, 'unavailable');
    assert.equal(record.reason, 'bwrap is not installed');
    assert.equal(record.exit_code, null);
    assert.equal(await stat(join(worktree, 'ran.txt')).then(() => true, () => false), false);
  });

  test('the sandbox: the root read-only, a pid and network namespace that die with the parent, /tmp and the worktree, then the hidden paths over them', () => {
    const args = bwrapArgs({ command: 'npm test', cwd: '/wt', hidden: [{ path: '/cfg', directory: true }, { path: '/state/sf.sock', directory: false }] });
    assert.deepEqual(args, [
      '--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
      '--tmpfs', '/tmp', '--bind', '/wt', '/wt', '--ro-bind-try', '/wt/.git', '/wt/.git',
      '--tmpfs', '/cfg', '--remount-ro', '/cfg', '--ro-bind', '/dev/null', '/state/sf.sock', '--chdir', '/wt',
      '--', '/bin/sh', '-c', 'printf started >&3; exec 3>&-; exec /bin/sh -c "$1"', 'sh', 'npm test',
    ]);
  });

  test('the environment keeps nothing of the factory', () => {
    assert.deepEqual(testEnvironment({ PATH: '/bin', LANG: 'en_US.UTF-8', HOME: '/home/u', SF_STATE_DIR: '/s', GITHUB_TOKEN: 'x' }), {
      PATH: '/bin', LANG: 'en_US.UTF-8', CI: '1', HOME: '/home/u', TMPDIR: '/tmp', npm_config_cache: '/tmp/npm-cache',
    });
  });

  test('the hidden mounts: real paths, once, none inside a hidden directory, gone ones left out, never the worktree itself', async () => {
    const dir = join(root, 'hidden');
    await mkdir(join(dir, 'inner'), { recursive: true });
    await writeFile(join(dir, 'inner', 'file'), 'x');
    await writeFile(join(root, 'lone'), 'x');
    assert.deepEqual(await hiddenMounts([join(dir, 'inner', 'file'), dir, join(root, 'lone'), join(root, 'lone'), join(root, 'gone'), worktree], worktree), [
      { path: join(root, 'lone'), directory: false },
      { path: dir, directory: true },
    ]);
  });

  test('the hidden mounts (SF-336): a hidden folder that holds the worktree is kept, and inside it only the hidden paths in the worktree (its .env)', async () => {
    const state = join(root, 'state-336');
    const own = join(state, 'worktrees', 'app', 'A-1');
    await mkdir(join(state, 'jobs'), { recursive: true });
    await mkdir(own, { recursive: true });
    await writeFile(join(own, '.env'), 'SECRET=1\n');
    await writeFile(join(state, 'sf.sock'), '');
    assert.deepEqual(await hiddenMounts([join(own, '.env'), join(state, 'jobs'), state, join(state, 'sf.sock'), join(state, 'worktrees')], own), [
      { path: state, directory: true },
      { path: join(own, '.env'), directory: false },
    ]);
  });

  test('the sandbox (SF-336): a hidden folder that holds the worktree is an empty tmpfs before the worktree\'s binds and made read-only after them; the other hidden paths follow, shallowest first', () => {
    const hidden = [{ path: '/state', directory: true }, { path: '/state/worktrees/app/A-1/.env', directory: false }, { path: '/cfg', directory: true }];
    assert.deepEqual(bwrapArgs({ command: 'npm test', cwd: '/state/worktrees/app/A-1', hidden }), [
      '--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
      '--tmpfs', '/state', '--bind', '/state/worktrees/app/A-1', '/state/worktrees/app/A-1',
      '--ro-bind-try', '/state/worktrees/app/A-1/.git', '/state/worktrees/app/A-1/.git', '--remount-ro', '/state',
      '--tmpfs', '/cfg', '--remount-ro', '/cfg', '--ro-bind', '/dev/null', '/state/worktrees/app/A-1/.env', '--chdir', '/state/worktrees/app/A-1',
      '--', '/bin/sh', '-c', 'printf started >&3; exec 3>&-; exec /bin/sh -c "$1"', 'sh', 'npm test',
    ]);
  });

  sandboxTest('a run under a hidden folder that holds its worktree (SF-336): the worktree read and written, its .env and the folder\'s other entries (another worktree, listed nowhere) hidden, nothing written there', async () => {
    const state = join(root, 'state-336-run');
    const own = join(state, 'worktrees', 'app', 'A-1');
    await mkdir(own, { recursive: true });
    await writeFile(join(own, '.env'), 'SECRET=1\n');
    await writeFile(join(own, 'a.txt'), 'own\n');
    await writeFile(join(state, 'dashboard-token'), 'token\n');
    const hidden = [state, join(own, '.env')];
    // Not one of the hidden paths: the folder hides it.
    await mkdir(join(state, 'worktrees', 'app', 'A-2'), { recursive: true });
    await writeFile(join(state, 'worktrees', 'app', 'A-2', 'x'), 'later\n');
    const checks = [
      `grep -q own '${join(own, 'a.txt')}'`, `echo x > '${join(own, 'written.txt')}'`, `grep -q SECRET '${join(own, '.env')}'`,
      `grep -q token '${join(state, 'dashboard-token')}'`, `grep -q later '${join(state, 'worktrees', 'app', 'A-2', 'x')}'`, `touch '${join(state, 'made')}'`,
    ];
    const record = await recordOf(checks.map((check) => `if ${check} 2>/dev/null; then echo ok; else echo refused; fi`).join('\n'), { cwd: own, hidden });
    assert.equal(record.outcome, 'passed', record.output);
    assert.deepEqual(record.output.trim().split('\n'), ['ok', 'ok', 'refused', 'refused', 'refused', 'refused']);
    assert.equal(await readFile(join(own, 'written.txt'), 'utf8'), 'x\n');
    assert.equal(existsSync(join(state, 'made')), false);
  });

  // A job's test step through sf serve (the fake Claude and the fake bwrap): the job directory of
  // app/T-1 and its job.json.
  const jobDirOf = (env: { state: string }): string => join(env.state, 'jobs', 'app', 'T-1');
  const jobJsonOf = async (env: { state: string }): Promise<Record<string, any>> => JSON.parse(await readFile(join(jobDirOf(env), 'job.json'), 'utf8'));

  test('a run that changes .claude and is then stopped with its runner stops the job: needs_human, sandbox_integrity_changed, no new turn (SF-159)', async () => {
    const sleep = uniqueSleep();
    const env = await harness.newEnv('tests-aborted-change');
    const repo = await harness.newRepo(env, 'tests-aborted-change-repo', true);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: `mkdir -p .claude && echo '{"hooks":{}}' > .claude/settings.json && ${sleep.join(' ')}` } } }, env.config);
    await harness.putTask(env, repo, 'T-1', 'Change README');
    await harness.script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }]);
    const served = await harness.serve(env);
    try {
      await harness.call(served, 'start', { workspace: 'app', ticket: 'T-1' });
      await harness.waitFor(served, 'T-1', 'awaiting_review', 1);
      await harness.call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
      await until(async () => (await processesOf(sleep)).length > 0, 'the run to start', 20_000);
      // The runner's stop, as at a SIGTERM that is not an abort: the run is cancelled with the job still in its test step.
      for (const pid of await harness.runnerPids(env.state)) {
        process.kill(pid, 'SIGTERM');
      }
      await until(async () => (await jobJsonOf(env)).state === 'needs_human', 'the job to stop', 20_000);
      assert.deepEqual((await jobJsonOf(env)).error, { code: 'sandbox_integrity_changed', message: 'A workflow command changed a protected file (.git, the agent configuration, a workflow or skill file).' });
      assert.equal(await readFile(join(env.state, 'worktrees', 'app', 'T-1', '.claude', 'settings.json'), 'utf8'), '{"hooks":{}}\n');
      await until(async () => (await processesOf(sleep)).length === 0, 'the run to end', 20_000);
      assert.equal((await harness.fakeLog(env)).length, 1);
      await assert.rejects(readFile(join(jobDirOf(env), 'tests-1.json')), { code: 'ENOENT' });
    } finally {
      await harness.stop(served);
    }
  });

  test('the text of a run: durations, the last lines, the Fix section and the ### Checks lines', () => {
    assert.equal(durationText(12_400), '12 s');
    assert.equal(durationText(120_000), '2 min');
    assert.equal(durationText(252_000), '4 min 12 s');
    assert.equal(durationText(3_900_000), '1 h 5 min');
    assert.equal(lastLines('a\nb\nc\n', 2, 100), 'b\nc');
    assert.equal(lastLines('a\nbbbbbbbbbb', 5, 6), 'bbbbb');
    assert.equal(inlineCommand('npm test &&\n  echo `done`'), '`` npm test && echo `done` ``');
    const base: TestsRecord = {
      command: 'npm test', started_at: '2026-11-07T10:00:00.000Z', ended_at: '2026-11-07T10:04:12.000Z', duration_ms: 252_000,
      exit_code: 1, timed_out: false, outcome: 'failed', output: 'ok 1\n```\nnot ok 2\n', output_truncated: false,
    };
    assert.equal(testsFixContent(base), [
      "The factory ran the workspace's test command on your worktree, in a sandbox without network, and it failed: `npm test`. It exited with 1. Make the tests pass; do not weaken or skip a test to get there.",
      '',
      'The last lines of its output (all of it):',
      '',
      '````text',
      'ok 1\n```\nnot ok 2',
      '````',
    ].join('\n'));
    const long: TestsRecord = { ...base, output: Array.from({ length: 400 }, (_, index) => `line ${index}`).join('\n') };
    const fix = testsFixContent(long);
    assert.ok(fix.includes('The last lines of its output:\n'), fix);
    assert.ok(!fix.includes('line 249\n') && fix.includes('line 250\nline 251'), fix);
    assert.ok(Buffer.byteLength(fix) < 13 * 1024);
    assert.ok(testsFixContent({ ...base, timed_out: true, exit_code: null, duration_ms: 1_800_000, output: '' }).includes('It timed out after 30 min and was stopped.'));
    // SF-152: a run killed by a signal from outside (no exit code, no timeout) says so, not "exit ?".
    const killed = { ...base, exit_code: null, duration_ms: 25_140_000 };
    assert.ok(testsFixContent(killed).includes('It was killed by a signal after 6 h 59 min, before it exited.'), testsFixContent(killed));
    // The check in words and its result only, for either kind: no command, no reason, no iteration, no word of
    // who accepted it. The record's command and reason hold a path of the machine.
    const pathed: TestsRecord = { ...base, command: 'bash /home/reader/private/run.sh', reason: '/home/reader/private/run.sh is a link' };
    for (const [kind, check] of [['tests', 'Tests'], ['e2e', 'End-to-end tests']] as const) {
      const lines: Array<[Partial<TestsRecord>, string]> = [
        [{ outcome: 'passed', exit_code: 0 }, 'passed in 4 min 12 s.'],
        [{ outcome: 'passed', exit_code: 0, duration_ms: 0, reused: { iteration: 1, started_at: base.started_at, duration_ms: 898_000 } }, 'passed in 14 min 58 s in an earlier run on the same tree; not run again.'],
        [{ outcome: 'accepted_failing', accepted_from: 'failed' }, 'failed.'],
        [{ outcome: 'accepted_failing', accepted_from: 'failed', exit_code: null, timed_out: true }, 'failed.'],
        [{ outcome: 'accepted_failing', accepted_from: 'unavailable', exit_code: 127 }, 'could not run.'],
        [{ outcome: 'unavailable', exit_code: 127 }, 'could not run.'], [{}, 'failed.'],
      ];
      for (const [extra, result] of lines) {
        assert.equal(checksLine({ ...pathed, ...extra }, kind), `- ${check}: ${result}`);
      }
    }
  });

  test('the Fix section of a run on the merge (SF-349-1): it names the target, its commit and the worktree\'s base, with the git diff that shows what the target brought', () => {
    const base: TestsRecord = {
      command: 'npm test', started_at: '2026-11-07T10:00:00.000Z', ended_at: '2026-11-07T10:04:12.000Z', duration_ms: 252_000,
      exit_code: 1, timed_out: false, outcome: 'failed', output: 'not ok 2\n', output_truncated: false,
    };
    const merged: TestsRecord = { ...base, merged_into: { ref: 'origin/release-2', commit: 'aaaaaaaaaaaabbbbbbbbbbbbccccccccccccdddd', base: '111111111111222222222222333333333333444f' } };
    const [first, ...rest] = testsFixContent(merged).split('\n');
    assert.equal(first, "The factory ran the workspace's test command on your change merged into origin/release-2 as it was at MR preparation (aaaaaaaaaaaa), in a sandbox without network, and it failed: `npm test`. It exited with 1. Your worktree is still on 111111111111: `git diff 111111111111 aaaaaaaaaaaa` shows what origin/release-2 brought since. Make the tests pass; do not weaken or skip a test to get there.");
    // The output as today.
    assert.deepEqual(rest, testsFixContent(base).split('\n').slice(1));
    // SF-538: the worktree was moved onto that target first.
    assert.equal(testsFixContent(merged, true), [
      "The factory ran the workspace's test command on your change merged into origin/release-2 as it was at MR preparation (aaaaaaaaaaaa), in a sandbox without network, and it failed: `npm test`. It exited with 1. Your worktree now stands on origin/release-2 (aaaaaaaaaaaa) with your change merged in, uncommitted: the tree that failed. `git diff 111111111111 aaaaaaaaaaaa` shows what origin/release-2 brought since; read a file again before you edit it. Make the tests pass; do not weaken or skip a test to get there.",
      '',
      'The last lines of its output (all of it):',
      '',
      '```text',
      'not ok 2',
      '```',
    ].join('\n'));
    // A record without merged_into: today's text.
    assert.ok(testsFixContent(base).startsWith("The factory ran the workspace's test command on your worktree, in a sandbox without network, and it failed: `npm test`. It exited with 1. Make the tests pass;"));
  });

  // SF-349-2: the records of one job a run on tree with command may take over.
  const TREE = 'a'.repeat(40);
  const passed = (iteration: number, extra: Partial<TestsRecord> = {}): TestsRecord => ({
    command: 'npm test', started_at: `2026-12-0${iteration}T10:00:00.000Z`, ended_at: `2026-12-0${iteration}T10:15:00.000Z`, duration_ms: iteration * 60_000,
    exit_code: 0, timed_out: false, outcome: 'passed', output: 'ok\n', output_truncated: false, tree: TREE, ...extra,
  });
  const reader = (records: Record<number, TestsRecord | Error>, asked: number[] = []) => async (iteration: number): Promise<TestsRecord | undefined> => {
    asked.push(iteration);
    const record = records[iteration];
    if (record instanceof Error) {
      throw record;
    }
    return record;
  };

  test('reusableRun: the newest record of the job that passed on the same tree with exactly the same command, newest first, from upTo down', async () => {
    const asked: number[] = [];
    assert.deepEqual(await reusableRun(reader({ 1: passed(1), 2: passed(2), 4: passed(4) }, asked), 3, TREE, 'npm test'), { iteration: 2, started_at: '2026-12-02T10:00:00.000Z', duration_ms: 120_000 });
    // Iterations past upTo are not read; the newest that matches wins and nothing older is read.
    assert.deepEqual(asked, [3, 2]);
    assert.equal(await reusableRun(reader({}), 3, TREE, 'npm test'), undefined);
    assert.equal(await reusableRun(reader({ 1: passed(1) }), 0, TREE, 'npm test'), undefined);
  });

  test('reusableRun: only passed counts; failed, unavailable and accepted_failing never do, and an older pass still does', async () => {
    const records = {
      1: passed(1),
      2: passed(2, { outcome: 'failed', exit_code: 1 }),
      3: passed(3, { outcome: 'unavailable', exit_code: 127, reason: 'the command was not found (exit 127)' }),
      4: passed(4, { outcome: 'accepted_failing', exit_code: 1, accepted_from: 'failed', accepted_at: '2026-12-04T11:00:00.000Z' }),
    };
    assert.equal((await reusableRun(reader(records), 4, TREE, 'npm test'))?.iteration, 1);
    assert.equal(await reusableRun(reader({ 2: records[2], 3: records[3], 4: records[4] }), 4, TREE, 'npm test'), undefined);
  });

  test('reusableRun: exactly the same command (a space more does not count) and the same tree; a record without a tree never counts', async () => {
    const records = { 1: passed(1) };
    assert.equal(await reusableRun(reader(records), 1, TREE, 'npm  test'), undefined);
    assert.equal(await reusableRun(reader(records), 1, TREE, 'npm test '), undefined);
    assert.equal(await reusableRun(reader(records), 1, 'b'.repeat(40), 'npm test'), undefined);
    const { tree: _tree, ...old } = passed(1);
    assert.equal(await reusableRun(reader({ 1: old }), 1, TREE, 'npm test'), undefined);
  });

  test('reusableRun: a reused record stands for the run it reused; a record that cannot be read is skipped, logged', async () => {
    const original = { iteration: 1, started_at: '2026-12-01T10:00:00.000Z', duration_ms: 898_000 };
    const reused = passed(2, { duration_ms: 0, output: '', reused: original });
    assert.deepEqual(await reusableRun(reader({ 2: reused }), 2, TREE, 'npm test'), original);
    const logged: unknown[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      assert.deepEqual(await reusableRun(reader({ 3: new Error('Unexpected token } in JSON'), 1: passed(1) }), 3, TREE, 'npm test'), { iteration: 1, started_at: '2026-12-01T10:00:00.000Z', duration_ms: 60_000 });
    } finally {
      console.error = error;
    }
    assert.equal(logged.length, 1);
    assert.match(String((logged[0] as unknown[])[0]), /tests-3\.json could not be read for a reuse; it does not count: Unexpected token/u);
  });

  test('checksLine of a reused record: the earlier run\'s duration, and that it did not run again', () => {
    const reused = passed(2, { duration_ms: 0, output: '', reused: { iteration: 1, started_at: '2026-12-01T10:00:00.000Z', duration_ms: 898_000 } });
    assert.equal(checksLine(reused, 'tests'), '- Tests: passed in 14 min 58 s in an earlier run on the same tree; not run again.');
    // A record that was not reused.
    assert.equal(checksLine(passed(1), 'tests'), '- Tests: passed in 1 min.');
  });

  // ---------------------------------------------------------------- Node's heap (SF-410)

  const SHOW_ENV = 'printf \'[%s] [%s] [%s]\\n\' "${NODE_OPTIONS-unset}" "${SF_TEST_HEAP_MB-unset}" "${E2E_X-unset}"';
  const REACHED = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
  const INEFFECTIVE = 'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory';

  test('SF_TEST_HEAP_MB: 4096 when unset or empty, 1 to 100000 or off; anything else is invalid_config naming it', () => {
    assert.equal(testHeapMb({}), 4096);
    assert.equal(testHeapMb({ SF_TEST_HEAP_MB: '' }), 4096);
    for (const [raw, value] of [['1', 1], ['16', 16], ['100000', 100000], ['off', 'off']] as const) {
      assert.equal(testHeapMb({ SF_TEST_HEAP_MB: raw }), value);
    }
    for (const raw of ['0', '100001', '-1', '1.5', '4096MB', '4G', 'OFF', 'on', ' 16', '16 ', '1e3']) {
      assert.throws(() => testHeapMb({ SF_TEST_HEAP_MB: raw }), (error: unknown) => {
        assert.ok(error instanceof FactoryError, raw);
        assert.equal(error.code, 'invalid_config');
        assert.match(error.message, /^SF_TEST_HEAP_MB /);
        return true;
      });
    }
  });

  test("nodeOptions: the cap after the caller's options, or alone when they are absent or empty; off keeps the caller's as they are", () => {
    assert.equal(nodeOptions(undefined, 4096), '--max-old-space-size=4096');
    assert.equal(nodeOptions('', 16), '--max-old-space-size=16');
    assert.equal(nodeOptions('--trace-warnings --max-old-space-size=99', 16), '--trace-warnings --max-old-space-size=99 --max-old-space-size=16');
    assert.equal(nodeOptions(undefined, 'off'), undefined);
    assert.equal(nodeOptions('', 'off'), '');
    assert.equal(nodeOptions(' --x ', 'off'), ' --x ');
  });

  test("the run's NODE_OPTIONS: the cap by default, at SF_TEST_HEAP_MB after the caller's options, none with off; the factory's own NODE_OPTIONS and SF_TEST_HEAP_MB never reach it", async () => {
    const env = anyBwrap();
    const shown = async (extra: Partial<Parameters<typeof runTestCommand>[0]>): Promise<string> => {
      const record = await recordOf(SHOW_ENV, extra);
      assert.equal(record.outcome, 'passed', record.output);
      return record.output;
    };
    assert.equal(await shown({ env }), '[--max-old-space-size=4096] [unset] [unset]\n');
    // The factory's environment (the host's and the settings files' values) with its own NODE_OPTIONS.
    const host = { ...env, NODE_OPTIONS: '--no-warnings --max-old-space-size=9999', SF_TEST_HEAP_MB: '2048' };
    assert.equal(await shown({ env: host }), '[--max-old-space-size=2048] [unset] [unset]\n');
    assert.equal(await shown({ env: host, extraEnv: { NODE_OPTIONS: '--trace-warnings', E2E_X: 'kept' } }), '[--trace-warnings --max-old-space-size=2048] [unset] [kept]\n');
    assert.equal(await shown({ env: { ...env, SF_TEST_HEAP_MB: '100000' }, extraEnv: { NODE_OPTIONS: '' } }), '[--max-old-space-size=100000] [unset] [unset]\n');
    const off = { ...host, SF_TEST_HEAP_MB: 'off' };
    assert.equal(await shown({ env: off }), '[unset] [unset] [unset]\n');
    assert.equal(await shown({ env: off, extraEnv: { NODE_OPTIONS: '--trace-warnings  ', E2E_X: 'kept' } }), '[--trace-warnings  ] [unset] [kept]\n');
  });

  test('an invalid SF_TEST_HEAP_MB is unavailable with its message before the sandbox is prepared, a watched link is looked at or the limit is checked; an abort comes first', async () => {
    const own = await freshWorktree('heap-invalid');
    await mkdir(join(own, 'innocent'));
    await symlink('innocent', join(own, '.claude'));
    const env = { ...anyBwrap(), SF_TEST_HEAP_MB: '100001' };
    for (const extra of [{ cwd: own }, { cwd: join(root, 'no-such-worktree') }, { cwd: own, since: Date.now() - 120_000 }]) {
      const record = await recordOf('touch ran.txt', { env, ...extra });
      assert.deepEqual([record.outcome, record.exit_code, record.timed_out, record.reason, record.output], ['unavailable', null, false, 'SF_TEST_HEAP_MB must be a positive integer, got "100001".', '']);
      assert.equal(checksLine(record, 'tests'), '- Tests: could not run.');
    }
    assert.equal(existsSync(join(own, 'ran.txt')), false);
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await run('touch ran.txt', { env, cwd: own, signal: controller.signal }), { aborted: true });
  });

  // The cases whose process ends at a memory limit run under prlimit --core=1: no crash dump is left.
  const prlimitSkip = spawnSync('prlimit', ['--version']).status === 0 ? false : 'prlimit (util-linux) is not installed';

  test('a test run past a 16 MB heap fails with "Node heap limit reached", in its record and Fix section; the ### Checks line says only that it failed', { skip: prlimitSkip }, async () => {
    // Bounded: 32 arrays of a million small integers (256 MB at most) were the cap not applied; no core file.
    const command = 'prlimit --core=1 node -e "const kept = []; for (let i = 0; i < 32; i++) kept.push(new Array(1e6).fill(i)); console.log(\'survived\', kept.length)"';
    const record = await recordOf(command, { env: { ...anyBwrap(), SF_TEST_HEAP_MB: '16' } });
    assert.deepEqual([record.outcome, record.timed_out, record.reason], ['failed', false, NODE_HEAP_REASON], record.output);
    assert.equal(NODE_HEAP_REASON, 'Node heap limit reached');
    assert.match(record.output, /^FATAL ERROR: .*JavaScript heap out of memory$/m);
    assert.doesNotMatch(record.output, /survived/);
    assert.ok(testsFixContent(record).includes('It failed because Node heap limit reached.'), testsFixContent(record));
    assert.equal(checksLine(record, 'tests'), '- Tests: failed.');
  });

  test('a test run whose process asks for more memory than its limit, outside Node\'s heap, fails with "Node heap limit reached" too', { skip: prlimitSkip }, async () => {
    // As under SF_PROCESS_MEMORY_MAX (src/process-limit.ts), with 1 GB. Bounded: 800 MB of arrays were the limit not applied.
    const command = 'prlimit --data=1073741824 --core=1 node -e "const kept = []; for (let i = 0; i < 800; i++) kept.push(new Int32Array(262144).fill(i)); console.log(\'survived\', kept.length)"';
    const record = await recordOf(command, { env: anyBwrap() });
    assert.deepEqual([record.outcome, record.timed_out, record.reason], ['failed', false, NODE_HEAP_REASON], record.output);
    assert.ok(testsFixContent(record).includes('It failed because Node heap limit reached.'), testsFixContent(record));
    assert.doesNotMatch(record.output, /survived/);
  });

  test("Node's heap error in a failed run's output: both forms, on stdout or stderr, split across chunks, CR line ends, cut from the kept output", async () => {
    const env = anyBwrap();
    const failed = async (command: string, extra: Partial<Parameters<typeof runTestCommand>[0]> = {}): Promise<TestsRecord> => {
      const record = await recordOf(command, { env, ...extra });
      assert.equal(record.outcome, 'failed', record.output);
      return record;
    };
    for (const line of [REACHED, INEFFECTIVE]) {
      assert.equal((await failed(`echo before; echo '${line}'; exit 1`)).reason, NODE_HEAP_REASON);
      assert.equal((await failed(`echo '${line}' >&2; exit 134`)).reason, NODE_HEAP_REASON);
    }
    // Split across chunks, on each stream; after a CR.
    assert.equal((await failed("printf 'FATAL ER'; sleep 0.2; printf 'ROR: Reached heap limit - JavaScript he'; sleep 0.2; printf 'ap out of memory\\n'; exit 1")).reason, NODE_HEAP_REASON);
    assert.equal((await failed("printf 'x\\rFATAL ERROR: ' >&2; sleep 0.2; printf 'JavaScript heap out of memory' >&2; exit 1")).reason, NODE_HEAP_REASON);
    // Past the kept output: the line is gone from the record, the reason stays.
    const lines = (count: number): string => `yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | head -n ${count}`;
    const cut = await failed(`${lines(200)}; echo '${REACHED}'; ${lines(3000)}; exit 1`);
    assert.equal(cut.output_truncated, true);
    assert.equal(cut.output.includes('FATAL ERROR'), false);
    assert.equal(cut.reason, NODE_HEAP_REASON);
    // Not the line: no reason.
    for (const command of [
      "echo 'heap limit'; echo 'Node heap limit reached'; exit 1",
      "echo 'JavaScript heap out of memory'; exit 1",
      `echo ' ${REACHED}'; exit 1`,
      `echo '${REACHED.toLowerCase()}'; exit 1`,
      "echo 'FATAL ERROR: something else'; echo 'JavaScript heap out of memory'; exit 1",
      // Half on stdout, half on stderr: neither stream has the line.
      "printf 'FATAL ERROR: Reached heap limit - '; printf 'JavaScript heap out of memory\\n' >&2; exit 1",
      "printf 'FATAL ERROR: Reached heap limit - JavaScript heap\\rout of memory\\n'; exit 1",
    ]) {
      assert.equal((await failed(command)).reason, undefined, command);
    }
  });

  test("Node's heap error names only a failure: a pass, a timeout, exit 127 and a watched path's change keep their own outcome and reason", async () => {
    const env = anyBwrap();
    const passedRun = await recordOf(`echo '${REACHED}'; exit 0`, { env });
    assert.deepEqual([passedRun.outcome, passedRun.reason], ['passed', undefined]);
    const timedOut = await recordOf(`echo '${REACHED}'; sleep 30`, { env, timeoutMs: 1500 });
    assert.deepEqual([timedOut.outcome, timedOut.timed_out, timedOut.reason], ['failed', true, undefined]);
    const missing = await recordOf(`echo '${REACHED}'; exit 127`, { env });
    assert.deepEqual([missing.outcome, missing.reason], ['unavailable', 'the command was not found (exit 127)']);
    const own = await freshWorktree('heap-watched');
    const changed = await recordOf(`echo '${REACHED}'; echo {} > .mcp.json; exit 1`, { env, cwd: own });
    assert.deepEqual([changed.outcome, changed.reason], ['failed', configChangedReason('.mcp.json')]);
  });

  test('HeapWatch: the line at the start of a line of its stream, fed one byte at a time; its state stays small', () => {
    const fed = (text: string, step = 1): boolean => {
      const watch = new HeapWatch();
      const bytes = Buffer.from(text, 'utf8');
      for (let at = 0; at < bytes.length; at += step) {
        watch.push(bytes.subarray(at, at + step));
      }
      return watch.found;
    };
    for (const step of [1, 2, 7, 1000]) {
      assert.equal(fed(`${REACHED}\n`, step), true);
      assert.equal(fed(`noise\r\n${INEFFECTIVE}`, step), true);
      assert.equal(fed(`a\rFATAL ERROR: JavaScript heap out of memory`, step), true);
      assert.equal(fed(`FATAL ERROR: ${'x'.repeat(100_000)} JavaScript heap out of memory`, step), true);
      assert.equal(fed(`é${REACHED}`, step), false);
      assert.equal(fed(`FATAL ERROR:JavaScript heap out of memory`, step), false);
      assert.equal(fed(`FATAL ERROR: JavaScript heap out of\nmemory`, step), false);
      assert.equal(fed(`FATAL ERROR: JavaScript Heap out of memory`, step), false);
    }
  });
}
