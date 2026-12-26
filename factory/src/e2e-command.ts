// Runs the workspace's E2E command in bubblewrap. The forwarder relays selected ports only to
// the host's 127.0.0.1. A missing backend can make a run unavailable.
// The command receives E2E_CHANGED_FILES (one relative path per line) and E2E_BASE_COMMIT.
// It can report failed specs with E2E-FAILED lines and write evidence to E2E_ARTIFACT_DIR.
// Target comparisons also get E2E_SPEC_SELECTION and an exit transcript on fd 3.
import { chmod, copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { constants as osConstants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import {
  collectArtifacts, E2E_ARTIFACT_ENV, type E2eArtifacts, makeArtifactFolder, mayLeaveState, readState, removeArtifactFolder, seedState, SETUP_FAILED, type StateRead,
} from './e2e-artifacts.js';
import {
  type CommandGuard, fence, fixEnding, fixOutput, inlineCommand, NODE_HEAP_REASON, runTestCommand, type TestsOutcome, type TestsRecord,
  unavailableExitReason, within,
} from './test-command.js';

export const E2E_PORT_LOST = 'an E2E port stopped answering during the run';

export const MAX_FAILED_TESTS = 50;
export const MAX_FAILED_TEST_CHARS = 500;
export const E2E_PORT_PROBE_MS = 2000;
export const E2E_FAILED_PREFIX = 'E2E-FAILED: ';
export const E2E_CANNOT_RUN_PREFIX = 'E2E-CANNOT-RUN: ';
const MAX_CANNOT_RUN_CHARS = 200;

export const E2E_FAILED = 'e2e_failed';
export const E2E_UNAVAILABLE = 'e2e_unavailable';
export const E2E_CODES: readonly string[] = [E2E_FAILED, E2E_UNAVAILABLE];
export const E2E_FIX_ROUNDS = 2;

// Linux sun_path allows 107 pathname bytes plus a terminating NUL.
export const MAX_SOCKET_PATH_BYTES = 107;

export interface E2eRun {
  command: string;
  cwd: string;
  hidden: readonly string[];
  ports: readonly number[];
  changed: readonly string[];
  baseCommit: string;
  // Includes prelaunch probes and setup.
  // The wall-clock deadline also counts time the machine spends asleep.
  timeoutMs: number;
  signal: AbortSignal;
  // Returns epoch milliseconds for the deadline and record.
  now?: () => number;
  // Epoch milliseconds at which the timeout starts.
  since?: number;
  env?: NodeJS.ProcessEnv;
  // Override the parent. Use a real path under /tmp to keep job state hidden from other sandboxes.
  tmp?: string;
  onOutput?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
  // Called after the command runner and port probes, unless either aborts.
  // If the artifact folder could not be made, the callback gets SETUP_FAILED.
  onArtifacts?: (artifacts: E2eArtifacts) => void;
  // Omit to disable seeding and reading state, as in the target run.
  state?: { seed: Buffer | undefined };
  // Runs after onArtifacts and before state is read. Its record governs state retention.
  settle?: (ended: Omit<EndedE2eRun, 'state'>) => Promise<E2eResult>;
  guard?: CommandGuard;
  // Read the spec report independently of selection.
  specReport?: boolean;
  // A read-only JSON array of IDs replaces normal spec selection.
  selection?: readonly string[];
  // Applied last, in order, so a hide can cover part of a dependency bind.
  dependencyMounts?: readonly DependencyMount[];
  // Count probes after a failure against the same deadline.
  boundedProbes?: boolean;
}

export type DependencyMount = { kind: 'bind'; source: string; target: string } | { kind: 'hide'; target: string; directory: boolean };

const mountArgs = (mount: DependencyMount): string[] => (mount.kind === 'bind' ? ['--ro-bind', mount.source, mount.target]
  : mount.directory ? ['--tmpfs', mount.target, '--remount-ro', mount.target] : ['--ro-bind', '/dev/null', mount.target]);

export const E2E_SPEC_SELECTION_ENV = 'E2E_SPEC_SELECTION';
const SELECTION_FILE = 'spec-selection.json';

export type E2eRecord = TestsRecord & { ports: number[]; failed_tests: string[] };

export type TargetEnding = { kind: 'exit'; code: number } | { kind: 'signal'; signal: NodeJS.Signals };

// Omitted state means no read was attempted. { absent: true } means the state file was missing.
export type EndedE2eRun = { aborted: false; record: E2eRecord; ending?: TargetEnding; state?: StateRead };
export type E2eResult = EndedE2eRun | { aborted: true; changed?: string };

export const MAX_FD3_BYTES = 128;

// fd 3 must give exactly the start handshake and one ending record from e2e-forward.ts.
// Partial or extra data cannot prove how the command ended.
export function targetEnding(transcript: Buffer): TargetEnding | undefined {
  const match = /^started\n(?:exit (0|[1-9][0-9]{0,2})|signal (SIG[A-Z0-9]+))\n$/u.exec(transcript.toString('latin1'));
  if (match === null) {
    return undefined;
  }
  if (match[1] !== undefined) {
    const code = Number(match[1]);
    return code <= 255 ? { kind: 'exit', code } : undefined;
  }
  const signal = match[2]!;
  return Object.hasOwn(osConstants.signals, signal) ? { kind: 'signal', signal: signal as NodeJS.Signals } : undefined;
}

// Read the ending only once the stream closes. Overflow invalidates the transcript.
export class Fd3Transcript {
  readonly #chunks: Buffer[] = [];
  #bytes = 0;
  #overflowed = false;

  readonly push = (chunk: Buffer): void => {
    if (this.#overflowed) {
      return;
    }
    this.#bytes += chunk.length;
    if (this.#bytes > MAX_FD3_BYTES) {
      this.#overflowed = true;
      this.#chunks.length = 0;
      return;
    }
    this.#chunks.push(chunk);
  };

  ending(): TargetEnding | undefined {
    return this.#overflowed ? undefined : targetEnding(Buffer.concat(this.#chunks));
  }
}

// Older start events may omit timeout_ms. failed_tests is a count.
export type E2eEvent =
  | { type: 'e2e_waiting'; run: string; holder: string }
  | { type: 'e2e_started'; run: string; command: string; ports: number[]; timeout_ms?: number }
  | { type: 'e2e_progress'; run: string; n: number; m: number; spec: string }
  | {
    type: 'e2e'; run: string; command: string; outcome: TestsOutcome; exit_code: number | null; timed_out: boolean; duration_ms: number; reason?: string;
    failed_tests: number; tail: string; tail_truncated?: true;
  };

// Parse each output stream on its own. CR and LF both end a line, and finish accepts a last
// line without either. Cap the retained name as bytes arrive to avoid keeping whole lines.
export class FailedTests {
  readonly found: string[] = [];
  readonly #lines = { stdout: new LineCleaner(), stderr: new LineCleaner() };

  push(chunk: Buffer, stream: 'stdout' | 'stderr'): void {
    const line = this.#lines[stream];
    let start = 0;
    for (let end = lineEnd(chunk, start); end !== -1; end = lineEnd(chunk, start)) {
      line.write(chunk.subarray(start, end), this.#full());
      this.#endLine(line);
      start = end + 1;
    }
    line.write(chunk.subarray(start), this.#full());
  }

  finish(): string[] {
    this.#endLine(this.#lines.stdout);
    this.#endLine(this.#lines.stderr);
    return this.found;
  }

  #full(): boolean {
    return this.found.length >= MAX_FAILED_TESTS;
  }

  #endLine(line: LineCleaner): void {
    const name = line.end();
    if (name !== undefined && !this.#full()) {
      this.found.push(name);
    }
  }
}

type LineState = { kind: 'prefix'; matched: number } | { kind: 'skip' } | { kind: 'rest'; leading: boolean; kept: string[]; later: boolean };

type EscapeState = { at: 'none' } | { at: 'esc' | 'params' | 'inter'; held: string[]; beyond: boolean };

const ESC = '\u001b';
const isParam = (c: string): boolean => /[0-9;?]/u.test(c);
const isIntermediate = (c: string): boolean => c >= ' ' && c <= '/';
const isFinal = (c: string): boolean => c >= '@' && c <= '~';
const isWhite = (c: string): boolean => /\s/u.test(c);

// Match the marker as bytes arrive, using cleanOutput's escape and NUL rules.
// Once the line cannot affect the result, skip the rest.
class LineCleaner {
  #decoder = new StringDecoder('utf8');
  #state: LineState = { kind: 'prefix', matched: 0 };
  #escape: EscapeState = { at: 'none' };

  write(bytes: Buffer, skip: boolean): void {
    if (skip) {
      this.#state = { kind: 'skip' };
    }
    if (this.#done() || bytes.length === 0) {
      return;
    }
    for (const c of this.#decoder.write(bytes)) {
      this.#clean(c);
      if (this.#done()) {
        return;
      }
    }
  }

  // An empty name after the marker counts.
  end(): string | undefined {
    if (!this.#done()) {
      for (const c of this.#decoder.end()) {
        this.#clean(c);
      }
      this.#flushEscape();
    }
    const state = this.#state;
    this.#decoder = new StringDecoder('utf8');
    this.#state = { kind: 'prefix', matched: 0 };
    this.#escape = { at: 'none' };
    if (state.kind !== 'rest') {
      return undefined;
    }
    const name = state.kept.join('');
    return state.later ? name : name.trimEnd();
  }

  #done(): boolean {
    return this.#state.kind === 'skip' || (this.#state.kind === 'rest' && this.#state.later);
  }

  #clean(c: string): void {
    const escape = this.#escape;
    if (escape.at === 'none') {
      if (c === ESC) {
        this.#escape = { at: 'esc', held: [c], beyond: false };
      } else if (c !== '\0') {
        this.#shown(c);
      }
      return;
    }
    const continues = escape.at === 'esc' ? c === '['
      : (escape.at === 'params' && isParam(c)) || isIntermediate(c);
    if (continues) {
      escape.at = escape.at === 'esc' ? 'params' : isIntermediate(c) ? 'inter' : 'params';
      if (escape.held.length <= MAX_FAILED_TEST_CHARS) {
        escape.held.push(c);
      } else if (!isWhite(c)) {
        escape.beyond = true;
      }
    } else if (escape.at !== 'esc' && isFinal(c)) {
      this.#escape = { at: 'none' };
    } else {
      // Replay the incomplete escape before treating this character as fresh input.
      this.#flushEscape();
      this.#clean(c);
    }
  }

  // For an incomplete escape past the name limit, remember only whether more nonspace follows.
  // A later nonspace means any spaces at the cut must survive trimming.
  #flushEscape(): void {
    const escape = this.#escape;
    this.#escape = { at: 'none' };
    if (escape.at !== 'none') {
      for (const c of escape.held) {
        this.#shown(c);
      }
      if (escape.beyond) {
        this.#shown(ESC);
      }
    }
  }

  #shown(c: string): void {
    const state = this.#state;
    if (state.kind === 'prefix') {
      if (c !== E2E_FAILED_PREFIX[state.matched]) {
        this.#state = { kind: 'skip' };
      } else if (state.matched + 1 === E2E_FAILED_PREFIX.length) {
        this.#state = { kind: 'rest', leading: true, kept: [], later: false };
      } else {
        state.matched += 1;
      }
    } else if (state.kind === 'rest') {
      if (state.leading && isWhite(c)) {
        return;
      }
      state.leading = false;
      if (state.kept.length < MAX_FAILED_TEST_CHARS) {
        state.kept.push(c);
      } else if (!isWhite(c)) {
        state.later = true;
      }
    }
  }
}

