// The workspace's e2e command: run by the factory itself, once per call, on the reviewed worktree,
// in the test command's bubblewrap sandbox (src/test-command.ts: the file system read-only but the
// worktree and a private /tmp, the job's path denials and /run hidden, the network namespace of its
// own, the same environment, timeout, abort and watched paths; the timeout counts from the call or
// a start the caller gives, the port probes, the run directory's setup and the sandbox's
// preparation included) with three additions. The sandbox
// reaches only the host ports it is given: the factory, never job code, starts a forwarder inside
// (src/e2e-forward.ts) that listens on 127.0.0.1:<port> and [::1]:<port> and pipes each connection to
// a Unix socket of the run's own directory, behind which the runner's bridge connects only to the
// host's 127.0.0.1:<port>; the sandbox sees no other socket of the host. Every port must answer
// before the command runs, else the run is unavailable, and so is a failed run after which one no
// longer answers. The command gets the job's changed paths (a file named by E2E_CHANGED_FILES) and
// the base commit (E2E_BASE_COMMIT; the E2E comparison's run at a job's target also the specs to run,
// a file named by E2E_SPEC_SELECTION), and names its failing tests on lines that begin with
// "E2E-FAILED: ", which the runner collects as the output comes (and hands on to the caller's
// reader, when given); one that ends with 126 or 127 may say why it cannot run on a line that begins
// with "E2E-CANNOT-RUN: " (withOwnReason). The run directory (0700, read-only
// in the sandbox, in the host's /tmp, which every other sandbox hides) goes when the run ends, however it ends but by the runner's own SIGKILL; its one
// writable child, the run's own artifact folder (E2E_ARTIFACT_DIR, src/e2e-artifacts.ts), is
// collected once the sandbox has exited and goes before it; a run of the job itself finds the job's
// state there and may leave another (E2eRun.state). Also the run's record, the Fix section of a
// failure, the MR text's ### Checks line and the e2e events.
// A run at the target always has the forwarder, ports or not, which says on fd 3 how the command
// ended (E2eResult's ending).
// This module knows processes, sockets and text; it knows nothing about jobs or the host-wide lock.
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
  type CommandGuard, durationText, failureText, fence, fixEnding, fixOutput, inlineCommand, NODE_HEAP_REASON, runTestCommand, type TestsOutcome, type TestsRecord,
  unavailableExitReason, within,
} from './test-command.js';

// The reason of a guarded run whose port stopped answering after its handshake.
export const E2E_PORT_LOST = 'an E2E port stopped answering during the run';

// The failing tests a record keeps at most, and the characters of each.
export const MAX_FAILED_TESTS = 50;
export const MAX_FAILED_TEST_CHARS = 500;
// How long each port has to accept a connection on the host's 127.0.0.1 before the run.
export const E2E_PORT_PROBE_MS = 2000;
// The start of a line of the output that names a failing test.
export const E2E_FAILED_PREFIX = 'E2E-FAILED: ';
// The start of a line of the output that says why the command cannot run, and the characters of its
// rest a reason keeps.
export const E2E_CANNOT_RUN_PREFIX = 'E2E-CANNOT-RUN: ';
const MAX_CANNOT_RUN_CHARS = 200;

// The stop codes of the e2e step, and the E2E Fix sections a job gets at most.
export const E2E_FAILED = 'e2e_failed';
export const E2E_UNAVAILABLE = 'e2e_unavailable';
export const E2E_CODES: readonly string[] = [E2E_FAILED, E2E_UNAVAILABLE];
export const E2E_FIX_ROUNDS = 2;

// The longest path a Unix socket may have on Linux, in bytes (sun_path without its NUL).
export const MAX_SOCKET_PATH_BYTES = 107;

