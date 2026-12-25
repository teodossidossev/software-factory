// The host-wide test lane (src/test-lane.ts): a free lane taken at once by either kind, a lane
// held outside the factory (as the coordinator's scripts hold it) that makes a taker wait, a
// waiting merge check that goes before a waiting test step, a mark held outside that holds test
// steps back, an abort, a waiting merge check killed with SIGKILL (the mark is freed), two merge
// checks before one test step, flock missing or failing (no host path in the message), a
// rejecting onWait, the mark held on its own (holdMergeCheckMark), and the lane for GitHub's machines,
// which neither the test lane nor the mark holds back. Each test has its state directory in a fresh temporary folder; they skip where
// flock --no-fork is not supported (util-linux before 2.38).
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { holdMergeCheckMark, TEST_LANE_FAILED, TEST_LANE_FILE, TEST_LANE_GITHUB_FILE, TEST_LANE_MERGE_CHECK_FILE, type TestLane, type TestLaneOptions, takeTestLane } from '../src/test-lane.js';

const SELF = fileURLToPath(import.meta.url);
// The child mode of the SIGKILL test: this file takes the lane as a merge check in a process of
// its own and prints `waiting` (from onWait) and `locked`, then waits to be killed.
const CHILD = 'SF_TEST_LANE_CHILD';
const POLL_MS = 50;
const MERGE_CHECK_FIRST = 'a merge check, which goes first';

