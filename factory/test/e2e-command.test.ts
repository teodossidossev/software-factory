// The workspace's e2e command (src/e2e-command.ts, src/e2e-forward.ts): the run in a real bubblewrap
// sandbox whose network reaches only the listed host ports through the factory's forwarder and
// bridge (a listed port answers, an unlisted one refuses, nothing outside answers, the run directory
// is read-only), the ports probed before and after a failure, the changed paths and the base commit
// in the environment, the failing tests the output names, the run's own writable artifact folder
// (fresh per run, its report handed on after the sandbox exited, nothing handed on after an abort,
// gone after every ending), the state put into it before the command starts, given back only by a
// run that may leave one and hidden from another job's test command meanwhile, nothing left after any ending, and the texts and event of a run. The tests that need the real sandbox skip where it cannot start
// (bubblewrapStarts, test/support/harness.ts); the runs without ports run in the harness's fake
// bwrap there (an exec of the command, no sandbox), as do the forwarder's own tests, which run it
// alone, outside any sandbox, on a free port.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  E2E_FAILED_PREFIX, E2E_PORT_PROBE_MS, type E2eRecord, e2eFixContent, FailedTests, Fd3Transcript, MAX_FAILED_TESTS, MAX_FD3_BYTES, runE2eCommand, type TargetEnding, targetEnding,
} from '../src/e2e-command.js';
import type { E2eArtifacts, SpecReportRead } from '../src/e2e-artifacts.js';
import { compareTarget } from '../src/e2e-baseline-report.js';
import { buildWorkflow } from '../src/workflow.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { GuardedCommand } from '../src/execution/workflow-command-launch.js';
import { E2E_RUNNER, e2eEvent } from '../src/execution/events.js';
import { bwrapArgs, checksLine, cleanOutput, configChangedReason, NODE_HEAP_REASON, runTestCommand, type TestsRecord } from '../src/test-command.js';
import { BWRAP_CANNOT_START, bubblewrapStarts, fakeBwrapBin } from './support/harness.js';

const SELF = fileURLToPath(import.meta.url);
const FORWARDER = join(dirname(SELF), '..', 'src', 'e2e-forward.js');
const START_SCRIPT = 'printf started >&3; exec 3>&-; exec /bin/sh -c "$1"';

// The tests that need the real bubblewrap: skipped where it cannot start (inside another sandbox).
const sandboxTest = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, body);
};

// The pids of the processes whose argv holds text.
async function processesWith(text: string): Promise<number[]> {
  const pids: number[] = [];
  for (const name of await readdir('/proc')) {
    if (/^\d+$/.test(name) && Number(name) !== process.pid && (await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')).includes(text)) {
      pids.push(Number(name));
    }
  }
  return pids;
}

// Waits until check is true, polling; fails after ms.
async function until(check: () => Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// A marker only this test's command holds in its argv.
const uniqueSleep = (): string => `sleep ${9_000_000 + Math.floor(Math.random() * 999_999)}`;

// A host server on a free port of 127.0.0.1 that answers each connection with answer, counting them;
// closeAfter: it stops listening for good once it accepted that many.
async function hostServer(answer: string, closeAfter?: number): Promise<{ server: Server; port: number; accepted: () => number }> {
  let accepted = 0;
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    accepted += 1;
    socket.end(answer);
    if (closeAfter !== undefined && accepted >= closeAfter) {
      server.close();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as { port: number }).port, accepted: () => accepted };
}

// A port of 127.0.0.1 nothing listens on.
async function freePort(): Promise<number> {
  const { server, port } = await hostServer('');
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const closeServer = (server: Server): Promise<void> => new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));

let root: string;
let worktree: string;
let tmp: string;

before(async () => {
  // Outside /tmp, so the private /tmp of a run does not hide it.
  root = await realpath(await mkdtemp(join(dirname(SELF), '.sf-e2e-')));
  worktree = join(root, 'worktree');
  await mkdir(worktree);
  // Where the run directories are made: short, for the sockets' paths.
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'sf-e2e-test-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(tmp, { recursive: true, force: true });
});

// The environment of a run without ports: the real bubblewrap where it starts, else the fake one.
const anyBwrap = (): NodeJS.ProcessEnv => (bubblewrapStarts() ? process.env : { PATH: `${fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`, HOME: root });

type Run = Parameters<typeof runE2eCommand>[0];
const run = (command: string, extra: Partial<Run> = {}) =>
  runE2eCommand({ command, cwd: worktree, hidden: [], ports: [], changed: [], baseCommit: 'base', timeoutMs: 60_000, signal: new AbortController().signal, tmp, ...extra });

const recordOf = async (command: string, extra: Partial<Run> = {}): Promise<E2eRecord> => {
  const result = await run(command, extra);
  assert.equal(result.aborted, false);
  return (result as { record: E2eRecord }).record;
};

// The run directories left in the test's temporary directory.
const leftDirs = async (): Promise<string[]> => (await readdir(tmp)).filter((name) => name.startsWith('sf-e2e-'));

sandboxTest('EC-1 the network: a listed port reaches the host, an unlisted one refuses, nothing outside answers, and the run directory is read-only', async () => {
  const a = await hostServer('host-A');
  const b = await hostServer('host-B');
  try {
    await writeFile(join(worktree, 'net-probe.mjs'), [
      "import { createConnection, createServer } from 'node:net';",
      "import { writeFile } from 'node:fs/promises';",
      "import { dirname, join } from 'node:path';",
      'const [a, b] = process.argv.slice(2).map(Number);',
      "const read = (host, port) => new Promise((resolve) => { const c = createConnection({ host, port }); let data = ''; c.on('data', (d) => (data += d)); c.on('end', () => resolve(data)); c.on('error', (e) => resolve(`error ${e.code}`)); });",
      "const own6 = await new Promise((resolve) => { const s = createServer(); s.once('error', () => resolve(false)); s.listen(0, '::1', () => s.close(() => resolve(true))); });",
      "const remote = await new Promise((resolve) => { const c = createConnection(80, '1.1.1.1'); c.setTimeout(3000, () => { c.destroy(); resolve('failed'); }); c.on('connect', () => { c.destroy(); resolve('connected'); }); c.on('error', () => resolve('failed')); });",
      "let wrote; try { await writeFile(join(dirname(process.env.E2E_CHANGED_FILES), 'x'), 'x'); wrote = 'wrote'; } catch (e) { wrote = `refused ${e.code}`; }",
      "console.log(`A ${await read('127.0.0.1', a)}`);",
      "console.log(`A6 ${own6 ? await read('::1', a) : 'host-A'}`);",
      "console.log(`B ${await read('127.0.0.1', b)}`);",
      'console.log(`remote ${remote}`);',
      'console.log(`run directory ${wrote}`);',
    ].join('\n'));
    const record = await recordOf(`'${process.execPath}' net-probe.mjs ${a.port} ${b.port}`, { ports: [a.port] });
    assert.match(record.output, /^A host-A\nA6 host-A\nB error ECONNREFUSED\nremote failed\nrun directory refused (EROFS|EACCES)\n$/u, record.output);
    assert.deepEqual([record.outcome, record.ports], ['passed', [a.port]]);
    assert.equal(b.accepted(), 0);
    assert.deepEqual(await leftDirs(), []);
  } finally {
    await closeServer(a.server);
    await closeServer(b.server);
  }
});

test('EC-2 a listed port that does not answer: unavailable, and the command does not run', async () => {
  const port = await freePort();
  const record = await recordOf('touch made.txt', { ports: [port], env: anyBwrap() });
  assert.deepEqual([record.outcome, record.exit_code, record.reason, record.failed_tests, record.ports], ['unavailable', null, `nothing answers on 127.0.0.1:${port}`, [], [port]]);
  assert.equal(existsSync(join(worktree, 'made.txt')), false);
  assert.deepEqual(await leftDirs(), []);
  assert.equal(E2E_PORT_PROBE_MS, 2000);
});

test("an abort while the ports are probed returns aborted before the command runs, and leaves nothing", async () => {
  const host = await hostServer('host');
  try {
    const controller = new AbortController();
    const result = run('touch aborted.txt', { ports: [host.port], signal: controller.signal, env: anyBwrap() });
    controller.abort();
    assert.deepEqual(await result, { aborted: true });
    assert.equal(existsSync(join(worktree, 'aborted.txt')), false);
    assert.deepEqual(await leftDirs(), []);
  } finally {
    await closeServer(host.server);
  }
});