function lineEnd(chunk: Buffer, start: number): number {
  const lf = chunk.indexOf(0x0a, start);
  const cr = chunk.indexOf(0x0d, start);
  return lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr);
}

// After connect, send EOF and drain replies so the probe can close cleanly.
// The open socket then has an idle timeout and does not keep the process alive.
export function portAnswers(port: number, ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (answered: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (answered) {
        socket.resume().end().unref();
        socket.setTimeout(ms, () => socket.destroy());
      } else {
        socket.destroy();
      }
      resolve(answered);
    };
    const aborted = (): void => done(false);
    const timer = setTimeout(aborted, ms);
    signal?.addEventListener('abort', aborted, { once: true });
    socket.once('connect', () => done(true)).on('error', () => done(false));
  });
}

function joinSockets(a: Socket, b: Socket): void {
  a.pipe(b);
  b.pipe(a);
  const both = (): void => {
    a.destroy();
    b.destroy();
  };
  a.on('error', both).on('close', both);
  b.on('error', both).on('close', both);
}

// Closing must destroy the connections first, or a connected client can hold a listener open.
export class Bridges {
  readonly #servers: Server[] = [];
  readonly #sockets = new Set<Socket>();

  async open(dir: string, ports: readonly number[]): Promise<void> {
    for (const port of ports) {
      const server = createServer({ allowHalfOpen: true }, (inside) => {
        const host = createConnection({ host: '127.0.0.1', port, allowHalfOpen: true });
        for (const socket of [inside, host]) {
          this.#sockets.add(socket);
          socket.once('close', () => this.#sockets.delete(socket));
        }
        joinSockets(inside, host);
      });
      this.#servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath(dir, port), () => {
          server.off('error', reject);
          // Keep the bound listener after an accept error such as EMFILE.
          server.on('error', () => undefined);
          resolve();
        });
      });
    }
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    await Promise.all(this.#servers.splice(0).map((server) => new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()))));
  }
}

