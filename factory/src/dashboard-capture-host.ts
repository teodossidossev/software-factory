// The dashboard capture on the host (captureDashboard; the dashboard screenshots step runs it): the
// change's own package staged and compiled, then two sibling children, each supervised and the
// fixture worker's lines relayed between them. The modules import one way only: this one the
// sandbox helpers of src/dashboard-screenshots.ts and the protocol of src/dashboard-capture.ts,
// neither of them this one.
//
// Every child runs in bubblewrap (captureSandboxArgs): the job's path denials hidden, the whole file
// system read-only (the worktree too), /run hidden, a private /tmp, PID and network namespaces of
// its own (loopback only), a clean environment (captureEnvironment) and only its own part of the
// capture's scratch folder writable. Each runs from the factory's installation (installMount shows
// it again where the denials hide it).
//
// 1. The stage (this module run with --stage), the whole scratch folder writable: the worktree's
//    dashboard scripts compiled into scratch/web (its tsconfig.web.json, as scripts/build.mjs does);
//    the worktree's factory/package.json, src and web copied to scratch/pkg, its workflows and static
//    linked to the read-only worktree and its node_modules to the installation's real one; then
//    pkg/src/dashboard-fixtures.ts compiled with the installed TypeScript into pkg/dist/src, so the
//    compiled module resolves its imports against pkg (its PACKAGE_ROOT), the worktree's workflows
//    and static files, and the installed packages.
// 2. The fixture worker (dashboard-capture.js --fixture-worker <module>) and the driver
//    (dashboard-capture.js --fixture-server), siblings in sandboxes of their own: the fixture
//    worker sees pkg read-only and its own scratch/fixture, the rest of the scratch folder hidden;
//    the driver sees scratch/web read-only, its own scratch/driver (Chrome's profile), the browser's
//    files and the worktree's static files, the rest of the scratch folder hidden. The driver's
//    stdin gets the changed paths and its stdout answers; its fd 3 carries its requests to the
//    fixture worker's stdin, and the fixture worker's stdout its answers to the driver's fd 4, each
//    line checked here (src/dashboard-capture.ts: framing, size, shape, ids, one request at a
//    time, FIXTURE_TIMEOUT_MS for the metadata and for each reply). A fixture worker that exits,
//    overflows, sends an invalid message or an error, or does not answer in time fails the whole
//    capture with its reason: both children are killed.
// Every child is killed and the scratch folder removed however the capture ends; no host path of
// the scratch folder, the worktree or the installation reaches a reason.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { FactoryError } from './errors.js';
import { FIXTURE_TIMEOUT_MS, type FixtureRequest, isHash, jsonLines, readMetadata, readRequest, readResponse, requestLabel } from './dashboard-capture.js';
import {
  CAPTURE_TIMEOUT_MS, CaptureAborted, type CaptureOptions, captureEnvironment, captureSandboxArgs, chromePath, COMPILE_TIMEOUT_MS, DASHBOARD_SCREENSHOTS_MISSING, dashboardLabels, browserMount,
  installMount, SCRATCH_PREFIX, sweepScratch,
} from './dashboard-screenshots.js';
import { PACKAGE_ROOT } from './package-root.js';
import type { DashboardShot } from './result-evidence.js';
import { type HiddenMount, hiddenMounts } from './test-command.js';

// What a capture gives: the labels it took (each page the driver selected, in each installed theme,
// in order) and the screenshots in that order.
export interface CaptureResult {
  expectedLabels: string[];
  shots: DashboardShot[];
}

// The most of the driver's answer read: every screenshot in base64, with room for the rest.
const MAX_ANSWER_BYTES = 12 * 1024 * 1024;
// The most of a child's error output kept, for its last line.
const MAX_STDERR_BYTES = 16 * 1024;
// The runtime directories hidden whatever the path denials say (their sockets reach past any mount).
const RUNTIME_DIRS = ['/run'];
// The fixture module the stage compiles, as the reasons name it.
const FIXTURE_SOURCE = 'factory/src/dashboard-fixtures.ts';

// How a child ended: its exit, its stdout (bounded; none when the relay reads it), the last of its
// stderr, and whether its time ran out, it was aborted or its answer was too long.
interface Ended {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  overflow: boolean;
}

// A child started in bwrap (detached: its process group is killed whole): the child, how it ends,
// and its kill.
interface Supervised {
  child: ChildProcess | undefined;
  ended: Promise<Ended>;
  kill: () => void;
}

