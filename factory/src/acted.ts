// Who asked for what on a job: every accepted request of ACTED_COMMANDS leaves one acted event in the
// job's log, its command and its sender (EventRecord, src/job-events.ts). recordActed runs where the
// requests enter sf serve: the socket handler (src/ipc-handlers.ts) and the dashboard's posts
// (src/dashboard-posts.ts). What the factory does by itself leaves none: it calls the Execution
// directly, or names no sender (sf update's pause and resume).
import type { RequestSender } from './job-events.js';
import { type JobStore, now } from './jobs.js';

// The requests that leave an event: the commands by their socket names, and the dashboard's routes
// that mirror no command by their own. Not in it: the reads, the queue's and the plan's commands, and
// reset and archive, whose job is in the archive when they answer. So is that of Merged — archive
// (sf handed-done --merged, the route merged-archive), which has handed-done's name: both callers
// carry it out without recordActed.
export const ACTED_COMMANDS: ReadonlySet<string> = new Set([
  // The course of the job.
  'start', 'restart', 'pause', 'resume', 'abort',
  // Messages and answers.
  'say', 'quickfix', 'review', 'retry', 'accept', 'simplify', 'settle', 'decide', 'decision-resolve', 'screenshots-confirm',
  'last-review-send', 'last-review-dismiss',
  // Delivery.
  'approve', 'mr-create', 'mr-merge', 'mr-save', 'mr-reset', 'handover', 'takeback', 'handed-done',
]);

const isSender = (by: unknown): by is RequestSender => by === 'user' || by === 'chat';

// Carries out a request (run) and then writes its event, at the time the request came in, to the job
// that stands in the ticket's folder by then: the new one after a Start or a Restart. A refusal of run
// goes through and writes nothing; so does a request without a known sender, a command outside
// ACTED_COMMANDS and a ticket without a job. A failed write is one line on stderr: the answer stands.
export async function recordActed<T>(jobs: JobStore, request: { workspace: string; ticket: string; command: string; by: unknown }, run: () => Promise<T>): Promise<T> {
  const { workspace, ticket, command, by } = request;
  const ts = now();
  const result = await run();
  if (!isSender(by) || !ACTED_COMMANDS.has(command)) {
    return result;
  }
  try {
    const job = await jobs.read(workspace, ticket);
    if (job !== undefined) {
      await jobs.appendEvent(workspace, ticket, { ts, iteration: job.iteration, type: 'acted', command, by });
    }
  } catch (error) {
    console.error(`${workspace}/${ticket}: the ${command} request could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}