// One run of runE2eCommand: as a test run (TestRun), with the host ports the sandbox may reach, the
// job's changed paths (relative to the worktree) and its base commit.
export interface E2eRun {
  command: string;
  cwd: string;
  hidden: readonly string[];
  ports: readonly number[];
  changed: readonly string[];
  baseCommit: string;
  // How long the run may take from since on, by the clock (sleep of the machine included): the
  // port probes, the run directory's setup and the sandbox's preparation count, and a run whose
  // time is up before its sandbox starts is timed out without starting it.
  timeoutMs: number;
  signal: AbortSignal;
  // The clock of the record's times and of the limit, in ms (default: Date.now).
  now?: () => number;
  // When the record and the limit start, in ms of the clock (default: this call); the e2e step
  // gives the e2e lock's grant.
  since?: number;
  env?: NodeJS.ProcessEnv;
  // Where the run directory is made (default: runDirectoryParent, where no other sandbox sees it).
  tmp?: string;
  // Each chunk of the command's output as it comes, by its stream, after the failing tests' reader.
  onOutput?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
  // The runner's report (src/e2e-artifacts.ts), once per run that got as far as its command's
  // sandbox and was not aborted, collected after the sandbox exited and before the run directory
  // goes; SETUP_FAILED when the artifact folder could not be set up (the run went on without
  // E2E_ARTIFACT_DIR).
  onArtifacts?: (artifacts: E2eArtifacts) => void;
  // The job's own run only: seed is the state the job keeps (none: undefined), put into the artifact
  // folder before the command starts, and a run that may leave a state gives what it left
  // (E2eResult's state). Absent (the comparison's run at the target): nothing seeded, nothing read.
  state?: { seed: Buffer | undefined };
  // The caller's verdict on a run that ended (the e2e step's comparison with the target), after
  // onArtifacts and before the state is read: the run returns what it gives, and that record, not the
  // run's own, says whether the run may leave a state. The run directory stands until then and goes
  // after it. One that throws makes the run unavailable.
  settle?: (ended: Omit<EndedE2eRun, 'state'>) => Promise<E2eResult>;
  // A workflow claim's guard, handed on to runTestCommand (src/execution/workflow-command-launch.ts).
  guard?: CommandGuard;
  // A workflow claim whose e2e command opts into the E2E comparison (src/e2e-baseline-report.ts):
  // specReport: onArtifacts' report holds the runner's spec report (collectArtifacts' specReport);
  // selection: the specs the run at the job's target runs, a JSON array of their IDs in the read-only
  // file E2E_SPEC_SELECTION names in the run directory, which the runner runs in place of its own
  // selection by the changed paths and its exclusions. Absent on a classic run: no such file, variable or field.
  specReport?: boolean;
  selection?: readonly string[];
  // Mounts after every other one, in their order: a folder of the host bound read-only at target, or
  // a path hidden (a file as an empty one, a folder as an empty read-only one), so a hide after a bind
  // wins over it (the comparison's run at the target: the job worktree's node_modules, then each
  // .env file in it the job's own run hides); absent: none.
  dependencyMounts?: readonly DependencyMount[];
  // The port probes after a failed run count against the run's own deadline (classicEnd's left): the
  // comparison's run at the target, which must end within its limit. Absent: each probe has its full
  // E2E_PORT_PROBE_MS, as before.
  boundedProbes?: boolean;
}

// One of E2eRun.dependencyMounts.
export type DependencyMount = { kind: 'bind'; source: string; target: string } | { kind: 'hide'; target: string; directory: boolean };

// A mount's bwrap arguments.
const mountArgs = (mount: DependencyMount): string[] => (mount.kind === 'bind' ? ['--ro-bind', mount.source, mount.target]
  : mount.directory ? ['--tmpfs', mount.target, '--remount-ro', mount.target] : ['--ro-bind', '/dev/null', mount.target]);

// The variable that names the selection's file, and its name in the run directory.
export const E2E_SPEC_SELECTION_ENV = 'E2E_SPEC_SELECTION';
const SELECTION_FILE = 'spec-selection.json';

// One run of the e2e command: a test run's record with the ports it could reach and the failing
// tests it named (at most MAX_FAILED_TESTS, in order).
export type E2eRecord = TestsRecord & { ports: number[]; failed_tests: string[] };

