// sf serve's daily timers: the morning digest's (src/digest-schedule.ts) and the daily worklog's
// (src/worklog-schedule.ts), with the Worklog service (src/worklog.ts) the socket handler and the
// dashboard share. start: a `proposing` day left by an earlier sf serve turns failed, then both
// timers tick; close: both stop, and a running proposal command is stopped.
import { DigestSchedule, type ScheduledDigests } from './digest-schedule.js';
import { Worklog } from './worklog.js';
import { WorklogSchedule } from './worklog-schedule.js';

export interface ServeTimersOptions {
  stateDir: string;
  configDir: string;
  digests: ScheduledDigests;
  // The Execution's exclusive lock: the worklog's settings write workspaces.json under it.
  exclusive: <T>(work: () => Promise<T>) => Promise<T>;
  // A worklog run started or ended, or a day changed: every page gets the setup data again.
  onChange: () => void;
}

export interface ServeTimers {
  worklog: Worklog;
  start(): void;
  close(): void;
}

export function serveTimers(options: ServeTimersOptions): ServeTimers {
  const digestSchedule = new DigestSchedule({ digests: options.digests, configDir: options.configDir });
  const worklog = new Worklog({ stateDir: options.stateDir, configDir: options.configDir, exclusive: options.exclusive, onChange: options.onChange });
  const worklogSchedule = new WorklogSchedule({ worklog, configDir: options.configDir });
  let closed = false;
  return {
    worklog,
    start() {
      digestSchedule.start();
      worklog.recoverInterrupted().catch((error: unknown) => console.error(error)).finally(() => {
        if (!closed) {
          worklogSchedule.start();
        }
      });
    },
    close() {
      closed = true;
      digestSchedule.close();
      worklogSchedule.close();
      worklog.close();
    },
  };
}
