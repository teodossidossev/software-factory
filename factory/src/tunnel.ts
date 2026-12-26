// Runs the ChatGPT tunnel as an sf serve child and redacts its MCP token in logs.
// Check tunnel.pid for a leftover child before probing the admin endpoint for an outside tunnel.
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from './atomic.js';
import { withoutHostTokens } from './forge.js';
import { fetchText, REQUEST_TIMEOUT_MS } from './health.js';
import { redactMcpToken } from './server.js';

export const TUNNEL_PID_FILE = 'tunnel.pid';
export const TUNNEL_RUNBOOK = 'docs/runbooks/chatgpt-connection.md';
export const TUNNEL_STOP_GRACE_MS = 5_000;
// Allow a live child from start() three health passes to answer.
export const TUNNEL_START_GRACE_MS = 90_000;
const POLL_MS = 100;
const SCRIPT_NAME = 'sf-tunnel.sh';

export function tunnelScript(env: NodeJS.ProcessEnv = process.env): string {
  return env.SF_TUNNEL_SCRIPT || fileURLToPath(new URL(`../../../scripts/${SCRIPT_NAME}`, import.meta.url));
}

// Match the profile path in scripts/sf-tunnel.sh.
export function tunnelProfile(env: NodeJS.ProcessEnv = process.env, home = env.HOME ?? ''): string {
  const dir = env.TUNNEL_CLIENT_PROFILE_DIR || join(env.XDG_CONFIG_HOME || join(home, '.config'), 'tunnel-client');
  return join(dir, 'software-factory.yaml');
}

export function tunnelHealthAddress(env: NodeJS.ProcessEnv = process.env): string {
  return env.SF_TUNNEL_HEALTH || '127.0.0.1:8790';
}

const gone = (error: unknown): boolean => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');

// Undefined means /proc could not be read. In strict mode, a read failure also
// gives undefined unless the process disappeared.
async function groupMembers(pgid: number, proc = '/proc', strict = false): Promise<string[][] | undefined> {
  let pids: string[];
  try {
    pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name));
  } catch { // no readable proc: undefined
    return undefined;
  }
  let unreadable = false;
  const members = await Promise.all(pids.map(async (pid) => {
    try {
      const stat = await readFile(join(proc, pid, 'stat'), 'utf8');
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state === 'Z' || Number(pgrp) !== pgid) {
        return undefined;
      }
      return (await readFile(join(proc, pid, 'cmdline'), 'utf8')).split('\0').filter((arg) => arg !== '');
    } catch (error) {
      unreadable ||= !gone(error);
      return undefined;
    }
  }));
  return strict && unreadable ? undefined : members.filter((args) => args !== undefined);
}

