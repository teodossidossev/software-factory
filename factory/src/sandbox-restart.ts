// A sandbox start that failed on a denied entry gone since its denials were built: the sandbox
// denies the home entry by entry (src/sandbox-denials.ts), and an entry deleted between that listing
// and bwrap's start leaves bwrap no mount point on the read-only root. Such a start begins again
// with its denials built anew, at most SANDBOX_RESTARTS times, each written to the job's log
// (logSandboxRestart: the event sandbox_restarted in its events.jsonl); any other
// failure, or the last, stands as it is. Only a start whose provider never ran takes it: bwrap's line
// is all it wrote, and the shell that starts the provider inside the sandbox never wrote its start
// line (a classic wrapper: startedCommand, StartLine) or its acknowledgement never came right (a
// guarded launch). The Implementer's wrapper (src/session-wrapper.ts, restartOnVanished in
// src/session.ts), the guarded Implementer's and gate's (src/execution/agent-runs.ts) and the Codex
// gate's (src/gate.ts, runCodex's rewrap) take it.
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { type DenialScope, gateWrapper, type GateWrapperOptions, mountPoint, pathDenials } from './sandbox-denials.js';
import { within } from './test-command.js';

// How many times a start that failed on a vanished entry (vanishedEntry) begins again, its denials
// built anew before each; after the last, the failure stands as it is.
export const SANDBOX_RESTARTS = 2;

// bwrap's two wordings when it cannot make the mount point of a hidden path on the read-only root.
const MOUNT_POINT_FAILURES = ["Can't create file at", "Can't mkdir"];

// The entries read denials list, each as listed and where a wrapper mounts it (its real path, as
// bwrap names it).
export const listedEntries = (denyRead: readonly string[]): string[] => [...new Set([...denyRead, ...denyRead.map(mountPoint)])];

// The Codex gate's wrapper and the entries its denials listed (listedEntries), from denials built
// anew: gateWrapperFor's, with what a start that failed on one of them is matched against. A
// temporary folder the wrapper mounts a tmpfs on is not one of them.
export interface GateSandbox {
  wrapper: string[];
  listed: string[];
}

export async function gateSandboxFor(scope: DenialScope, options: GateWrapperOptions): Promise<GateSandbox> {
  const denials = await pathDenials(scope);
  return { wrapper: gateWrapper(denials, options), listed: listedEntries(denials.sandbox.denyRead) };
}

