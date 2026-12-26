// Retry before the provider starts if a denied path disappears or Claude Code replaces its
// global config during bwrap setup. Rebuild the denials for each retry. A startup marker
// or an accepted launch acknowledgement rules out a retry.
import { randomBytes, randomInt } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeUserSettings, type DenialScope, gateWrapper, type GateWrapperOptions, mountPoint, pathDenials } from './sandbox-denials.js';
import { within } from './test-command.js';

// Both failure types share this retry limit.
export const SANDBOX_RESTARTS = 2;

export interface ConfigBind {
  source: string;
  destination: string;
  entry: string;
  home: string;
}

// Keep the absolute config path with its symlinks for logging. Match bwrap errors by mount path.
export function configBindOf(wrapper: readonly string[], kind: 'self' | 'hide', entry: string, home: string): ConfigBind | undefined {
  const destination = mountPoint(entry);
  const [flag, source] = kind === 'self' ? ['--bind', destination] : ['--ro-bind', '/dev/null'];
  const at = wrapper.findIndex((arg, index) => arg === flag && wrapper[index + 1] === source && wrapper[index + 2] === destination);
  return at === -1 ? undefined : { source, destination, entry: resolve(entry), home };
}

// Claude Code can replace its config while bwrap sets up the mount. Pass complete stderr
// from a nonzero exit before the provider started.
export function configBindFailed(stderr: string, bind: ConfigBind): boolean {
  const line = stderr.endsWith('\n') ? stderr.slice(0, -1) : stderr;
  const destination = `/newroot${bind.destination}`;
  return line === `bwrap: Can't bind mount /oldroot${bind.source} on ${destination}: Unable to find "${destination}" in mount table`;
}

// Give a concurrent config rewrite time to finish.
export const configBindWait = (): Promise<void> => sleep(randomInt(100, 401));

// If a denied path disappears, bwrap cannot recreate its mount point on the read-only root.
const MOUNT_POINT_FAILURES = ["Can't create file at", "Can't mkdir"];

// Include mount paths because those are the names bwrap prints.
export const listedEntries = (denyRead: readonly string[]): string[] => [...new Set([...denyRead, ...denyRead.map(mountPoint)])];

export interface GateSandbox {
  wrapper: string[];
  listed: string[];
  configBind?: ConfigBind | undefined;
}

export async function gateSandboxFor(scope: DenialScope, options: GateWrapperOptions): Promise<GateSandbox> {
  const denials = await pathDenials(scope);
  const wrapper = gateWrapper(denials, options);
  const env = scope.env ?? process.env;
  const home = env.HOME || homedir();
  const configBind = configBindOf(wrapper, 'hide', claudeUserSettings(env, home)[1]!, home);
  return { wrapper, listed: listedEntries(denials.sandbox.denyRead), ...(configBind === undefined ? {} : { configBind }) };
}

// Require evidence that the path is missing before retrying.
function gone(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

// Match the entire error against each listed path so filenames containing newlines work.
// Pass complete stderr without truncation and confirm the provider never started.
export function vanishedEntry(stderr: string, listed: readonly string[]): string | undefined {
  const line = stderr.endsWith('\n') ? stderr.slice(0, -1) : stderr;
  for (const path of new Set(listed)) {
    if (MOUNT_POINT_FAILURES.some((wording) => line === `bwrap: ${wording} ${path}: Read-only file system`) && gone(path)) {
      return path;
    }
  }
  return undefined;
}

export const STARTED_PREFIX = 'SF-SANDBOX-STARTED';

// Write the marker before exec so a failed marker write cannot start the provider.
export function startedCommand(nonce: string, command: readonly string[]): string[] {
  return ['/bin/sh', '-c', `printf '${STARTED_PREFIX} %s\\n' "$0" >&2 && exec "$@"`, nonce, ...command];
}

// Strip the nonce's marker from stderr only at the start of the stream. Hold a matching
// prefix across chunks and return an incomplete marker as stderr when the stream ends.
export class StartLine {
  readonly nonce = randomBytes(16).toString('hex');
  started = false;
  #held: string | undefined = '';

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

  end(): string {
    const held = this.#held ?? '';
    this.#held = undefined;
    return held;
  }
}

// Restart numbers start at 1. An absent reason means a vanished entry.
export interface SandboxRestart {
  what: string;
  entry: string;
  restart: number;
  of: number;
  reason?: 'config_bind';
}

export function sandboxRestart(what: string, entry: string, restart: number, home: string, reason?: 'config_bind'): SandboxRestart {
  const shown = home !== '' && resolve(home) !== '/' && within(entry, home) ? join('~', relative(home, entry)) : entry;
  return { what, entry: shown, restart, of: SANDBOX_RESTARTS, ...(reason === undefined ? {} : { reason }) };
}

// Quote the entry so a filename with a newline stays on one log line.
export function sandboxRestartLine(restart: SandboxRestart): string {
  const entry = JSON.stringify(restart.entry);
  if (restart.reason === 'config_bind') {
    return `${restart.what} did not start: bwrap could not find the bind mount for ${entry} in its mount table. Starting again (restart ${restart.restart} of ${restart.of}).`;
  }
  return `${restart.what} did not start: ${entry}, a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again (restart ${restart.restart} of ${restart.of}).`;
}

export type RestartLog = (restart: SandboxRestart) => Promise<void>;

// Fall back to stderr if the log is missing or fails, so a failed log cannot prevent a retry.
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

// Report retryable paths in the error's vanished or configBind field. prepareRestart must
// clear cached denials and return false if the session closed, including during the bind wait.
export async function restartOnVanished<T>(what: string, start: () => Promise<T>, prepareRestart: () => boolean, log?: RestartLog, home = process.env.HOME || homedir()): Promise<T> {
  for (let restarts = 0; ; restarts += 1) {
    try {
      return await start();
    } catch (error) {
      // Read fields directly to avoid a circular import of the failure classes.
      const failure = error as { vanished?: unknown; configBind?: unknown } | undefined;
      const vanished = typeof failure?.vanished === 'string' ? failure.vanished : undefined;
      const config = vanished === undefined && typeof failure?.configBind === 'string' ? failure.configBind : undefined;
      const entry = vanished ?? config;
      if (entry === undefined || restarts >= SANDBOX_RESTARTS) {
        throw error;
      }
      if (config !== undefined) {
        await configBindWait();
      }
      if (!prepareRestart()) {
        throw error;
      }
      await logSandboxRestart(sandboxRestart(what, entry, restarts + 1, home, config === undefined ? undefined : 'config_bind'), log);
    }
  }
}