// The start time distinguishes PID reuse. Missing or zombie processes give undefined.
async function startTime(pid: number, proc = '/proc'): Promise<string | undefined> {
  try {
    const stat = await readFile(join(proc, String(pid), 'stat'), 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return rest[0] === 'Z' ? undefined : rest[19];
  } catch (error) {
    if (gone(error)) {
      return undefined;
    }
    throw error;
  }
}

async function processAlive(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { // stat read failed. Use signal 0 only when /proc is unavailable
    if (existsSync('/proc/self')) {
      return false;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch { // signal 0 failed. Treat the process as gone
      return false;
    }
  }
}

// Fall back to signal 0 if /proc is inconclusive. This can count zombies as alive.
async function groupAlive(pgid: number, proc?: string): Promise<boolean> {
  const members = await groupMembers(pgid, proc, true);
  if (members !== undefined) {
    return members.length > 0;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch { // signal 0 failed. Treat the group as gone
    return false;
  }
}

// A negative PID addresses a process group.
export type SignalSender = (pid: number, signal: NodeJS.Signals) => void;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export interface TunnelOptions {
  script: string;
  stateDir: string;
  address: string;
  token(): Promise<string | undefined>;
  log?: (line: string) => void;
  graceMs?: number;
  kill?: SignalSender;
  proc?: string;
  now?: () => number;
}

export class TunnelChild {
  readonly #options: TunnelOptions;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #kill: SignalSender;
  // Suppress failure logs for requested exits.
  readonly #ended = new WeakSet<ChildProcess>();
  #child: ChildProcess | undefined;
  #holds: 'own' | 'outside' | undefined;
  #stopping = false;
  #startedAt: number | undefined;
  #busy: Promise<void> = Promise.resolve();

  constructor(options: TunnelOptions) {
    this.#options = options;
    this.#log = options.log ?? ((line) => console.error(line));
    this.#now = options.now ?? Date.now;
    this.#kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  }

  get owned(): boolean {
    return this.#holds === 'own' && !this.#stopping;
  }

  get leftAlone(): boolean {
    return this.#holds === 'outside' && !this.#stopping;
  }

  get group(): number | undefined {
    return this.#child?.exitCode === null && this.#child.signalCode === null ? this.#child.pid : undefined;
  }

  #starting(): number | undefined {
    const since = this.#startedAt === undefined ? undefined : this.#now() - this.#startedAt;
    return since !== undefined && since < TUNNEL_START_GRACE_MS ? since : undefined;
  }

  // Clean up the recorded group before checking the admin endpoint.
  // If the group cannot be checked or stopped, keep tunnel.pid and refuse to start.
  async start(): Promise<'started' | 'outside' | 'failed'> {
    if (!(await this.#endLeftover())) {
      return 'failed';
    }
    if (await this.#answers()) {
      this.#log(`tunnel: not started: a tunnel already runs outside sf serve (http://${this.#options.address}/readyz answers)`);
      this.#holds = 'outside';
      return 'outside';
    }
    try {
      await this.#spawn();
    } catch { // spawn or PID file write failed, so report 'failed'
      return 'failed';
    }
    this.#holds = 'own';
    this.#startedAt = this.#now();
    return 'started';
  }

  // Give a live child from start() its grace period to answer.
  // Skip spawning a child if an outside tunnel answers.
  // A failed restart rejects and leaves recovery free to try again.
  restart(): Promise<void> {
    const work = this.#busy.then(async () => {
      if (!this.owned && !this.leftAlone) {
        return;
      }
      const starting = this.#starting();
      if (starting !== undefined && this.group !== undefined) {
        this.#log(`tunnel: not restarted: it started ${Math.round(starting / 1000)} s ago and still runs; left to come up`);
        return;
      }
      if (!(await this.#endChild())) {
        throw new Error('the tunnel\'s process group did not end');
      }
      if (await this.#answers()) {
        this.#holds = 'outside';
        this.#log('tunnel: not restarted: a tunnel already runs outside sf serve; sf serve leaves it alone');
        return;
      }
      if (this.owned) {
        await this.#spawn();
      } else if (this.leftAlone && (await this.start()) === 'failed') {
        throw new Error('the tunnel did not start; the log says why');
      }
    });
    this.#busy = work.catch(() => undefined);
    return work;
  }

  // Keep tunnel.pid if the group survives so the next start can try again.
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#busy;
    const group = this.#child?.pid;
    if (group === undefined) {
      return;
    }
    if (await this.#endChild()) {
      await rm(join(this.#options.stateDir, TUNNEL_PID_FILE), { force: true });
    } else {
      this.#log(`tunnel: process group ${group} did not end; tunnel.pid keeps it for the next start`);
    }
  }

  // Use at process exit, when there is no time to wait for the group.
  stopNow(): void {
    const group = this.group;
    if (group !== undefined) {
      this.#signalGroup(group, 'SIGTERM');
    }
  }

  async #answers(): Promise<boolean> {
    return fetchText(`http://${this.#options.address}/readyz`, REQUEST_TIMEOUT_MS).then(() => true, () => false);
  }

  // Refuse startup if the recorded group cannot be checked or stopped.
  async #endLeftover(): Promise<boolean> {
    const path = join(this.#options.stateDir, TUNNEL_PID_FILE);
    const uncheckable = (): boolean => {
      this.#log('tunnel.pid names a group that cannot be checked; no tunnel started');
      return false;
    };
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      return gone(error) ? true : uncheckable();
    }
    // tunnel.pid holds the group leader PID and its optional /proc start time.
    const [pidText, recorded] = text.trim().split(/\s+/);
    const pgid = Number(pidText);
    if (!Number.isInteger(pgid) || pgid <= 1) {
      return true;
    }
    const members = await groupMembers(pgid, this.#options.proc, true);
    if (members === undefined) {
      return uncheckable();
    }
    let start: string | undefined;
    try {
      start = await startTime(pgid, this.#options.proc);
    } catch { // a read error other than the process's end: the group cannot be checked
      return uncheckable();
    }
    const runsScript = members.some((args) => args.some((arg) => arg === this.#options.script || basename(arg) === SCRIPT_NAME));
    // Require the recorded leader and a script match in its group before signaling it.
    if (recorded === undefined || start !== recorded || !runsScript) {
      if (start !== undefined || members.length > 0) {
        this.#log(`tunnel: tunnel.pid names process group ${pgid}, which is not the tunnel it recorded; left alone`);
      }
      return true;
    }
    this.#log(`tunnel: ending the tunnel a previous sf serve left (process group ${pgid})`);
    if (!(await this.#endGroup(pgid))) {
      this.#log(`tunnel: not started: the tunnel a previous sf serve left (process group ${pgid}) did not end; end it, then restart sf serve`);
      return false;
    }
    await rm(path, { force: true });
    return true;
  }

  // Keep a child whose group survives so a later stop can retry.
  // After the child exits, a live process with its PID means the group ID was freed and reused.
  // The kernel reserves the group ID as long as any member remains.
  async #endChild(): Promise<boolean> {
    const child = this.#child;
    if (child?.pid === undefined) {
      return true;
    }
    this.#ended.add(child);
    const ended = ((child.exitCode !== null || child.signalCode !== null) && (await processAlive(child.pid))) || (await this.#endGroup(child.pid));
    if (ended && this.#child === child) {
      this.#child = undefined;
    }
    return ended;
  }

  #signalGroup(pgid: number, signal: NodeJS.Signals): void {
    try {
      this.#kill(-pgid, signal);
    } catch { // the group can exit before signaling. #endGroup checks liveness separately
    }
  }

  async #endGroup(pgid: number): Promise<boolean> {
    this.#signalGroup(pgid, 'SIGTERM');
    const deadline = Date.now() + (this.#options.graceMs ?? TUNNEL_STOP_GRACE_MS);
    while ((await groupAlive(pgid, this.#options.proc)) && Date.now() < deadline) {
      await sleep(POLL_MS);
    }
    if (await groupAlive(pgid, this.#options.proc)) {
      this.#signalGroup(pgid, 'SIGKILL');
      for (let tries = 0; tries < 20 && (await groupAlive(pgid, this.#options.proc)); tries += 1) {
        await sleep(POLL_MS);
      }
    }
    return !(await groupAlive(pgid, this.#options.proc));
  }

  async #spawn(): Promise<void> {
    const { script, stateDir } = this.#options;
    if (!existsSync(script)) {
      this.#log(`tunnel | not started: ${script} is missing; the dashboard works without it (${TUNNEL_RUNBOOK}).`);
      throw new Error(`${script} is missing`);
    }
    const token = await this.#options.token().catch(() => undefined);
    // Check for shutdown after the last wait before spawning.
    if (this.#stopping) {
      this.#log('tunnel: not started: sf serve is stopping');
      throw new Error('sf serve is stopping');
    }
    const child = spawn(script, ['run'], { env: withoutHostTokens(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    this.#forward(child.stdout!, token);
    this.#forward(child.stderr!, token);
    try {
      await once(child, 'spawn');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#log(`tunnel | could not start (${reason}); the dashboard works without it (${TUNNEL_RUNBOOK}).`);
      throw new Error(`the tunnel could not start: ${reason}`);
    }
    this.#child = child;
    child.once('exit', (code, signal) => {
      if (!this.#ended.has(child)) {
        this.#log(`tunnel | exited (${code ?? signal}); the dashboard works without it (${TUNNEL_RUNBOOK}).`);
      }
    });
    // A future start cannot claim this group without its start time.
    const start = await startTime(child.pid!, this.#options.proc).catch(() => undefined);
    await writeFileAtomic(join(stateDir, TUNNEL_PID_FILE), Buffer.from(`${child.pid}${start === undefined ? '' : ` ${start}`}\n`), 0o600);
  }

  #forward(stream: NodeJS.ReadableStream, token: string | undefined): void {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      rest += chunk;
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        this.#log(`tunnel | ${redactMcpToken(line, token)}`);
      }
    });
    stream.on('end', () => {
      if (rest !== '') {
        this.#log(`tunnel | ${redactMcpToken(rest, token)}`);
        rest = '';
      }
    });
  }
}
