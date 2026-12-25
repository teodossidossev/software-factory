// The test runner behind npm test and npm run test:browser (SF-108, SF-152): each file in a child of
// its own, half the cores at once, at nice 10, a file past SF_TEST_FILE_TIMEOUT_MS killed with every
// process below it, up to six failed files retried once, one at a time (SF-184), fewer files at
// once while the machine is busy and a file killed at its limit then retried too. main runs
// here with a fake spawn, a fake setPriority, a fake kill and a fake load over a folder of fake test
// files, and for real over a few small files.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { Redactor } from '../src/redact.js';
import { BUSY_POLL_MS, busyLoad, CLOSE_GRACE_MS, COMPILE_CACHE_DIR, concurrency, DEFAULT_FILE_TIMEOUT_MS, fileTimeout, killTree, main, marked, niceValue, RUN_MARK, testArgs, TIMES_FILE, type ChildLike, type RunTestsDeps } from '../src/run-tests.js';

// state: the text of the state file (Node's --test-rerun-failures) when the child started; undefined: none.
type Spawned = { command: string; args: readonly string[]; cwd: string; detached: boolean; env: Record<string, string | undefined>; state: string | undefined };
type FakeChild = EventEmitter & { pid: number | undefined; stdout: EventEmitter; stderr: EventEmitter; file: string };

const FILES = ['dist/test/a.test.js', 'dist/test/b.test.js', 'dist/test/c.test.js'];
let root: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'sf-run-tests-'));
  await mkdir(join(root, 'dist', 'test', 'browser'), { recursive: true });
  for (const file of [...FILES, 'dist/test/browser/x.test.js', 'dist/test/helper.js']) {
    await writeFile(join(root, file), '');
  }
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const STATE_FLAG = '--test-rerun-failures=';
// The state file among a child's arguments; undefined when they name none.
const stateOf = (args: readonly string[]): string | undefined => args.find((arg) => arg.startsWith(STATE_FLAG))?.slice(STATE_FLAG.length);

// The text a real Node would leave in a state file that holds before: one more object, with one test
// that passed in this attempt when the child exited with 0, and empty when it did not.
function nextState(before: string | undefined, code: number): string {
  const attempts = JSON.parse(before ?? '[]') as unknown[];
  return JSON.stringify([...attempts, code === 0 ? { 'a:1:1': { name: 'a', children: [], passed_on_attempt: attempts.length } } : {}]);
}

// Fake children: emit what `emit` says for their file on the next tick, after main has attached its
// listeners; emit may return nothing and leave the child running. A child whose arguments name a state
// file writes it when it exits, and does not when a signal ended it.
function fakeDeps(opts: {
  env?: Record<string, string | undefined>;
  cores?: number;
  pid?: number | undefined;
  root?: string;
  emit: (child: FakeChild) => void;
  setPriority?: (pid: number, priority: number) => void;
  marked?: (mark: string) => number[];
  closeGraceMs?: number;
  // The machine's load: calm (0) unless a test sets it.
  load?: () => number;
  busyPollMs?: number;
  // The state's text after the child that is the nth spawned (from 1) exited; undefined: nextState's.
  state?: (nth: number) => string | undefined;
}) {
  const spawned: Spawned[] = [];
  const children: FakeChild[] = [];
  const priorities: Array<[number, number]> = [];
  const killed: number[] = [];
  const logs: string[] = [];
  const written: string[] = [];
  let nextPid = 4242;
  const deps: RunTestsDeps = {
    spawn: (command, args, options) => {
      const file = stateOf(args);
      const before = file !== undefined && existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      spawned.push({ command, args, cwd: options.cwd, detached: options.detached, env: options.env, state: before });
      const nth = spawned.length;
      const child: FakeChild = Object.assign(new EventEmitter(), {
        pid: 'pid' in opts ? opts.pid : nextPid++, stdout: new EventEmitter(), stderr: new EventEmitter(), file: args.at(-1)!,
      });
      child.on('exit', (code: number | null) => {
        if (file !== undefined && code !== null) writeFileSync(file, opts.state?.(nth) ?? nextState(before, code));
      });
      children.push(child);
      setImmediate(() => opts.emit(child));
      return child as ChildLike;
    },
    setPriority:
      opts.setPriority ??
      ((pid, priority) => {
        priorities.push([pid, priority]);
      }),
    kill: (pid) => {
      killed.push(pid);
      // The kill ends the child as SIGKILL would.
      const child = children.find((entry) => entry.pid === pid);
      if (child !== undefined) setImmediate(() => exitWith(null, 'SIGKILL')(child));
    },
    env: opts.env ?? {},
    cores: opts.cores ?? 20,
    rerunFailures: true,
    log: (line) => {
      logs.push(line);
    },
    write: (text) => {
      written.push(text);
    },
    root: opts.root ?? root,
    ...(opts.marked !== undefined ? { marked: opts.marked } : {}),
    ...(opts.closeGraceMs !== undefined ? { closeGraceMs: opts.closeGraceMs } : {}),
    load: opts.load ?? (() => 0),
    ...(opts.busyPollMs !== undefined ? { busyPollMs: opts.busyPollMs } : {}),
  };
  return { deps, spawned, children, priorities, killed, logs, written };
}

const exitWith = (code: number | null, signal: string | null = null) => (child: EventEmitter) => {
  child.emit('exit', code, signal);
  child.emit('close', code, signal);
};

test('the concurrency is half the cores rounded down, at least 1', () => {
  assert.deepEqual(concurrency({}, 1), { ok: true, value: 1 });
  assert.deepEqual(concurrency({}, 2), { ok: true, value: 1 });
  assert.deepEqual(concurrency({}, 3), { ok: true, value: 1 });
  assert.deepEqual(concurrency({}, 20), { ok: true, value: 10 });
  assert.deepEqual(concurrency({}, 21), { ok: true, value: 10 });
  assert.deepEqual(concurrency({ SF_TEST_CONCURRENCY: '' }, 20), { ok: true, value: 10 });
});

test('a valid SF_TEST_CONCURRENCY replaces it; anything else is refused', () => {
  assert.deepEqual(concurrency({ SF_TEST_CONCURRENCY: '3' }, 20), { ok: true, value: 3 });
  assert.deepEqual(concurrency({ SF_TEST_CONCURRENCY: '32' }, 4), { ok: true, value: 32 });
  for (const bad of ['0', '-1', 'abc', '1.5', ' 2', '2x', '1e3']) {
    const result = concurrency({ SF_TEST_CONCURRENCY: bad }, 20);
    assert.equal(result.ok, false, bad);
    if (!result.ok) assert.match(result.error, /SF_TEST_CONCURRENCY/);
  }
});

test('SF_TEST_FILE_TIMEOUT_MS: unset or empty is 5 minutes, a positive integer replaces it, anything else is refused', () => {
  assert.equal(DEFAULT_FILE_TIMEOUT_MS, 300_000);
  assert.deepEqual(fileTimeout({}), { ok: true, value: 300_000 });
  assert.deepEqual(fileTimeout({ SF_TEST_FILE_TIMEOUT_MS: '' }), { ok: true, value: 300_000 });
  assert.deepEqual(fileTimeout({ SF_TEST_FILE_TIMEOUT_MS: '1' }), { ok: true, value: 1 });
  assert.deepEqual(fileTimeout({ SF_TEST_FILE_TIMEOUT_MS: '900000' }), { ok: true, value: 900_000 });
  for (const bad of ['0', '-1', 'abc', '1.5', ' 2', '2x', '1e3', '99999999999999999999']) {
    const result = fileTimeout({ SF_TEST_FILE_TIMEOUT_MS: bad });
    assert.equal(result.ok, false, bad);
    if (!result.ok) assert.equal(result.error, `SF_TEST_FILE_TIMEOUT_MS must be a positive integer, not ${JSON.stringify(bad)}`);
  }
  // A Node timer keeps at most 2^31 - 1 ms; a longer one would fire at once.
  assert.deepEqual(fileTimeout({ SF_TEST_FILE_TIMEOUT_MS: '2147483647' }), { ok: true, value: 2_147_483_647 });
  assert.deepEqual(fileTimeout({ SF_TEST_FILE_TIMEOUT_MS: '3000000000' }), { ok: false, error: 'SF_TEST_FILE_TIMEOUT_MS must be at most 2147483647, not 3000000000' });
});

test('SF_TEST_NICE: unset or empty is 10, exactly 0 is 0, anything else is refused', () => {
  assert.deepEqual(niceValue({}), { ok: true, value: 10 });
  assert.deepEqual(niceValue({ SF_TEST_NICE: '' }), { ok: true, value: 10 });
  assert.deepEqual(niceValue({ SF_TEST_NICE: '0' }), { ok: true, value: 0 });
  for (const bad of ['5', '10', '00', ' 0', 'off']) {
    const result = niceValue({ SF_TEST_NICE: bad });
    assert.equal(result.ok, false, bad);
    if (!result.ok) assert.match(result.error, /SF_TEST_NICE/);
  }
});

