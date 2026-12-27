// The acted event records the known sender of a successful action in ACTED_COMMANDS.
import type { RequestSender } from './job-events.js';
import { type JobStore, now } from './jobs.js';

// Merged — archive skips recording because the ticket may already point to another job.
export const ACTED_COMMANDS: ReadonlySet<string> = new Set([
  'start', 'restart', 'pause', 'resume', 'abort',
  'say', 'quickfix', 'review', 'retry', 'answer', 'accept', 'simplify', 'settle', 'decide', 'decision-resolve', 'screenshots-confirm',
  'last-review-send', 'last-review-dismiss',
  'approve', 'mr-create', 'mr-merge', 'mr-save', 'mr-reset', 'handover', 'takeback', 'handed-done',
]);

const isSender = (by: unknown): by is RequestSender => by === 'user' || by === 'chat';

// Record the request time on the job present after the action, which Start or Restart can replace.
// A log failure leaves the successful reply intact.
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