// Starts one child in bwrap until it ends, its time runs out (timeoutMs), the signal aborts it or
// its collected stdout passes MAX_ANSWER_BYTES; input goes to its stdin (none: its stdin stays open
// for the relay). With fds, its fds 3 and 4 are pipes too. Never throws for the child's own failure:
// a spawn error ends it with code null.
function startChild(bwrap: string, args: readonly string[], env: NodeJS.ProcessEnv, options: { input?: string; timeoutMs: number; signal: AbortSignal; collect: boolean; fds?: boolean }): Supervised {
  const ended: Ended = { code: null, stdout: Buffer.alloc(0), stderr: '', timedOut: false, aborted: false, overflow: false };
  let child: ChildProcess;
  try {
    child = spawn(bwrap, args, { env, stdio: options.fds === true ? ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'], detached: true });
  } catch (error) {
    return { child: undefined, ended: Promise.resolve({ ...ended, stderr: (error as Error).message }), kill: () => undefined };
  }
  const kill = (): void => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch { // the group is gone already
      }
    }
  };
  const done = new Promise<Ended>((resolve) => {
    const out: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      ended.timedOut = true;
      kill();
    }, Math.max(0, options.timeoutMs));
    const onAbort = (): void => {
      ended.aborted = true;
      kill();
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) {
      onAbort();
    }
    process.once('exit', kill);
    if (options.collect) {
      child.stdout!.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) {
          ended.overflow = true;
          kill();
          return;
        }
        out.push(chunk);
      });
    }
    child.stderr!.on('data', (chunk: Buffer) => {
      ended.stderr = (ended.stderr + chunk.toString('utf8')).slice(-MAX_STDERR_BYTES);
    });
    for (const stream of child.stdio) {
      stream?.on('error', () => undefined);
    }
    if (options.input !== undefined) {
      child.stdin!.end(options.input);
    }
    const finish = (code: number | null): void => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      process.off('exit', kill);
      kill();
      resolve({ ...ended, code, stdout: Buffer.concat(out) });
    };
    child.once('error', (error) => {
      ended.stderr = error.message;
      finish(null);
    });
    child.once('close', (code) => finish(code));
  });
  return { child, ended: done, kill };
}

// The last non-empty line of a child's output, on one line, at most 300 characters.
function lastLine(text: string): string {
  return (text.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1) ?? '').slice(0, 300);
}

// A compiler's first diagnostic (its first "error TS" line), else its last line.
function diagnostic(text: string): string {
  return (text.split('\n').map((line) => line.trim()).find((line) => /error TS\d+/u.test(line)) ?? lastLine(text)).slice(0, 300);
}

// ---------- The relay ----------

// The fixture worker's lines between the driver and it (the file's header). The first failure is
// kept (reason) and ends both children (onFail); none is kept once the relay is closed.
class Relay {
  reason: string | undefined;
  readonly #toDriver: Writable;
  readonly #toFixture: Writable;
  readonly #onFail: () => void;
  #closed = false;
  #metadata = false;
  #last = 0;
  #pending: FixtureRequest | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(ends: { fromDriver: Readable; toDriver: Writable; toFixture: Writable; fromFixture: Readable }, onFail: () => void) {
    this.#toDriver = ends.toDriver;
    this.#toFixture = ends.toFixture;
    this.#onFail = onFail;
    this.#arm(`the fixture worker gave no metadata within ${FIXTURE_TIMEOUT_MS / 1000} s.`);
    jsonLines(ends.fromDriver, (value) => this.#fromDriver(value), (issue) => this.fail(`the capture's requests to the fixture worker held ${issue}.`));
    jsonLines(ends.fromFixture, (value) => this.#fromFixture(value), (issue) => this.fail(`the fixture worker's answers held ${issue}.`));
  }

  #arm(reason: string): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.fail(reason), FIXTURE_TIMEOUT_MS);
  }

  #fromDriver(value: unknown): void {
    if (this.reason !== undefined || this.#closed) {
      return;
    }
    const request = readRequest(value, this.#last);
    if (typeof request === 'string' || !this.#metadata || this.#pending !== undefined) {
      this.fail(`the capture sent the fixture worker ${typeof request === 'string' ? request : !this.#metadata ? 'a request before its metadata' : 'a request while another was open'}.`);
      return;
    }
    this.#last = request.id;
    this.#pending = request;
    this.#arm(`the fixture worker did not answer ${requestLabel(request)} within ${FIXTURE_TIMEOUT_MS / 1000} s.`);
    this.#toFixture.write(`${JSON.stringify(request)}\n`);
  }