// The caller must check abort and deadline before treating a failed probe as port loss.
// undefined also means the deadline may have prevented a probe.
async function silentPort(ports: readonly number[], signal: AbortSignal, left: () => number = () => E2E_PORT_PROBE_MS): Promise<number | undefined> {
  for (const port of ports) {
    const ms = Math.min(E2E_PORT_PROBE_MS, left());
    if (ms <= 0) {
      return undefined;
    }
    if (!(await portAnswers(port, ms, signal))) {
      return port;
    }
  }
  return undefined;
}

// Keep the socket name in sync with e2e-forward.ts.
export const socketPath = (dir: string, port: number): string => join(dir, `${port}.sock`);

export const FORWARDER = fileURLToPath(new URL('./e2e-forward.js', import.meta.url));

const errorText =(error: unknown): string => (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error)).slice(0, 300);

export async function runE2eCommand(run: E2eRun): Promise<E2eResult> {
  const clock = run.now ?? Date.now;
  const startedAt = new Date(run.since ?? clock());
  const deadline = startedAt.getTime() + run.timeoutMs;
  const ports = [...new Set(run.ports)];
  const ended = (fields: Pick<E2eRecord, 'timed_out' | 'outcome'> & { reason?: string }): E2eResult => {
    const at = new Date(clock());
    return {
      aborted: false,
      record: {
        command: run.command, started_at: startedAt.toISOString(), ended_at: at.toISOString(), duration_ms: at.getTime() - startedAt.getTime(),
        exit_code: null, ...fields, output: '', output_truncated: false, ports, failed_tests: [],
      },
    };
  };
  // The guard supplies a typed refusal and keeps preparation details out of the record.
  const refused = async (classic: () => E2eResult): Promise<E2eResult> => {
    if (run.guard === undefined) {
      return classic();
    }
    const result = await run.guard.refuse({ command: run.command, cwd: run.cwd, hidden: [], timeoutMs: 0, signal: run.signal });
    return result.aborted ? result : { aborted: false, record: { ...result.record, ports, failed_tests: [] } };
  };
  const ends: RunEnds = {
    startedAt,
    left: () => deadline - clock(),
    unavailable: (reason) => ended({ timed_out: false, outcome: 'unavailable', reason }),
    timedOut: () => ended({ timed_out: true, outcome: 'failed' }),
    unprepared: (reason) => refused(() => ended({ timed_out: false, outcome: 'unavailable', reason })),
  };
  const { unavailable } = ends;
  if (run.signal.aborted) {
    return { aborted: true };
  }
  if (ends.left() <= 0) {
    return refused(ends.timedOut);
  }
  const invalid = ports.find((port) => !Number.isInteger(port) || port < 1 || port > 65535);
  if (invalid !== undefined) {
    return unavailable(`${String(invalid)} is not a TCP port`);
  }
  if (run.changed.some((path) => /[\n\0]/u.test(path))) {
    return unavailable('a changed path holds a line break or a NUL, which E2E_CHANGED_FILES cannot hold');
  }
  const silent = await silentPort(ports, run.signal, ends.left);
  if (run.signal.aborted) {
    return { aborted: true };
  }
  // A probe cut short by the deadline cannot establish that its port is down.
  if (ends.left() <= 0) {
    return refused(ends.timedOut);
  }
  if (silent !== undefined) {
    return unavailable(`nothing answers on 127.0.0.1:${silent}`);
  }
  let made: string;
  try {
    made = await mkdtemp(join(run.tmp ?? (await runDirectoryParent()), `sf-e2e-${process.pid}-`));
  } catch (error) {
    return ends.unprepared(`the run directory could not be made (${errorText(error)})`);
  }
  const bridges = new Bridges();
  // After invoking runTestCommand, return later errors as unavailable without a guard refusal.
  const launch = { started: false };
  try {
    // The mount and the socket length check must use the same resolved path.
    return await inRunDirectory(run, await realpath(made), ports, bridges, ends, launch);
  } catch (error) {
    const reason = `the e2e run could not be prepared (${errorText(error)})`;
    return launch.started ? unavailable(reason) : ends.unprepared(reason);
  } finally {
    await bridges.close();
    await rm(made, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => console.error(`The e2e run directory could not be removed (${errorText(error)}).`));
  }
}

