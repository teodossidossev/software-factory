// Times the oldest open Bash call across the main thread and subagents with the runner's clock.
// Tool progress never resets the timer. An inconclusive probe cannot flag a stall early.
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { type ProcessInfo, readProcesses } from './sandbox-reaper.js';

export const STALL_CHECK_MS = 60_000;
// Allow five minutes past the Bash timeout set in session.ts.
export const STALL_HARD_MS = 65 * 60_000;
export const STALL_LEAD = 'The factory ended your last command because it hung:';

const COMMAND_CHARS = 200;
// The Bash sandbox and proxy bridges can outlive a command.
const SANDBOX_NAME = 'bwrap';
const NOT_COMMANDS = new Set([SANDBOX_NAME, 'socat']);
const WATCHED_TOOL = 'Bash';

export type ProbeAnswer = 'alive' | 'none' | 'unknown';
export type StallReason = 'no_process' | 'past_cap';
export type StallAction = 'resent' | 'stopped';

export interface Stall {
  tool: 'Bash';
  command: string;
  openS: number;
  reason: StallReason;
}

export interface ToolStallOptions {
  // Age before probing for a command process.
  afterMs: number;
  checkMs?: number | undefined;
  // An open call past this age can be flagged even if its command is running.
  hardMs?: number | undefined;
  // The probe takes the turn wrapper's PID.
  probe?: ((root: number | undefined) => Promise<ProbeAnswer>) | undefined;
}

// Truncation keeps surrogate pairs intact.
export function oneLineCommand(command: string): string {
  const line = command.replace(/\s+/gu, ' ').trim();
  if (line.length <= COMMAND_CHARS) {
    return line;
  }
  let end = COMMAND_CHARS - 1;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${line.slice(0, end)}…`;
}

const minutes = (openS: number): number => Math.max(1, Math.round(openS / 60));
const why = (stall: Stall): string => (stall.reason === 'past_cap'
  ? `open ${minutes(stall.openS)} minutes, past the Bash tool's 60-minute cap`
  : `open ${minutes(stall.openS)} minutes with no process of it still running`);
const shownCommand = (stall: Stall): string => (stall.command === '' ? '(no command)' : stall.command);

export function stallNote(stall: Stall): string {
  return `${STALL_LEAD} ${shownCommand(stall)} (${why(stall)}). Do not run that command again as it was: change what made it hang, and give a long command a timeout. Do not redo work you already finished; go on from where you stopped.`;
}

export function stallStopMessage(stall: Stall): string {
  return `A Bash command hung again after the factory had sent the turn's instruction once more: ${shownCommand(stall)} (${why(stall)}).`;
}

function probeProcesses(processes: ReadonlyMap<number, ProcessInfo>, root: number): ProbeAnswer {
  const top = processes.get(root);
  if (top === undefined || top.zombie) {
    return 'unknown';
  }
  const children = new Map<number, ProcessInfo[]>();
  for (const info of processes.values()) {
    children.set(info.ppid, [...(children.get(info.ppid) ?? []), info]);
  }
  // Look through bwrap layers for Claude Code.
  let claude: ProcessInfo | undefined;
  for (let level = children.get(root) ?? []; claude === undefined && level.length > 0;) {
    claude = level.find((info) => info.name !== SANDBOX_NAME);
    level = level.flatMap((info) => (info.name === SANDBOX_NAME ? (children.get(info.pid) ?? []) : []));
  }
  if (claude === undefined || claude.zombie) {
    return 'unknown';
  }
  const seen = new Set<number>([claude.pid]);
  const below = [...(children.get(claude.pid) ?? [])];
  while (below.length > 0) {
    const info = below.pop()!;
    if (seen.has(info.pid)) {
      continue;
    }
    seen.add(info.pid);
    if (!info.zombie && !NOT_COMMANDS.has(info.name)) {
      return 'alive';
    }
    below.push(...(children.get(info.pid) ?? []));
  }
  return 'none';
}

// Never throws. A missing wrapper, missing Claude Code or failed probe gives unknown.
export async function commandProbe(root: number | undefined, options: { proc?: string; platform?: NodeJS.Platform } = {}): Promise<ProbeAnswer> {
  const proc = options.proc ?? ((options.platform ?? process.platform) === 'linux' ? '/proc' : undefined);
  if (root === undefined || proc === undefined) {
    return 'unknown';
  }
  try {
    return probeProcesses(await readProcesses(proc), root);
  } catch { // failed snapshot gives unknown
    return 'unknown';
  }
}

interface OpenCall {
  id: string;
  command: string;
  since: number;
}

function blocksOf(message: SDKMessage): Array<Record<string, unknown>> {
  if (message.type !== 'assistant' && message.type !== 'user') {
    return [];
  }
  const content = (message.message as { content?: unknown }).content;
  return Array.isArray(content) ? content.filter((block): block is Record<string, unknown> => block !== null && typeof block === 'object') : [];
}

// Feed SDK tool messages to see and call stop when the turn ends. onStall runs at most once.
export class ToolStallWatch {
  readonly #open = new Map<string, OpenCall>();
  readonly #afterMs: number;
  readonly #hardMs: number;
  readonly #probe: (root: number | undefined) => Promise<ProbeAnswer>;
  readonly #root: () => number | undefined;
  readonly #onStall: (stall: Stall) => void;
  readonly #timer: NodeJS.Timeout;
  readonly #now: () => number;
  #checking = false;
  #stopped = false;

  constructor(options: ToolStallOptions, root: () => number | undefined, onStall: (stall: Stall) => void, now: () => number = Date.now) {
    this.#afterMs = options.afterMs;
    this.#hardMs = options.hardMs ?? STALL_HARD_MS;
    this.#probe = options.probe ?? ((pid) => commandProbe(pid));
    this.#root = root;
    this.#onStall = onStall;
    this.#now = now;
    this.#timer = setInterval(() => void this.#check(), options.checkMs ?? STALL_CHECK_MS);
    this.#timer.unref();
  }

  see(message: SDKMessage): void {
    for (const block of blocksOf(message)) {
      if (message.type === 'assistant' && block.type === 'tool_use' && block.name === WATCHED_TOOL && typeof block.id === 'string') {
        const command = (block.input as { command?: unknown } | undefined)?.command;
        this.#open.set(block.id, { id: block.id, command: oneLineCommand(typeof command === 'string' ? command : ''), since: this.#now() });
      } else if (message.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        this.#open.delete(block.tool_use_id);
      }
    }
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
  }

  async #check(): Promise<void> {
    if (this.#stopped || this.#checking) {
      return;
    }
    const oldest = [...this.#open.values()].reduce<OpenCall | undefined>((first, call) => (first === undefined || call.since < first.since ? call : first), undefined);
    const openMs = oldest === undefined ? 0 : this.#now() - oldest.since;
    if (oldest === undefined || openMs <= this.#afterMs) {
      return;
    }
    let reason: StallReason | undefined;
    if (openMs > this.#hardMs) {
      reason = 'past_cap';
    } else {
      this.#checking = true;
      const answer = await this.#probe(this.#root()).catch((): ProbeAnswer => 'unknown');
      this.#checking = false;
      reason = answer === 'none' ? 'no_process' : undefined;
    }
    // The turn or call can end during the probe.
    if (reason === undefined || this.#stopped || !this.#open.has(oldest.id)) {
      return;
    }
    this.stop();
    this.#onStall({ tool: WATCHED_TOOL, command: oldest.command, openS: Math.round((this.#now() - oldest.since) / 1000), reason });
  }
}
