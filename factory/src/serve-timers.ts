// Daily digest and worklog timers. Recover interrupted days before starting the worklog timer.
import { DigestSchedule, type ScheduledDigests } from './digest-schedule.js';
import { Worklog } from './worklog.js';
import { WorklogSchedule } from './worklog-schedule.js';

export interface ServeTimersOptions {
  stateDir: string;
  configDir: string;
  digests: ScheduledDigests;
  // Share the lock for workspaces.json so concurrent settings edits cannot overwrite each other.
  exclusive: <T>(work: () => Promise<T>) => Promise<T>;
  // Notify when worklog state changes.
  onChange: () => void;
  claudePath: string | undefined;
  model: string | undefined;
}

export interface ServeTimers {
  worklog: Worklog;
  start(): void;
  // Closing also aborts the active worklog proposal and Jira writes.
  close(): void;
}

export function serveTimers(options: ServeTimersOptions): ServeTimers {
  const digestSchedule = new DigestSchedule({ digests: options.digests, configDir: options.configDir });
  const worklog = new Worklog({
    stateDir: options.stateDir, configDir: options.configDir, exclusive: options.exclusive, onChange: options.onChange, claudePath: options.claudePath, model: options.model,
  });
  const worklogSchedule = new WorklogSchedule({ worklog, configDir: options.configDir });
  let closed = false;
  return {
    worklog,
    start() {
      digestSchedule.start();
      worklog.recoverInterrupted().catch((error: unknown) => console.error(error)).finally(() => {
        // Recovery can finish after close. Leave the worklog timer stopped in that case.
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