const BAD_BUSY_LOADS = ['0', '0.0', '12.', '.5', '-1', 'abc', '1e3', '9'.repeat(400)];

test('SF_TEST_BUSY_LOAD: unset or empty is 0.75 times the cores, unrounded; a positive number replaces it; anything else is refused', () => {
  assert.deepEqual(busyLoad({}, 20), { ok: true, value: 15 });
  assert.deepEqual(busyLoad({}, 7), { ok: true, value: 5.25 });
  assert.deepEqual(busyLoad({ SF_TEST_BUSY_LOAD: '' }, 20), { ok: true, value: 15 });
  assert.deepEqual(busyLoad({ SF_TEST_BUSY_LOAD: '12' }, 20), { ok: true, value: 12 });
  assert.deepEqual(busyLoad({ SF_TEST_BUSY_LOAD: '12.5' }, 20), { ok: true, value: 12.5 });
  assert.deepEqual(busyLoad({ SF_TEST_BUSY_LOAD: '0.5' }, 20), { ok: true, value: 0.5 });
  assert.deepEqual(busyLoad({ SF_TEST_BUSY_LOAD: '012' }, 20), { ok: true, value: 12 });
  assert.equal(Number(BAD_BUSY_LOADS.at(-1)), Infinity);
  for (const bad of BAD_BUSY_LOADS) {
    assert.deepEqual(busyLoad({ SF_TEST_BUSY_LOAD: bad }, 20), { ok: false, error: `SF_TEST_BUSY_LOAD must be a positive number, not ${JSON.stringify(bad)}` }, bad);
  }
});

test('an invalid SF_TEST_BUSY_LOAD exits 2 with its line before any test runs', async () => {
  for (const bad of BAD_BUSY_LOADS) {
    const { deps, spawned, logs } = fakeDeps({ env: { SF_TEST_BUSY_LOAD: bad }, emit: exitWith(0) });
    assert.equal(await main(['unit'], deps), 2, bad);
    assert.equal(spawned.length, 0);
    assert.deepEqual(logs, [`run-tests: SF_TEST_BUSY_LOAD must be a positive number, not ${JSON.stringify(bad)}`]);
  }
});

test('the arguments: the flags, then the later arguments, then the file', () => {
  assert.deepEqual(testArgs('unit', [], 'dist/test/a.test.js'), ['--test', '--test-timeout=120000', 'dist/test/a.test.js']);
  assert.deepEqual(testArgs('browser', [], 'dist/test/browser/x.test.js'), ['--test', 'dist/test/browser/x.test.js']);
  assert.deepEqual(testArgs('unit', ['--test-name-pattern=foo'], 'dist/test/a.test.js'), ['--test', '--test-timeout=120000', '--test-name-pattern=foo', 'dist/test/a.test.js']);
  assert.deepEqual(testArgs('unit', ['--test-name-pattern=foo'], 'dist/test/a.test.js', '/states/a.json'), ['--test', '--test-timeout=120000', '--test-rerun-failures=/states/a.json', '--test-name-pattern=foo', 'dist/test/a.test.js']);
  assert.deepEqual(testArgs('browser', [], 'dist/test/browser/x.test.js', '/states/x.json'), ['--test', '--test-rerun-failures=/states/x.json', 'dist/test/browser/x.test.js']);
});

test("mode unit runs each of the package's unit files in a detached child of this Node, at nice 10", async () => {
  const { deps, spawned, priorities } = fakeDeps({ cores: 20, emit: exitWith(0) });
  // The package's own files: no root of the test's.
  delete deps.root;
  assert.equal(await main(['unit', '--test-name-pattern=foo'], deps), 0);
  assert.ok(spawned.length > 1);
  const files: string[] = [];
  for (const { command, args, detached } of spawned) {
    assert.equal(command, process.execPath);
    assert.equal(detached, true);
    const state = stateOf(args);
    assert.deepEqual(args.slice(0, 4), ['--test', '--test-timeout=120000', `${STATE_FLAG}${state}`, '--test-name-pattern=foo']);
    assert.equal(args.length, 5);
    files.push(args[4]!);
  }
  assert.ok(files.includes('dist/test/run-tests.test.js'), files.join(' '));
  for (const file of files) assert.match(file, /^dist\/test\/[^/]+\.test\.js$/);
  assert.deepEqual(priorities, spawned.map((_, index) => [4242 + index, 10]));
});

test("the children get the caller's environment, the run's compile cache and a mark of their own; a NODE_COMPILE_CACHE of the caller wins", async () => {
  const own = fakeDeps({ env: { KEEP: 'me' }, emit: exitWith(0) });
  assert.equal(await main(['unit'], own.deps), 0);
  own.spawned.forEach(({ env }, index) => {
    assert.deepEqual(env, { KEEP: 'me', NODE_COMPILE_CACHE: join(root, COMPILE_CACHE_DIR), [RUN_MARK]: `${process.pid}-${index + 1}` });
  });
  const callers = fakeDeps({ env: { NODE_COMPILE_CACHE: '/elsewhere' }, emit: exitWith(0) });
  assert.equal(await main(['unit'], callers.deps), 0);
  for (const { env } of callers.spawned) assert.equal(env.NODE_COMPILE_CACHE, '/elsewhere');
});

// npm test's heap cap (SF-410): the test script runs the unit files with --max-old-space-size=4096
// ahead of the caller's NODE_OPTIONS, so a cap of the caller's (later, so it wins) replaces it.
test("npm test caps Node's heap at 4096 MB unless the caller's NODE_OPTIONS sets a cap, and every file's child gets that NODE_OPTIONS", async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
  const found = /&& (NODE_OPTIONS="--max-old-space-size=4096 \$NODE_OPTIONS") node scripts\/run-tests\.mjs unit$/.exec(pkg.scripts.test!);
  assert.ok(found, pkg.scripts.test);
  // The script's own prefix in front of a Node that prints its heap limit, in MiB.
  const limitMiB = (callers: string | undefined): number => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    if (callers !== undefined) env.NODE_OPTIONS = callers;
    const out = spawnSync('sh', ['-c', `${found[1]} exec "$0" -p "require('node:v8').getHeapStatistics().heap_size_limit"`, process.execPath], { env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    return Number(out.stdout.trim()) / 2 ** 20;
  };
  for (const callers of [undefined, '', '--no-warnings']) {
    const limit = limitMiB(callers);
    assert.ok(limit >= 4096 && limit < 4400, `${callers}: ${limit}`);
  }
  const capped = limitMiB('--no-warnings --max-old-space-size=64');
  assert.ok(capped >= 64 && capped < 300, String(capped));
  // run-tests hands the environment it was given to each file's child.
  const options = '--max-old-space-size=4096 --no-warnings';
  const { deps, spawned } = fakeDeps({ env: { NODE_OPTIONS: options }, emit: exitWith(0) });
  assert.equal(await main(['unit'], deps), 0);
  assert.equal(spawned.length, FILES.length);
  for (const { env } of spawned) assert.equal(env.NODE_OPTIONS, options);
});

