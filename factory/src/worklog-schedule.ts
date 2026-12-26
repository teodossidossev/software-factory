// Schedules worklog proposals from the current registry at each tick.
// Runs on weekdays at or after the first digest time, regardless of weekdays_only.
// When off, record the switch only in existing metadata so enablement can reset the catch-up date.
import { atTime, TICK_MS } from './digest-schedule.js';
import { FactoryError } from './errors.js';
import { configDir as defaultConfigDir, digestSettings, loadRegistry, worklogSettings } from './registry.js';
import { dateOf, isWorkday, localDate, workdayBefore, type WorklogStore } from './worklog-store.js';

export const CATCH_UP_WORKDAYS = 10;

export interface ScheduledWorklog {
  readonly store: WorklogStore;
  readonly running: boolean;
  recoverInterrupted(): Promise<string[]>;
  // Return null if the day has a record. Check and claim together so a manual run cannot slip in.
  startNew(date: string): Promise<unknown>;
}

export interface WorklogScheduleOptions {
  worklog: ScheduledWorklog;
  configDir?: string;
  now?: () => Date;
  intervalMs?: number;
}

// Start at the workday before enablement or the catch-up limit, whichever is later.
// End at the previous workday.
export function candidateDays(now: Date, onSince: string): string[] {
  const since = dateOf(onSince) ?? now;
  const first = new Date(Math.max(workdayBefore(since).getTime(), workdayBefore(now, CATCH_UP_WORKDAYS).getTime()));
  const last = workdayBefore(now);
  const days: string[] = [];
  for (let day = first; day.getTime() <= last.getTime(); day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
    if (isWorkday(day)) {
      days.push(localDate(day));
    }
  }
  return days;
}

export class WorklogSchedule {
  readonly #worklog: ScheduledWorklog;
  readonly #configDir: string;
  readonly #now: () => Date;
  readonly #intervalMs: number;
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;

  constructor(options: WorklogScheduleOptions) {
    this.#worklog = options.worklog;
    this.#configDir = options.configDir ?? defaultConfigDir();
    this.#now = options.now ?? (() => new Date());
    this.#intervalMs = options.intervalMs ?? TICK_MS;
  }

  // Returns the date started or null. Never throws.
  async tick(): Promise<string | null> {
    if (this.#ticking) {
      return null;
    }
    this.#ticking = true;
    try {
      const now = this.#now();
      const registry = await loadRegistry(this.#configDir);
      const store = this.#worklog.store;
      const on = worklogSettings(registry).on;
      const meta = await store.serial(async () => {
        const stored = await store.readMeta();
        if (!on) {
          if (stored !== undefined && !stored.seen_off) {
            await store.writeMeta({ ...stored, seen_off: true });
          }
          return undefined;
        }
        if (stored !== undefined && !stored.seen_off) {
          return stored;
        }
        const fresh = { on_since: localDate(now), seen_off: false };
        await store.writeMeta(fresh);
        return fresh;
      });
      if (meta === undefined) {
        return null;
      }
      await this.#worklog.recoverInterrupted();
      await store.serial(() => store.prune(now));
      const earliest = digestSettings(registry).times[0]!;
      if (!isWorkday(now) || now.getTime() < atTime(now, earliest).getTime() || this.#worklog.running) {
        return null;
      }
      const recorded = new Set(await store.dates());
      const date = candidateDays(now, meta.on_since).find((day) => !recorded.has(day));
      if (date === undefined) {
        return null;
      }
      return (await this.#worklog.startNew(date)) === null ? null : date;
    } catch (error) {
      // A manual run may claim the service after the running check. Retry on the next tick.
      if (error instanceof FactoryError && error.code === 'run_busy') {
        return null;
      }
      console.error(error);
      return null;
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