  #fromFixture(value: unknown): void {
    if (this.reason !== undefined || this.#closed) {
      return;
    }
    if (!this.#metadata) {
      const error = value as { type?: unknown; id?: unknown; message?: unknown } | null;
      if (error !== null && typeof error === 'object' && error.type === 'error' && error.id === 0 && typeof error.message === 'string') {
        this.fail(`the fixture worker failed: ${error.message}.`);
        return;
      }
      const mapping = readMetadata(value);
      if (typeof mapping === 'string') {
        this.fail(`the fixture worker sent an invalid message (${mapping}).`);
        return;
      }
      this.#metadata = true;
    } else {
      const pending = this.#pending;
      const response = pending === undefined ? 'an answer without a request' : readResponse(value, pending);
      if (typeof response === 'string' || response.type === 'error') {
        this.fail(typeof response === 'string' ? `the fixture worker sent an invalid message (${response}).` : `the fixture worker failed answering ${requestLabel(pending!)}: ${response.message}.`);
        return;
      }
      this.#pending = undefined;
    }
    clearTimeout(this.#timer);
    this.#toDriver.write(`${JSON.stringify(value)}\n`);
  }

  // The fixture worker ended while the capture still needed it.
  fixtureEnded(ended: Ended): void {
    this.fail(`the fixture worker exited (${ended.code === null ? 'killed' : `exit ${ended.code}`}${lastLine(ended.stderr) !== '' ? `: ${lastLine(ended.stderr)}` : ''}).`);
  }