sandboxTest('EC-3 a failed run after which a listed port stops answering is unavailable', async () => {
  // The first connection is the probe before the run, the second the command's.
  const host = await hostServer('host-A', 2);
  try {
    await writeFile(join(worktree, 'once.mjs'), [
      "import { createConnection } from 'node:net';",
      "const c = createConnection({ host: '127.0.0.1', port: Number(process.argv[2]) });",
      "let data = ''; c.on('data', (d) => (data += d)); c.on('end', () => console.log(data)); c.on('error', (e) => console.log(e.code));",
    ].join('\n'));
    const record = await recordOf(`'${process.execPath}' once.mjs ${host.port}; exit 1`, { ports: [host.port] });
    assert.deepEqual([record.outcome, record.exit_code, record.reason, record.output], ['unavailable', 1, `127.0.0.1:${host.port} stopped answering during the run`, 'host-A\n']);
    assert.equal(host.accepted(), 2);
  } finally {
    await closeServer(host.server);
  }
});

test('EC-4 the command gets E2E_CHANGED_FILES and E2E_BASE_COMMIT and nothing of the factory', async () => {
  process.env.SF_SECRET_E2E = 'sf-e2e-secret-value';
  try {
    const commit = '0123456789abcdef0123456789abcdef01234567';
    const record = await recordOf(
      'if env | grep -q -e \'^SF_\' -e sf-e2e-secret; then echo LEAKED; exit 1; fi; [ "$CI" = 1 ] && [ "$TMPDIR" = /tmp ] || exit 1; cat "$E2E_CHANGED_FILES"; echo "commit $E2E_BASE_COMMIT"',
      { changed: ['src/b.ts', 'src/a.ts', 'src/a.ts'], baseCommit: commit, env: anyBwrap() },
    );
    assert.equal(record.output, `src/a.ts\nsrc/b.ts\ncommit ${commit}\n`, record.output);
    assert.equal(record.outcome, 'passed');
  } finally {
    delete process.env.SF_SECRET_E2E;
  }
});

test('EC-5 the failing tests: E2E-FAILED lines cleaned then matched, from stdout and stderr, at most 50 of at most 500 characters, also from the middle of an output past the kept bounds', async () => {
  const long = 'x'.repeat(600);
  const mixed = await recordOf([
    "printf '\\033[31mE2E-FAILED: \\033[0mforms > coloured spec\\033[0m\\n'",
    'sleep 0.2',
    "echo 'E2E-FAILED: from stderr' >&2",
    'sleep 0.2',
    "echo 'not E2E-FAILED: inside a line'",
    "echo 'E2E-FAILED:without the space'",
    `echo 'E2E-FAILED:   ${long}   '`,
    "printf 'E2E-FAILED: last without LF'",
    'exit 1',
  ].join('\n'), { env: anyBwrap() });
  assert.equal(mixed.outcome, 'failed');
  assert.deepEqual(mixed.failed_tests, ['forms > coloured spec', 'from stderr', 'x'.repeat(500), 'last without LF']);

  const many = await recordOf('i=1; while [ $i -le 60 ]; do echo "E2E-FAILED: spec $i"; i=$((i+1)); done; exit 1', { env: anyBwrap() });
  assert.deepEqual(many.failed_tests, Array.from({ length: MAX_FAILED_TESTS }, (_, index) => `spec ${index + 1}`));

  const filler = "head -c 102400 /dev/zero | tr '\\0' x | fold -w 100";
  const buried = await recordOf(`${filler}; echo; echo 'E2E-FAILED: the buried spec'; ${filler}; echo; exit 1`, { env: anyBwrap() });
  assert.equal(buried.output_truncated, true);
  assert.deepEqual(buried.failed_tests, ['the buried spec']);
  assert.equal(buried.output.includes('the buried spec'), false);
});

test('FailedTests: lines cut across chunks per stream, a lone CR ends a shown line', () => {
  const failed = new FailedTests();
  failed.push(Buffer.from('E2E-FAI'), 'stdout');
  failed.push(Buffer.from('E2E-FAILED: err'), 'stderr');
  failed.push(Buffer.from('LED: split\nprogress 10%\rE2E-FAILED: after CR\r\n'), 'stdout');
  assert.deepEqual(failed.finish(), ['split', 'after CR', 'err']);
  assert.equal(E2E_FAILED_PREFIX, 'E2E-FAILED: ');
});

test('FailedTests: an empty rest is a name, and a marker counts behind any amount of escape sequences and NUL on its line', () => {
  const failed = new FailedTests();
  failed.push(Buffer.from('E2E-FAILED: \nE2E-FAILED:    \t \n'), 'stdout');
  // 200 KiB of what cleaning removes, then the marker, on one line, in chunks of 4 KiB.
  const line = Buffer.from(`${'\u001b[0m\0'.repeat(40_000)}E2E-FAILED: \u001b[1mburied\u001b[0m\0 spec\n`);
  for (let start = 0; start < line.length; start += 4096) {
    failed.push(line.subarray(start, start + 4096), 'stderr');
  }
  // An escape sequence that does not complete is shown, as cleanOutput shows it.
  failed.push(Buffer.from('E2E-FAILED: a\u001b[12\u001b[1mb \u001b[ 9\n'), 'stdout');
  assert.deepEqual(failed.finish(), ['', '', 'buried spec', 'a\u001b[12b \u001b[ 9']);
});

// The failing tests of whole lines as R-2 says: each line cleaned by cleanOutput, then matched.
const reference = (lines: string[]): string[] => lines.map((line) => cleanOutput(line)).filter((shown) => shown.startsWith(E2E_FAILED_PREFIX))
  .map((shown) => [...shown.slice(E2E_FAILED_PREFIX.length).trim()].slice(0, 500).join('')).slice(0, MAX_FAILED_TESTS);

test('FailedTests: the same names as cleanOutput on whole lines, for lines of escape sequences, NUL, white space and long rests, in any chunks', () => {
  // A fixed pseudo-random sequence, so a failure can be replayed.
  let seed = 326;
  const next = (below: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % below;
  };
  const pieces = ['E2E-FAILED: ', 'E2E-', 'FAILED: ', '\u001b', '\u001b[', '\u001b[31m', '[', '1', ';', '?', ':', ' ', '!', '/', 'm', '@', '~', '\0', 'x', '\t', 'é', ' ', '😀', 'x'.repeat(300), ' '.repeat(300), '1'.repeat(600)];
  const names: string[] = [];
  for (let round = 0; round < 300; round += 1) {
    const lines = Array.from({ length: 1 + next(4) }, () => {
      const start = next(2) === 0 ? 'E2E-FAILED: ' : '';
      return start + Array.from({ length: next(12) }, () => pieces[next(pieces.length)]).join('');
    });
    const bytes = Buffer.from(lines.join('\n'));
    const failed = new FailedTests();
    for (let start = 0; start < bytes.length;) {
      const size = 1 + next(40);
      failed.push(bytes.subarray(start, start + size), 'stdout');
      start += size;
    }
    const expected = reference(lines);
    assert.deepEqual(failed.finish(), expected, JSON.stringify(lines));
    names.push(...expected);
  }
  // The rounds named tests, among them empty ones, ones of 500 characters and ones holding ESC.
  assert.ok(names.length > 100 && names.includes('') && names.some((name) => [...name].length === 500) && names.some((name) => name.includes('\u001b')), String(names.length));
});

test('a run that failed by changing a watched path, after which a listed port stops answering, stays failed with the config-change reason', async () => {
  // The probe before the run is the only connection; the command does not connect.
  const host = await hostServer('host-A', 1);
  const own = join(root, 'watched-and-gone');
  await mkdir(own);
  try {
    const record = await recordOf('mkdir .claude; exit 1', { cwd: own, ports: [host.port], env: anyBwrap() });
    assert.deepEqual([record.outcome, record.exit_code, record.reason], ['failed', 1, configChangedReason('.claude')], record.output);
    assert.equal(existsSync(join(own, '.claude')), true);
    assert.equal(host.accepted(), 1);
    assert.deepEqual(await leftDirs(), []);
  } finally {
    await closeServer(host.server);
  }
});

// Node's heap error after a failure (SF-410): the ports probed again as after a failure without a
// reason; a silent one makes the run unavailable as before, answering ones keep the heap failure.
const HEAP_FATAL = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';

