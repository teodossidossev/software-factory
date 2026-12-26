// Resource checks gate new queue starts. Unreadable metrics leave other checks to decide.
import { existsSync } from 'node:fs';
import { readFile, stat, statfs } from 'node:fs/promises';
import { availableParallelism, freemem, loadavg } from 'node:os';
import { dirname } from 'node:path';
import type { TicketRef } from './task-file.js';

export type FreeSpace = (path: string) => Promise<{ device: number; free: number; total: number }>;

// Use the nearest existing parent and report bytes available to an unprivileged user.
export const freeSpace: FreeSpace = async (path) => {
  let existing = path;
  while (!existsSync(existing) && dirname(existing) !== existing) {
    existing = dirname(existing);
  }
  const [fs, info] = await Promise.all([statfs(existing), stat(existing)]);
  return { device: info.dev, free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
};

// Thresholds labeled GB use powers of 1024.
export const GB = 1024 ** 3;
export const DEFAULT_QUEUE_MIN_MEMORY_GB = 6;
export const DEFAULT_QUEUE_MIN_DISK_GB = 15;
export const RESOURCE_RECHECK_MS = 60_000;

export function defaultQueueMaxLoad(): number {
  return 1.5 * availableParallelism();
}

// Omitted thresholds use defaults. Zero disables the metric and its read.
export interface QueueResourceSettings {
  stateDir: string;
  maxLoad?: number | undefined;
  minMemoryGb?: number | undefined;
  minDiskGb?: number | undefined;
}

export interface ResourceInputs {
  platform?: NodeJS.Platform;
  readMeminfo?: () => Promise<string>;
  freemem?: () => number;
  loadavg?: () => number[];
  freeSpace?: FreeSpace;
}

export const RESOURCE_METRICS = ['load', 'memory', 'disk'] as const;
export type ResourceMetric = (typeof RESOURCE_METRICS)[number];

// Use load, memory, disk order to pick the first breach and list unreadable metrics.
export interface ResourceSample {
  breach: string | null;
  unreadable: ResourceMetric[];
}
export type QueueResourceCheck = () => Promise<ResourceSample>;

const readable = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function memAvailable(text: string): number | undefined {
  const match = /^MemAvailable:[ \t]*(\S+)[ \t]+kB[ \t]*$/m.exec(text);
  return match === null ? undefined : Number(match[1]) * 1024;
}

export function createQueueResourceCheck(settings: QueueResourceSettings, inputs: ResourceInputs = {}): QueueResourceCheck {
  const platform = inputs.platform ?? process.platform;
  const readMeminfo = inputs.readMeminfo ?? (() => readFile('/proc/meminfo', 'utf8'));
  const free = inputs.freemem ?? freemem;
  const load = inputs.loadavg ?? loadavg;
  const space = inputs.freeSpace ?? freeSpace;
  const metrics: { name: ResourceMetric; threshold: number; read: () => Promise<unknown> | unknown; breach: (value: number, threshold: number) => string | null }[] = [
    {
      name: 'load', threshold: settings.maxLoad ?? defaultQueueMaxLoad(), read: () => load()[1],
      breach: (value, threshold) => (value > threshold ? `load ${value.toFixed(1)} over ${String(threshold)}` : null),
    },
    {
      name: 'memory', threshold: settings.minMemoryGb ?? DEFAULT_QUEUE_MIN_MEMORY_GB,
      read: async () => {
        const bytes = platform === 'linux' ? memAvailable(await readMeminfo()) : free();
        return readable(bytes) ? bytes / GB : undefined;
      },
      breach: (value, threshold) => (value < threshold ? `memory ${value.toFixed(1)} GB under ${String(threshold)}` : null),
    },
    {
      name: 'disk', threshold: settings.minDiskGb ?? DEFAULT_QUEUE_MIN_DISK_GB,
      read: async () => {
        const bytes = (await space(settings.stateDir)).free;
        return readable(bytes) ? bytes / GB : undefined;
      },
      breach: (value, threshold) => (value < threshold ? `disk ${value.toFixed(1)} GB under ${String(threshold)} GB` : null),
    },
  ];
  return async () => {
    const enabled = metrics.filter((metric) => metric.threshold > 0);
    // Start each read in a promise so a synchronous throw counts as unreadable too.
    const readings = await Promise.all(enabled.map((metric) => Promise.resolve().then(metric.read).then((value) => (readable(value) ? value : undefined), () => undefined)));
    let breach: string | null = null;
    const unreadable: ResourceMetric[] = [];
    for (const [index, metric] of enabled.entries()) {
      const value = readings[index];
      if (value === undefined) {
        unreadable.push(metric.name);
      } else {
        breach ??= metric.breach(value, metric.threshold);
      }
    }
    return { breach, unreadable };
  };
}

export type ResourceGateOutcome = 'allow' | 'blocked' | 'stopped';

export interface QueueResourceGateOptions {
  check?: QueueResourceCheck | undefined;
  schedule: () => void;
  // Tell the gate whether shutdown or a factory update forbids starting a job.
  stopped: () => boolean;
  // Must not throw. Called after a pass changes the queue or gate state.
  onChange: () => void;
  recheckMs?: number;
}

const refText = (ref: TicketRef): string => `${ref.workspace}/${ref.ticket}`;

// Wrap each serialized queue pass in runPass before sampling tickets.
export class QueueResourceGate {
  readonly #check: QueueResourceCheck | undefined;
  readonly #schedule: () => void;
  readonly #stopped: () => boolean;
  readonly #onChange: () => void;
  readonly #recheckMs: number;
  #blocked: { ref: TicketRef; reason: string } | null = null;
  #found: { ref: TicketRef; reason: string } | null = null;
  #unreadable: ResourceMetric[] = [];
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(options: QueueResourceGateOptions) {
    this.#check = options.check;
    this.#schedule = options.schedule;
    this.#stopped = options.stopped;
    this.#onChange = options.onChange;
    this.#recheckMs = options.recheckMs ?? RESOURCE_RECHECK_MS;
  }

  // The pass returns whether it changed the queue. Keep an existing wake-up so repeated passes
  // cannot delay the resample.
  async runPass(pass: () => Promise<boolean>): Promise<void> {
    const before = this.#key();
    this.#found = null;
    let changed = false;
    try {
      changed = await pass();
    } finally {
      const found = this.#found;
      this.#found = null;
      this.#blocked = found;
      if (found === null || this.#closed) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
      } else if (this.#timer === undefined) {
        this.#timer = setTimeout(() => {
          this.#timer = undefined;
          this.#schedule();
        }, this.#recheckMs);
        this.#timer.unref();
      }
      if (changed || this.#key() !== before) {
        this.#onChange();
      }
    }
  }

  // Discard a sample if the queue closes or updates while the read is in flight.
  async check(ref: TicketRef): Promise<ResourceGateOutcome> {
    if (this.#check === undefined) {
      return 'allow';
    }
    const sample = await this.#check();
    if (this.#closed || this.#stopped()) {
      return 'stopped';
    }
    this.#unreadable = sample.unreadable;
    if (sample.breach === null) {
      return 'allow';
    }
    this.#found = { ref: { workspace: ref.workspace, ticket: ref.ticket }, reason: sample.breach };
    return 'blocked';
  }

  // Show a breach only if the next ticket could otherwise start. Always show unreadable metrics.
  view(next: TicketRef | null, visible: boolean): { next_text?: string; resource_blocked?: true } {
    const notes = this.#unreadable.map((metric) => `; ${metric} unreadable`).join('');
    const blocked = this.#blocked;
    if (blocked !== null && visible && next !== null && refText(blocked.ref) === refText(next)) {
      return { next_text: `${refText(blocked.ref)} waits for a calm machine: ${blocked.reason}${notes}`, resource_blocked: true };
    }
    return notes === '' ? {} : { next_text: `${next === null ? 'nothing ready' : refText(next)}${notes}` };
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #key(): string {
    return JSON.stringify([this.#blocked, this.#unreadable]);
  }
}
