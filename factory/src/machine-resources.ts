// The machine's resources as the run queue's starts see them: the load, the available memory and
// the free space of the state directory's file system, each against a threshold (SF_QUEUE_MAX_LOAD,
// SF_QUEUE_MIN_MEMORY_GB, SF_QUEUE_MIN_DISK_GB; 0 turns a metric off, its reading too). While one is
// breached, the queue starts no ticket of any workspace (QueueResourceGate) and looks again every
// minute. A metric that cannot be read never blocks: the queue decides on the others and says which
// one it could not read. Starts by hand, running jobs and the resumes at a usage limit's reset do
// not wait.
import { existsSync } from 'node:fs';
import { readFile, stat, statfs } from 'node:fs/promises';
import { availableParallelism, freemem, loadavg } from 'node:os';
import { dirname } from 'node:path';
import type { TicketRef } from './task-file.js';

export type FreeSpace = (path: string) => Promise<{ device: number; free: number; total: number }>;

// The file system of path (of its nearest existing parent when it does not exist yet): its device,
// the bytes available to an unprivileged user (bavail * bsize) and its size.
export const freeSpace: FreeSpace = async (path) => {
  let existing = path;
  while (!existsSync(existing) && dirname(existing) !== existing) {
    existing = dirname(existing);
  }
  const [fs, info] = await Promise.all([statfs(existing), stat(existing)]);
  return { device: info.dev, free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
};

// Bytes in a GB, for the memory and disk thresholds.
export const GB = 1024 ** 3;
export const DEFAULT_QUEUE_MIN_MEMORY_GB = 6;
export const DEFAULT_QUEUE_MIN_DISK_GB = 15;
// How often the queue looks again while the machine is busy.
export const RESOURCE_RECHECK_MS = 60_000;

// SF_QUEUE_MAX_LOAD's default: 1.5 times the CPUs this process may use.
export function defaultQueueMaxLoad(): number {
  return 1.5 * availableParallelism();
}

// The thresholds; an absent one takes its default (a Config made by hand has none).
export interface QueueResourceSettings {
  stateDir: string;
  maxLoad?: number | undefined;
  minMemoryGb?: number | undefined;
  minDiskGb?: number | undefined;
}

// Where the readings come from; node:os, /proc/meminfo and freeSpace by default (tests inject them).
export interface ResourceInputs {
  platform?: NodeJS.Platform;
  readMeminfo?: () => Promise<string>;
  freemem?: () => number;
  loadavg?: () => number[];
  freeSpace?: FreeSpace;
}

export const RESOURCE_METRICS = ['load', 'memory', 'disk'] as const;
export type ResourceMetric = (typeof RESOURCE_METRICS)[number];

// One sample: the first breach in load, memory, disk order (its reason, such as "memory 4.1 GB
// under 6"; null without one) and every enabled metric that could not be read, in the same order.
export interface ResourceSample {
  breach: string | null;
  unreadable: ResourceMetric[];
}
export type QueueResourceCheck = () => Promise<ResourceSample>;

// A reading counts when it is a finite number of zero or more; anything else is unreadable.
const readable = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// MemAvailable of /proc/meminfo, in bytes; undefined when the file has none.
function memAvailable(text: string): number | undefined {
  const match = /^MemAvailable:[ \t]*(\S+)[ \t]+kB[ \t]*$/m.exec(text);
  return match === null ? undefined : Number(match[1]) * 1024;
}

// The sampler of the queue's resource gate: each enabled metric read (in parallel), compared
// unrounded with its threshold; a read that fails or gives no finite reading of zero or more is
// unreadable. The readings are shown to one decimal, the thresholds as given.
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
    // A read that throws, even before its first await, is unreadable like one that rejects.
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
  // The sampler; without it every start is allowed and the gate shows nothing.
  check?: QueueResourceCheck | undefined;
  // Asks the queue for a pass (the wake-up).
  schedule: () => void;
  // Whether starts must stop now: the queue closed or the factory being updated.
  stopped: () => boolean;
  // Told after a pass that changed the queue (the pass says so) or the gate's text; never throws.
  onChange: () => void;
  recheckMs?: number;
}

const refText = (ref: TicketRef): string => `${ref.workspace}/${ref.ticket}`;

// The run queue's resource gate: the ticket a breach blocks with its reason, the unreadable metrics
// of the latest sample and one timer that wakes the queue a minute after a pass found a breach.
// Passes run one at a time (the queue's chain); runPass wraps each.
export class QueueResourceGate {
  readonly #check: QueueResourceCheck | undefined;
  readonly #schedule: () => void;
  readonly #stopped: () => boolean;
  readonly #onChange: () => void;
  readonly #recheckMs: number;
  #blocked: { ref: TicketRef; reason: string } | null = null;
  // The breach the running pass found; null until it finds one.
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

  // Runs one pass (it returns whether it changed the queue), then, however it ends, sets the gate
  // by what it found: a breach blocks its ticket and arms the wake-up unless one is pending; none
  // clears the block and the wake-up. onChange when the pass changed the queue or the gate's state
  // changed.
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

  // Samples the machine for a ticket about to start: allow, blocked (a breach: nothing starts in this
  // pass) or stopped (the queue closed or the update marker appeared during the sample: nothing is
  // claimed and the sample is dropped). Only a published sample replaces the unreadable metrics.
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

  // The queue's next line: the breach while it blocks next and visible (a slot free, the queue not
  // held, parked, updating or closed), else next or "nothing ready", each with "; <metric>
  // unreadable" for the latest sample's unreadable metrics; nothing without either.
  view(next: TicketRef | null, visible: boolean): { next_text?: string; resource_blocked?: true } {
    const notes = this.#unreadable.map((metric) => `; ${metric} unreadable`).join('');
    const blocked = this.#blocked;
    if (blocked !== null && visible && next !== null && refText(blocked.ref) === refText(next)) {
      return { next_text: `${refText(blocked.ref)} waits for a calm machine: ${blocked.reason}${notes}`, resource_blocked: true };
    }
    return notes === '' ? {} : { next_text: `${next === null ? 'nothing ready' : refText(next)}${notes}` };
  }

  // The wake-up goes, and no pending sample arms it again.
  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  // What the gate's words depend on, for runPass's comparison: the block and the unreadable metrics.
  #key(): string {
    return JSON.stringify([this.#blocked, this.#unreadable]);
  }
}
