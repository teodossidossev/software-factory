// Bubblewrap confines Claude Code and its file tools, including writes through a path
// changed after the file-tool check. It shares the host network for API access and leaves sockets
// available to Claude Code's nested Bash sandbox.
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Redactor } from './redact.js';
import { homedir } from 'node:os';
import { claudeConfigDir, claudeUserSettings, codexPackage, fixUp, hiding, mountPoint, type SandboxDenials } from './sandbox-denials.js';
import { type ConfigBind, configBindFailed, configBindOf, listedEntries, StartLine, startedCommand, vanishedEntry } from './sandbox-restart.js';
import { WATCHED_PATHS, within } from './test-command.js';

export const SANDBOX_UNAVAILABLE = 'sandbox_unavailable';
export const BWRAP_MISSING = 'bwrap is required to run the Implementer and was not found.';

// Claude Code state directories that need writable mounts.
export const CLAUDE_WRITTEN = ['projects', 'shell-snapshots', 'todos', 'statsig', 'session-env'] as const;

const PRIVATE_TMP = '/tmp';

export interface WrapperPaths {
  worktree: string;
  sessionTmp: string;
  home: string;
  claudeDir: string;
  globalConfig: string;
  skills: readonly string[];
  executable: string;
}

// A runtime launch names the CLI script in its first argument.
export function claudeExecutable(options: Pick<SpawnOptions, 'command' | 'args'>): string {
  const runtime = /^(node|bun|deno)(\.exe)?$/.test(basename(options.command));
  return resolve(runtime && options.args[0] !== undefined ? options.args[0] : options.command);
}

// Include the native installer directory so the CLI can reach its versioned files.
function installation(paths: WrapperPaths): string[] {
  const real = mountPoint(paths.executable);
  const nativeHome = mountPoint(join(paths.home, '.local', 'share', 'claude'));
  return [real, codexPackage(paths.executable), ...(within(real, nativeHome) ? [nativeHome] : []), dirname(dirname(mountPoint(process.execPath)))];
}

// Mount a private /tmp first so later binds can expose selected host paths under it.
// Reapply nested denials and binds so the worktree mount cannot expose denied files.
export function implementerWrapper(denials: SandboxDenials, paths: WrapperPaths): string[] {
  const args = ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', PRIVATE_TMP];
  const credentials = join(paths.claudeDir, '.credentials.json');
  const written = CLAUDE_WRITTEN.map((name) => join(paths.claudeDir, name));
  const readOnly = [...new Set(installation(paths))];
  const readWrite = [...new Set([paths.worktree, paths.sessionTmp, ...written, credentials, paths.globalConfig].map(mountPoint))];
  const needed = new Set([...readOnly, ...readWrite, ...[credentials, paths.globalConfig, ...written].map(mountPoint)]);
  const denied = [...new Set(denials.denyRead.map(mountPoint))].filter((path) => !needed.has(path));
  for (const path of denied.filter((entry) => !within(entry, PRIVATE_TMP))) {
    args.push(...hiding(path));
  }
  const binds = new Map<string, string[]>([
    ...readOnly.filter(existsSync).map((path): [string, string[]] => [path, ['--ro-bind', path, path]]),
    ...readWrite.map((path): [string, string[]] => [path, ['--bind', path, path]]),
  ]);
  args.push(...[...binds.values()].flat(), ...fixUp(denied, binds));
  // Check visibility before remounting watched paths and denyWrite entries read-only.
  // A symlink could otherwise expose a hidden target.
  const deepest = (path: string, dirs: Iterable<string>): number => Math.max(-1, ...[...dirs].filter((dir) => within(path, dir)).map((dir) => dir.split('/').length));
  const shown = (path: string): boolean => deepest(path, binds.keys()) > deepest(path, denied);
  const writable = (path: string): boolean => readWrite.some((dir) => within(path, dir));
  const deniedRead = new Set(denials.denyRead.map(mountPoint));
  const again = [
    ...WATCHED_PATHS.map((name) => join(paths.worktree, name)).filter(existsSync).map(mountPoint).filter(shown),
    ...denials.denyWrite.filter(existsSync).map(mountPoint).filter((path) => !deniedRead.has(path) && shown(path)),
  ].filter(writable);
  // Claude Code must be able to read its settings even if their directory is hidden.
  const settings = ['settings.json', 'settings.local.json'].map((name) => join(paths.claudeDir, name)).filter(existsSync).map(mountPoint);
  for (const path of new Set([...again, ...settings])) {
    args.push('--ro-bind', path, path);
  }
  // Hide host skills and resolve the selected links so a later sync cannot redirect the mounts.
  // Make the skills directory read-only so the session cannot add skills.
  if (existsSync(join(paths.claudeDir, 'skills'))) {
    const mount = skillsMount(paths.claudeDir);
    const binds = paths.skills.filter(existsSync).flatMap((skill) => ['--ro-bind', mountPoint(skill), join(mount, basename(skill))]);
    args.push('--tmpfs', mount, ...binds, '--remount-ro', mount);
  }
  return args;
}

// Bind skills at the directory a config symlink resolves to.
const skillsMount = (claudeDir: string): string => mountPoint(join(claudeDir, 'skills'));

// Create mount targets before spawning bwrap. Exclusive creation preserves existing
// credentials and config files, including links at their paths.
export async function prepareClaudeState(claudeDir: string, globalConfig: string): Promise<void> {
  for (const name of CLAUDE_WRITTEN) {
    await mkdir(join(claudeDir, name), { recursive: true, mode: 0o700 });
  }
  // A dangling skills link leaves no mount target.
  await mkdir(join(claudeDir, 'skills'), { recursive: true, mode: 0o700 }).catch(() => undefined);
  for (const file of [join(claudeDir, '.credentials.json'), globalConfig]) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, '{}', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
  }
}