test('each file runs once, in its own child, from the root, and its output is written whole when it ends, under a line that names it', async () => {
  const { deps, spawned, written } = fakeDeps({
    emit: (child) => {
      child.stdout.emit('data', Buffer.from(`${child.file} one\n`));
      child.stderr.emit('data', Buffer.from(`${child.file} two\n`));
      exitWith(0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 0);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), FILES);
  for (const { cwd } of spawned) assert.equal(cwd, root);
  assert.equal(written.length, 3);
  for (const [index, file] of FILES.entries()) {
    const text = written.find((entry) => entry.includes(`${file} one`))!;
    assert.equal(text.replace(/\(exit 0, \d+\.\d s\)/, '(exit 0, T s)'), `run-tests: ${file} (exit 0, T s)\n${file} one\n${file} two\n`, `${index}: ${text}`);
  }
});

test('at most N files run at once', async () => {
  let runningNow = 0;
  let most = 0;
  const { deps, spawned } = fakeDeps({
    env: { SF_TEST_CONCURRENCY: '2' },
    emit: (child) => {
      runningNow += 1;
      most = Math.max(most, runningNow);
      setTimeout(() => {
        runningNow -= 1;
        exitWith(0)(child);
      }, 20);
    },
  });
  assert.equal(await main(['unit'], deps), 0);
  assert.equal(spawned.length, 3);
  assert.equal(most, 2);
});

test('mode browser runs the browser files without the timeout flag', async () => {
  const { deps, spawned } = fakeDeps({ cores: 8, emit: exitWith(0) });
  assert.equal(await main(['browser'], deps), 0);
  assert.deepEqual(spawned.map(({ args }) => args), [['--test', `${STATE_FLAG}${stateOf(spawned[0]!.args)}`, 'dist/test/browser/x.test.js']]);
});

// A root of its own with the named test files in folder, for the time of use.
async function withNamed(folder: string, names: readonly string[], use: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-run-tests-named-'));
  try {
    await mkdir(join(dir, folder), { recursive: true });
    for (const name of names) await writeFile(join(dir, folder, `${name}.test.js`), '');
    await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const withTimes = async (dir: string, times: unknown): Promise<void> => {
  await mkdir(join(dir, 'test'), { recursive: true });
  await writeFile(join(dir, TIMES_FILE), typeof times === 'string' ? times : JSON.stringify(times));
};

// A run of dir's files, one at a time, that all pass: its exit code, the files' names in the order
// they started, its lines.
async function runOf(dir: string, part?: string, mode = 'unit'): Promise<{ code: number; names: string[]; logs: string[] }> {
  const { deps, spawned, logs } = fakeDeps({ root: dir, env: { SF_TEST_CONCURRENCY: '1', SF_TEST_PART: part }, emit: exitWith(0) });
  const code = await main([mode], deps);
  return { code, names: spawned.map(({ args }) => basename(args.at(-1)!, '.test.js')), logs };
}

test('the files start longest first by TIMES_FILE, then the others alphabetically; an entry without a file changes nothing', () =>
  withNamed('dist/test', ['zebra', 'workflow-start', 'runner-memory', 'alpha', 'tests-flow', 'workflow-hooks', 'runner'], async (dir) => {
    await withTimes(dir, { runner: 200, 'tests-flow': 100, 'workflow-start': 90, gone: 500 });
    const names = ['runner', 'tests-flow', 'workflow-start', 'alpha', 'runner-memory', 'workflow-hooks', 'zebra'];
    assert.deepEqual(await runOf(dir), { code: 0, names, logs: [] });
  }));

test('without a TIMES_FILE, or with one that is no JSON object, the files start by name', () =>
  withNamed('dist/test', ['zebra', 'runner', 'alpha'], async (dir) => {
    const byName = { code: 0, names: ['alpha', 'runner', 'zebra'], logs: [] };
    assert.deepEqual(await runOf(dir), byName);
    for (const text of ['', '{ "runner": 200', 'null', '[200]', '"runner"']) {
      await withTimes(dir, text);
      assert.deepEqual(await runOf(dir), byName, text);
    }
  }));

test('an entry of TIMES_FILE that is not a whole number above zero counts as none: its file still runs, in exactly one part', () =>
  withNamed('dist/test', ['a', 'b', 'c', 'd'], async (dir) => {
    for (const bad of ['long', '90', 0, -5, 1.5, null, {}]) {
      await withTimes(dir, { a: bad, c: bad, d: 13 });
      assert.deepEqual((await runOf(dir)).names, ['d', 'a', 'b', 'c'], JSON.stringify(bad));
      assert.deepEqual([(await runOf(dir, '1/2')).names, (await runOf(dir, '2/2')).names], [['d', 'c'], ['a', 'b']], JSON.stringify(bad));
    }
  }));

test('SF_TEST_PART: the parts hold each file exactly once, shared out by their times, and each says its files; a part without files passes; empty is every file', () =>
  withNamed('dist/test', ['a', 'b', 'c', 'd', 'e'], async (dir) => {
    await withTimes(dir, { c: 100, a: 60, e: 50 });
    assert.deepEqual(await runOf(dir, '1/2'), { code: 0, names: ['c', 'b'], logs: ['run-tests: part 1 of 2: 2 of 5 test files'] });
    assert.deepEqual(await runOf(dir, '2/2'), { code: 0, names: ['a', 'e', 'd'], logs: ['run-tests: part 2 of 2: 3 of 5 test files'] });
    const seven = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((part) => runOf(dir, `${part}/7`)));
    assert.deepEqual(seven.flatMap(({ names }) => names).sort(), ['a', 'b', 'c', 'd', 'e']);
    assert.deepEqual(seven.at(-1), { code: 0, names: [], logs: ['run-tests: part 7 of 7: 0 of 5 test files'] });
    assert.deepEqual(await runOf(dir, '99/99'), { code: 0, names: [], logs: ['run-tests: part 99 of 99: 0 of 5 test files'] });
    for (const whole of [undefined, '']) assert.deepEqual(await runOf(dir, whole), { code: 0, names: ['c', 'a', 'e', 'b', 'd'], logs: [] });
  }));

test('SF_TEST_PART: any other value runs nothing and ends with exit code 2 and its line, in both modes', async () => {
  for (const bad of ['0/2', '3/2', '1', '1/', '1/2/3', 'x/y', '1/200', '01/2', '1/02', '1/100', ' 1/2', '1/2\n', '-1/2', '1.5/2']) {
    for (const mode of ['unit', 'browser']) {
      assert.deepEqual(await runOf(root, bad, mode), { code: 2, names: [], logs: [`run-tests: SF_TEST_PART must be <part>/<parts>, as 1/12, not ${JSON.stringify(bad)}`] });
    }
  }
});

test('SF_TEST_PART shares out the browser files too, each counting the same whatever TIMES_FILE says', () =>
  withNamed('dist/test/browser', ['a', 'b', 'c'], async (dir) => {
    await withTimes(dir, { c: 500 });
    assert.deepEqual(await runOf(dir, '1/2', 'browser'), { code: 0, names: ['a', 'c'], logs: ['run-tests: part 1 of 2: 2 of 3 test files'] });
    assert.deepEqual(await runOf(dir, '2/2', 'browser'), { code: 0, names: ['b'], logs: ['run-tests: part 2 of 2: 1 of 3 test files'] });
  }));

test('SF_TEST_PART in a folder without a test file fails as a run without it', () =>
  withNamed('dist/test', [], async (dir) => {
    assert.deepEqual(await runOf(dir, '1/2'), { code: 1, names: [], logs: ['run-tests: no test files match dist/test/*.test.js (run npm run build first)'] });
  }));

// The parts of a whole test's workflow file are 1 to n, one machine each, and its last step, the
// tests, shares the files out among n.
function checkMachines(workflow: string): void {
  const { jobs } = parse(workflow) as { jobs: { test: { strategy: { matrix: { part: number[] } }; steps: { env?: Record<string, string> }[] } } };
  const { matrix } = jobs.test.strategy;
  // The whole matrix: an exclude would take a machine out as well.
  assert.deepEqual(matrix, { part: matrix.part.map((_, at) => at + 1) });
  assert.equal(jobs.test.steps.at(-1)!.env?.SF_TEST_PART, `\${{ matrix.part }}/${matrix.part.length}`);
}

test("GitHub's machines take every part: the workflow file's list and its number of parts agree, and one machine less fails", async () => {
  // This file is dist/test/run-tests.test.js.
  const workflow = await readFile(new URL('../../../.github/workflows/whole-test.yml', import.meta.url), 'utf8');
  checkMachines(workflow);
  const list = /part: \[(.*)\]/.exec(workflow)![1]!;
  const machines = list.split(', ');
  for (const gone of machines) {
    const fewer = workflow.replace(list, machines.filter((machine) => machine !== gone).join(', '));
    assert.throws(() => checkMachines(fewer), assert.AssertionError, `without machine ${gone}`);
  }
});

test("GitHub's machines pass each setting of the tests by its name, and its value stays readable in what the factory redacts", async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/whole-test.yml', import.meta.url), 'utf8');
  const { jobs } = parse(workflow) as { jobs: { test: { steps: { env?: Record<string, unknown>; run?: string }[] } } };
  const { env = {}, run = '' } = jobs.test.steps.at(-1)!;
  const names = Object.keys(env);
  assert.deepEqual(names, ['SF_TEST_PART', 'SF_TEST_CONCURRENCY', 'SF_TEST_BUSY_LOAD', 'SF_TEST_NICE', 'SF_TEST_FILE_TIMEOUT_MS']);
  // The step's own command, run by bash as GitHub does, with the tests replaced by a look at the environment.
  const command = "bash -c 'npm run typecheck && npm test'";
  assert.ok(run.trimEnd().endsWith(command), run);
  const values = Object.fromEntries(names.map((name, index) => [name, name === 'SF_TEST_PART' ? '3/20' : String(index + 4)]));
  const shown = spawnSync('bash', ['-e', '-c', run.replace(command, `'${process.execPath}' -p 'JSON.stringify(process.env)'`)], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/home/runner', USER: 'runner', SHELL: '/bin/bash', GITHUB_RUN_ID: '1001', SF_TEST_SECRET: 'x', ...values },
  });
  assert.equal(shown.status, 0, shown.stderr);
  const passed = JSON.parse(shown.stdout) as Record<string, string>;
  assert.deepEqual(Object.fromEntries(Object.entries(passed).filter(([name]) => name.startsWith('SF_') || name.startsWith('GITHUB_'))), values);
  const text = `the values ${Object.values(values).join(' and ')}`;
  assert.equal(new Redactor({ cwd: root, env: values, home: '/home/runner' }).text(text), text);
  // Each by its own name: another one of the prefix stays hidden.
  assert.equal(new Redactor({ cwd: root, env: { ...values, SF_TEST_SECRET: 'opaque' }, home: '/home/runner' }).text('opaque'), '[redacted:SF_TEST_SECRET]');
});