// How the command of a run at the comparison's target ended, as its forwarder saw its direct child
// (src/e2e-forward.ts, target mode): an exit code, or the signal that killed it.
export type TargetEnding = { kind: 'exit'; code: number } | { kind: 'signal'; signal: NodeJS.Signals };

// What a run returns, as runTestCommand does; ending: a run with a selection (the comparison's run at
// the target) whose fd 3 gave a valid transcript (targetEnding); state: a run given E2eRun.state that
// may leave one (mayLeaveState, by the record as settled), its state as read, apart from the record
// and the report.
export type EndedE2eRun = { aborted: false; record: E2eRecord; ending?: TargetEnding; state?: StateRead };
export type E2eResult = EndedE2eRun | { aborted: true; changed?: string };

// The bytes of fd 3 a run at the target keeps at most; more makes its transcript invalid.
export const MAX_FD3_BYTES = 128;

// The whole fd 3 transcript of a run at the target: "started" (the start script's handshake), then
// the forwarder's one record, "\nexit <code>\n" (canonical decimal, 0 to 255) or "\nsignal <NAME>\n"
// (a signal node:os knows), LF only and nothing else; the ending it gives, or undefined for any other
// byte stream (absent, cut short, malformed, an unknown signal, a second record, extra bytes).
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

// A run's fd 3 as it comes, chunk by chunk, at most MAX_FD3_BYTES (more: overflowed, never valid);
// ending: the transcript's, read once the stream has closed.
export class Fd3Transcript {
  readonly #chunks: Buffer[] = [];
  #bytes = 0;
  #overflowed = false;

  // Takes one chunk of fd 3 (SandboxSpawn.onFd3); past MAX_FD3_BYTES in all, drops what it holds.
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

  // The ending of the whole transcript (targetEnding), none after an overflow.
  ending(): TargetEnding | undefined {
    return this.#overflowed ? undefined : targetEnding(Buffer.concat(this.#chunks));
  }
}

// The e2e events of a job: waiting for the host-wide lock (holder: its holder), the run started
// (ports: [] without any; timeout_ms: the run's limit, absent in older logs), a Cypress spec started
// (src/cypress-progress.ts: spec n of m, its first header only), and how it ended (failed_tests:
// how many it named; tail: the output's last lines for the Stream, as the tests event's).
export type E2eEvent =
  | { type: 'e2e_waiting'; run: string; holder: string }
  | { type: 'e2e_started'; run: string; command: string; ports: number[]; timeout_ms?: number }
  | { type: 'e2e_progress'; run: string; n: number; m: number; spec: string }
  | {
    type: 'e2e'; run: string; command: string; outcome: TestsOutcome; exit_code: number | null; timed_out: boolean; duration_ms: number; reason?: string;
    failed_tests: number; tail: string; tail_truncated?: true;
  };

// The failing tests of an output, collected as it comes: each stream cut into lines on its own at
// LF and at CR, as the record's output shows them (cleanOutput makes a lone CR a line end; a last
// line without either counts at finish), each line cleaned as the record's output is (cleanOutput,
// the line however long); a line that begins with E2E_FAILED_PREFIX gives the rest, trimmed, at
// most MAX_FAILED_TEST_CHARS characters, an empty rest too. The cleaning runs as the bytes come
// (LineCleaner), so a line of any length costs no more memory than one name.
export class FailedTests {
  readonly found: string[] = [];
  readonly #lines = { stdout: new LineCleaner(), stderr: new LineCleaner() };

  // Takes a chunk of one stream, ending each line it completes.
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