// In the real sandbox only, as EC-3: the fake one has no network namespace, so the forwarder could
// not listen on the port the live backend holds.
sandboxTest('a run that failed with Node heap limit reached while the backend answers stays failed with that reason, its ports probed again', async () => {
  const host = await hostServer('host-A');
  try {
    const record = await recordOf(`echo '${HEAP_FATAL}' >&2; exit 134`, { ports: [host.port] });
    assert.deepEqual([record.outcome, record.exit_code, record.reason], ['failed', 134, NODE_HEAP_REASON], record.output);
    // The probe before the run and the one after it.
    assert.equal(host.accepted(), 2);
    assert.equal(checksLine(record, 'e2e'), '- End-to-end tests: failed.');
    assert.deepEqual(await leftDirs(), []);
  } finally {
    await closeServer(host.server);
  }
});

test('a run that failed with Node heap limit reached after which a listed port stops answering is unavailable, naming the port', async () => {
  // The probe before the run is the only connection it answers.
  const host = await hostServer('host-A', 1);
  try {
    const record = await recordOf(`echo '${HEAP_FATAL}'; exit 134`, { ports: [host.port], env: anyBwrap() });
    assert.deepEqual([record.outcome, record.exit_code, record.reason], ['unavailable', 134, `127.0.0.1:${host.port} stopped answering during the run`], record.output);
    assert.equal(host.accepted(), 1);
    assert.deepEqual(await leftDirs(), []);
  } finally {
    await closeServer(host.server);
  }
  // Without ports nothing can go silent: the heap failure stays, wherever the sandbox runs.
  const portless = await recordOf(`echo '${HEAP_FATAL}'; exit 134`, { env: anyBwrap() });
  assert.deepEqual([portless.outcome, portless.exit_code, portless.reason], ['failed', 134, NODE_HEAP_REASON], portless.output);
  assert.ok(e2eFixContent(portless).includes('It failed because Node heap limit reached.'), e2eFixContent(portless));
});

// Waits until nothing holds marker in its argv and the run directory is gone.
async function nothingLeft(marker: string): Promise<void> {
  await until(async () => (await processesWith(marker)).length === 0, `no process of ${marker}`);
  assert.deepEqual(await leftDirs(), []);
}

for (const withPorts of [false, true]) {
  const name = `EC-6 nothing is left after a pass, a failure, a timeout and an abort ${withPorts ? 'with a port' : 'without ports'}: no run directory, no forwarder, bridge or command process`;
  (withPorts ? sandboxTest : test)(name, async () => {
    const host = await hostServer('host');
    const ports = withPorts ? [host.port] : [];
    const env = withPorts ? process.env : anyBwrap();
    try {
      for (const [ending, exit, timeoutMs] of [['passed', 'exit 0', 60_000], ['failed', 'exit 4', 60_000], ['timed out', '', 1000]] as const) {
        const sleep = uniqueSleep();
        // The marker is in the argv of the forwarder and the shells, slept on only by the timeout.
        const record = await recordOf(timeoutMs === 1000 ? sleep : `: ${sleep}; ${exit}`, { ports, env, timeoutMs });
        assert.equal(record.outcome, ending === 'passed' ? 'passed' : 'failed', ending);
        assert.equal(record.timed_out, ending === 'timed out');
        await nothingLeft(sleep);
      }
      const sleep = uniqueSleep();
      const controller = new AbortController();
      const result = run(sleep, { ports, env, signal: controller.signal });
      await until(async () => (await processesWith(sleep)).length > 0, 'the command to start');
      const [dir] = await leftDirs();
      controller.abort();
      assert.deepEqual(await result, { aborted: true });
      await nothingLeft(sleep);
      // The bridge's socket went with its directory.
      assert.equal(existsSync(join(tmp, dir!, `${host.port}.sock`)), false);
    } finally {
      await closeServer(host.server);
    }
  });
}

sandboxTest('EC-7 without ports no forwarder and no socket: the test sandbox with the run directory bound read-only, and loopback inside still works', async () => {
  await writeFile(join(worktree, 'loop-probe.mjs'), [
    "import { createConnection, createServer } from 'node:net';",
    "import { readdir, writeFile } from 'node:fs/promises';",
    "import { dirname, join } from 'node:path';",
    "const server = createServer((socket) => socket.end('hi'));",
    "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));",
    "const local = await new Promise((resolve) => { const c = createConnection(server.address().port, '127.0.0.1'); c.on('data', () => resolve(true)); c.on('error', () => resolve(false)); });",
    'server.close();',
    'const dir = dirname(process.env.E2E_CHANGED_FILES);',
    "let wrote; try { await writeFile(join(dir, 'x'), 'x'); wrote = 'wrote'; } catch (e) { wrote = 'refused'; }",
    "console.log(`loopback ${local} entries ${(await readdir(dir)).sort().join(',')} write ${wrote}`);",
  ].join('\n'));
  const record = await recordOf(`'${process.execPath}' loop-probe.mjs`);
  assert.equal(record.output, 'loopback true entries artifacts,changed-files write refused\n', record.output);
  assert.deepEqual([record.outcome, record.ports], ['passed', []]);
});

// A runner's report: the summary, the exclusions, a PNG and the manifest that declares it, written
// into E2E_ARTIFACT_DIR; then the folder's mode and path printed.
const REPORT = [
  'd="$E2E_ARTIFACT_DIR"', 'printf \'3 passing\\n\' > "$d/summary.txt"', 'printf \'["known.cy.ts"]\' > "$d/exclusions.json"',
  'printf \'\\211PNG\\r\\n\\032\\npixels\' > "$d/a.png"', 'printf \'[{"spec":"login.cy.ts","file":"a.png"}]\' > "$d/screenshots.json"',
  'printf \'%s %s\\n\' "$(stat -c %a "$d")" "$d"',
].join('; ');

// A run's record with the reports onArtifacts was given.
async function withArtifacts(command: string, extra: Partial<Run> = {}): Promise<{ record: E2eRecord; reports: E2eArtifacts[] }> {
  const reports: E2eArtifacts[] = [];
  const record = await recordOf(command, { env: anyBwrap(), onArtifacts: (artifacts) => reports.push(artifacts), ...extra });
  return { record, reports };
}