// Undefined means bwrap is missing. The turn fails before Claude Code starts.
export async function classicWrapper(denials: SandboxDenials | undefined, paths: Pick<WrapperPaths, 'worktree' | 'sessionTmp'>, skills: () => Promise<readonly string[]>): Promise<WrappedSpawn | undefined> {
  // Defer loading gate.ts to avoid its import cycle through review.ts and session.ts.
  const { findBwrap } = await import('./gate.js');
  const bwrap = findBwrap();
  if (bwrap === undefined) {
    return undefined;
  }
  const home = process.env.HOME || homedir();
  const claudeDir = claudeConfigDir(process.env, home);
  const globalConfig = claudeUserSettings(process.env, home)[1]!;
  await prepareClaudeState(claudeDir, globalConfig);
  return new WrappedSpawn(bwrap, denials ?? { denyRead: [], denyWrite: [] }, { ...paths, home, claudeDir, globalConfig, skills: await skills() });
}

const STDERR_KEPT = 8192;
const LINE_MAX = 300;
const CLOSE_WAIT_MS = 2_000;

// One query's spawner. Call failure() before checking whether a failed start can be retried.
export class WrappedSpawn {
  readonly #bwrap: string;
  readonly #denials: SandboxDenials;
  #listed: string[] = [];
  readonly #paths: Omit<WrapperPaths, 'executable'>;
  #stderr = '';
  #failed: string | undefined;
  #closed: Promise<void> | undefined;
  #exitedCleanly = false;
  #startLine: StartLine | undefined;
  #configBind: ConfigBind | undefined;
  #exitCode: number | null | undefined;
  #childClosed = false;
  #overflowed = false;

  constructor(bwrapPath: string, denials: SandboxDenials, paths: Omit<WrapperPaths, 'executable'>) {
    this.#bwrap = bwrapPath;
    this.#denials = denials;
    this.#paths = paths;
  }

  readonly spawn = (options: SpawnOptions): SpawnedProcess => {
    let wrapper: string[];
    try {
      wrapper = implementerWrapper(this.#denials, { ...this.#paths, executable: claudeExecutable(options) });
      this.#listed = listedEntries(this.#denials.denyRead);
      this.#configBind = configBindOf(wrapper, 'self', this.#paths.globalConfig, this.#paths.home);
    } catch (error) {
      this.#failed = `The Implementer's wrapper could not be built: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    }
    const chdir = options.cwd !== undefined && isAbsolute(options.cwd) ? ['--chdir', options.cwd] : [];
    const line = (this.#startLine = new StartLine());
    const child = spawn(this.#bwrap, [...wrapper, ...chdir, '--', ...startedCommand(line.nonce, [options.command, ...options.args])], {
      cwd: options.cwd, env: options.env, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#exitCode = undefined;
    this.#childClosed = false;
    this.#overflowed = false;
    const kept = (text: string): void => {
      this.#overflowed ||= this.#stderr.length + text.length > STDERR_KEPT;
      this.#stderr = (this.#stderr + text).slice(0, STDERR_KEPT);
    };
    this.#closed = new Promise((settle) => {
      child.once('close', () => {
        kept(line.end());
        this.#childClosed = true;
        settle();
      });
      child.once('error', () => settle());
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => kept(line.chunk(chunk)));
    child.on('error', (error) => {
      this.#failed ??= `bwrap could not be started: ${error.message}`;
    });
    child.on('exit', (code) => {
      this.#exitCode = code;
      if (code !== null && code !== 0) {
        this.#failed ??= `bwrap exited with code ${code} before Claude Code answered.`;
      }
      this.#exitedCleanly = code === 0 && this.#failed === undefined;
    });
    return child;
  };

  // Wait briefly for stderr to close so the redacted failure can include bwrap's error line.
  // The session checks even after init because bwrap can fail before the result.
  async failure(): Promise<string | undefined> {
    if (this.#exitedCleanly) {
      return undefined;
    }
    if (this.#closed !== undefined) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#closed, new Promise<void>((settle) => (timer = setTimeout(settle, CLOSE_WAIT_MS)))]);
      clearTimeout(timer);
    }
    if (this.#failed === undefined) {
      return undefined;
    }
    const line = this.#stderr.split('\n').map((entry) => entry.trim()).find((entry) => entry !== '');
    return new Redactor({ cwd: this.#paths.worktree, home: this.#paths.home }).text((line ?? this.#failed).slice(0, LINE_MAX));
  }

  // Call after failure() has waited for stderr. Retry a missing denyRead path only if
  // the shell never wrote the marker it emits before starting Claude Code.
  vanished(): string | undefined {
    return this.#failed === undefined || this.#startLine?.started !== false ? undefined : vanishedEntry(this.#stderr, this.#listed);
  }

  // Call after failure(). Claude Code can replace its global config during the bind.
  // Require a nonzero exit, complete stderr and no start marker before retrying.
  configBindFailure(): string | undefined {
    const bind = this.#configBind;
    const failed = typeof this.#exitCode === 'number' && this.#exitCode !== 0 && this.#childClosed && !this.#overflowed && this.#startLine?.started === false;
    return failed && bind !== undefined && configBindFailed(this.#stderr, bind) ? bind.entry : undefined;
  }
}