  // Ends the last line of each stream and returns the failing tests found.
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

// What a cleaned line is so far: still possibly the marker (prefix: how many of its characters
// matched), not the marker (skip), or the marker with its rest (rest: the first characters after
// the leading white space, and whether a non-white character came after them).
type LineState = { kind: 'prefix'; matched: number } | { kind: 'skip' } | { kind: 'rest'; leading: boolean; kept: string[]; later: boolean };

// The escape sequences cleanOutput removes (ESC [ parameters intermediates final): where a sequence
// being read is, and its characters so far, kept only as far as they can count in a name.
type EscapeState = { at: 'none' } | { at: 'esc' | 'params' | 'inter'; held: string[]; beyond: boolean };

const ESC = '\u001b';
const isParam = (c: string): boolean => /[0-9;?]/u.test(c);
const isIntermediate = (c: string): boolean => c >= ' ' && c <= '/';
const isFinal = (c: string): boolean => c >= '@' && c <= '~';
const isWhite = (c: string): boolean => /\s/u.test(c);

// One line of one stream, cleaned as cleanOutput cleans it (an escape sequence removed, then NUL;
// the line ends, LF and CR, are the caller's) and matched against E2E_FAILED_PREFIX as its bytes
// come, holding at most MAX_FAILED_TEST_CHARS + 1 characters of it: once the line cannot be a
// marker, its further bytes are not even decoded. end gives the name of a marker line.
class LineCleaner {
  #decoder = new StringDecoder('utf8');
  #state: LineState = { kind: 'prefix', matched: 0 };
  #escape: EscapeState = { at: 'none' };

  // Takes bytes of the line; skip: the line counts no more (the list is full).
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

  // Ends the line: the trimmed rest of a marker line (at most MAX_FAILED_TEST_CHARS characters,
  // maybe empty), else undefined; the next line starts clean.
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

  // Whether nothing more of the line can change its result.
  #done(): boolean {
    return this.#state.kind === 'skip' || (this.#state.kind === 'rest' && this.#state.later);
  }

  // One decoded character through the removal of escape sequences, then of NUL.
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
      // A whole sequence: removed.
      this.#escape = { at: 'none' };
    } else {
      // Not a sequence: its characters are shown, and c starts afresh.
      this.#flushEscape();
      this.#clean(c);
    }
  }

  // The characters of a sequence that did not complete, as shown characters. Past the first
  // MAX_FAILED_TEST_CHARS + 1 the name is full (the held ones begin with ESC, not white), so only
  // whether a non-white one came counts.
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

  // One character of the cleaned line.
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

// The index of the first LF or CR of chunk from start, or -1.
function lineEnd(chunk: Buffer, start: number): number {
  const lf = chunk.indexOf(0x0a, start);
  const cr = chunk.indexOf(0x0d, start);
  return lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr);
}