test('E2E_ARTIFACT_DIR: a fresh private folder of the run directory, writable in the sandbox; the report collected once after the sandbox exited, and the folder gone with the run directory', async () => {
  const { record, reports } = await withArtifacts(`${REPORT}; [ "$(dirname "$E2E_ARTIFACT_DIR")" = "$(dirname "$E2E_CHANGED_FILES")" ] || exit 9; exit 1`);
  assert.deepEqual([record.outcome, record.exit_code], ['failed', 1], record.output);
  const [mode, folder] = record.output.trim().split(' ');
  assert.equal(mode, '700');
  assert.match(folder!, /\/sf-e2e-\d+-[^/]+\/artifacts$/u);
  assert.deepEqual(reports, [{
    summary: '3 passing\n', exclusions: ['known.cy.ts'], omissions: [],
    screenshots: [{ index: 1, spec: 'login.cy.ts', png: Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\npixels', 'latin1')]) }],
  }]);
  assert.equal(existsSync(folder!), false);
  assert.deepEqual(await leftDirs(), []);
  if (!bubblewrapStarts()) {
    // The fake bubblewrap's log: the folder bound writable after the run directory's read-only bind.
    const argv = JSON.parse((await readFile(join(root, 'fake-bwrap.log'), 'utf8')).trim().split('\n').at(-1)!).argv as string[];
    const at = argv.findIndex((arg, index) => arg === '--bind' && argv[index + 1] === folder);
    assert.deepEqual(argv.slice(at, at + 3), ['--bind', folder, folder]);
    assert.deepEqual(argv.slice(at - 3, at), ['--ro-bind', dirname(folder!), dirname(folder!)]);
  }

  // A retry: a fresh folder, empty, at another path.
  const again = await withArtifacts('ls -A "$E2E_ARTIFACT_DIR"; echo "$E2E_ARTIFACT_DIR"');
  assert.equal(again.record.outcome, 'passed');
  const second = again.record.output.trim();
  // ls listed nothing before the path: the folder was empty.
  assert.equal(again.record.output, `${second}\n`);
  assert.match(second, /\/artifacts$/u);
  assert.notEqual(second, folder);
  assert.deepEqual(again.reports, [{ screenshots: [], omissions: [] }]);
});

test('the legacy runner writes no report: the usual record and output, and an empty report without omissions; a timeout collects, an abort hands nothing on, and nothing is left either way', async () => {
  const legacy = await withArtifacts('echo "E2E-FAILED: a.cy.ts"; echo done; exit 1');
  assert.deepEqual([legacy.record.outcome, legacy.record.output, legacy.record.failed_tests], ['failed', 'E2E-FAILED: a.cy.ts\ndone\n', ['a.cy.ts']]);
  assert.deepEqual(legacy.reports, [{ screenshots: [], omissions: [] }]);

  const slow = await withArtifacts(`printf 'partial\\n' > "$E2E_ARTIFACT_DIR/summary.txt"; ${uniqueSleep()}`, { timeoutMs: 1000 });
  assert.deepEqual([slow.record.outcome, slow.record.timed_out], ['failed', true]);
  assert.deepEqual(slow.reports, [{ summary: 'partial\n', screenshots: [], omissions: [] }]);
  assert.deepEqual(await leftDirs(), []);

  const sleep = uniqueSleep();
  const controller = new AbortController();
  const reports: E2eArtifacts[] = [];
  const result = run(`printf 's\\n' > "$E2E_ARTIFACT_DIR/summary.txt"; ${sleep}`, { env: anyBwrap(), signal: controller.signal, onArtifacts: (artifacts) => reports.push(artifacts) });
  await until(async () => (await processesWith(sleep)).length > 0, 'the command to start');
  controller.abort();
  assert.deepEqual(await result, { aborted: true });
  await nothingLeft(sleep);
  assert.deepEqual(reports, []);
});

// Prints the seeded state's bytes in hex (none: "none"), then leaves another one.
const STATE_COMMAND = 's="$E2E_ARTIFACT_DIR/state"; if [ -e "$s" ]; then od -An -v -tx1 "$s" | tr -d " \\n"; else printf none; fi; printf "left\\000\\377" > "$s"';
const LEFT = Buffer.from([0x6c, 0x65, 0x66, 0x74, 0x00, 0xff]);

test('the state: in the folder before the command starts, byte for byte; what the command leaves comes back beside the record of a pass and of a failure by its own exit, and in neither the record nor the report', async () => {
  const seed = Buffer.from([0x00, 0xff, 0x0a, 0x80]);
  for (const [exit, given, seen] of [[0, seed, '00ff0a80'], [1, undefined, 'none'], [3, Buffer.alloc(0), '']] as const) {
    const reports: E2eArtifacts[] = [];
    const result = await run(`${STATE_COMMAND}; exit ${exit}`, { env: anyBwrap(), state: { seed: given }, onArtifacts: (artifacts) => reports.push(artifacts) });
    assert.equal(result.aborted, false);
    const { record, state } = result as Extract<typeof result, { aborted: false }>;
    assert.deepEqual([record.exit_code, record.output, state], [exit, seen, { bytes: LEFT }]);
    assert.equal(JSON.stringify({ ...record, command: '' }).includes('left'), false);
    assert.deepEqual(reports, [{ screenshots: [], omissions: [] }]);
  }
  // A command that takes its state away leaves none; one it leaves as a link is refused, the outcome as it was.
  const gone = await run('rm "$E2E_ARTIFACT_DIR/state"', { env: anyBwrap(), state: { seed } });
  assert.deepEqual([(gone as { state?: unknown }).state, (gone as { record: E2eRecord }).record.outcome], [{ absent: true }, 'passed']);
  const linked = await run('ln -sf /etc/hostname "$E2E_ARTIFACT_DIR/state"; exit 1', { env: anyBwrap(), state: { seed } });
  assert.deepEqual([(linked as { state?: unknown }).state, (linked as { record: E2eRecord }).record.outcome], [{ reason: 'unsafe path' }, 'failed']);
  // Without E2eRun.state (the comparison's run) nothing is read.
  assert.equal('state' in (await run(STATE_COMMAND, { env: anyBwrap() })), false);
  assert.deepEqual(await leftDirs(), []);
});

test('the state while the command runs, with a host temporary directory outside /tmp (its own path, or a link in /tmp to it): another job\'s test command, run meanwhile, does not find it; one inside /tmp is used, a link followed by .. as the system resolves it', async () => {
  const [outside, other] = [join(root, 'host-tmp'), join(root, 'other-job')];
  const inside = await realpath(await mkdtemp('/tmp/sf-e2e-test-'));
  await mkdir(outside);
  await mkdir(other);
  await symlink(outside, join(inside, 'link'));
  // Links to a folder deeper in /tmp, one in /tmp and one outside it: followed by "..", each is inside/deep, not the link's own folder.
  const deep = join(inside, 'deep');
  await mkdir(join(deep, 'leaf'), { recursive: true });
  const [down, back] = [join(inside, 'down'), join(root, 'back')];
  await symlink(join(deep, 'leaf'), down);
  await symlink(join(deep, 'leaf'), back);
  // Another job's test command, whose command is the path itself: a file its sandbox shows is found (and may not be executed).
  const tried = async (path: string): Promise<string> => {
    const result = await runTestCommand({ command: path, cwd: other, hidden: [], timeoutMs: 60_000, signal: new AbortController().signal, env: anyBwrap() });
    assert.equal(result.aborted, false);
    return (result as { record: TestsRecord }).record.output;
  };
  const before = process.env.TMPDIR;
  try {
    await writeFile(join(outside, 'shown'), '', { mode: 0o600 });
    assert.match(await tried(join(outside, 'shown')), /Permission denied/u);
    for (const [hostTmp, parent] of [[outside, '/tmp'], [join(inside, 'link'), '/tmp'], [inside, inside], [`${down}/..`, deep], [`${back}/..`, deep]] as const) {
      process.env.TMPDIR = hostTmp;
      const go = join(worktree, 'go');
      await rm(go, { force: true });
      let folder = '';
      let meanwhile: Promise<unknown[]> | undefined;
      const result = await runE2eCommand({
        command: 'printf "%s\\n" "$E2E_ARTIFACT_DIR"; while [ ! -e go ]; do sleep 0.05; done; cat "$E2E_ARTIFACT_DIR/state"', cwd: worktree, hidden: [], ports: [], changed: [], baseCommit: 'base',
        timeoutMs: 60_000, signal: new AbortController().signal, env: anyBwrap(), state: { seed: Buffer.from('remembered') },
        onOutput: (chunk) => {
          folder += meanwhile === undefined ? chunk.toString() : '';
          if (meanwhile === undefined && folder.endsWith('\n')) {
            const state = join(folder.trimEnd(), 'state');
            meanwhile = tried(state).then((output) => [existsSync(state), /No such file|not found/u.test(output), output.includes('Permission denied')]).finally(() => writeFile(go, ''));
          }
        },
      });
      assert.deepEqual(await meanwhile, [true, true, false], hostTmp);
      assert.equal((result as { record: E2eRecord }).record.output, `${folder}remembered`);
      const made = dirname(folder.trimEnd());
      assert.deepEqual([dirname(made), existsSync(made), await readdir(outside)], [parent, false, ['shown']], hostTmp);
    }
  } finally {
    if (before === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = before;
    }
    await rm(inside, { recursive: true, force: true });
  }
});

test('the state and the caller\'s verdict on the run (settle): given back only by the record of that verdict; the run directory stands until then, and goes however the verdict ends', async () => {
  const stop = { outcome: 'unavailable' as const, reason: 'a protected path changed', stop_code: 'sandbox_integrity_changed' as const };
  const verdicts: Array<[string, NonNullable<Run['settle']>, unknown]> = [
    ['as it was', async (own) => own, { outcome: 'failed', state: { bytes: LEFT } }],
    ['a typed stop', async (own) => ({ ...own, record: { ...own.record, ...stop } }), { outcome: 'unavailable', state: undefined }],
    ['cancelled', async () => ({ aborted: true }), 'aborted'],
    ['a failure', async () => Promise.reject(new Error('no verdict')), { outcome: 'unavailable', state: undefined }],
  ];
  for (const [name, verdict, expected] of verdicts) {
    let meanwhile: unknown;
    const result = await run(`${STATE_COMMAND}; exit 1`, {
      env: anyBwrap(), state: { seed: undefined },
      settle: async (own) => {
        meanwhile = [(await leftDirs()).length, own.record.outcome, 'state' in own];
        return verdict(own);
      },
    });
    assert.deepEqual(meanwhile, [1, 'failed', false], name);
    assert.deepEqual(result.aborted ? 'aborted' : { outcome: result.record.outcome, state: result.state }, expected, name);
    assert.deepEqual(await leftDirs(), [], name);
  }
});

test('the state of a run that times out, is stopped or crashes (a signal, Node\'s heap limit, a changed watched path), or cannot run, is discarded', async () => {
  const state = { seed: Buffer.from('before') };
  const own = join(root, 'state-watched');
  await mkdir(own);
  const cases: Array<[string, string, Partial<Run>]> = [
    ['timeout', uniqueSleep(), { timeoutMs: 1000 }], ['signal', 'kill -KILL $$', {}], ['heap', `echo '${HEAP_FATAL}' >&2; exit 1`, {}],
    ['watched path', 'mkdir .claude; exit 1', { cwd: own }], ['cannot run', 'exit 127', {}], ['exit past 127', 'exit 134', {}],
  ];
  for (const [name, end, extra] of cases) {
    const result = await run(`${STATE_COMMAND}; ${end}`, { env: anyBwrap(), state, ...extra });
    assert.equal(result.aborted, false, name);
    assert.notEqual((result as { record: E2eRecord }).record.outcome, 'passed', name);
    assert.equal('state' in result, false, name);
  }
  const sleep = uniqueSleep();
  const controller = new AbortController();
  const stopped = run(`${STATE_COMMAND}; ${sleep}`, { env: anyBwrap(), state, signal: controller.signal });
  await until(async () => (await processesWith(sleep)).length > 0, 'the command to start');
  controller.abort();
  assert.deepEqual(await stopped, { aborted: true });
  await nothingLeft(sleep);
});

test('a runner that leaves unreadable folders, a FIFO and a link out in its artifact folder: all of it goes, nothing outside it, and the FIFO is never opened', async () => {
  const outside = join(root, 'outside-artifacts');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'keep'), 'keep');
  const { record, reports } = await withArtifacts([
    'd="$E2E_ARTIFACT_DIR"', 'mkdir -p "$d/deep/er"', 'echo v > "$d/deep/er/video.mp4"', 'chmod 000 "$d/deep/er"', 'chmod 300 "$d/deep"',
    'mkfifo "$d/summary.txt"', `ln -s '${outside}' "$d/out"`, 'chmod 500 "$d"',
  ].join('; '));
  assert.equal(record.outcome, 'passed', record.output);
  assert.deepEqual(reports, [{ screenshots: [], omissions: [{ kind: 'summary', reason: 'unsafe path' }] }]);
  assert.deepEqual(await leftDirs(), []);
  assert.deepEqual(await readdir(outside), ['keep']);
});