test("every entry of the repository's own TIMES_FILE is a whole number of seconds above zero", async () => {
  const times = Object.entries(JSON.parse(await readFile(new URL(`../../${TIMES_FILE}`, import.meta.url), 'utf8')) as Record<string, unknown>);
  assert.ok(times.length > 0);
  assert.deepEqual(times.filter(([, seconds]) => !Number.isSafeInteger(seconds) || Number(seconds) < 1), []);
});

test('the retries, the last line and the exit code keep the alphabetical order, whatever started first', () =>
  withNamed('dist/test', ['runner', 'alpha', 'beta'], async (dir) => {
    await withTimes(dir, { runner: 200 });
    const [alpha, runner] = ['dist/test/alpha.test.js', 'dist/test/runner.test.js'];
    // With a part too: 1/1 is every file, shared out.
    for (const [part, lines] of [['', []], ['1/1', ['run-tests: part 1 of 1: 3 of 3 test files']]] as const) {
      const { deps, spawned, written, logs } = fakeDeps({
        root: dir,
        env: { SF_TEST_CONCURRENCY: '1', SF_TEST_PART: part },
        emit: (child) => exitWith(child.file === runner ? 3 : child.file === alpha ? 7 : 0)(child),
      });
      assert.equal(await main(['unit'], deps), 7);
      assert.deepEqual(spawned.map(({ args }) => args.at(-1)), [runner, alpha, 'dist/test/beta.test.js', alpha, runner]);
      assert.deepEqual(logs, [...lines, `run-tests: 2 of 3 test files failed: ${alpha}, ${runner}`]);
      // The failing files' reports, after the passing file's.
      assert.deepEqual(written.slice(1).map((text) => text.split(' ')[1]), [alpha, runner]);
    }
  }));

test("mode browser starts the package's browser files in the alphabetical order", async () => {
  const names = (await readdir(new URL('../../test/browser/', import.meta.url))).filter((name) => name.endsWith('.test.ts')).map((name) => name.slice(0, -'.test.ts'.length));
  assert.ok(names.length > 1);
  await withNamed('dist/test/browser', names, async (dir) => {
    const { deps, spawned } = fakeDeps({ root: dir, env: { SF_TEST_CONCURRENCY: '1' }, emit: exitWith(0) });
    assert.equal(await main(['browser'], deps), 0);
    assert.deepEqual(spawned.map(({ args }) => args.at(-1)), names.map((name) => `dist/test/browser/${name}.test.js`).sort());
  });
});

test('an unknown or missing mode exits 2 and runs nothing', async () => {
  for (const argv of [['all'], []]) {
    const { deps, spawned, logs } = fakeDeps({ emit: exitWith(0) });
    assert.equal(await main(argv, deps), 2);
    assert.equal(spawned.length, 0);
    assert.equal(logs.length, 1);
  }
});

test('an invalid SF_TEST_CONCURRENCY, SF_TEST_NICE or SF_TEST_FILE_TIMEOUT_MS exits 2 before any test runs', async () => {
  for (const env of [{ SF_TEST_CONCURRENCY: '0' }, { SF_TEST_CONCURRENCY: '1.5' }, { SF_TEST_NICE: '5' }, { SF_TEST_FILE_TIMEOUT_MS: '0' }, { SF_TEST_FILE_TIMEOUT_MS: '5m' }, { SF_TEST_FILE_TIMEOUT_MS: '3000000000' }]) {
    const { deps, spawned, logs } = fakeDeps({ env, emit: exitWith(0) });
    assert.equal(await main(['unit'], deps), 2);
    assert.equal(spawned.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, new RegExp(Object.keys(env)[0]!));
  }
});

