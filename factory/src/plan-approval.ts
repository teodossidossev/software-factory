// The user's approval of a planned ticket's plan: the saved Task file's revision, by its sha256,
// recorded as plan_approved by you in the ticket's history (src/ticket-history.ts). Both entry
// points, sf plan approve (with --sha256 from the coordinator's chat) and the planned ticket page's
// Approve plan, come here through Setup.approvePlan, which refuses a live job first. Under the Task
// file's own serialization (task-file.ts serialized): the file is read, its revision compared, the
// history read for an approval of that revision and the receipt appended, with no write of the file
// or other approval in between. Nothing in the Task file changes.
import { FactoryError } from './errors.js';
import type { Workspace } from './registry.js';
import { isDraft, readTask, serialized, TASK_DIR, taskSha256 } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';

// A full sha256 as the page and sf plan approve send it: 64 lowercase hexadecimal digits.
export const SHA256 = /^[0-9a-f]{64}$/;

// The approval: the revision's sha256, the time of its first approval, and whether this call
// recorded it (false: approved before, the original time kept).
export interface PlanApproval {
  sha256: string;
  approved_at: string;
  recorded: boolean;
}

// Approves the active Task file of the ticket as it is saved now: a regular file of valid Task
// content (task_not_found, forbidden_path, invalid_content otherwise), written by the Context owner
// (a skeleton is task_draft). expectedSha256: the revision the user reviewed; another one on disk is
// task_changed, approved before or not, a skeleton included. A revision approved before answers its first time with
// recorded false; a new revision is recorded.
export function approvePlan(workspace: Workspace, ticket: string, history: TicketHistory, expectedSha256?: string): Promise<PlanApproval> {
  if (expectedSha256 !== undefined && !SHA256.test(expectedSha256)) {
    return Promise.reject(new FactoryError('bad_request', 'The sha256 must be 64 lowercase hexadecimal digits.'));
  }
  return serialized(async () => {
    const text = await readTask(workspace, ticket);
    // The revision first: a reviewed revision replaced by a skeleton is stale (task_changed), so the
    // page offers its Reload; only the skeleton's own sha256, or none, is task_draft.
    const sha256 = taskSha256(text);
    if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
      throw new FactoryError('task_changed', `${TASK_DIR}/${ticket}.md changed since the revision you reviewed; read it again before approving.`);
    }
    if (isDraft(text)) {
      throw new FactoryError('task_draft', `${TASK_DIR}/${ticket}.md is still the skeleton: the Context owner writes the Task first; there is no plan to approve.`);
    }
    const approvedAt = await history.approvedAt(workspace.name, ticket, sha256);
    if (approvedAt !== undefined) {
      return { sha256, approved_at: approvedAt, recorded: false };
    }
    const event = await history.appendLine(workspace.name, ticket, { kind: 'plan_approved', by: 'you', sha256 });
    return { sha256, approved_at: event.ts, recorded: true };
  });
}