sandboxTest('a failed run probes its ports again before its report is collected: the report waits for the classic outcome', async () => {
  // The first connection is the probe before the run, the second the one after the failure.
  const host = await hostServer('host-A');
  try {
    const seen: number[] = [];
    const record = await recordOf(`${REPORT}; exit 1`, { ports: [host.port], onArtifacts: () => seen.push(host.accepted()) });
    assert.deepEqual([record.outcome, record.exit_code], ['failed', 1], record.output);
    assert.deepEqual(seen, [2]);
    assert.deepEqual(await leftDirs(), []);
  } finally {
    await closeServer(host.server);
  }
});

sandboxTest('the real sandbox: the artifact folder is writable while the rest of the run directory stays read-only', async () => {
  const { record, reports } = await withArtifacts(
    'touch "$(dirname "$E2E_CHANGED_FILES")/x" 2>/dev/null && echo run-dir-written; printf ok > "$E2E_ARTIFACT_DIR/summary.txt" && echo artifacts-written',
    { env: process.env },
  );
  assert.equal(record.output, 'artifacts-written\n', record.output);
  assert.deepEqual(reports, [{ summary: 'ok', screenshots: [], omissions: [] }]);
});

test('EC-8 exit 127 is unavailable, exit 1 failed, the timeout failed and timed out', async () => {
  const missing = await recordOf('no-such-command-sf-e2e', { env: anyBwrap() });
  assert.deepEqual([missing.outcome, missing.exit_code, missing.reason], ['unavailable', 127, 'the command was not found (exit 127)']);
  const failed = await recordOf('exit 1', { env: anyBwrap() });
  assert.deepEqual([failed.outcome, failed.exit_code, failed.reason], ['failed', 1, undefined]);
  const slow = await recordOf(uniqueSleep(), { env: anyBwrap(), timeoutMs: 1000 });
  assert.deepEqual([slow.outcome, slow.exit_code, slow.timed_out], ['failed', null, true]);
});

test('E2E-CANNOT-RUN: with exit 126 or 127 the last such line is the reason, cut at 200 characters, with the exit after it; an empty one, none, another output and another exit keep today\'s', async () => {
  const lines = (...given: string[]): string => given.map((line) => `echo '${line}'`).join('; ');
  const reasonOf = async (command: string): Promise<unknown[]> => {
    const { outcome, exit_code: code, reason } = await recordOf(command, { env: anyBwrap() });
    return [outcome, code, reason];
  };
  const NOT_FOUND = 'the command was not found (exit 127)';
  const said = lines('installing', 'E2E-CANNOT-RUN: an earlier one', 'E2E-CANNOT-RUN:   the dependencies are not installed ', 'token=abc');
  assert.deepEqual(await reasonOf(`${said}; exit 127`), ['unavailable', 127, 'the dependencies are not installed (exit 127)']);
  assert.deepEqual(await reasonOf(`${lines('E2E-CANNOT-RUN: no browser')} >&2; exit 126`), ['unavailable', 126, 'no browser (exit 126)']);
  assert.deepEqual(await reasonOf(`${lines(`E2E-CANNOT-RUN: ${'x'.repeat(200)}`)}; exit 127`), ['unavailable', 127, `${'x'.repeat(200)} (exit 127)`]);
  assert.deepEqual(await reasonOf(`${lines(`E2E-CANNOT-RUN: ${'x'.repeat(201)}`)}; exit 127`), ['unavailable', 127, `${'x'.repeat(199)}… (exit 127)`]);
  // The last line counts, also when it says nothing; the words elsewhere on a line are other output.
  for (const other of [lines('E2E-CANNOT-RUN: an earlier one', 'E2E-CANNOT-RUN:  '), lines('some output', ' E2E-CANNOT-RUN: not at the start', 'E2E-FAILED: a spec'), 'true']) {
    assert.deepEqual(await reasonOf(`${other}; exit 127`), ['unavailable', 127, NOT_FOUND], other);
  }
  assert.deepEqual(await reasonOf(`${said}; exit 1`), ['failed', 1, undefined]);
  assert.deepEqual(await reasonOf(`${said}; exit 0`), ['passed', 0, undefined]);
});

test('E2E-CANNOT-RUN: at the target too, whose comparison keeps its sentence and shows the script\'s reason', async () => {
  const sentence = async (command: string): Promise<string> => {
    const guard = await targetGuard();
    const result = await run(command, { env: anyBwrap(), selection: ['a.cy.ts'], specReport: true, guard });
    assert.equal(result.aborted, false);
    const { record, ending } = result as Extract<typeof result, { aborted: false }>;
    assert.equal(record.stop_code, 'command_unavailable', `${guard.refusal?.reason ?? ''} ${record.output}`);
    return compareTarget(['a.cy.ts'], record, undefined, 'c'.repeat(40), ending).reason;
  };
  assert.equal(await sentence("echo 'E2E-CANNOT-RUN: the dependencies are not installed'; exit 127"), 'the run at the target could not happen (the dependencies are not installed (exit 127))');
  assert.equal(await sentence('exit 127'), 'the run at the target could not happen (the command was not found (exit 127))');
});

test('E2E-CANNOT-RUN: a run that ends with 127 but changed a watched path keeps the reason of that change', async () => {
  const path = join(worktree, '.mcp.json');
  try {
    const record = await recordOf("echo '{}' > .mcp.json; echo 'E2E-CANNOT-RUN: no browser'; exit 127", { env: anyBwrap() });
    assert.deepEqual([record.outcome, record.exit_code, record.reason], ['failed', 127, configChangedReason('.mcp.json')]);
  } finally {
    await rm(path, { force: true });
  }
});

test('the limit counts from the call: run out before the command starts (the port probes, the setup, the sandbox\'s preparation), the run timed out without starting it', async () => {
  const host = await hostServer('host');
  try {
    for (const ports of [[], [host.port]]) {
      // The clock jumps the whole limit at its reading number jump: each run moves the jump one
      // reading later, until it falls after the sandbox started (the command ran, or, with a port
      // and the fake bubblewrap, the forwarder could not listen: unavailable).
      let before = 0;
      for (let jump = 1; ; jump += 1) {
        const marker = join(tmp, `ran-${ports.length}-${jump}`);
        let readings = 0;
        const now = (): number => Date.now() + (readings++ >= jump ? 60_000 : 0);
        const record = await recordOf(`touch ${marker}`, { env: anyBwrap(), ports, timeoutMs: 60_000, now });
        if (existsSync(marker) || !record.timed_out) {
          break;
        }
        assert.deepEqual([record.outcome, record.timed_out, record.exit_code, record.reason, record.ports], ['failed', true, null, undefined, ports], `jump ${jump}`);
        assert.ok(record.duration_ms >= 60_000, `jump ${jump}: ${record.duration_ms}`);
        before += 1;
      }
      // Before the probes, after them and after the sandbox's preparation (runTestCommand's check);
      // with a port also the probe's own window.
      assert.ok(before >= 3 + ports.length, `ports ${ports.length}: ${before}`);
    }
    assert.deepEqual(await leftDirs(), []);
  } finally {
    await closeServer(host.server);
  }
});

