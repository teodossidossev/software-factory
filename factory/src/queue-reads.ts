// Share one promise per read within a queue view, including failures. Scheduling and claims
// read afresh so a view cannot supply stale Task text to a start decision.
import type { Workspace } from './registry.js';
import { SetupReads } from './setup-reads.js';
import { checkTaskContent, readTask } from './task-file.js';

export { jobOf } from './setup-reads.js';

export class QueueReads extends SetupReads {
  // Validate the same Task bytes the setup view uses for display.
  task(workspace: Workspace, ticket: string, archived = false): Promise<string> {
    return this.value(`checked:${workspace.workCheckout}:${ticket}:${archived}`, async () => {
      const text = (await this.taskVersion(workspace, ticket, archived)).bytes.toString('utf8');
      checkTaskContent(ticket, text);
      return text;
    });
  }
}

export type LookReads = QueueReads | undefined;

export function lookWorkspace(reads: LookReads, name: string, resolve: (name: string) => Promise<Workspace>): Promise<Workspace> {
  return reads === undefined ? resolve(name) : reads.workspace(name, resolve);
}

export function lookTask(reads: LookReads, workspace: Workspace, ticket: string, archived = false): Promise<string> {
  return reads === undefined ? readTask(workspace, ticket, archived) : reads.task(workspace, ticket, archived);
}