// Whether something accepts a TCP connection on the host's 127.0.0.1:port within ms (false at once
// on the signal's abort). An accepted connection is ended, not reset: what the backend sends is
// read and dropped until it closes, or for at most ms more.
export function portAnswers(port: number, ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (answered: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (answered) {
        // Not kept open for the runner's process: the run is over for it.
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

// Pipes two connections into each other, as the forwarder does (src/e2e-forward.ts).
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

// The runner's bridges: per port, a Unix socket server at <dir>/<port>.sock whose every connection
// goes to a new TCP connection to the host's 127.0.0.1:<port>, never anywhere else; the bytes are
// not read. close destroys every connection and closes every server. The paired screenshots' capture
// shares them and the forwarder (src/execution/workflow-visual.ts).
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
          // A connection it could not accept (EMFILE) fails that connection only.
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

// The first port (in order) on which nothing answers, or undefined when all do (or the signal
// aborted, or the run's time, left in ms, ran out: the caller checks both). Each probe waits at most
// E2E_PORT_PROBE_MS, and no longer than the time left.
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

// The bridge's socket of a port in the run directory; the forwarder names it the same way.
export const socketPath = (dir: string, port: number): string => join(dir, `${port}.sock`);

// The forwarder as the build leaves it beside this module.
export const FORWARDER = fileURLToPath(new URL('./e2e-forward.js', import.meta.url));

// An error in a reason: its code when it has one (no path of the host), else its message.
const errorText =(error: unknown): string => (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error)).slice(0, 300);

// Runs the e2e command once. Never throws: a port that does not answer, a run directory that cannot
// be made and everything runTestCommand calls unavailable is unavailable; exit 0 passed; any other
// exit or the timeout failed, unless a port stopped answering during it; the timeout counts from
// since (default: this call) on, and a run out of time before its sandbox starts failed and timed
// out without it. The controller's abort returns aborted.
export async function runE2eCommand(run: E2eRun): Promise<E2eResult> {
  const clock = run.now ?? Date.now;
  const startedAt = new Date(run.since ?? clock());
  const deadline = startedAt.getTime() + run.timeoutMs;
  const ports = [...new Set(run.ports)];
  // A record without a command's exit, from since to now.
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
  // A guarded run whose preparation failed before its sandbox's handshake: the guard's sanitized
  // prelaunch refusal (sandbox_unavailable, no details); a classic run keeps its record (classic).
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
  // Before the silent port: a probe the limit cut short says nothing about its port.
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
  // Set just before runTestCommand is entered: past it, a failure is never a prelaunch refusal.
  const launch = { started: false };
  try {
    // By its real path: the sandbox mounts it there, and the sockets' paths are measured there.
    return await inRunDirectory(run, await realpath(made), ports, bridges, ends, launch);
  } catch (error) {
    const reason = `the e2e run could not be prepared (${errorText(error)})`;
    return launch.started ? unavailable(reason) : ends.unprepared(reason);
  } finally {
    await bridges.close();
    await rm(made, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => console.error(`The e2e run directory could not be removed (${errorText(error)}).`));
  }
}

// How runE2eCommand's run ends short of its command's exit, and its limit: its start (since), the
// ms left before the deadline (startedAt plus timeoutMs, by the run's clock), a run that could not
// happen (unavailable, with its reason) and one out of time before its sandbox started (timed out);
// unprepared: a preparation that failed before the sandbox's handshake (a guarded run's sanitized
// refusal, a classic run's unavailable with the reason).
interface RunEnds {
  startedAt: Date;
  left: () => number;
  unavailable: (reason: string) => E2eResult;
  timedOut: () => E2eResult;
  unprepared: (reason: string) => Promise<E2eResult>;
}

// The run with its directory made: the changed paths, the forwarder and the bridges, the command
// under the same limit from the same start (runTestCommand: none left once its sandbox is
// prepared, timed out without starting it), then the ports again after a failure (classicEnd),
// and only then the runner's report collected, the caller's verdict (settle), the state read when
// the run may leave one, and the folder removed. The record starts at since, so a timeout names the
// whole limit.
// launch: started set just before runTestCommand is entered.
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
  // A run at the target always has the forwarder, ports or not: its fd 3 says how the command ended.
  const transcript = selection !== undefined ? new Fd3Transcript() : undefined;
  if (ports.length > 0 || transcript !== undefined) {
    const forwarder = join(dir, 'forward.mjs');
    await copyFile(FORWARDER, forwarder, fsConstants.COPYFILE_EXCL);
    await bridges.open(dir, ports);
    wrapper = [process.execPath, forwarder, dir, ...(transcript !== undefined ? ['--ending'] : []), ...ports.map(String), '--'];
  }
  const failed = new FailedTests();
  // The run's own artifact folder, the only writable place of the run directory; without it the
  // run goes on without the variable.
  const artifacts = await makeArtifactFolder(dir);
  try {
    if (artifacts !== undefined && run.state?.seed !== undefined) {
      // Without it the command starts as on a job's first run.
      await seedState(artifacts, run.state.seed).catch((error: unknown) => console.error(`The job's e2e state could not be copied for the run (${errorText(error)}).`));
    }
    // The same limit from the same start: runTestCommand checks it once its sandbox is prepared.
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
    // The classic outcome first, its port probe included, so nothing of the report delays it.
    const ended = await classicEnd(run, withOwnReason({ ...result.record, ports, failed_tests: failed.finish() }), bridges, run.boundedProbes === true ? ends.left : undefined);
    // After the sandbox exited, before the run directory goes: an aborted run (during the probe
    // too) hands nothing on. The report is shadow evidence only: nothing of it changes the record.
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
    const settled = settle === undefined ? own : await settle(own);
    if (settled.aborted || run.signal.aborted || artifacts === undefined || run.state === undefined || !mayLeaveState(settled.record)) {
      return settled;
    }
    return { ...settled, state: await readState(artifacts) };
  } finally {
    // However the run ended: what the runner left there goes, unreadable folders too.
    if (artifacts !== undefined) {
      await removeArtifactFolder(artifacts).catch((error: unknown) => console.error(`The e2e artifact folder could not be removed (${errorText(error)}).`));
    }
  }
}

// Where a run directory is made: the host's temporary directory when it really lies in /tmp, else /tmp
// itself. Every sandbox hides the host's /tmp (a command's has its own over it, bwrapArgs; an agent's
// denies it, src/host-tmp.ts), so none but the run's own sees what the directory holds, the job's state
// among it, for as long as it stands; a temporary directory elsewhere (TMPDIR=/var/tmp) would be shown,
// read-only, to every other job's command.
async function runDirectoryParent(): Promise<string> {
  const hostTmp = tmpdir();
  const real = await realpath(hostTmp).catch(() => undefined);
  return real !== undefined && within(real, '/tmp') ? real : '/tmp';
}

// The record with the command's own words as its reason: of a run that is unavailable by its exit (126
// or 127; no other reason is replaced), the rest of the last E2E_CANNOT_RUN_PREFIX line of the kept
// output, trimmed and cut, with the exit after it. Without such a line, or with an empty rest, the
// record as it is. No other output goes into a reason: a stop's text also goes out in a notification.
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

// How a run whose command ended ends. A run that failed by its exit or its timeout (no reason), or
// with Node's heap limit reached (NODE_HEAP_REASON), may have failed because the backend went away:
// then it is unavailable, with that reason (the ports probed again at once, the bridges closed
// first); while every port answers, the heap failure stays. One that failed with another reason, a
// changed watched path (configChangedReason, src/test-command.ts) or a watched path that is a link,
// stays failed with it, as a config change overrides every outcome of the test step. The signal's
// abort during the probe is aborted. left (a run with boundedProbes: the comparison's run at the
// target): the probes count against the run's own deadline, each no longer than what is left, and a
// run whose time is up before or during them is timed out (deadlineSpent), whatever they found.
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
      // A guarded run's port loss is its typed stop (command_unavailable), its timeout kept.
      return {
        aborted: false,
        record: run.guard === undefined ? { ...record, outcome: 'unavailable', reason: `127.0.0.1:${silent} stopped answering during the run` }
          : { ...record, outcome: 'unavailable', reason: E2E_PORT_LOST, stop_code: 'command_unavailable' },
      };
    }
  }
  return { aborted: false, record };
}