test('a run within its limit: the record starts at the call, its duration the whole run with the time before the command', async () => {
  // 5 s pass on the clock right after the call, before the command starts.
  let readings = 0;
  const now = (): number => Date.now() + (readings++ >= 1 ? 5000 : 0);
  const at = Date.now();
  const record = await recordOf('exit 0', { env: anyBwrap(), now });
  assert.equal(record.outcome, 'passed');
  assert.ok(Math.abs(Date.parse(record.started_at) - at) < 1000, record.started_at);
  assert.ok(record.duration_ms >= 5000, String(record.duration_ms));
  assert.equal(record.duration_ms, Date.parse(record.ended_at) - Date.parse(record.started_at));
});

test('since: the record and the limit start there; a limit already spent is timed out without the command, naming the whole limit', async () => {
  const at = Date.now();
  const early = await recordOf('exit 0', { env: anyBwrap(), since: at - 5000 });
  assert.equal(early.outcome, 'passed');
  assert.equal(early.started_at, new Date(at - 5000).toISOString());
  assert.ok(early.duration_ms >= 5000, String(early.duration_ms));
  const marker = join(tmp, 'ran-since');
  const spent = await recordOf(`touch ${marker}`, { env: anyBwrap(), since: at - 60_000, timeoutMs: 60_000 });
  assert.equal(existsSync(marker), false);
  assert.deepEqual([spent.outcome, spent.timed_out, spent.exit_code, spent.started_at], ['failed', true, null, new Date(at - 60_000).toISOString()]);
  assert.ok(spent.duration_ms >= 60_000, String(spent.duration_ms));
  assert.ok(e2eFixContent(spent).includes('It timed out after 1 min'), e2eFixContent(spent));
  assert.deepEqual(await leftDirs(), []);
});

sandboxTest("EC-8 through the forwarder: the command's exit code, 128 plus a signal's number, exit 127 unavailable", async () => {
  const host = await hostServer('host');
  try {
    const ports = [host.port];
    assert.deepEqual([(await recordOf('exit 3', { ports })).exit_code, (await recordOf('exit 3', { ports })).outcome], [3, 'failed']);
    assert.equal((await recordOf('kill -TERM $$', { ports })).exit_code, 143);
    assert.deepEqual([(await recordOf('no-such-command-sf-e2e', { ports })).outcome, (await recordOf('true', { ports })).outcome], ['unavailable', 'passed']);
  } finally {
    await closeServer(host.server);
  }
});

test('a run directory whose socket paths would be longer than 107 bytes makes the run unavailable before it starts', async () => {
  const host = await hostServer('host');
  const deep = join(tmp, 'd'.repeat(100));
  await mkdir(deep);
  try {
    const record = await recordOf('touch long.txt', { ports: [host.port], tmp: deep, env: anyBwrap() });
    assert.deepEqual([record.outcome, record.reason], ['unavailable', "the run directory's socket paths are longer than 107 bytes; set a shorter temporary directory"]);
    assert.equal(existsSync(join(worktree, 'long.txt')), false);
    assert.deepEqual(await readdir(deep), []);
  } finally {
    await closeServer(host.server);
    await rm(deep, { recursive: true, force: true });
  }
});

// Runs the forwarder alone, outside any sandbox: its fd 3 read as the runner reads it.
const forward = (dir: string, port: number, command: string): Promise<{ code: number | null; started: string; stdout: string; stderr: string }> =>
  forwardWith([dir, String(port), '--', '/bin/sh', '-c', START_SCRIPT, 'sh', command]);

// The forwarder alone on its argv.
async function forwardWith(args: readonly string[]): Promise<{ code: number | null; started: string; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [FORWARDER, ...args], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const seen = { started: '', stdout: '', stderr: '' };
  (child.stdio[3] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => (seen.started += chunk.toString('utf8')));
  child.stdout!.on('data', (chunk: Buffer) => (seen.stdout += chunk.toString('utf8')));
  child.stderr!.on('data', (chunk: Buffer) => (seen.stderr += chunk.toString('utf8')));
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  return { code, ...seen };
}

