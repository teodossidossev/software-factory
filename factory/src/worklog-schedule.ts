// The daily worklog's timer in sf serve: a check at start and every 60 s, which rereads
// workspaces.json. Off (no `worklog` block, or "on": false): it does nothing but mark an existing
// worklog/meta.json seen_off, so nothing is ever written without the block. On: a tick sets the
// switch-on date (meta.json on_since, today) when there is no meta.json or it was seen off, turns a
// `proposing` day without a run into `failed` ("interrupted"), prunes the old closed days and, on a
// working day (Monday to Friday, whatever the digest's weekdays_only) at or after the earliest of
// the digest's times, starts the run of the oldest candidate day without a record. The candidate
// days are the working days from the later of the working day before the switch-on date and the
// 10th working day before today, up to the previous working day. One run at a time; a tick never
// throws.
import { atTime, TICK_MS } from './digest-schedule.js';
import { FactoryError } from './errors.js';
import { configDir as defaultConfigDir, digestSettings, loadRegistry, worklogSettings } from './registry.js';
import { dateOf, isWorkday, localDate, workdayBefore, type WorklogStore } from './worklog-store.js';

// How many working days back the catch-up reaches.
export const CATCH_UP_WORKDAYS = 10;

// What the timer needs of the Worklog service (src/worklog.ts).
export interface ScheduledWorklog {
  readonly store: WorklogStore;
  readonly running: boolean;
  recoverInterrupted(): Promise<string[]>;
  // Starts the date's run only while it has no record (checked with the write that claims it); null when it has one.
  startNew(date: string): Promise<unknown>;
}

export interface WorklogScheduleOptions {
  worklog: ScheduledWorklog;
  configDir?: string;
  now?: () => Date;
  intervalMs?: number;
}

// The candidate days, oldest first (YYYY-MM-DD): the working days from the later of the working
// day before onSince and the CATCH_UP_WORKDAYS-th working day before now, to the working day before now.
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

  // One check; the date whose run it started, or null. Never throws.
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
      // A run by hand may have recorded the day since: then nothing starts.
      return (await this.#worklog.startNew(date)) === null ? null : date;
    } catch (error) {
      // A run started by hand since the check above: the next tick tries again.
      if (error instanceof FactoryError && error.code === 'run_busy') {
        return null;
      }
      console.error(error);
      return null;
    } finally {
      this.#ticking = false;
    }
  }

  // The check now, then every interval.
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
