// Clean up orphaned Claude Code Bash sandboxes. bwrap starts a separate session, so killing
// Claude Code's process group can leave bwrap and its children behind.
import { realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stateDir, worktreeRoot } from './config.js';

const SANDBOX_NAME = 'bwrap';
const GRACE_MS = 2_000;
const POLL_MS = 100;
// The interval between sweeps when health checks are off.
export const REAP_EVERY_MS = 10 * 60_000;

export interface ReapOptions {
  // Override the default Linux /proc directory.
  proc?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  // Wait this many milliseconds after SIGTERM before escalating.
  graceMs?: number;
  log?: (line: string) => void;
}

export interface ProcessInfo {
  pid: number;
  name: string;
  ppid: number;
  uid: number;
  // Field 22 of stat distinguishes a reused PID.
  start: string;
  zombie: boolean;
  args: string[];
}

export function factoryRoots(dirs: { worktreeRoot: string; stateDir: string } = { worktreeRoot: worktreeRoot(), stateDir: stateDir() }): string[] {
  return [dirs.worktreeRoot, dirs.stateDir];
}

// Include real paths because bwrap can use them in its arguments. Drop / because it cannot
// identify a factory sandbox.
function normalRoots(roots: readonly string[]): string[] {
  const result = new Set<string>();
  for (const root of roots) {
    if (root.trim() === '') {
      continue;
    }
    const absolute = resolve(root);
    const real = (() => {
      try {
        return realpathSync(absolute);
      } catch { // The root did not resolve. Use its absolute spelling.
        return absolute;
      }
    })();
    for (const path of [absolute, real]) {
      if (path !== '/') {
        result.add(path);
      }
    }
  }
  return [...result];
}

function namesRoot(args: readonly string[], roots: readonly string[]): boolean {
  return args.some((arg) => roots.some((root) => arg === root || arg.startsWith(`${root}/`)));
}

async function readProcess(proc: string, pid: number): Promise<ProcessInfo | undefined> {
  const dir = join(proc, String(pid));
  try {
    const [status, stat, cmdline] = await Promise.all([
      readFile(join(dir, 'status'), 'utf8'),
      readFile(join(dir, 'stat'), 'utf8'),
      readFile(join(dir, 'cmdline'), 'utf8'),
    ]);
    const field = (name: string): string | undefined => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1];
    const name = field('Name');
    const ppid = Number(field('PPid'));
    const uid = Number(field('Uid')?.split(/\s+/)[0]);
    // The command name can contain spaces and parentheses.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = rest[19];
    if (name === undefined || !Number.isInteger(ppid) || !Number.isInteger(uid) || start === undefined) {
      return undefined;
    }
    return { pid, name, ppid, uid, start, zombie: rest[0] === 'Z', args: cmdline.split('\0').filter((arg) => arg !== '') };
  } catch { // The process disappeared or its files are unreadable. Skip it.
    return undefined;
  }
}

export async function readProcesses(proc: string): Promise<Map<number, ProcessInfo>> {
  const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name)).map(Number);
  const found = await Promise.all(pids.map((pid) => readProcess(proc, pid)));
  return new Map(found.filter((info): info is ProcessInfo => info !== undefined).map((info) => [info.pid, info]));
}

// The systemd user manager can adopt orphans as a subreaper.
function orphaned(info: ProcessInfo, processes: ReadonlyMap<number, ProcessInfo>): boolean {
  return info.ppid === 1 || processes.get(info.ppid)?.name === 'systemd';
}

// Select same-user orphaned bwraps that name a factory root. Spare the reaper and its ancestors.
function chooseLeftovers(processes: ReadonlyMap<number, ProcessInfo>, roots: readonly string[], uid: number, self: number): ProcessInfo[] {
  const spared = new Set<number>();
  for (let pid: number | undefined = self; pid !== undefined && pid > 0 && !spared.has(pid); pid = processes.get(pid)?.ppid) {
    spared.add(pid);
  }
  const children = new Map<number, ProcessInfo[]>();
  for (const info of processes.values()) {
    children.set(info.ppid, [...(children.get(info.ppid) ?? []), info]);
  }
  const chosen = new Map<number, ProcessInfo>();
  const add = (info: ProcessInfo): void => {
    // Skip another user's process and its descendants, even if a descendant has our UID.
    if (chosen.has(info.pid) || spared.has(info.pid) || info.uid !== uid) {
      return;
    }
    chosen.set(info.pid, info);
    for (const child of children.get(info.pid) ?? []) {
      add(child);
    }
  };
  for (const info of processes.values()) {
    if (info.pid > 1 && info.uid === uid && info.name === SANDBOX_NAME && orphaned(info, processes) && namesRoot(info.args, roots)) {
      add(info);
    }
  }
  return [...chosen.values()];
}