test("the forwarder: a listened port piped to its socket, started only once bound, the command's exit code, a port it cannot bind ends it before the command", async () => {
  const dir = await realpath(await mkdtemp(join(tmp, 'fwd-')));
  const port = await freePort();
  const behind = createServer((socket) => socket.end('via-socket'));
  await new Promise<void>((resolve) => behind.listen(join(dir, `${port}.sock`), resolve));
  try {
    const read = `'${process.execPath}' -e "const c = require('node:net').createConnection(${port}, '127.0.0.1'); c.on('data', (d) => process.stdout.write(d)); c.on('error', (e) => console.log(e.code))"`;
    assert.deepEqual(await forward(dir, port, `${read}; exit 3`), { code: 3, started: 'started', stdout: 'via-socket', stderr: '' });
    assert.equal((await forward(dir, port, 'kill -TERM $$')).code, 143);
    // Any program after "--" but /bin/sh is refused before anything listens or runs.
    const other = spawn(process.execPath, [FORWARDER, dir, String(port), '--', '/usr/bin/touch', join(dir, 'other')], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    other.stderr!.on('data', (chunk: Buffer) => (said += chunk.toString('utf8')));
    assert.equal(await new Promise((resolve) => other.once('close', resolve)), 1);
    assert.equal(said, 'e2e-forward: usage: e2e-forward <run directory> <port>... -- /bin/sh <argument>...\n');
    assert.equal(existsSync(join(dir, 'other')), false);
    const taken = await hostServer('taken');
    try {
      const refused = await forward(dir, taken.port, `touch '${join(dir, 'ran')}'`);
      assert.deepEqual([refused.code, refused.started, refused.stderr], [1, '', `e2e-forward: cannot listen on 127.0.0.1:${taken.port}: EADDRINUSE\n`]);
      assert.equal(existsSync(join(dir, 'ran')), false);
    } finally {
      await closeServer(taken.server);
    }
  } finally {
    await closeServer(behind);
  }
});

test('the forwarder in target mode: started then exactly one ending on fd 3, with a port and without; its own usage error; a legacy argv keeps the legacy one', async () => {
  const dir = await realpath(await mkdtemp(join(tmp, 'fwd-')));
  const port = await freePort();
  const behind = createServer((socket) => socket.end('via-socket'));
  await new Promise<void>((resolve) => behind.listen(join(dir, `${port}.sock`), resolve));
  const start = (command: string): string[] => ['--', '/bin/sh', '-c', START_SCRIPT, 'sh', command];
  try {
    for (const ports of [[String(port)], []]) {
      const exited = await forwardWith([dir, '--ending', ...ports, ...start('echo out; exit 3')]);
      assert.deepEqual(exited, { code: 3, started: 'started\nexit 3\n', stdout: 'out\n', stderr: '' }, `exit, ports ${ports.join()}`);
      assert.deepEqual(await forwardWith([dir, '--ending', ...ports, ...start('exit 143')]), { code: 143, started: 'started\nexit 143\n', stdout: '', stderr: '' });
      assert.deepEqual(await forwardWith([dir, '--ending', ...ports, ...start('exit 0')]), { code: 0, started: 'started\nexit 0\n', stdout: '', stderr: '' });
      assert.deepEqual(await forwardWith([dir, '--ending', ...ports, ...start('kill -TERM $$')]), { code: 143, started: 'started\nsignal SIGTERM\n', stdout: '', stderr: '' });
      assert.deepEqual(await forwardWith([dir, '--ending', ...ports, ...start('kill -KILL $$')]), { code: 137, started: 'started\nsignal SIGKILL\n', stdout: '', stderr: '' });
      // A descendant's signal the shell reports as 128 + n is the shell's own exit.
      assert.deepEqual(await forwardWith([dir, '--ending', ...ports, ...start("sh -c 'kill -TERM $$' 2>/dev/null; exit $?")]), { code: 143, started: 'started\nexit 143\n', stdout: '', stderr: '' });
    }
    const usage = 'e2e-forward: usage: e2e-forward <run directory> --ending [<port>...] -- /bin/sh <argument>...\n';
    for (const args of [
      [dir, '--ending'], [dir, '--ending', String(port)], [dir, '--ending', '0', ...start('true')], [dir, '--ending', '65536', ...start('true')], [dir, '--ending', 'x', ...start('true')],
      [dir, '--ending', '--', '/usr/bin/touch', join(dir, 'other')], [dir, '--ending', '--'], [dir, '--ending', '--', '/bin/sh'], [dir, '--ending', String(port), '--', '/bin/sh'],
    ]) {
      assert.deepEqual(await forwardWith(args), { code: 1, started: '', stdout: '', stderr: usage }, args.join(' '));
    }
    const legacy = 'e2e-forward: usage: e2e-forward <run directory> <port>... -- /bin/sh <argument>...\n';
    // --ending anywhere but right after the run directory, or no port without it: the legacy argv.
    for (const args of [[dir, String(port), '--ending', ...start('true')], [dir, ...start('true')]]) {
      assert.deepEqual(await forwardWith(args), { code: 1, started: '', stdout: '', stderr: legacy }, args.join(' '));
    }
    assert.equal(existsSync(join(dir, 'other')), false);
  } finally {
    await closeServer(behind);
  }
});

test('targetEnding and Fd3Transcript: only "started" then one exit or signal record, LF-ended, in any chunks; anything else, or more than 128 bytes, is no ending', () => {
  const of = (...chunks: string[]): TargetEnding | undefined => {
    const transcript = new Fd3Transcript();
    for (const chunk of chunks) {
      transcript.push(Buffer.from(chunk, 'latin1'));
    }
    return transcript.ending();
  };
  // Coalesced and split at every byte.
  const exit = 'started\nexit 143\n';
  assert.deepEqual(of(exit), { kind: 'exit', code: 143 });
  for (let at = 0; at <= exit.length; at += 1) {
    assert.deepEqual(of(exit.slice(0, at), exit.slice(at)), { kind: 'exit', code: 143 }, `split at ${at}`);
  }
  assert.deepEqual(of(...'started\nsignal SIGTERM\n'), { kind: 'signal', signal: 'SIGTERM' });
  assert.deepEqual(of('started', '\nsignal SIGKILL\n'), { kind: 'signal', signal: 'SIGKILL' });
  assert.deepEqual([of('started\nexit 0\n'), of('started\nexit 255\n')], [{ kind: 'exit', code: 0 }, { kind: 'exit', code: 255 }]);
  for (const bad of [
    '', 'started', 'started\n', '\nexit 0\n', 'exit 0\n', 'started\nexit', 'started\nexit 1', 'started\nsignal SIGTERM', 'started\nsignal \n',
    'started\nexit 256\n', 'started\nexit 01\n', 'started\nexit -1\n', 'started\nexit +1\n', 'started\nexit 1.0\n', 'started\nexit  1\n', 'started\nexit 1\r\n', 'started\r\nexit 1\n',
    'started\nsignal SIGNOPE\n', 'started\nsignal sigterm\n', 'started\nsignal TERM\n', 'started\nsignal 15\n', 'started\nsignal constructor\n', 'started\nsignal SIGTERM \n',
    'started\nexit 0\nexit 0\n', 'started\nexit 0\nsignal SIGTERM\n', 'startedstarted\nexit 0\n', 'started\nexit 0\n\n', 'started\nexit 0\nx', 'Started\nexit 0\n', 'started\nexit 0\né',
  ]) {
    assert.equal(of(bad), undefined, JSON.stringify(bad));
    assert.equal(targetEnding(Buffer.from(bad, 'latin1')), undefined, JSON.stringify(bad));
  }
  // Overflow: invalid whatever follows, at exactly one byte past MAX_FD3_BYTES; at it, the bytes decide.
  const padded = `started\nexit 1${' '.repeat(MAX_FD3_BYTES)}\n`;
  assert.equal(of(padded.slice(0, MAX_FD3_BYTES + 1)), undefined);
  assert.equal(of('x'.repeat(MAX_FD3_BYTES + 1), exit), undefined);
  assert.equal(of(exit, 'x'.repeat(MAX_FD3_BYTES)), undefined);
  assert.equal(of(exit.padStart(MAX_FD3_BYTES, 'x')), undefined, 'at the limit, invalid bytes');
});

// The spec report of a target run with one selected spec passed and one failed, then how the top
// shell ends.
const mixedReport = (end: string): string =>
  `printf '%s' '${JSON.stringify({ schema_version: 1, specs: [{ id: 'a.cy.ts', outcome: 'passed' }, { id: 'b.cy.ts', outcome: 'failed' }] })}' > "$E2E_ARTIFACT_DIR/spec-results.json"; ${end}`;

// A guard for the target run whose launch is allowed, bwrap the real one or the harness's fake.
async function targetGuard(): Promise<GuardedCommand> {
  const [stateDir, configDir] = [join(root, 'state'), join(root, 'config')];
  const jobDir = join(stateDir, 'jobs', 'app', 'T-1');
  for (const dir of [jobDir, configDir]) {
    await mkdir(dir, { recursive: true });
  }
  // The job's verified workflow snapshot, without which the guard refuses: one e2e step.
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { command: { kind: 'command', handler: 'command' } }, actions: { e2e: { executor: 'command', handler: 'e2e' } }, commands: { e2e: { setting: 'e2e_command' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'run_e2e', executor: 'command', action: 'e2e', command: 'e2e', lock: null, ports: [] }] },
  };
  const payload: WorkflowSnapshotV1 = {
    schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { e2e: null },
  };
  await writeWorkflowSnapshot(jobDir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  return new GuardedCommand({
    context: { workspace: 'app', ticket: 'T-1', created_at: '2026-12-15T09:00:00.000Z', snapshot_digest: 'd'.repeat(64), step_id: 'run_e2e', attempt: null, iterations: 0, executor: { kind: 'command', handler: 'e2e' } },
    jobDir, stateDir, configDir, env: { HOME: root, PATH: process.env.PATH }, platform: 'linux', skillSources: [], credentials: [], lock: undefined, ports: undefined, resolvedPorts: [],
    bwrapPath: bubblewrapStarts() ? spawnSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).stdout.trim() : join(fakeBwrapBin, 'bwrap'),
  });
}

for (const [guarded, withPort] of [[false, false], [true, false], [false, true], [true, true]] as const) {
  const name = `Target reports distinguish SIGTERM from exit 143: ${guarded ? 'a guarded run' : 'an unguarded run'} ${withPort ? 'with one forwarded port' : 'without ports'}`;
  (withPort ? sandboxTest : test)(name, async () => {
    // Kept live through the probe after the failed run.
    const host = await hostServer('host');
    try {
      const verdicts: string[] = [];
      for (const end of ['kill -TERM $$', 'exit 143']) {
        let read: SpecReportRead | undefined;
        const guard = guarded ? await targetGuard() : undefined;
        const result = await run(mixedReport(end), {
          ports: withPort ? [host.port] : [], env: withPort ? process.env : anyBwrap(), selection: ['a.cy.ts', 'b.cy.ts'], specReport: true,
          onArtifacts: (artifacts) => (read = artifacts.specReport), ...(guard !== undefined ? { guard } : {}),
        });
        assert.equal(result.aborted, false, end);
        const { record, ending } = result as Extract<typeof result, { aborted: false }>;
        assert.deepEqual([record.exit_code, record.outcome, record.timed_out], [143, 'failed', false], `${end}: ${record.reason ?? ''} ${guard?.refusal?.reason ?? ''} ${record.output}`);
        assert.deepEqual(ending, end === 'exit 143' ? { kind: 'exit', code: 143 } : { kind: 'signal', signal: 'SIGTERM' }, end);
        const comparison = compareTarget(['a.cy.ts', 'b.cy.ts'], record, read, 'c'.repeat(40), ending);
        verdicts.push(`${comparison.disposition}: ${comparison.reason}`);
      }
      assert.deepEqual(verdicts, ['inconclusive: the run at the target ended on SIGTERM', 'fixable: 1 of the 2 failed specs passed at the target']);
      assert.deepEqual(await leftDirs(), []);
    } finally {
      await closeServer(host.server);
    }
  });
}