test('no file to run exits 1 with one line', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'sf-run-tests-empty-'));
  try {
    const { deps, spawned, logs } = fakeDeps({ root: empty, emit: exitWith(0) });
    assert.equal(await main(['unit'], deps), 1);
    assert.equal(spawned.length, 0);
    assert.deepEqual(logs, ['run-tests: no test files match dist/test/*.test.js (run npm run build first)']);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test("a failing file's exit code is passed on, the other files still run, and the failing files are named", async () => {
  for (const code of [1, 7]) {
    const { deps, spawned, logs } = fakeDeps({ env: { SF_TEST_RETRY: '0' }, emit: (child) => exitWith(child.file === FILES[1] ? code : 0)(child) });
    assert.equal(await main(['unit'], deps), code);
    assert.equal(spawned.length, 3);
    assert.deepEqual(logs, [`run-tests: 1 of 3 test files failed: ${FILES[1]}`]);
  }
});

test("a failing file's output comes after every passing file's, so the run's last lines show the failure", async () => {
  const { deps, written, logs } = fakeDeps({
    env: { SF_TEST_CONCURRENCY: '1', SF_TEST_RETRY: '0' },
    emit: (child) => {
      child.stdout.emit('data', Buffer.from(`${child.file} says\n`));
      exitWith(child.file === FILES[0] ? 1 : 0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  assert.deepEqual(written.map((text) => text.split('\n')[1]), [`${FILES[1]} says`, `${FILES[2]} says`, `${FILES[0]} says`]);
  assert.match(written[2]!, /^run-tests: dist\/test\/a\.test\.js \(exit 1, /);
  assert.deepEqual(logs, [`run-tests: 1 of 3 test files failed: ${FILES[0]}`]);
});

test('a child killed by a signal gives 1 and prints the signal', async () => {
  const { deps, logs, written } = fakeDeps({ env: { SF_TEST_RETRY: '0' }, emit: (child) => exitWith(child.file === FILES[0] ? null : 0, child.file === FILES[0] ? 'SIGTERM' : null)(child) });
  assert.equal(await main(['unit'], deps), 1);
  assert.match(written.at(-1)!, new RegExp(`^run-tests: ${FILES[0]} \\(was killed by SIGTERM, `));
  assert.deepEqual(logs, [`run-tests: 1 of 3 test files failed: ${FILES[0]}`]);
});

test('a file past SF_TEST_FILE_TIMEOUT_MS is killed, named with the limit, and the run exits 1; the others pass', async () => {
  const { deps, killed, logs, written, children } = fakeDeps({
    env: { SF_TEST_FILE_TIMEOUT_MS: '50' },
    emit: (child) => {
      if (child.file === FILES[2]) {
        // It hangs after its first line.
        child.stdout.emit('data', Buffer.from('waiting forever\n'));
        return;
      }
      exitWith(0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  const stuck = children.find((child) => child.file === FILES[2])!;
  assert.deepEqual(killed, [stuck.pid]);
  assert.deepEqual(logs, [`run-tests: ${FILES[2]} exceeded 50 ms and was killed`, `run-tests: 1 of 3 test files failed: ${FILES[2]}`]);
  // What it wrote before it was killed is printed, last, after the files that passed.
  assert.equal(written.length, 3);
  assert.equal(written[2]!.replace(/, \d+\.\d s\)/, ', T s)'), `run-tests: ${FILES[2]} (exceeded 50 ms and was killed, T s)\nwaiting forever\n`);
});

test('a file under the limit is not killed', async () => {
  const { deps, killed } = fakeDeps({ env: { SF_TEST_FILE_TIMEOUT_MS: '5000' }, emit: (child) => setTimeout(() => exitWith(0)(child), 30) });
  assert.equal(await main(['unit'], deps), 0);
  assert.deepEqual(killed, []);
});

test('a file that exited before its limit is not killed, even when its output closes after the limit', async () => {
  const { deps, killed, logs } = fakeDeps({
    env: { SF_TEST_FILE_TIMEOUT_MS: '40' },
    emit: (child) => {
      child.emit('exit', 0, null);
      setTimeout(() => child.emit('close', 0, null), 120);
    },
  });
  assert.equal(await main(['unit'], deps), 0);
  assert.deepEqual(killed, []);
  assert.deepEqual(logs, []);
});

test('marked: the processes whose environment carries the mark, this one left out', async () => {
  const proc = await mkdtemp(join(tmpdir(), 'sf-run-tests-proc-'));
  try {
    const put = async (pid: number, environ: string[]) => {
      await mkdir(join(proc, String(pid)));
      await writeFile(join(proc, String(pid), 'environ'), `${environ.join('\0')}\0`);
    };
    await put(10, ['PATH=/bin', `${RUN_MARK}=7-1`]);
    await put(11, [`${RUN_MARK}=7-12`]);
    await put(12, ['A=b']);
    await put(13, [`${RUN_MARK}=7-1`]);
    await mkdir(join(proc, '14'));
    await mkdir(join(proc, 'self'));
    assert.deepEqual(marked('7-1', proc, 13).sort(), [10]);
    assert.deepEqual(marked('7-1', join(proc, 'missing')), []);
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});

test('a file whose output is still open after the grace failed: its group and the processes that hold its output are killed, and the run exits 1', async () => {
  assert.equal(CLOSE_GRACE_MS, 5000);
  const { deps, killed, logs, written } = fakeDeps({
    env: { SF_TEST_RETRY: '0' },
    closeGraceMs: 30,
    // A server the file left, outside the child's group and tree, holds its output.
    marked: (mark) => (mark === `${process.pid}-2` ? [7777] : []),
    emit: (child) => {
      if (child.file === FILES[1]) {
        child.stdout.emit('data', Buffer.from('all passed\n'));
        child.emit('exit', 0, null);
        return;
      }
      exitWith(0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  assert.deepEqual(killed, [4243, 7777]);
  const left = 'exited (0), but processes it left kept its output open 30 ms later and were killed';
  assert.deepEqual(logs, [`run-tests: ${FILES[1]} ${left}`, `run-tests: 1 of 3 test files failed: ${FILES[1]}`]);
  assert.ok(written.at(-1)!.startsWith(`run-tests: ${FILES[1]} (${left}, `), written.at(-1));
  assert.ok(written.at(-1)!.endsWith(' s)\nall passed\n'), written.at(-1));
});

test('SF_TEST_NICE=0 skips the priority call', async () => {
  const { deps, priorities } = fakeDeps({ env: { SF_TEST_NICE: '0' }, emit: exitWith(0) });
  assert.equal(await main(['unit'], deps), 0);
  assert.deepEqual(priorities, []);
});

test('a failing priority call warns once and the tests still run', async () => {
  const { deps, spawned, logs } = fakeDeps({
    emit: exitWith(0),
    setPriority: () => {
      throw Object.assign(new Error('A system error occurred: uv_os_setpriority returned EACCES'), { code: 'ERR_SYSTEM_ERROR' });
    },
  });
  assert.equal(await main(['unit'], deps), 0);
  assert.equal(spawned.length, 3);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /priority/);
});

test('a failing priority call does not hide a failing test run', async () => {
  const { deps } = fakeDeps({
    emit: exitWith(1),
    setPriority: () => {
      throw new Error('not permitted');
    },
  });
  assert.equal(await main(['unit'], deps), 1);
});

test('a spawn that emits error gives 1 with its line, and no priority call without a pid', async () => {
  const { deps, priorities, logs, written } = fakeDeps({
    env: { SF_TEST_RETRY: '0' },
    pid: undefined,
    emit: (child) => {
      child.emit('error', Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' }));
      // Node may still report a close after a failed spawn; it must not turn the result into 0.
      child.emit('close', 0, null);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  assert.deepEqual(priorities, []);
  assert.deepEqual(logs, [`run-tests: 3 of 3 test files failed: ${FILES.join(', ')}`]);
  assert.deepEqual(written.map((text) => text.replace(/, \d+\.\d s\)\n$/, ')')), FILES.map((file) => `run-tests: ${file} (could not start node --test: spawn node ENOENT)`));
});

test('an interrupt kills the running files and starts no more; the run exits 1', async () => {
  let interrupt: (() => void) | undefined;
  let removed = false;
  const { deps, spawned, killed, logs } = fakeDeps({
    env: { SF_TEST_CONCURRENCY: '1' },
    emit: () => interrupt!(),
  });
  deps.onInterrupt = (stop) => {
    interrupt = stop;
    return () => {
      removed = true;
    };
  };
  assert.equal(await main(['unit'], deps), 1);
  assert.equal(spawned.length, 1);
  assert.deepEqual(killed, [4242]);
  assert.equal(logs[0], 'run-tests: interrupted; the running test files are killed');
  assert.equal(removed, true);
});

// An emit that writes `<file> run <n>` and exits with code(file, n), n counting the file's runs from 1.
function byRun(code: (file: string, run: number) => number): (child: FakeChild) => void {
  const runs = new Map<string, number>();
  return (child) => {
    const run = (runs.get(child.file) ?? 0) + 1;
    runs.set(child.file, run);
    child.stdout.emit('data', Buffer.from(`${child.file} run ${run}\n`));
    exitWith(code(child.file, run))(child);
  };
}

const timeless = (text: string): string => text.replace(/, \d+\.\d s\)/g, ', T s)');
const withoutMark = (env: Record<string, string | undefined>) => Object.fromEntries(Object.entries(env).filter(([name]) => name !== RUN_MARK));

test('a file that fails, then passes on its retry, counts as passed: the summary names it, and its first output is printed under a heading', async () => {
  const { deps, spawned, written, logs } = fakeDeps({ env: { KEEP: 'me' }, emit: byRun((file, run) => (file === FILES[1] && run === 1 ? 1 : 0)) });
  assert.equal(await main(['unit', '--test-name-pattern=foo'], deps), 0);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), [...FILES, FILES[1]]);
  // The same arguments and environment, a mark of its own.
  assert.deepEqual(spawned[3]!.args, spawned[1]!.args);
  assert.deepEqual(withoutMark(spawned[3]!.env), withoutMark(spawned[1]!.env));
  assert.notEqual(spawned[3]!.env[RUN_MARK], spawned[1]!.env[RUN_MARK]);
  assert.deepEqual(logs, [`run-tests: 3 test files passed (1 after a retry: ${FILES[1]})`]);
  assert.equal(written.length, 3);
  assert.equal(
    timeless(written.at(-1)!),
    `--- ${FILES[1]} failed on the first run, passed on the retry ---\nrun-tests: ${FILES[1]} (exit 1, T s)\n${FILES[1]} run 1\nrun-tests: ${FILES[1]} (exit 0, T s)\n${FILES[1]} run 2\n`,
  );
});

test('a file that fails again on its retry fails the run, with both outputs printed last', async () => {
  const { deps, spawned, written, logs } = fakeDeps({ emit: byRun((file) => (file === FILES[0] ? 7 : 0)) });
  assert.equal(await main(['unit'], deps), 7);
  assert.equal(spawned.length, 4);
  assert.deepEqual(logs, [`run-tests: 1 of 3 test files failed: ${FILES[0]}`]);
  assert.equal(
    timeless(written.at(-1)!),
    `--- ${FILES[0]} failed on the first run and on the retry ---\nrun-tests: ${FILES[0]} (exit 7, T s)\n${FILES[0]} run 1\nrun-tests: ${FILES[0]} (exit 7, T s)\n${FILES[0]} run 2\n`,
  );
});

test('of two retried files, one passing and one failing again, the run fails and both are printed', async () => {
  const { deps, spawned, written, logs } = fakeDeps({ emit: byRun((file, run) => (file === FILES[0] || (file === FILES[2] && run === 1) ? 1 : 0)) });
  assert.equal(await main(['unit'], deps), 1);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), [...FILES, FILES[0], FILES[2]]);
  assert.deepEqual(logs, [`run-tests: 1 of 3 test files failed: ${FILES[0]}`]);
  assert.match(written.join(''), new RegExp(`--- ${FILES[2]} failed on the first run, passed on the retry ---\\n`));
  assert.match(written.at(-1)!, new RegExp(`^--- ${FILES[0]} failed on the first run and on the retry ---\\n`));
});

test('a retry that hangs is killed at the same limit', async () => {
  const { deps, spawned, logs } = fakeDeps({
    env: { SF_TEST_FILE_TIMEOUT_MS: '50' },
    emit: (child) => {
      if (child.file !== FILES[1]) return exitWith(0)(child);
      // Fails at once on its first run; hangs on its retry.
      if (spawned.length <= FILES.length) exitWith(1)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  assert.equal(spawned.length, 4);
  assert.deepEqual(logs, [`run-tests: ${FILES[1]} exceeded 50 ms and was killed`, `run-tests: 1 of 3 test files failed: ${FILES[1]}`]);
});

// A root of its own with n test files, for the time of use; their paths as the run names them.
async function withFiles(n: number, use: (dir: string, files: string[]) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-run-tests-many-'));
  try {
    await mkdir(join(dir, 'dist', 'test'), { recursive: true });
    const files = Array.from({ length: n }, (_, index) => `dist/test/f${index + 1}.test.js`);
    for (const file of files) await writeFile(join(dir, file), '');
    await use(dir, files);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('retries run one at a time, after the parallel run; up to six failed files are retried', () => withFiles(6, async (dir, files) => {
  let firstRunsLeft = files.length;
  let retriesNow = 0;
  let most = 0;
  let early = false;
  const runs = new Map<string, number>();
  const { deps, spawned } = fakeDeps({
    root: dir,
    emit: (child) => {
      const run = (runs.get(child.file) ?? 0) + 1;
      runs.set(child.file, run);
      if (run === 1) {
        firstRunsLeft -= 1;
        return exitWith(1)(child);
      }
      if (firstRunsLeft > 0) early = true;
      retriesNow += 1;
      most = Math.max(most, retriesNow);
      setTimeout(() => {
        retriesNow -= 1;
        exitWith(0)(child);
      }, 20);
    },
  });
  assert.equal(await main(['unit'], deps), 0);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), [...files, ...files]);
  assert.equal(most, 1);
  assert.equal(early, false);
}));

test('seven failed files are not retried', () => withFiles(7, async (dir, files) => {
  const { deps, spawned, logs } = fakeDeps({ root: dir, emit: byRun((_, run) => (run === 1 ? 1 : 0)) });
  assert.equal(await main(['unit'], deps), 1);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), files);
  assert.deepEqual(logs, [`run-tests: 7 of 7 test files failed: ${files.join(', ')}`]);
}));

test('a file killed at its limit is not retried, nor is any other failed file of the run', async () => {
  const { deps, spawned, logs } = fakeDeps({
    env: { SF_TEST_FILE_TIMEOUT_MS: '50' },
    emit: (child) => {
      if (child.file === FILES[2]) return;
      exitWith(child.file === FILES[0] ? 1 : 0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  assert.equal(spawned.length, 3);
  assert.deepEqual(logs, [`run-tests: ${FILES[2]} exceeded 50 ms and was killed`, `run-tests: 2 of 3 test files failed: ${FILES[0]}, ${FILES[2]}`]);
});

test('SF_TEST_RETRY=0 turns the retry off; any other value leaves it on', async () => {
  const off = fakeDeps({ env: { SF_TEST_RETRY: '0' }, emit: byRun((file, run) => (file === FILES[1] && run === 1 ? 1 : 0)) });
  assert.equal(await main(['unit'], off.deps), 1);
  assert.equal(off.spawned.length, 3);
  for (const value of ['', '1', 'no', 'off']) {
    const on = fakeDeps({ env: { SF_TEST_RETRY: value }, emit: byRun((file, run) => (file === FILES[1] && run === 1 ? 1 : 0)) });
    assert.equal(await main(['unit'], on.deps), 0, value);
    assert.equal(on.spawned.length, 4, value);
  }
});

test('an interrupt during a retry kills it and starts no more; the run exits 1', async () => {
  let interrupt: (() => void) | undefined;
  const { deps, spawned, killed } = fakeDeps({
    emit: (child) => {
      // The first runs fail; the first retry is interrupted.
      if (spawned.length <= FILES.length) return exitWith(1)(child);
      interrupt!();
    },
  });
  deps.onInterrupt = (stop) => {
    interrupt = stop;
    return () => undefined;
  };
  assert.equal(await main(['unit'], deps), 1);
  assert.equal(spawned.length, 4);
  assert.deepEqual(killed, [4245]);
});

// The one folder that holds the state files of a run's children.
function stateFolder(spawned: readonly Spawned[]): string {
  const folders = new Set(spawned.map(({ args }) => dirname(stateOf(args)!)));
  assert.equal(folders.size, 1);
  return [...folders][0]!;
}

test('each file has a state file of its own, which its retry gets again as its first run left it; the folder of the states is gone after the run', async () => {
  for (const mode of ['unit', 'browser']) {
    const files = mode === 'unit' ? FILES : ['dist/test/browser/x.test.js'];
    const failing = files.at(-1)!;
    for (const [second, code] of [[0, 0], [1, 1]] as const) {
      const { deps, spawned } = fakeDeps({ emit: byRun((file, run) => (file !== failing ? 0 : run === 1 ? 1 : second)) });
      assert.equal(await main([mode], deps), code);
      const folder = stateFolder(spawned);
      assert.equal(dirname(folder), tmpdir());
      assert.match(basename(folder), /^sf-run-tests-state-/);
      assert.deepEqual(spawned.map(({ args }) => stateOf(args)), [...files, failing].map((file) => join(folder, `${basename(file)}.json`)));
      assert.deepEqual(spawned.at(-1)!.args, spawned.at(-2)!.args);
      // Nothing before a first run, the first run's one attempt before the retry; a third run never came.
      assert.deepEqual(spawned.map(({ state }) => state), [...files.map(() => undefined), '[{}]']);
      assert.equal(existsSync(folder), false);
    }
  }
});

test('the folder of the states is gone after an interrupted run, and after one that threw', async () => {
  let interrupt: (() => void) | undefined;
  const interrupted = fakeDeps({ emit: () => interrupt!() });
  interrupted.deps.onInterrupt = (stop) => {
    interrupt = stop;
    return () => undefined;
  };
  assert.equal(await main(['unit'], interrupted.deps), 1);
  assert.equal(existsSync(stateFolder(interrupted.spawned)), false);

  const thrown = fakeDeps({ env: { SF_TEST_CONCURRENCY: '1' }, emit: exitWith(0) });
  const { spawn: start } = thrown.deps;
  thrown.deps.spawn = (command, args, options) => {
    if (args.at(-1) === FILES[1]) {
      // The folder was there until now.
      assert.equal(existsSync(stateFolder(thrown.spawned)), true);
      throw new Error('no more processes');
    }
    return start(command, args, options);
  };
  await assert.rejects(main(['unit'], thrown.deps), /no more processes/);
  assert.equal(existsSync(stateFolder(thrown.spawned)), false);
});

test('a run that throws while another file runs kills that file, starts no more, and keeps the folder of the states until it has ended', async () => {
  let removed = false;
  // The third lane starts in the same tick as the one that throws, and takes no file.
  const { deps, spawned, children, killed } = fakeDeps({ env: { SF_TEST_CONCURRENCY: '3' }, emit: () => undefined });
  const { spawn: start } = deps;
  const asked: string[] = [];
  deps.spawn = (command, args, options) => {
    asked.push(args.at(-1)!);
    if (args.at(-1) === FILES[1]) throw new Error('no more processes');
    return start(command, args, options);
  };
  // The child ends a while after its kill, and writes its state then: without the folder that throws.
  let ended = false;
  deps.kill = (pid) => {
    killed.push(pid);
    setTimeout(() => {
      exitWith(0)(children.find((child) => child.pid === pid)!);
      ended =existsSync(stateOf(spawned[0]!.args)!);
    }, 30);
  };
  deps.onInterrupt = () => () => {
    removed = true;
  };
  await assert.rejects(main(['unit'], deps), /no more processes/);
  assert.equal(ended, true);
  assert.deepEqual(killed, [children[0]!.pid]);
  assert.deepEqual(asked, [FILES[0], FILES[1]]);
  assert.equal(existsSync(stateFolder(spawned)), false);
  assert.equal(removed, true);
});

test('a retry that passed without a test that passed in it proves nothing: its state goes, the whole file runs, and that run decides', async () => {
  const entry = (attempt: unknown) => ({ 'a:1:1': { name: 'a', children: [], passed_on_attempt: attempt } });
  const states = [
    // Every test passed on the first run, or none is named.
    JSON.stringify([entry(0), entry(0)]),
    JSON.stringify([entry(0), {}]),
    // The pass of an earlier attempt's object does not count.
    JSON.stringify([entry(1), entry(0)]),
    '',
    '[{}, {"a:1:1": {"passed_on_attempt": 1}',
    ...[null, 1, {}, [], [{}, null], [{}, 'text'], [{}, { a: null }], [{}, entry('1')], { 1: entry(1), length: 2 }].map((value) => JSON.stringify(value)),
    // An attempt or a test of another shape, beside one that names this attempt or around it.
    ...[[{}, [{ passed_on_attempt: 1 }]], [[], entry(1)], [null, entry(1)], ['text', entry(1)], [{}, { ...entry(1), b: null }], [{}, { ...entry(1), b: {} }], [{ b: 'text' }, entry(1)]].map((value) => JSON.stringify(value)),
  ];
  for (const state of states) {
    for (const third of [0, 5]) {
      const { deps, spawned, logs, written } = fakeDeps({
        emit: byRun((file, run) => (file !== FILES[1] || run === 2 ? 0 : run === 1 ? 1 : third)),
        // The retry is the fourth child.
        state: (nth) => (nth === 4 ? state : undefined),
      });
      assert.equal(await main(['unit'], deps), third, state);
      assert.deepEqual(spawned.map(({ args }) => args.at(-1)), [...FILES, FILES[1], FILES[1]], state);
      assert.deepEqual(spawned[4]!.args, spawned[1]!.args);
      assert.deepEqual(spawned.slice(3).map((child) => child.state), ['[{}]', undefined], state);
      assert.deepEqual(logs, [third === 0 ? `run-tests: 3 test files passed (1 after a retry: ${FILES[1]})` : `run-tests: 1 of 3 test files failed: ${FILES[1]}`]);
      const how = third === 0 ? 'failed on the first run, passed on the retry' : 'failed on the first run and on the retry';
      assert.equal(
        timeless(written.at(-1)!),
        `--- ${FILES[1]} ${how} ---\nrun-tests: ${FILES[1]} (exit 1, T s)\n${FILES[1]} run 1\nrun-tests: ${FILES[1]} (exit ${third}, T s)\n${FILES[1]} run 3\n`,
      );
    }
  }
});

test('a Node without --test-rerun-failures gets no state file, and the retry is the whole file, once', async () => {
  const { deps, spawned, logs } = fakeDeps({ emit: byRun((file, run) => (file === FILES[1] && run === 1 ? 1 : 0)) });
  deps.rerunFailures = false;
  assert.equal(await main(['unit'], deps), 0);
  assert.deepEqual(spawned.map(({ args }) => args), [...FILES, FILES[1]!].map((file) => ['--test', '--test-timeout=120000', file]));
  assert.deepEqual(logs, [`run-tests: 3 test files passed (1 after a retry: ${FILES[1]})`]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// The lines of a run that gave way, on 20 cores (a busy limit of 15) at a load of 15.
const BUSY_LINE = 'run-tests: the machine is busy (load 15.0 at or above 15.0): fewer files at once until it calms';
const UNDER_A_MINUTE = "; it gave way to the machine's load for under a minute";

// An emit that ends each file with code 0 after ms, and counts the most files running at once.
function counting(ms: number): { most: () => number; emit: (child: FakeChild) => void } {
  let now = 0;
  let most = 0;
  return {
    most: () => most,
    emit: (child) => {
      now += 1;
      most = Math.max(most, now);
      setTimeout(() => {
        now -= 1;
        exitWith(0)(child);
      }, ms);
    },
  };
}

test('below the busy limit, min(N, files) files start at once, and the run prints what it printed before', async () => {
  for (const [env, most] of [[{}, 3], [{ SF_TEST_CONCURRENCY: '2' }, 2]] as const) {
    const count = counting(20);
    const { deps, spawned, logs } = fakeDeps({ env, cores: 20, load: () => 14.9, busyPollMs: 5, emit: count.emit });
    assert.equal(await main(['unit'], deps), 0);
    assert.equal(spawned.length, 3);
    assert.equal(count.most(), most);
    assert.deepEqual(logs, []);
  }
});

test("at or above the busy limit one file runs at a time, the next starting as soon as it ends; the busy line comes once and the summary says the run gave way", async () => {
  assert.equal(BUSY_POLL_MS, 5000);
  const count = counting(20);
  // No poll comes during the run: only a file's end lets the next one start.
  const { deps, spawned, logs } = fakeDeps({ cores: 20, load: () => 15, busyPollMs: 60_000, emit: count.emit });
  const started = Date.now();
  assert.equal(await main(['unit'], deps), 0);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), FILES);
  assert.equal(count.most(), 1);
  assert.deepEqual(logs, [BUSY_LINE, `run-tests: 3 test files passed${UNDER_A_MINUTE}`]);
});

test('when the load drops below the limit, every waiting lane starts at the next poll; the time waited counts once, however many lanes waited', async (t) => {
  let clock = 1_000_000;
  t.mock.method(Date, 'now', () => clock);
  let load = 20;
  const held: FakeChild[] = [];
  const { deps, spawned, logs } = fakeDeps({ cores: 20, load: () => load, busyPollMs: 10, emit: (child) => void held.push(child) });
  const run = main(['unit'], deps);
  // Several polls at a busy load: the first file runs alone.
  await sleep(80);
  assert.equal(spawned.length, 1);
  // Two lanes wait for 125 s together: 2 min, not 4.
  clock += 125_000;
  load = 3;
  await sleep(80);
  assert.equal(spawned.length, 3);
  for (const child of held) exitWith(0)(child);
  assert.equal(await run, 0);
  assert.deepEqual(logs, [
    'run-tests: the machine is busy (load 20.0 at or above 15.0): fewer files at once until it calms',
    "run-tests: 3 test files passed; it gave way to the machine's load for 2 min",
  ]);
});

test("the busy limit is 0.75 times the machine's cores, not the cores of the run's quota", async () => {
  // A run under a quota of 8 cores on a 20-core machine: a load of 10 is not busy (the limit is 15, not 6).
  const calm = fakeDeps({ cores: 8, load: () => 10, busyPollMs: 5, emit: exitWith(0) });
  calm.deps.machineCores = 20;
  assert.equal(await main(['unit'], calm.deps), 0);
  assert.deepEqual(calm.logs, []);
  const busy = fakeDeps({ cores: 8, load: () => 15, busyPollMs: 5, emit: exitWith(0) });
  busy.deps.machineCores = 20;
  assert.equal(await main(['unit'], busy.deps), 0);
  assert.deepEqual(busy.logs, [BUSY_LINE, `run-tests: 3 test files passed${UNDER_A_MINUTE}`]);
});

test('an interrupt while lanes give way kills the running file and starts no other; no summary', async () => {
  let interrupt: (() => void) | undefined;
  const { deps, spawned, killed, logs } = fakeDeps({ cores: 20, load: () => 15, busyPollMs: 60_000, emit: () => void setTimeout(() => interrupt!(), 20) });
  deps.onInterrupt = (stop) => {
    interrupt = stop;
    return () => undefined;
  };
  const started = Date.now();
  assert.equal(await main(['unit'], deps), 1);
  // No wait lasts until its poll.
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  assert.equal(spawned.length, 1);
  assert.deepEqual(killed, [4242]);
  assert.deepEqual(logs, [BUSY_LINE, 'run-tests: interrupted; the running test files are killed']);
});

test('a file killed at its limit while the machine is busy is retried once, alone, and passes on the retry', async () => {
  const { deps, spawned, logs, written } = fakeDeps({
    env: { SF_TEST_FILE_TIMEOUT_MS: '50' },
    cores: 20,
    load: () => 15,
    busyPollMs: 5,
    emit: (child) => {
      // b hangs on its first run and passes on its retry.
      if (child.file === FILES[1] && spawned.filter(({ args }) => args.at(-1) === FILES[1]).length === 1) return;
      exitWith(0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 0);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), [...FILES, FILES[1]]);
  // The killed run left no state, so its retry was the state's first attempt.
  assert.equal(spawned[3]!.state, undefined);
  assert.deepEqual(logs, [BUSY_LINE, `run-tests: ${FILES[1]} exceeded 50 ms and was killed`, `run-tests: 3 test files passed (1 after a retry: ${FILES[1]})${UNDER_A_MINUTE}`]);
  assert.equal(
    timeless(written.at(-1)!),
    `--- ${FILES[1]} failed on the first run, passed on the retry ---\nrun-tests: ${FILES[1]} (exceeded 50 ms and was killed, T s)\nrun-tests: ${FILES[1]} (exit 0, T s)\n`,
  );
});

test('a file killed at its limit while the machine is busy, and again on its retry, fails the run; the failure line says the run gave way', async () => {
  const { deps, spawned, logs } = fakeDeps({
    env: { SF_TEST_FILE_TIMEOUT_MS: '50' },
    cores: 20,
    load: () => 15,
    busyPollMs: 5,
    emit: (child) => {
      if (child.file !== FILES[1]) exitWith(0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  assert.deepEqual(spawned.map(({ args }) => args.at(-1)), [...FILES, FILES[1]]);
  const killedLine = `run-tests: ${FILES[1]} exceeded 50 ms and was killed`;
  assert.deepEqual(logs, [BUSY_LINE, killedLine, killedLine, `run-tests: 1 of 3 test files failed: ${FILES[1]}${UNDER_A_MINUTE}`]);
});

test('a file killed at its limit while the load is below the busy limit is not retried, and the run prints what it printed before', async () => {
  const { deps, spawned, logs } = fakeDeps({
    env: { SF_TEST_FILE_TIMEOUT_MS: '50' },
    cores: 20,
    load: () => 14.9,
    busyPollMs: 5,
    emit: (child) => {
      if (child.file !== FILES[1]) exitWith(0)(child);
    },
  });
  assert.equal(await main(['unit'], deps), 1);
  assert.equal(spawned.length, 3);
  assert.deepEqual(logs, [`run-tests: ${FILES[1]} exceeded 50 ms and was killed`, `run-tests: 1 of 3 test files failed: ${FILES[1]}`]);
});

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

test('killTree stops the tree, then kills the group and every process below the root, those of other groups too', () => {
  const sent: Array<[number, string]> = [];
  const tree: Record<number, number[]> = { 10: [11, 12], 11: [13] };
  let rounds = 0;
  killTree(10, (pid, signal) => void sent.push([pid, signal]), (pid) => {
    rounds += 1;
    // A child appears in the second look, as a fork racing the stop would.
    const below = (from: number): number[] => (tree[from] ?? []).flatMap((child) => [child, ...below(child)]);
    return rounds === 1 ? below(pid).filter((entry) => entry !== 13) : below(pid);
  });
  const stopped = sent.filter(([, signal]) => signal === 'SIGSTOP').map(([pid]) => pid);
  const killed = sent.filter(([, signal]) => signal === 'SIGKILL').map(([pid]) => pid);
  assert.deepEqual(stopped.sort(), [-10, 10, 11, 12, 13].sort());
  assert.deepEqual(killed.sort(), [-10, 10, 11, 12, 13].sort());
  // Every stop comes before the first kill.
  assert.ok(sent.findIndex(([, signal]) => signal === 'SIGKILL') > sent.findLastIndex(([, signal]) => signal === 'SIGSTOP'));
});

test('for real: a file that hangs is killed after its limit with the detached process it started, and the run exits 1', { skip: process.platform !== 'linux' ? 'needs /proc' : false }, async () => {
  const real = await mkdtemp(join(tmpdir(), 'sf-run-tests-real-'));
  // A sleep only this test starts: its argv names a duration nobody else uses.
  const sleep = ['sleep', `600.${String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')}`];
  try {
    await mkdir(join(real, 'dist', 'test'), { recursive: true });
    await writeFile(join(real, 'dist', 'test', 'hang.test.js'), [
      "import { spawn } from 'node:child_process';",
      "import { test } from 'node:test';",
      `test('hangs', async () => { spawn(${JSON.stringify(sleep[0])}, [${JSON.stringify(sleep[1])}], { detached: true, stdio: 'ignore' }); console.log('started'); await new Promise(() => setInterval(() => {}, 1000)); });`,
    ].join('\n'));
    await writeFile(join(real, 'dist', 'test', 'quick.test.js'), "import { test } from 'node:test';\ntest('quick', () => {});\n");
    const logs: string[] = [];
    const written: string[] = [];
    // The child must not think it runs under this file's own test runner.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    const code = await main(['unit', '--test-timeout=600000'], {
      spawn: (command, args, options) => spawn(command, args, { ...options, env: { ...env, ...options.env } }),
      setPriority: () => undefined,
      kill: (pid) => killTree(pid),
      env: { SF_TEST_FILE_TIMEOUT_MS: '3000', SF_TEST_CONCURRENCY: '2' },
      cores: 2,
      load: () => 0,
      log: (line) => void logs.push(line),
      write: (text) => void written.push(text),
      root: real,
    });
    assert.equal(code, 1, `${logs.join('\n')}\n${written.join('')}`);
    assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
    assert.deepEqual(logs, ['run-tests: dist/test/hang.test.js exceeded 3000 ms and was killed', 'run-tests: 1 of 2 test files failed: dist/test/hang.test.js']);
    assert.match(written.at(-1)!, /^run-tests: dist\/test\/hang\.test\.js \(exceeded 3000 ms and was killed, /);
    assert.match(written.join(''), /quick/);
    // SIGKILL is sent before main resolves; the kernel may take a moment to end the process.
    for (const deadline = Date.now() + 5000; (await processesOf(sleep)).length > 0 && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(await processesOf(sleep), []);
  } finally {
    for (const pid of await processesOf(sleep)) process.kill(pid, 'SIGKILL');
    await rm(real, { recursive: true, force: true });
  }
});

// A run of main with the real Node over one test file of the given lines, alone in a folder of its
// own; ran(name) appends a line, and first is whether the file runs for the first time. Its exit code,
// its lines, its output and the lines the tests appended.
async function realRun(lines: readonly string[]): Promise<{ code: number; logs: string[]; output: string; ran: string[] }> {
  const real = await mkdtemp(join(tmpdir(), 'sf-run-tests-again-'));
  try {
    await mkdir(join(real, 'dist', 'test'), { recursive: true });
    await writeFile(join(real, 'dist', 'test', 'one.test.js'), [
      "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
      "import { test } from 'node:test';",
      `const ran = (name) => appendFileSync(${JSON.stringify(join(real, 'ran'))}, name + '\\n');`,
      `const first = !existsSync(${JSON.stringify(join(real, 'loaded'))});`,
      `writeFileSync(${JSON.stringify(join(real, 'loaded'))}, '');`,
      ...lines,
    ].join('\n'));
    const logs: string[] = [];
    const written: string[] = [];
    // The child must not think it runs under this file's own test runner.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const code = await main(['unit'], {
      spawn: (command, args, options) => spawn(command, args, { ...options, env: { ...env, ...options.env } }),
      setPriority: () => undefined,
      kill: (pid) => killTree(pid),
      env: {},
      cores: 2,
      load: () => 0,
      log: (line) => void logs.push(line),
      write: (text) => void written.push(text),
      root: real,
    });
    return { code, logs, output: written.join(''), ran: (await readFile(join(real, 'ran'), 'utf8')).trimEnd().split('\n') };
  } finally {
    await rm(real, { recursive: true, force: true });
  }
}

const RERUNS = { skip: process.allowedNodeEnvironmentFlags.has('--test-rerun-failures') ? false : 'needs a Node with --test-rerun-failures' };
const ONE_PASSED = ['run-tests: 1 test files passed (1 after a retry: dist/test/one.test.js)'];

test('for real: the retry of a file runs only the test that failed', RERUNS, async () => {
  const { code, logs, output, ran } = await realRun([
    "test('a', () => ran('a'));",
    "test('b', () => { ran('b'); if (first) throw new Error('missed its deadline'); });",
    "test('c', () => ran('c'));",
  ]);
  assert.equal(code, 0, output);
  assert.deepEqual(ran, ['a', 'b', 'c', 'b']);
  assert.deepEqual(logs, ONE_PASSED);
});

test('for real: a file that fails although its tests passed runs whole again, and fails or passes by that run', RERUNS, async () => {
  // Rejected once the file's last test has passed, while its process still runs.
  const late = "setTimeout(() => Promise.reject(new Error('left behind')), 50);";
  const always = await realRun(["test('a', () => ran('a'));", `test('b', () => { ran('b'); ${late} });`]);
  assert.equal(always.code, 1, always.output);
  assert.deepEqual(always.ran, ['a', 'b', 'a', 'b']);
  assert.deepEqual(always.logs, ['run-tests: 1 of 1 test files failed: dist/test/one.test.js']);
  assert.match(always.output, /left behind/);

  // first is true in the first run alone; the retry in which no test runs loads the file as well.
  const once = await realRun(["test('a', () => ran('a'));", `test('b', () => { ran('b'); if (first) ${late} });`]);
  assert.equal(once.code, 0, once.output);
  assert.deepEqual(once.ran, ['a', 'b', 'a', 'b']);
  assert.deepEqual(once.logs, ONE_PASSED);
});

test('for real: a file that exits while a detached process it started holds its output fails, and that process is killed', { skip: process.platform !== 'linux' ? 'needs /proc' : false }, async () => {
  const real = await mkdtemp(join(tmpdir(), 'sf-run-tests-held-'));
  const sleep = ['sleep', `600.${String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')}`];
  try {
    await mkdir(join(real, 'dist', 'test'), { recursive: true });
    // In node --test's own process (no isolation), so the sleep inherits the output run-tests reads
    // and the child's mark; detached, it leaves the child's group, and its parent's exit takes it out
    // of the tree.
    await writeFile(join(real, 'dist', 'test', 'leaves.test.js'), [
      "import { spawn } from 'node:child_process';",
      "import { test } from 'node:test';",
      `test('leaves a server', () => { spawn(${JSON.stringify(sleep[0])}, [${JSON.stringify(sleep[1])}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref(); });`,
    ].join('\n'));
    const logs: string[] = [];
    const written: string[] = [];
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    const code = await main(['unit', '--test-isolation=none'], {
      spawn: (command, args, options) => spawn(command, args, { ...options, env: { ...env, ...options.env } }),
      setPriority: () => undefined,
      kill: (pid) => killTree(pid),
      marked: (mark) => marked(mark),
      closeGraceMs: 1000,
      env: { SF_TEST_FILE_TIMEOUT_MS: '60000', SF_TEST_RETRY: '0' },
      cores: 2,
      load: () => 0,
      log: (line) => void logs.push(line),
      write: (text) => void written.push(text),
      root: real,
    });
    assert.equal(code, 1, `${logs.join('\n')}\n${written.join('')}`);
    assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
    assert.deepEqual(logs, [
      'run-tests: dist/test/leaves.test.js exited (0), but processes it left kept its output open 1000 ms later and were killed',
      'run-tests: 1 of 1 test files failed: dist/test/leaves.test.js',
    ]);
    for (const deadline = Date.now() + 5000; (await processesOf(sleep)).length > 0 && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(await processesOf(sleep), []);
  } finally {
    for (const pid of await processesOf(sleep)) process.kill(pid, 'SIGKILL');
    await rm(real, { recursive: true, force: true });
  }
});