if (process.env[CHILD] !== undefined) {
  const { stateDir } = JSON.parse(process.env[CHILD]) as { stateDir: string };
  const lane = await takeTestLane({
    stateDir,
    holder: 'child',
    kind: 'merge_check',
    signal: new AbortController().signal,
    pollMs: POLL_MS,
    onWait: () => void process.stdout.write('waiting\n'),
  });
  process.stdout.write(lane !== undefined ? 'locked\n' : 'not locked\n');
  setInterval(() => undefined, 60_000);
} else {
  // Whether this flock supports --no-fork (util-linux 2.38 or later): an older one exits 64.
  const noForkSupported = (): boolean => spawnSync('flock', ['--no-fork', '--nonblock', '/dev/null', 'true']).status === 0;
  const laneTest = (name: string, body: () => Promise<void>): void => {
    test(name, { skip: noForkSupported() ? false : 'flock --no-fork is not supported (util-linux before 2.38)' }, body);
  };

  // A fresh state directory for one test, without links in its path, so /proc's fd links name its
  // files as the test does.
  async function folder(): Promise<string> {
    return realpath(await mkdtemp(join(tmpdir(), 'sf-test-lane-')));
  }

  // free: `flock -n <file> true` (exclusive) exits 0; held, shared or exclusive: it exits 1.
  const flockStatus = (file: string): number | null => spawnSync('flock', ['-n', file, 'true']).status;
  const isFree = (file: string): boolean => flockStatus(file) === 0;

  // The pids of the processes that have file open, by their /proc/<pid>/fd links.
  async function openers(file: string): Promise<number[]> {
    const pids: number[] = [];
    for (const name of await readdir('/proc')) {
      if (!/^\d+$/.test(name)) {
        continue;
      }
      const fds = await readdir(`/proc/${name}/fd`).catch(() => [] as string[]);
      for (const fd of fds) {
        if ((await readlink(`/proc/${name}/fd/${fd}`).catch(() => '')) === file) {
          pids.push(Number(name));
          break;
        }
      }
    }
    return pids;
  }

  // The process group of pid, from /proc/<pid>/stat; undefined when it is gone.
  async function groupOf(pid: number): Promise<number | undefined> {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined);
    return stat === undefined ? undefined : Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
  }

  // The processes that have file open but the test's outside holders (each a process group of its
  // own): the helpers of a taker.
  async function helpers(file: string, holders: readonly Outside[] = []): Promise<number[]> {
    const groups = holders.map((holder) => holder.child.pid);
    const found: number[] = [];
    for (const pid of await openers(file)) {
      const group = await groupOf(pid);
      if (pid !== process.pid && (group === undefined || !groups.includes(group))) {
        found.push(pid);
      }
    }
    return found;
  }

  // Waits until check is true, polling; fails after ms.
  async function until(check: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > deadline) {
        assert.fail(`timed out waiting for ${what}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  // Whether promise is still pending after ms.
  async function pendingAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
    let done = false;
    void promise.then(() => (done = true), () => (done = true));
    await sleep(ms);
    return !done;
  }

  interface Outside {
    child: ChildProcess;
    release: () => Promise<void>;
  }

  // A lock held as the coordinator's scripts hold it: `flock [--shared] <file> /bin/sh -c …` (the
  // script names the file as $0), in a process group of its own, until release ends its stdin. The
  // lane's holder writes `coordinator script` as its holder line.
  async function holdOutside(file: string, { shared = false, line = true } = {}): Promise<Outside> {
    const write = line ? `printf 'coordinator script\\n' > "$0"; ` : '';
    const child = spawn('flock', [...(shared ? ['--shared'] : []), file, '/bin/sh', '-c', `${write}echo held; exec cat >/dev/null`, file], {
      detached: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    return {
      child,
      release: async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.stdin!.end();
          await exited;
        }
      },
    };
  }

  // A child of this file that takes the lane as a merge check; lines collects what it prints.
  function childTaker(stateDir: string): { child: ChildProcess; lines: string[] } {
    const child = spawn(process.execPath, [SELF], { env: { ...process.env, [CHILD]: JSON.stringify({ stateDir }) }, stdio: ['ignore', 'pipe', 'inherit'] });
    const lines: string[] = [];
    let text = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      text += chunk;
      lines.splice(0, lines.length, ...text.split('\n').filter((line) => line !== ''));
    });
    return { child, lines };
  }

  async function killChild(child: ChildProcess): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill('SIGKILL');
      await closed;
    }
  }

  const take = (stateDir: string, kind: TestLaneOptions['kind'], extra: Partial<TestLaneOptions> = {}) =>
    takeTestLane({ stateDir, holder: kind, kind, signal: new AbortController().signal, onWait: () => undefined, pollMs: POLL_MS, ...extra });

  // A taker that records each holder it is told.
  function waiter(stateDir: string, kind: TestLaneOptions['kind'], extra: Partial<TestLaneOptions> = {}): { taking: Promise<TestLane | undefined>; told: string[] } {
    const told: string[] = [];
    const taking = take(stateDir, kind, { onWait: (holder) => void told.push(holder), ...extra });
    return { taking, told };
  }

  const files = (dir: string): { lane: string; mark: string } => ({ lane: join(dir, TEST_LANE_FILE), mark: join(dir, TEST_LANE_MERGE_CHECK_FILE) });

  laneTest('TL-1: a free lane is taken at once by either kind; while held it holds the holder line; after release it is free and empty; a merge check leaves the mark free', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    try {
      for (const kind of ['tests', 'merge_check'] as const) {
        let waited = false;
        const held = await take(dir, kind, { holder: `app/T-1 ${kind}`, onWait: () => void (waited = true) });
        assert.ok(held !== undefined);
        assert.equal(waited, false);
        assert.equal(flockStatus(lane), 1);
        assert.match(await readFile(lane, 'utf8'), new RegExp(`^app/T-1 ${kind} \\(pid ${process.pid}\\) since \\d{4}-\\d\\d-\\d\\dT`));
        assert.equal(isFree(mark), true);
        assert.deepEqual(await helpers(mark), []);
        // Two releases at once: one helper ends, both resolve.
        await Promise.all([held.release(), held.release()]);
        await held.release();
        assert.equal(flockStatus(lane), 0);
        assert.equal(await readFile(lane, 'utf8'), '');
        assert.deepEqual(await helpers(lane), []);
      }
      // The holder line takes its time from now.
      const held = await take(dir, 'tests', { holder: 'h', now: () => Date.parse('2026-12-04T10:00:00.000Z') });
      assert.equal(await readFile(lane, 'utf8'), `h (pid ${process.pid}) since 2026-12-04T10:00:00.000Z\n`);
      await held!.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-2: a tests taker waits for a lane held outside, is told its line once, and holds the lane only after the outside holder let go', async () => {
    const dir = await folder();
    const { lane } = files(dir);
    const outside = await holdOutside(lane);
    let held: TestLane | undefined;
    try {
      const { taking, told } = waiter(dir, 'tests');
      await until(() => told.length > 0, 'the tests taker to be told');
      assert.deepEqual(told, ['coordinator script']);
      assert.equal(await pendingAfter(taking, 6 * POLL_MS), true);
      await outside.release();
      held = await taking;
      assert.ok(held !== undefined);
      assert.deepEqual(told, ['coordinator script']);
      assert.match(await readFile(lane, 'utf8'), /^tests \(pid \d+\) since /);
      assert.equal(flockStatus(lane), 1);
    } finally {
      await outside.release();
      await held?.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-3: a merge check that waits holds the lane before a tests taker that waited longer', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    const outside = await holdOutside(lane);
    const lanes: TestLane[] = [];
    try {
      const tests = waiter(dir, 'tests');
      void tests.taking.then((held) => held !== undefined && lanes.push(held));
      await until(() => tests.told.length > 0, 'the tests taker to be told');
      const check = waiter(dir, 'merge_check');
      void check.taking.then((held) => held !== undefined && lanes.push(held));
      await until(() => check.told.length > 0, 'the merge check to be told');
      assert.deepEqual(tests.told, ['coordinator script']);
      assert.deepEqual(check.told, ['coordinator script']);
      // A merge check that was told holds the mark.
      assert.equal(flockStatus(mark), 1);
      await outside.release();
      const checkLane = await check.taking;
      assert.ok(checkLane !== undefined);
      assert.match(await readFile(lane, 'utf8'), /^merge_check \(pid \d+\) since /);
      assert.equal(await pendingAfter(tests.taking, 10 * POLL_MS), true);
      await checkLane.release();
      const testsLane = await tests.taking;
      assert.ok(testsLane !== undefined);
      assert.match(await readFile(lane, 'utf8'), /^tests \(pid \d+\) since /);
      assert.deepEqual(tests.told, ['coordinator script']);
      assert.equal(isFree(mark), true);
    } finally {
      await outside.release();
      await Promise.all(lanes.map((held) => held.release()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-4: a mark held outside makes a tests taker wait for a free lane, told a merge check goes first', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    const outside = await holdOutside(mark, { shared: true, line: false });
    let held: TestLane | undefined;
    try {
      const { taking, told } = waiter(dir, 'tests');
      await until(() => told.length > 0, 'the tests taker to be told');
      assert.deepEqual(told, [MERGE_CHECK_FIRST]);
      assert.equal(await pendingAfter(taking, 6 * POLL_MS), true);
      // It never tried the lane while the mark was held: flock would have created the file.
      assert.equal(existsSync(lane), false);
      await outside.release();
      held = await taking;
      assert.ok(held !== undefined);
      assert.deepEqual(told, [MERGE_CHECK_FIRST]);
      assert.equal(flockStatus(lane), 1);
    } finally {
      await outside.release();
      await held?.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-5: an aborted merge check resolves undefined, leaves no helper and the mark free; a signal aborted at the call starts no helper', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    const outside = await holdOutside(lane);
    let held: TestLane | undefined;
    try {
      const controller = new AbortController();
      const check = waiter(dir, 'merge_check', { signal: controller.signal });
      await until(() => check.told.length > 0, 'the merge check to wait');
      await sleep(2 * POLL_MS + 13);
      controller.abort();
      assert.equal(await check.taking, undefined);
      assert.deepEqual(await helpers(mark), []);
      assert.deepEqual(await helpers(lane, [outside]), []);
      assert.equal(isFree(mark), true);
      assert.equal(await readFile(lane, 'utf8'), 'coordinator script\n');

      const tests = waiter(dir, 'tests');
      await until(() => tests.told.length > 0, 'the tests taker to be told');
      assert.deepEqual(tests.told, ['coordinator script']);
      await outside.release();
      held = await tests.taking;
      assert.ok(held !== undefined);
      await held.release();

      // Aborted at the call: no flock runs, so neither file is created.
      const fresh = await folder();
      try {
        for (const kind of ['tests', 'merge_check'] as const) {
          const aborted = new AbortController();
          aborted.abort();
          assert.equal(await take(fresh, kind, { signal: aborted.signal }), undefined);
        }
        assert.deepEqual(await readdir(fresh), []);
      } finally {
        await rm(fresh, { recursive: true, force: true });
      }
    } finally {
      await outside.release();
      await held?.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-6: a waiting merge check killed with SIGKILL frees the mark', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    const outside = await holdOutside(lane);
    const { child, lines } = childTaker(dir);
    let held: TestLane | undefined;
    try {
      await until(() => lines.includes('waiting'), 'the child to wait');
      assert.equal(flockStatus(mark), 1);
      await sleep(3 * POLL_MS + 17);
      await killChild(child);
      await until(async () => (await helpers(mark)).length === 0, 'no helper of the child on the mark', 5_000);
      await until(async () => (await helpers(lane, [outside])).length === 0, 'no helper of the child on the lane', 5_000);
      assert.equal(isFree(mark), true);

      const tests = waiter(dir, 'tests');
      await until(() => tests.told.length > 0, 'the tests taker to be told');
      assert.deepEqual(tests.told, ['coordinator script']);
      await outside.release();
      held = await tests.taking;
      assert.ok(held !== undefined);
    } finally {
      await killChild(child);
      await outside.release();
      await held?.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-7: two waiting merge checks both hold the lane, one after the other, before a tests taker that waited first', async () => {
    const dir = await folder();
    const { lane } = files(dir);
    const outside = await holdOutside(lane);
    const order: string[] = [];
    // Each taker records when it holds the lane, keeps it a few polls and lets it go.
    const run = async (name: string, taking: Promise<TestLane | undefined>): Promise<void> => {
      const held = await taking;
      assert.ok(held !== undefined);
      order.push(name);
      await sleep(4 * POLL_MS);
      await held.release();
    };
    try {
      const tests = waiter(dir, 'tests');
      const testsDone = run('tests', tests.taking);
      await until(() => tests.told.length > 0, 'the tests taker to be told');
      const first = waiter(dir, 'merge_check', { holder: 'first' });
      const firstDone = run('first', first.taking);
      const second = waiter(dir, 'merge_check', { holder: 'second' });
      const secondDone = run('second', second.taking);
      await until(() => first.told.length > 0 && second.told.length > 0, 'both merge checks to wait');
      await outside.release();
      await Promise.all([testsDone, firstDone, secondDone]);
      assert.equal(order.length, 3);
      assert.deepEqual(order.slice(0, 2).sort(), ['first', 'second']);
      assert.equal(order[2], 'tests');
      assert.equal(isFree(lane), true);
    } finally {
      await outside.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-8: flock missing or failing rejects with test_lane_failed, naming the mark by its place, never its path', async () => {
    const dir = await folder();
    const empty = join(dir, 'empty');
    const failing = join(dir, 'failing');
    await mkdir(empty);
    await mkdir(failing);
    await writeFile(join(failing, 'flock'), '#!/bin/sh\nexit 1\n');
    await chmod(join(failing, 'flock'), 0o755);
    const errorMock = mock.method(console, 'error', () => undefined);
    try {
      await assert.rejects(take(dir, 'tests', { env: { PATH: empty } }), (error: Error & { code?: string }) => {
        assert.equal(error.name, 'FactoryError');
        assert.equal(error.code, TEST_LANE_FAILED);
        assert.equal(error.message, 'the test lane could not be taken: flock (util-linux) is not installed');
        return true;
      });
      await assert.rejects(take(dir, 'tests', { env: { PATH: failing } }), (error: Error & { code?: string }) => {
        assert.equal(error.code, TEST_LANE_FAILED);
        assert.equal(error.message, 'the test lane could not be taken: flock exited with 1 on <state dir>/test-lane-merge-check.lock');
        assert.equal(error.message.includes(dir), false);
        assert.doesNotMatch(error.message, /\/tmp|\/home/);
        return true;
      });
    } finally {
      errorMock.mock.restore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-9: a merge check whose onWait rejects rejects with that error and leaves the mark free', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    const outside = await holdOutside(lane);
    try {
      const stop = new Error('stop waiting');
      await assert.rejects(take(dir, 'merge_check', { onWait: () => Promise.reject(stop) }), (error) => error === stop);
      assert.equal(isFree(mark), true);
      assert.deepEqual(await helpers(mark), []);
      assert.deepEqual(await helpers(lane, [outside]), []);
      assert.equal(flockStatus(lane), 1);
    } finally {
      await outside.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-10: a holder line that cannot be made (now throws, or gives no valid time) rejects with that error and leaves the lane and the mark free, for either kind', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    try {
      for (const kind of ['tests', 'merge_check'] as const) {
        const broken = new Error('no clock');
        await assert.rejects(take(dir, kind, { now: () => { throw broken; } }), (error) => error === broken);
        await assert.rejects(take(dir, kind, { now: () => Number.NaN }), RangeError);
        assert.equal(isFree(lane), true);
        assert.equal(isFree(mark), true);
        assert.equal(await readFile(lane, 'utf8'), '');
        assert.deepEqual(await helpers(lane), []);
        assert.deepEqual(await helpers(mark), []);
        // The lane is taken again at once.
        const held = await take(dir, kind);
        assert.ok(held !== undefined);
        await held.release();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const hold = (stateDir: string, extra: Partial<Parameters<typeof holdMergeCheckMark>[0]> = {}): Promise<TestLane | undefined> =>
    holdMergeCheckMark({ stateDir, signal: new AbortController().signal, pollMs: POLL_MS, ...extra });

  laneTest('TL-11: while the mark is held on its own a tests taker does not get the free lane, a merge check and a second hold do; after the release the tests taker gets it', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    const marks: Array<TestLane | undefined> = [];
    let held: TestLane | undefined;
    try {
      marks.push(await hold(dir), await hold(dir));
      assert.ok(marks.every((each) => each !== undefined));
      const { taking, told } = waiter(dir, 'tests');
      await until(() => told.length > 0, 'the tests taker to be told');
      assert.deepEqual(told, [MERGE_CHECK_FIRST]);
      const check = await take(dir, 'merge_check');
      assert.ok(check !== undefined);
      await check.release();
      // The merge check let its own mark go; the two held here still hold the tests taker back.
      await marks[0]!.release();
      assert.equal(await pendingAfter(taking, 6 * POLL_MS), true);
      assert.equal(isFree(lane), true);
      await marks[1]!.release();
      held = await taking;
      assert.ok(held !== undefined);
      assert.equal(flockStatus(lane), 1);
      assert.equal(isFree(mark), true);
      assert.deepEqual(await helpers(mark), []);
    } finally {
      await Promise.all(marks.map((each) => each?.release()));
      await held?.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-12: a hold of the mark waits while the mark is held exclusively; an abort ends its wait with undefined and leaves no helper; aborted at the call it starts none; a flock that is missing rejects', async () => {
    const dir = await folder();
    const { mark } = files(dir);
    const outside = await holdOutside(mark, { line: false });
    let held: TestLane | undefined;
    try {
      const controller = new AbortController();
      const aborted = hold(dir, { signal: controller.signal });
      const waiting = hold(dir);
      assert.equal(await pendingAfter(Promise.race([aborted, waiting]), 4 * POLL_MS), true);
      controller.abort();
      assert.equal(await aborted, undefined);
      await outside.release();
      held = await waiting;
      assert.ok(held !== undefined);
      await held.release();
      assert.deepEqual(await helpers(mark), []);
      assert.equal(isFree(mark), true);
      await rm(mark);
      assert.equal(await hold(dir, { signal: controller.signal }), undefined);
      assert.equal(existsSync(mark), false);
      const empty = join(dir, 'empty');
      await mkdir(empty);
      await assert.rejects(hold(dir, { env: { PATH: empty } }), { code: TEST_LANE_FAILED, message: 'the test lane could not be taken: flock (util-linux) is not installed' });
    } finally {
      await outside.release();
      await held?.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-13: with one of the two lanes held, a taker of the other gets it at once', async () => {
    const dir = await folder();
    const github = join(dir, TEST_LANE_GITHUB_FILE);
    const { lane } = files(dir);
    try {
      for (const [first, second, file, other] of [['tests', 'github', lane, github], ['github', 'tests', github, lane], ['github', 'merge_check', github, lane]] as const) {
        const held = await take(dir, first);
        assert.deepEqual([isFree(file), isFree(other)], [false, true]);
        const { taking, told } = waiter(dir, second);
        const beside = await taking;
        assert.ok(held !== undefined && beside !== undefined);
        assert.deepEqual([told, isFree(file), isFree(other)], [[], false, false]);
        assert.match(await readFile(other, 'utf8'), new RegExp(`^${second} \\(pid ${process.pid}\\) since `));
        await Promise.all([held.release(), beside.release()]);
        assert.deepEqual([isFree(file), isFree(other), await readFile(github, 'utf8')], [true, true, '']);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-14: of two takers of GitHub\'s lane the second is told the holder and gets the lane after the release; its failure names that lane and its file', async () => {
    const dir = await folder();
    let held: TestLane | undefined;
    try {
      const first = await take(dir, 'github', { holder: 'app/T-1 tests of iteration 1', now: () => Date.parse('2026-12-25T10:00:00.000Z') });
      const { taking, told } = waiter(dir, 'github');
      await until(() => told.length > 0, 'the second taker to be told');
      assert.deepEqual(told, [`app/T-1 tests of iteration 1 (pid ${process.pid}) since 2026-12-25T10:00:00.000Z`]);
      assert.equal(await pendingAfter(taking, 6 * POLL_MS), true);
      await first!.release();
      held = await taking;
      assert.ok(held !== undefined);
      assert.equal(told.length, 1);
      const empty = join(dir, 'empty');
      await mkdir(empty);
      await assert.rejects(take(dir, 'github', { env: { PATH: empty } }), { code: TEST_LANE_FAILED, message: 'the lane for GitHub\'s machines could not be taken: flock (util-linux) is not installed' });
    } finally {
      await held?.release();
      await rm(dir, { recursive: true, force: true });
    }
  });

  laneTest('TL-15: a merge check that waits, or a merge that is not done, does not hold GitHub\'s lane back', async () => {
    const dir = await folder();
    const { lane, mark } = files(dir);
    const outside = await holdOutside(lane);
    const lanes: Array<TestLane | undefined> = [];
    try {
      const check = waiter(dir, 'merge_check');
      await until(() => check.told.length > 0, 'the merge check to wait');
      assert.equal(flockStatus(mark), 1);
      const waiting = waiter(dir, 'github');
      lanes.push(await waiting.taking);
      assert.ok(lanes[0] !== undefined);
      await lanes[0].release();
      await outside.release();
      lanes.push(await check.taking, await hold(dir));
      assert.equal(flockStatus(mark), 1);
      const merging = waiter(dir, 'github');
      lanes.push(await merging.taking);
      assert.ok(lanes.every((each) => each !== undefined));
      assert.deepEqual([waiting.told, merging.told], [[], []]);
    } finally {
      await outside.release();
      await Promise.all(lanes.map((each) => each?.release()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}