test('a run without a selection has no ending, its forwarder in the legacy mode or none', async () => {
  const result = await run('exit 143', { env: anyBwrap() });
  assert.equal(result.aborted, false);
  assert.equal('ending' in result, false);
  assert.equal((result as Extract<typeof result, { aborted: false }>).record.exit_code, 143);
});

test('EC-9 bwrapArgs: the mounts after the hidden paths, the wrapper before the start script', () => {
  const hidden = [{ path: '/cfg', directory: true }];
  const base = ['--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--bind', '/wt', '/wt', '--ro-bind-try', '/wt/.git', '/wt/.git', '--tmpfs', '/cfg', '--remount-ro', '/cfg'];
  const start = ['/bin/sh', '-c', START_SCRIPT, 'sh', 'npm run e2e'];
  assert.deepEqual(bwrapArgs({ command: 'npm run e2e', cwd: '/wt', hidden, mounts: ['--ro-bind', '/r', '/r'], wrapper: ['/node', '/r/forward.mjs', '/r', '4200', '--'] }), [
    ...base, '--ro-bind', '/r', '/r', '--chdir', '/wt', '--', '/node', '/r/forward.mjs', '/r', '4200', '--', ...start,
  ]);
  assert.deepEqual(bwrapArgs({ command: 'npm run e2e', cwd: '/wt', hidden }), [...base, '--chdir', '/wt', '--', ...start]);
});

test("EC-10 the texts: e2eFixContent with and without ports and failing tests, the ### Checks line for each outcome, e2eEvent's tail and count", () => {
  const base: E2eRecord = {
    command: 'npm run e2e', started_at: '2026-11-26T10:00:00.000Z', ended_at: '2026-11-26T10:04:12.000Z', duration_ms: 252_000,
    exit_code: 1, timed_out: false, outcome: 'failed', output: 'ok 1\nnot ok 2\n', output_truncated: false,
    ports: [4200, 8080], failed_tests: ['forms > saves a draft', 'a ```quoted``` spec'],
  };
  assert.equal(e2eFixContent(base), [
    "The factory ran the workspace's e2e command on your worktree, in a sandbox whose network reaches only 127.0.0.1:4200 and 127.0.0.1:8080 of this machine, and it failed: `npm run e2e`. It exited with 1. Make the specs pass; do not weaken, skip or delete a spec to get there.",
    '',
    'The failing tests it listed:',
    '',
    '````text',
    'forms > saves a draft',
    'a ```quoted``` spec',
    '````',
    '',
    'The last lines of its output (all of it):',
    '',
    '```text',
    'ok 1\nnot ok 2',
    '```',
  ].join('\n'));
  assert.equal(e2eFixContent({ ...base, ports: [], failed_tests: [], output: '', timed_out: true, exit_code: null, duration_ms: 1_800_000 }), [
    "The factory ran the workspace's e2e command on your worktree, in a sandbox whose network reaches only nothing outside it, and it failed: `npm run e2e`. It timed out after 30 min and was stopped. Make the specs pass; do not weaken, skip or delete a spec to get there.",
    '',
    'It listed no failing test (no line that begins with "E2E-FAILED: ").',
    '',
    'The command wrote no output.',
  ].join('\n'));
  assert.ok(e2eFixContent({ ...base, ports: [1, 2, 3] }).includes('reaches only 127.0.0.1:1, 127.0.0.1:2 and 127.0.0.1:3 of this machine, and'));
  assert.ok(e2eFixContent({ ...base, ports: [4200] }).includes('reaches only 127.0.0.1:4200 of this machine, and'));
  assert.ok(e2eFixContent({ ...base, exit_code: 0, reason: 'the test run changed .claude: x' }).includes('It exited with 0. It failed because the test run changed .claude: x. Make the specs'));

  // The line in the MR text: words alone, though the command and the reason hold a path of the machine.
  const pathed: E2eRecord = { ...base, command: 'bash /home/reader/private/e2e.sh', reason: '/home/reader/private/e2e.sh: nothing answers on 127.0.0.1:4200' };
  const line = (extra: Partial<E2eRecord>): string => checksLine({ ...pathed, ...extra }, 'e2e');
  assert.equal(line({ outcome: 'passed', exit_code: 0 }), '- End-to-end tests: passed in 4 min 12 s.');
  assert.equal(line({ outcome: 'passed', exit_code: 0, reused: { iteration: 1, started_at: base.started_at, duration_ms: 75_000 } }), '- End-to-end tests: passed in 1 min 15 s in an earlier run on the same tree; not run again.');
  assert.deepEqual([line({}), line({ timed_out: true, exit_code: null }), line({ outcome: 'accepted_failing', accepted_from: 'failed' })], Array(3).fill('- End-to-end tests: failed.'));
  assert.deepEqual([line({ outcome: 'unavailable' }), line({ outcome: 'accepted_failing', accepted_from: 'unavailable' })], Array(2).fill('- End-to-end tests: could not run.'));

  const output = Array.from({ length: 50 }, (_, index) => `line ${index}`).join('\n');
  const event = e2eEvent(2, 'run-1', { ...base, output, reason: 'why' });
  assert.ok(typeof event.ts === 'string');
  assert.deepEqual({ ...event, ts: '' }, {
    ts: '', iteration: 2, type: 'e2e', run: 'run-1', command: 'npm run e2e', outcome: 'failed', exit_code: 1, timed_out: false, duration_ms: 252_000, reason: 'why',
    failed_tests: 2, tail: Array.from({ length: 40 }, (_, index) => `line ${index + 10}`).join('\n'), tail_truncated: true,
  });
  const plain: TestsRecord = { ...base };
  delete (plain as Partial<E2eRecord>).failed_tests;
  const short = e2eEvent(1, 'run-2', plain);
  assert.deepEqual([short.failed_tests, short.tail, 'tail_truncated' in short, 'reason' in short], [0, 'ok 1\nnot ok 2', false, false]);
  assert.equal(E2E_RUNNER, 'e2e');
});

test('a guarded run whose preparation fails before its sandbox\'s handshake (its run directory not made, its limit used up before the start) ends as the guard\'s sanitized sandbox_unavailable refusal; a classic run keeps its record', async () => {
  // A workflow claim's guard (src/execution/workflow-command-launch.ts) whose launch would be allowed.
  const guarded = (): GuardedCommand => new GuardedCommand({
    context: { workspace: 'app', ticket: 'T-1', created_at: '2026-12-15T09:00:00.000Z', snapshot_digest: 'd'.repeat(64), step_id: 'run_e2e', attempt: null, iterations: 0, executor: { kind: 'command', handler: 'e2e' } },
    jobDir: root, stateDir: root, configDir: root, env: {}, bwrapPath: '/bin/false', platform: 'linux', skillSources: [], credentials: [], lock: undefined, ports: undefined, resolvedPorts: [],
  });
  const run = { command: 'touch ran.txt', cwd: worktree, hidden: [], ports: [], changed: [], baseCommit: 'b'.repeat(40), timeoutMs: 60_000, signal: new AbortController().signal };
  const sanitized = (record: E2eRecord, guard: GuardedCommand, name: string): void => {
    assert.deepEqual([record.outcome, record.reason, record.stop_code, record.timed_out, record.output, record.ports, record.failed_tests, guard.refusal?.reason],
      ['unavailable', 'sandbox_unavailable', 'sandbox_unavailable', false, '', [], [], 'preparation_failed'], name);
  };
  // The run directory cannot be made (its temporary folder is gone).
  const missing = join(tmp, 'gone');
  const noDir = guarded();
  const dirless = await runE2eCommand({ ...run, tmp: missing, guard: noDir });
  assert.equal(dirless.aborted, false);
  sanitized((dirless as Extract<typeof dirless, { aborted: false }>).record, noDir, 'no run directory');
  const classicDir = await runE2eCommand({ ...run, tmp: missing });
  assert.match((classicDir as Extract<typeof classicDir, { aborted: false }>).record.reason!, /^the run directory could not be made \(ENOENT\)$/u);
  // The limit used up before the start.
  const late = guarded();
  const timed = await runE2eCommand({ ...run, tmp, timeoutMs: 0, guard: late });
  sanitized((timed as Extract<typeof timed, { aborted: false }>).record, late, 'limit used up');
  const classicLate = (await runE2eCommand({ ...run, tmp, timeoutMs: 0 })) as Extract<Awaited<ReturnType<typeof runE2eCommand>>, { aborted: false }>;
  assert.deepEqual([classicLate.record.outcome, classicLate.record.timed_out, classicLate.record.stop_code], ['failed', true, undefined]);
  assert.equal(existsSync(join(worktree, 'ran.txt')), false, 'nothing started');
});