// A failed run's record once its deadline is spent (left: the ms before it, 0 or less): timed out, as a
// run out of time is; undefined while time is left.
export function deadlineSpent(record: E2eRecord, left: () => number): E2eRecord | undefined {
  return left() > 0 ? undefined : { ...record, timed_out: true };
}

// Where the sandbox's network reaches: the ports of this machine, or nothing outside it.
function reachText(ports: readonly number[]): string {
  const each = ports.map((port) => `127.0.0.1:${port}`);
  return each.length === 0 ? 'nothing outside it' : `${each.length === 1 ? each[0] : `${each.slice(0, -1).join(', ')} and ${each.at(-1)}`} of this machine`;
}

// The Fix section of a failed run (titled E2E): the command, where its network reached, how it
// ended, the failing tests it listed and the output's last lines.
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

// The ### Checks line of the e2e run: the command and its result only. An accepted run reads as the
// run did (could not run, or failed).
export function e2eChecksLine(record: E2eRecord): string {
  const command = `${inlineCommand(record.command)} (e2e)`;
  if (record.outcome === 'passed') {
    return `- ${command}: passed in ${durationText(record.duration_ms)}.`;
  }
  if (record.outcome === 'unavailable' || (record.outcome === 'accepted_failing' && record.accepted_from === 'unavailable')) {
    return `- ${command}: could not run (${record.reason ?? 'unknown reason'}).`;
  }
  return `- ${command}: failed (${failureText(record)}).`;
}