interface RunEnds {
  startedAt: Date;
  left: () => number;
  unavailable: (reason: string) => E2eResult;
  timedOut: () => E2eResult;
  unprepared: (reason: string) => Promise<E2eResult>;
}

async function inRunDirectory(run: E2eRun, dir: string, ports: number[], bridges: Bridges, ends: RunEnds, launch: { started: boolean }): Promise<E2eResult> {
  await chmod(dir, 0o700);
  if (ports.some((port) => Buffer.byteLength(socketPath(dir, port)) > MAX_SOCKET_PATH_BYTES)) {
    return ends.unprepared(`the run directory's socket paths are longer than ${MAX_SOCKET_PATH_BYTES} bytes; set a shorter temporary directory`);
  }
  const changedFiles = join(dir, 'changed-files');
  const changed = [...new Set(run.changed)].sort();
  await writeFile(changedFiles, changed.map((path) => `${path}\n`).join(''), { flag: 'wx', mode: 0o600 });
  const selection = run.selection === undefined ? undefined : join(dir, SELECTION_FILE);
  if (selection !== undefined) {
    await writeFile(selection, JSON.stringify(run.selection), { flag: 'wx', mode: 0o600 });
  }
  let wrapper: string[] | undefined;
  // A target run needs the forwarder for its exit transcript even with no ports.
  const transcript = selection !== undefined ? new Fd3Transcript() : undefined;
  if (ports.length > 0 || transcript !== undefined) {
    const forwarder = join(dir, 'forward.mjs');
    await copyFile(FORWARDER, forwarder, fsConstants.COPYFILE_EXCL);
    await bridges.open(dir, ports);
    wrapper = [process.execPath, forwarder, dir, ...(transcript !== undefined ? ['--ending'] : []), ...ports.map(String), '--'];
  }
  const failed = new FailedTests();
  const artifacts = await makeArtifactFolder(dir);
  try {
    if (artifacts !== undefined && run.state?.seed !== undefined) {
      await seedState(artifacts, run.state.seed).catch((error: unknown) => console.error(`The job's e2e state could not be copied for the run (${errorText(error)}).`));
    }
    launch.started = true;
    const result = await runTestCommand({
      command: run.command, cwd: run.cwd, hidden: run.hidden, timeoutMs: run.timeoutMs, since: ends.startedAt.getTime(), signal: run.signal, ...(run.guard !== undefined ? { guard: run.guard } : {}),
      ...(run.now !== undefined ? { now: run.now } : {}), ...(run.env !== undefined ? { env: run.env } : {}),
      mounts: ['--ro-bind', dir, dir, ...(artifacts !== undefined ? ['--bind', artifacts, artifacts] : []), ...(run.dependencyMounts ?? []).flatMap(mountArgs)],
      ...(wrapper !== undefined ? { wrapper } : {}),
      extraEnv: {
        E2E_CHANGED_FILES: changedFiles, E2E_BASE_COMMIT: run.baseCommit, ...(artifacts !== undefined ? { [E2E_ARTIFACT_ENV]: artifacts } : {}),
        ...(selection !== undefined ? { [E2E_SPEC_SELECTION_ENV]: selection } : {}),
      },
      onOutput: (chunk, stream) => {
        failed.push(chunk, stream);
        run.onOutput?.(chunk, stream);
      },
      ...(transcript !== undefined ? { onFd3: transcript.push } : {}),
    });
    if (result.aborted) {
      return result;
    }
    const ending = transcript?.ending();
    // Probe for port loss before reading reports so collection cannot consume probe time.
    const ended = await classicEnd(run, withOwnReason({ ...result.record, ports, failed_tests: failed.finish() }), bridges, run.boundedProbes === true ? ends.left : undefined);
    if (!ended.aborted && run.onArtifacts !== undefined) {
      const report = artifacts === undefined ? SETUP_FAILED : await collectArtifacts(artifacts, run.specReport === true ? { specReport: true } : {});
      try {
        run.onArtifacts(report);
      } catch (error) {
        console.error(`The e2e run's report could not be handed on (${errorText(error)}).`);
      }
    }
    if (ended.aborted) {
      return ended;
    }
    const { settle } = run;
    const own: EndedE2eRun = { ...ended, ...(ending !== undefined ? { ending } : {}) };
    // If settle throws, runE2eCommand returns an unavailable result.
    const settled = settle === undefined ? own : await settle(own);
    if (settled.aborted || run.signal.aborted || artifacts === undefined || run.state === undefined || !mayLeaveState(settled.record)) {
      return settled;
    }
    return { ...settled, state: await readState(artifacts) };
  } finally {
    if (artifacts !== undefined) {
      await removeArtifactFolder(artifacts).catch((error: unknown) => console.error(`The e2e artifact folder could not be removed (${errorText(error)}).`));
    }
  }
}