  fail(reason: string): void {
    if (this.reason !== undefined || this.#closed) {
      return;
    }
    this.reason = reason;
    clearTimeout(this.#timer);
    this.#toDriver.end();
    this.#onFail();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }
}

// ---------- The capture ----------

// Each hidden mount of more once, after those of base.
const merged = (base: readonly HiddenMount[], more: readonly HiddenMount[]): HiddenMount[] => [...base, ...more.filter((entry) => !base.some((each) => each.path === entry.path))];

// The capture (the file's header): its labels and screenshots in their order. Throws CaptureAborted
// on the signal, and dashboard_screenshots_missing with the reason otherwise.
export async function captureDashboard(options: CaptureOptions): Promise<CaptureResult> {
  const started = Date.now();
  const left = (): number => CAPTURE_TIMEOUT_MS - (Date.now() - started);
  if (options.paths.length === 0) {
    throw new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, 'no changed dashboard file to capture.');
  }
  const chrome = await chromePath(options.env);
  const worktree = realpathSync(options.worktree);
  const install = realpathSync(fileURLToPath(PACKAGE_ROOT));
  const tmp = options.tmp ?? tmpdir();
  await sweepScratch(tmp);
  const scratch = realpathSync(await mkdtemp(join(tmp, SCRATCH_PREFIX)));
  // No host path in a reason: the scratch folder, the worktree and the installation named by role.
  const scrub = (reason: string): string => [[scratch, '<scratch>'], [worktree, '<worktree>'], [install, '<installation>']].reduce((text, [path, name]) => text.split(path!).join(name!), reason);
  const fail = (reason: string): FactoryError => new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, scrub(reason).slice(0, 600));
  try {
    for (const part of ['stage', 'driver', 'fixture']) {
      await Promise.all(['home', 'tmp'].map((name) => mkdir(join(scratch, part, name), { recursive: true, mode: 0o700 })));
    }
    await mkdir(join(scratch, 'web'), { mode: 0o700 });
    const paths = [...RUNTIME_DIRS, ...options.hidden];
    const hidden = await hiddenMounts(paths, worktree);
    const bwrap = options.bwrap ?? 'bwrap';
    const factory = join(worktree, 'factory');
    // The compiler, the installed packages, Node and the scripts by their real paths: the installation is bound back by those (installMount).
    const tsc = realpathSync(fileURLToPath(new URL('node_modules/typescript/bin/tsc', PACKAGE_ROOT)));
    const modules = realpathSync(fileURLToPath(new URL('node_modules', PACKAGE_ROOT)));
    const node = realpathSync(process.execPath);
    const shown = await installMount(paths, hidden);
    const withInstall = merged(hidden, shown.inside);
    const staged = await startChild(bwrap, [...captureSandboxArgs({ worktree, scratch, hidden: withInstall, cwd: factory, shown: shown.shown, links: shown.links }),
      '--', node, realpathSync(fileURLToPath(new URL('./dashboard-capture-host.js', import.meta.url))), '--stage', factory, scratch, modules, tsc], captureEnvironment(join(scratch, 'stage')), { input: '', timeoutMs: Math.min(COMPILE_TIMEOUT_MS, left()), signal: options.signal, collect: true }).ended;
    if (staged.aborted) {
      throw new CaptureAborted();
    }
    if (staged.code !== 0) {
      throw fail(staged.timedOut ? `compiling the dashboard's scripts and fixtures took longer than ${COMPILE_TIMEOUT_MS / 1000} s.` : stageReason(staged));
    }
    const browser = await browserMount(chrome, paths, hidden);
    const ownScratch = { path: scratch, directory: true };
    const worker = realpathSync(fileURLToPath(new URL('dashboard-capture.js', import.meta.url)));
    const module = join(scratch, 'pkg', 'dist', 'src', 'dashboard-fixtures.js');
    const fixture = startChild(bwrap, [...captureSandboxArgs({ worktree, scratch: join(scratch, 'fixture'), hidden: merged(withInstall, [ownScratch]), cwd: join(scratch, 'fixture'), shown: [...shown.shown, join(scratch, 'pkg')], links: shown.links }),
      '--', node, worker, '--fixture-worker', module], captureEnvironment(join(scratch, 'fixture')), { timeoutMs: left(), signal: options.signal, collect: false });
    const driverShown = [...shown.shown, ...browser.shown.filter((path) => !shown.shown.includes(path)), join(scratch, 'web')];
    const driver = startChild(bwrap, [...captureSandboxArgs({ worktree, scratch: join(scratch, 'driver'), hidden: merged(merged(withInstall, browser.inside), [ownScratch]), cwd: join(scratch, 'driver'), shown: driverShown, links: shown.links }),
      '--', node, worker, '--fixture-server', '--root', join(scratch, 'web'), '--static', join(factory, 'static'), '--chrome', realpathSync(chrome)],
    captureEnvironment(join(scratch, 'driver')), { input: JSON.stringify({ paths: options.paths }), timeoutMs: left(), signal: options.signal, collect: true, fds: true });
    let relay: Relay | undefined;
    if (fixture.child !== undefined && driver.child !== undefined) {
      relay = new Relay({ fromDriver: driver.child.stdio[3] as Readable, toDriver: driver.child.stdio[4] as Writable, toFixture: fixture.child.stdin!, fromFixture: fixture.child.stdout! }, () => {
        fixture.kill();
        driver.kill();
      });
      void fixture.ended.then((ended) => relay!.fixtureEnded(ended));
    } else {
      fixture.kill();
      driver.kill();
    }
    const ran = await driver.ended;
    relay?.close();
    fixture.kill();
    const fixtureEnd = await fixture.ended;
    if (ran.aborted) {
      throw new CaptureAborted();
    }
    if (relay?.reason !== undefined) {
      throw fail(relay.reason);
    }
    if (relay === undefined) {
      throw fail(`the capture's children could not start (${lastLine(fixtureEnd.stderr) || lastLine(ran.stderr) || 'no reason given'}).`);
    }
    if (ran.timedOut || ran.overflow) {
      throw fail(ran.timedOut ? `the capture took longer than ${CAPTURE_TIMEOUT_MS / 1000} s.` : 'the capture answered more than the screenshots can hold.');
    }
    return workerShots(ran, fail);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => console.error(error));
  }
}

// Why the stage failed: its own answer, else the last of its error output or its exit.
function stageReason(staged: Ended): string {
  try {
    const answer = JSON.parse(staged.stdout.toString('utf8')) as { error?: unknown };
    if (typeof answer.error === 'string') {
      return answer.error;
    }
  } catch { // no answer: the stage died before it gave one; its error output says why
  }
  return `staging the change's dashboard failed (${lastLine(staged.stderr) || `exit ${staged.code}`}).`;
}