function procDir(options: ReapOptions): string | undefined {
  if (options.proc !== undefined) {
    return options.proc;
  }
  return (options.platform ?? process.platform) === 'linux' ? '/proc' : undefined;
}

async function leftovers(roots: readonly string[], options: ReapOptions): Promise<{ proc: string; chosen: ProcessInfo[] } | undefined> {
  const proc = procDir(options);
  const processes = proc === undefined ? undefined : await readProcesses(proc).catch(() => undefined);
  if (proc === undefined || processes === undefined) {
    return undefined;
  }
  return { proc, chosen: chooseLeftovers(processes, normalRoots(roots), options.uid ?? process.getuid?.() ?? -1, process.pid) };
}

// An unavailable process list yields an empty result.
export async function findOrphanedSandboxes(roots: readonly string[], options: ReapOptions = {}): Promise<number[]> {
  return ((await leftovers(roots, options))?.chosen ?? []).map((info) => info.pid);
}

// Count a PID as persisting when it appears in two consecutive scans.
export class OrphanWatch {
  readonly #roots: () => readonly string[];
  readonly #options: ReapOptions;
  #previous: Set<number> | undefined;

  constructor(roots: () => readonly string[], options: ReapOptions = {}) {
    this.#roots = roots;
    this.#options = options;
  }

  async scan(): Promise<{ found: number; persisting: number[] }> {
    const found = await findOrphanedSandboxes(this.#roots(), this.#options);
    const previous = this.#previous;
    this.#previous = new Set(found);
    return { found: found.length, persisting: previous === undefined ? [] : found.filter((pid) => previous.has(pid)) };
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch { // A process may have exited or may reject the signal. Continue the sweep.
  }
}

// Check the start time before signalling so a reused PID is skipped.
async function stillAlive(proc: string, info: ProcessInfo): Promise<boolean> {
  const now = await readProcess(proc, info.pid);
  return now !== undefined && now.start === info.start && !now.zombie;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// Return PIDs selected for signalling even if a signal fails. With a logger that never throws,
// a sweep failure is logged and returns an empty list.
export async function reapOrphanedSandboxes(roots: readonly string[], options: ReapOptions = {}): Promise<number[]> {
  const log = options.log ?? ((line: string) => console.error(line));
  try {
    const found = await leftovers(roots, options);
    if (found === undefined) {
      return [];
    }
    const { proc } = found;
    const checked = await Promise.all(found.chosen.map((info) => stillAlive(proc, info)));
    const chosen = found.chosen.filter((_, index) => checked[index]);
    if (chosen.length === 0) {
      return [];
    }
    for (const info of chosen) {
      signal(info.pid, 'SIGTERM');
    }
    const deadline = Date.now() + (options.graceMs ?? GRACE_MS);
    let alive = chosen;
    for (;;) {
      const checks = await Promise.all(alive.map((info) => stillAlive(proc, info)));
      alive = alive.filter((_, index) => checks[index]);
      if (alive.length === 0 || Date.now() >= deadline) {
        break;
      }
      await sleep(POLL_MS);
    }
    for (const info of alive) {
      signal(info.pid, 'SIGKILL');
    }
    const sandboxes = chosen.filter((info) => !chosen.some((other) => other.pid === info.ppid)).length;
    log(`sandbox reaper: ended ${sandboxes} orphaned sandbox${sandboxes === 1 ? '' : 'es'} (${chosen.length} processes${alive.length > 0 ? `, ${alive.length} with SIGKILL` : ''})`);
    return chosen.map((info) => info.pid);
  } catch (error) {
    log(`sandbox reaper: failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}