// Put run directories under /tmp, which other command sandboxes cover with their own tmpfs.
// A directory under a separate TMPDIR could expose job state through the read-only root.
async function runDirectoryParent(): Promise<string> {
  const hostTmp = tmpdir();
  const real = await realpath(hostTmp).catch(() => undefined);
  return real !== undefined && within(real, '/tmp') ? real : '/tmp';
}

// Replace only the generic exit 126 or 127 reason. The reason can leave the host, so quote
// only the last E2E-CANNOT-RUN line from the retained output.
function withOwnReason(record: E2eRecord): E2eRecord {
  const { outcome, exit_code: code, reason, output } = record;
  if (outcome !== 'unavailable' || code === null || reason !== unavailableExitReason(code)) {
    return record;
  }
  const said = output.split('\n').findLast((line) => line.startsWith(E2E_CANNOT_RUN_PREFIX))?.slice(E2E_CANNOT_RUN_PREFIX.length).trim() ?? '';
  if (said === '') {
    return record;
  }
  return { ...record, reason: `${said.length > MAX_CANNOT_RUN_CHARS ? `${said.slice(0, MAX_CANNOT_RUN_CHARS - 1)}…` : said} (exit ${code})` };
}

// Close bridges before probing for a lost backend. A watched-path failure keeps its reason.
// For bounded probes, check the deadline again before treating a silent port as unavailable.
async function classicEnd(run: E2eRun, record: E2eRecord, bridges: Bridges, left?: () => number): Promise<E2eResult> {
  if (record.outcome === 'failed' && (record.reason === undefined || record.reason === NODE_HEAP_REASON)) {
    await bridges.close();
    const spent = left === undefined ? undefined : deadlineSpent(record, left);
    if (spent !== undefined) {
      return { aborted: false, record: spent };
    }
    const silent = await silentPort(record.ports, run.signal, left);
    if (run.signal.aborted) {
      return { aborted: true };
    }
    const late = left === undefined ? undefined : deadlineSpent(record, left);
    if (late !== undefined) {
      return { aborted: false, record: late };
    }
    if (silent !== undefined) {
      return {
        aborted: false,
        record: run.guard === undefined ? { ...record, outcome: 'unavailable', reason: `127.0.0.1:${silent} stopped answering during the run` }
          : { ...record, outcome: 'unavailable', reason: E2E_PORT_LOST, stop_code: 'command_unavailable' },
      };
    }
  }
  return { aborted: false, record };
}

export function deadlineSpent(record: E2eRecord, left: () => number): E2eRecord | undefined {
  return left() > 0 ? undefined : { ...record, timed_out: true };
}

function reachText(ports: readonly number[]): string {
  const each = ports.map((port) => `127.0.0.1:${port}`);
  return each.length === 0 ? 'nothing outside it' : `${each.length === 1 ? each[0] : `${each.slice(0, -1).join(', ')} and ${each.at(-1)}`} of this machine`;
}

export function e2eFixContent(record: E2eRecord): string {
  const listed = record.failed_tests.join('\n');
  const marks = fence(listed);
  return [
    `The factory ran the workspace's e2e command on your worktree, in a sandbox whose network reaches only ${reachText(record.ports)}, and it failed: ${inlineCommand(record.command)}. ${fixEnding(record)} Make the specs pass; do not weaken, skip or delete a spec to get there.`,
    '',
    ...(record.failed_tests.length === 0
      ? [`It listed no failing test (no line that begins with "${E2E_FAILED_PREFIX}").`]
      : ['The failing tests it listed:', '', `${marks}text`, listed, marks]),
    '',
    ...fixOutput(record),
  ].join('\n');
}