// Whether nothing is at path now: lstat says ENOENT or ENOTDIR. A path that cannot be looked at
// (EACCES) is not taken for a gone one.
function gone(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

// The entry a sandbox start failed on because it vanished between the denials' listing and bwrap's
// start: bwrap's error output (stderr, whole and uncut) is that one line and nothing else, "bwrap:
// Can't create file at <path>: Read-only file system" or "bwrap: Can't mkdir <path>: Read-only file
// system" (a final newline allowed), for a <path> of listed, and nothing is at that path now. bwrap
// writes it while it sets up the mounts and exits, before anything runs inside; output of anything
// else (a provider that started, a shell's acknowledgement) makes it another failure. Undefined for
// any other failure, a path that still exists and one not listed. Matched whole, a path with spaces,
// colons or a newline included. The caller also makes sure the provider never spoke.
export function vanishedEntry(stderr: string, listed: readonly string[]): string | undefined {
  const line = stderr.endsWith('\n') ? stderr.slice(0, -1) : stderr;
  for (const path of new Set(listed)) {
    if (MOUNT_POINT_FAILURES.some((wording) => line === `bwrap: ${wording} ${path}: Read-only file system`) && gone(path)) {
      return path;
    }
  }
  return undefined;
}

// The first stderr line of a classic wrapper's start (startedCommand): this, a space and the start's
// nonce.
export const STARTED_PREFIX = 'SF-SANDBOX-STARTED';

// The command a classic wrapper runs after its "--": a shell, inside the sandbox bwrap set up, that
// writes STARTED_PREFIX and nonce as the first line on stderr and only then execs command. A provider
// runs only after that line, so a start without it never ran one; a failed write starts nothing.
export function startedCommand(nonce: string, command: readonly string[]): string[] {
  return ['/bin/sh', '-c', `printf '${STARTED_PREFIX} %s\\n' "$0" >&2 && exec "$@"`, nonce, ...command];
}

// One classic start's stderr, read for its start line (startedCommand with nonce): chunk takes each
// piece and returns what to hand on, the start line cut out; text held while it may still be that
// line comes out with the next chunk or end(). started tells whether the line came, first.
export class StartLine {
  readonly nonce = randomBytes(16).toString('hex');
  started = false;
  #held: string | undefined = '';

  // A piece of stderr: what of it, and of what was held, to hand on now.
  chunk(text: string): string {
    if (this.#held === undefined) {
      return text;
    }
    const head = this.#held + text;
    const line = `${STARTED_PREFIX} ${this.nonce}\n`;
    this.started = head.startsWith(line);
    if (!this.started && line.startsWith(head)) {
      this.#held = head;
      return '';
    }
    this.#held = undefined;
    return this.started ? head.slice(line.length) : head;
  }

  // The stream ended: what was still held (a start line cut short is not one).
  end(): string {
    const held = this.#held ?? '';
    this.#held = undefined;
    return held;
  }
}

// A start that begins again, as its log records it (the job's event sandbox_restarted): whose
// sandbox (what), the vanished entry (the home spelled ~), which restart (1 for the first) and of how
// many.
export interface SandboxRestart {
  what: string;
  entry: string;
  restart: number;
  of: number;
}

// The record of a start that begins again (restart: 1 for the first) on entry, gone since; home: the
// home folder its entry is spelled ~ in.
export function sandboxRestart(what: string, entry: string, restart: number, home: string): SandboxRestart {
  const shown = home !== '' && resolve(home) !== '/' && within(entry, home) ? join('~', relative(home, entry)) : entry;
  return { what, entry: shown, restart, of: SANDBOX_RESTARTS };
}

// A restart's one line, naming its entry on one line.
export function sandboxRestartLine(restart: SandboxRestart): string {
  return `${restart.what} did not start: ${JSON.stringify(restart.entry)}, a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again (restart ${restart.restart} of ${restart.of}).`;
}

// Where a restart is written: the log of the job (or of the gate) it belongs to, the job's
// events.jsonl, given by the caller that has one.
export type RestartLog = (restart: SandboxRestart) => Promise<void>;

// Writes restart to log, awaited; without one (a caller with no job, sf smoke) its line goes to the
// factory's stderr. A log that cannot be written leaves the line on stderr with why; the start begins
// again all the same.
export async function logSandboxRestart(restart: SandboxRestart, log: RestartLog | undefined): Promise<void> {
  if (log === undefined) {
    console.error(sandboxRestartLine(restart));
    return;
  }
  try {
    await log(restart);
  } catch (error) {
    console.error(`${sandboxRestartLine(restart)} Not written to the job's log: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Runs start; when it throws an error that names a vanished entry (its vanished field, a string:
// VanishedEntryFailure of src/turn-failure.ts, read by its field since that module imports this
// one's users) and prepareRestart() agrees (it drops the denials, so the next start builds them
// anew; false when the start must not begin again, a closed session), writes the restart to log
// (logSandboxRestart) and starts again, at most SANDBOX_RESTARTS times. Any other error, a refused
// restart or the last start's error is thrown as it is.
export async function restartOnVanished<T>(what: string, start: () => Promise<T>, prepareRestart: () => boolean, log?: RestartLog, home = process.env.HOME || homedir()): Promise<T> {
  for (let restarts = 0; ; restarts += 1) {
    try {
      return await start();
    } catch (error) {
      const entry = (error as { vanished?: unknown } | undefined)?.vanished;
      if (typeof entry !== 'string' || restarts >= SANDBOX_RESTARTS || !prepareRestart()) {
        throw error;
      }
      await logSandboxRestart(sandboxRestart(what, entry, restarts + 1, home), log);
    }
  }
}