// The driver's answer read: the pages it took (each a page hash, once) and one screenshot per label
// of those pages in the installed themes, in exactly that order; or the driver's own reason, or why
// its answer cannot be used.
function workerShots(ran: Ended, fail: (reason: string) => FactoryError): CaptureResult {
  let answer: unknown;
  try {
    answer = JSON.parse(ran.stdout.toString('utf8'));
  } catch { // no JSON: the driver died before it answered; its error output says why
    throw fail(`the capture ended without an answer (${lastLine(ran.stderr) || `exit ${ran.code}`}).`);
  }
  const record = answer as { error?: unknown; hashes?: unknown; shots?: unknown } | null;
  if (record !== null && typeof record === 'object' && typeof record.error === 'string') {
    throw fail(record.error.slice(0, 500));
  }
  const hashes = record !== null && typeof record === 'object' && Array.isArray(record.hashes) ? record.hashes as unknown[] : undefined;
  if (ran.code !== 0 || hashes === undefined || hashes.length === 0 || !hashes.every(isHash) || new Set(hashes).size !== hashes.length) {
    throw fail(`the capture did not name the pages it took (exit ${ran.code}).`);
  }
  const labels = dashboardLabels(hashes as string[]);
  const shots = Array.isArray(record!.shots) ? record!.shots as unknown[] : undefined;
  if (shots === undefined || shots.length !== labels.length) {
    throw fail(`the capture gave ${shots?.length ?? 0} of ${labels.length} screenshots (exit ${ran.code}).`);
  }
  return {
    expectedLabels: labels,
    shots: shots.map((shot, index) => {
      const entry = shot as { label?: unknown; png?: unknown } | null;
      if (entry === null || typeof entry !== 'object' || entry.label !== labels[index] || typeof entry.png !== 'string') {
        throw fail(`the capture's screenshot ${index + 1} is not ${labels[index]}.`);
      }
      return { label: labels[index]!, png: Buffer.from(entry.png, 'base64') };
    }),
  };
}

// ---------- The stage ----------

// The stage (the file's header, step 1), inside its sandbox: why it failed, or undefined.
async function stage(factory: string, scratch: string, modules: string, tsc: string): Promise<string | undefined> {
  const run = (args: string[], cwd: string): { status: number | null; output: string } => {
    const result = spawnSync(process.execPath, [tsc, ...args], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}${result.error !== undefined ? `\n${result.error.message}` : ''}` };
  };
  const web = run(['-p', join(factory, 'tsconfig.web.json'), '--outDir', join(scratch, 'web')], factory);
  if (web.status !== 0) {
    return `compiling the dashboard's scripts failed (${diagnostic(web.output) || `exit ${web.status}`}).`;
  }
  const pkg = join(scratch, 'pkg');
  try {
    await mkdir(pkg, { mode: 0o700 });
    for (const name of ['package.json', 'src', 'web']) {
      await cp(join(factory, name), join(pkg, name), { recursive: true, dereference: true, errorOnExist: true, force: false });
    }
    await symlink(join(factory, 'workflows'), join(pkg, 'workflows'));
    await symlink(join(factory, 'static'), join(pkg, 'static'));
    await symlink(modules, join(pkg, 'node_modules'));
  } catch (error) {
    return `staging the worktree's factory package for ${FIXTURE_SOURCE} failed (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`;
  }
  const fixtures = run(['--ignoreConfig', '--target', 'es2023', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--strict', '--skipLibCheck', '--noEmitOnError', '--types', 'node',
    '--typeRoots', join(pkg, 'node_modules', '@types'), '--rootDir', join(pkg, 'src'), '--outDir', join(pkg, 'dist', 'src'), join(pkg, 'src', 'dashboard-fixtures.ts')], pkg);
  if (fixtures.status !== 0) {
    return `compiling ${FIXTURE_SOURCE} failed (${diagnostic(fixtures.output) || `exit ${fixtures.status}`}).`;
  }
  return undefined;
}

// Run as `node dashboard-capture-host.js --stage <worktree's factory> <scratch> <installed
// node_modules> <tsc>` (captureDashboard, inside its sandbox): exit 0, or exit 1 with
// {"error": <why>} on stdout.
async function stageMain(argv: readonly string[]): Promise<void> {
  const [factory, scratch, modules, tsc] = argv;
  const reason = argv.length !== 4 ? 'the stage needs the worktree\'s factory, the scratch folder, node_modules and tsc.' : await stage(factory!, scratch!, modules!, tsc!).catch((error: unknown) => `staging failed (${(error as Error).name}).`);
  if (reason !== undefined) {
    process.stdout.write(`${JSON.stringify({ error: reason })}\n`);
  }
  process.exitCode = reason === undefined ? 0 : 1;
}

const entry = process.argv[1];
if (process.argv[2] === '--stage' && entry !== undefined && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  void stageMain(process.argv.slice(3));
}
