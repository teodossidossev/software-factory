// Schedules the morning digest from the registry, read on each tick.
// After sleep or a late start, consider only today's most recent due slot.
// A manual run does not fill a slot.
import { configDir as defaultConfigDir, digestSettings, loadRegistry, type Registry, workspaceDigest } from './registry.js';

export const TICK_MS = 60_000;

export interface ScheduledDigests {
  readonly running: boolean;
  scheduledSince(since: Date): Promise<boolean>;
  start(trigger: 'scheduled'): unknown;
}

export interface DigestScheduleOptions {
  digests: ScheduledDigests;
  configDir?: string;
  now?: () => Date;
  intervalMs?: number;
}

const pad = (value: number): string => String(value).padStart(2, '0');
const slotKey = (slot: Date): string => `${slot.getFullYear()}-${slot.getMonth() + 1}-${slot.getDate()} ${pad(slot.getHours())}:${pad(slot.getMinutes())}`;

export function digestFollowed(registry: Registry): boolean {
  return Object.values(registry.workspaces).some((entry) => workspaceDigest(entry).track || workspaceDigest(entry).my_work);
}

// Interpret HH:MM on the local calendar day.
export function atTime(date: Date, time: string): Date {
  const [hours, minutes] = time.split(':').map(Number) as [number, number];
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hours, minutes);
}

export function dueSlot(registry: Registry, now: Date): Date | null {
  if (!digestFollowed(registry)) {
    return null;
  }
  const settings = digestSettings(registry);
  if (settings.weekdays_only && (now.getDay() === 0 || now.getDay() === 6)) {
    return null;
  }
  const passed = settings.times.map((time) => atTime(now, time)).filter((slot) => slot.getTime() <= now.getTime());
  return passed.at(-1) ?? null;
}

export class DigestSchedule {
  readonly #digests: ScheduledDigests;
  readonly #configDir: string;
  readonly #now: () => Date;
  readonly #intervalMs: number;
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;
  // Remember the slot in memory so a run that leaves no record does not restart on every tick.
  #started: string | null = null;

  constructor(options: DigestScheduleOptions) {
    this.#digests = options.digests;
    this.#configDir = options.configDir ?? defaultConfigDir();
    this.#now = options.now ?? (() => new Date());
    this.#intervalMs = options.intervalMs ?? TICK_MS;
  }

  // Returns true only if it started a run. Errors are logged and return false.
  async tick(): Promise<boolean> {
    if (this.#ticking) {
      return false;
    }
    this.#ticking = true;
    try {
      const now = this.#now();
      const registry = await loadRegistry(this.#configDir);
      const slot = dueSlot(registry, now);
      if (slot === null || this.#started === slotKey(slot) || this.#digests.running) {
        return false;
      }
      if (await this.#digests.scheduledSince(slot)) {
        return false;
      }
      this.#digests.start('scheduled');
      this.#started = slotKey(slot);
      return true;
    } catch (error) {
      console.error(error);
      return false;
    } finally {
      this.#ticking = false;
    }
  }

  start(): void {
    void this.tick();
    this.#timer = setInterval(() => void this.tick(), this.#intervalMs);
    this.#timer.unref();
  }

  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
