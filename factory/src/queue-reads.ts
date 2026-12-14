// The reads one look at the run queue shares (RunQueue.view, and the dashboard's tickets payload
// around it): on top of the start screen's shared reads (src/setup-reads.ts: the job list and
// records, the registry, the workspaces, the Task files, the Task folders, the dependency states),
// each queued ticket's validated Task text, check digest and check records, its plan approval's
// workflow mode and its plan check policy are read once per look, every consumer awaiting the same
// promise, a failure too. A look makes one QueueReads and drops it after; a view without one makes
// its own.
//
// Only what a look shows reads through it: the scheduler's pass, its fresh dependency check, its
// locked look at the plan and approval and the job's claim read afresh, never through a QueueReads.
import type { Workspace } from './registry.js';
import { SetupReads } from './setup-reads.js';
import { checkTaskContent, readTask } from './task-file.js';

export { jobOf } from './setup-reads.js';

export class QueueReads extends SetupReads {
  // A Task file's text as readTask gives it (its folder, file, size and archive rules and
  // refusals), once per look: checked by readTask's content check on the build's shared read of the
  // file (taskVersion), the one the lists' display reads share.
  task(workspace: Workspace, ticket: string, archived = false): Promise<string> {
    return this.value(`checked:${workspace.workCheckout}:${ticket}:${archived}`, async () => {
      const text = (await this.taskVersion(workspace, ticket, archived)).bytes.toString('utf8');
      checkTaskContent(ticket, text);
      return text;
    });
  }
}

// What the plan checks, the plan approval and the check views take: a look's reads, or none (read afresh).
export type LookReads = QueueReads | undefined;

// The workspace through the look's reads (SetupReads.workspace), else resolved afresh.
export function lookWorkspace(reads: LookReads, name: string, resolve: (name: string) => Promise<Workspace>): Promise<Workspace> {
  return reads === undefined ? resolve(name) : reads.workspace(name, resolve);
}

// The Task text through the look's reads, else read afresh (readTask).
export function lookTask(reads: LookReads, workspace: Workspace, ticket: string, archived = false): Promise<string> {
  return reads === undefined ? readTask(workspace, ticket, archived) : reads.task(workspace, ticket, archived);
}
