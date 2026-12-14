// The user's approval of a planned ticket's plan: the saved Task file's revision, by its sha256,
// recorded as plan_approved by you in the ticket's history (src/ticket-history.ts). Both entry
// points, sf plan approve (with --sha256 from the coordinator's chat) and the planned ticket page's
// Approve plan, come here through Setup.approvePlan, which refuses a live job first. Under the Task
// file's own serialization (task-file.ts serialized): the file is read, its revision compared, the
// history read for an approval of that revision and the receipt appended, with no write of the file
// or other approval in between. A plan-only approval changes nothing in the Task file; a combined
// one (a proposal id: the Task check's numeric points proposal, src/task-check-output.ts) first
// writes the proposed `points:` line through the Task file writer, then approves that revision.
// checkPlanApproval reads it back for a new claim where the workspace's workflow requires approval.
import { dirname } from 'node:path';
import { FactoryError } from './errors.js';
import type { JobStore } from './jobs.js';
import { type LookReads, lookTask } from './queue-reads.js';
import type { Workspace } from './registry.js';
import { shared } from './setup-reads.js';
import { CheckStore, currentCheckSha256 } from './task-check.js';
import { proposalFor, proposalSource } from './task-check-output.js';
import { isDraft, readTask, serialized, TASK_DIR, taskSha256, withPointsLine, writeTaskSerialized } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';
import { loadWorkflow, WorkflowError } from './workflow.js';
import { approvalMode, type ApprovalMode } from './workflow-schema.js';

// A full sha256 as the page and sf plan approve send it: 64 lowercase hexadecimal digits.
export const SHA256 = /^[0-9a-f]{64}$/;

// The approval: the revision's sha256, the time of its first approval, and whether this call
// recorded it (false: approved before, the original time kept).
export interface PlanApproval {
  sha256: string;
  approved_at: string;
  recorded: boolean;
}

// What a combined approval answers when the points were written and the approval could not be recorded.
export const RECEIPT_FAILED_MESSAGE = 'Points were saved. The plan approval could not be recorded. Read the saved revision and approve the plan again.';

// Approves the active Task file of the ticket as it is saved now: a regular file of valid Task
// content (task_not_found, forbidden_path, invalid_content otherwise), written by the Context owner
// (a skeleton is task_draft). expectedSha256: the revision the user reviewed; another one on disk is
// task_changed, approved before or not, a skeleton included. A revision approved before answers its first time with
// recorded false; a new revision is recorded.
//
// proposalId (only with expectedSha256): the numeric points proposal the user agreed to. It must be
// the proposal that counts for this revision now: the check of its current check sha256 in the
// state directory of jobs, the Task still eligible and the id recomputed (proposalFor); else
// task_changed. The revision with the proposal's `points:` line is written through the Task file
// writer (refused while a job of the ticket runs), recorded as edited by you, then approved. A
// failed write approves nothing; an approval that cannot be recorded after the write is
// plan_approval_receipt_failed.
export function approvePlan(workspace: Workspace, ticket: string, history: TicketHistory, jobs: JobStore, expectedSha256?: string, proposalId?: string): Promise<PlanApproval> {
  if ((expectedSha256 !== undefined && !SHA256.test(expectedSha256)) || (proposalId !== undefined && !SHA256.test(proposalId))) {
    return Promise.reject(new FactoryError('bad_request', 'The sha256 and the proposal must be 64 lowercase hexadecimal digits.'));
  }
  if (proposalId !== undefined && expectedSha256 === undefined) {
    return Promise.reject(new FactoryError('bad_request', 'A proposal is approved only with the sha256 of the revision you reviewed.'));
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
    const approved = proposalId === undefined ? sha256 : await writeProposal(workspace, ticket, text, history, jobs, proposalId);
    try {
      const approvedAt = await history.approvedAt(workspace.name, ticket, approved);
      if (approvedAt !== undefined) {
        return { sha256: approved, approved_at: approvedAt, recorded: false };
      }
      const event = await history.appendLine(workspace.name, ticket, { kind: 'plan_approved', by: 'you', sha256: approved });
      return { sha256: approved, approved_at: event.ts, recorded: true };
    } catch (error) {
      if (proposalId === undefined) {
        throw error;
      }
      console.error(error);
      throw new FactoryError('plan_approval_receipt_failed', RECEIPT_FAILED_MESSAGE);
    }
  });
}

// The refusal of a new claim without the approval its workspace requires.
export const PLAN_APPROVAL_REQUIRED = 'plan_approval_required';

// The approval a new claim needs (Start, Restart, the queue's start, a canary), on both engines: the
// workspace's effective approval mode, read from its workflow without the Task's overrides (a
// workflow the loader refuses is invalid_content with its diagnostic). Advisory needs nothing. Required
// needs a recorded approval in the ticket's History of the exact Task text: content when given (the
// text the claim read), else the saved Task file (readTask, with its refusals). Without one, or with an
// older revision approved, plan_approval_required naming the command that approves this revision; a
// History that cannot be read is plan_approval_required too, saying so. Returns the mode. reads: a
// queue view's shared reads (src/queue-reads.ts), for the row a view shows only: the workspace's mode
// and the saved Task text are read once per look; a start, a force and the scheduler give none.
export async function checkPlanApproval(workspace: Workspace, ticket: string, configRoot: string, history: Pick<TicketHistory, 'approvedAt'>, content?: string, reads?: LookReads): Promise<ApprovalMode> {
  const mode = await shared(reads, `approval-mode:${workspace.name}`, async () => approvalMode((await loadWorkflow(workspace.name, configRoot).catch((error: unknown) => {
    throw error instanceof WorkflowError ? new FactoryError('invalid_content', error.message) : error;
  })).workflow));
  if (mode !== 'required') {
    return mode;
  }
  const sha256 = taskSha256(content ?? (await lookTask(reads, workspace, ticket)));
  const command = `sf plan approve ${workspace.name} ${ticket} --sha256 ${sha256}`;
  let approvedAt: string | undefined;
  try {
    approvedAt = await history.approvedAt(workspace.name, ticket, sha256);
  } catch (error) {
    const code = error instanceof FactoryError ? error.code : (error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new FactoryError(PLAN_APPROVAL_REQUIRED, `${workspace.name}/${ticket}'s History could not be read (${code}), so the approval the workspace requires is unknown. Once it reads, approve the saved revision if needed: ${command}`);
  }
  if (approvedAt === undefined) {
    throw new FactoryError(PLAN_APPROVAL_REQUIRED, `${workspace.name} requires plan approval: the saved revision of ${TASK_DIR}/${ticket}.md is not approved. Review it, then run: ${command}`);
  }
  return mode;
}

// The combined approval's write, inside serialized: the proposal that counts for text now must be
// numeric with proposalId (task_changed otherwise); text with its points line is written over the
// revision read, recorded as edited by you. The sha256 written.
async function writeProposal(workspace: Workspace, ticket: string, text: string, history: TicketHistory, jobs: JobStore, proposalId: string): Promise<string> {
  const stateRoot = dirname(jobs.root);
  const record = await new CheckStore(stateRoot).read(workspace.name, ticket, await currentCheckSha256(workspace, ticket, text));
  const proposal = proposalFor(record, text, await proposalSource(workspace.name, stateRoot, text, ticket));
  if (proposal === undefined || proposal.points === null || proposal.proposal_id !== proposalId) {
    throw new FactoryError('task_changed', `${TASK_DIR}/${ticket}.md or its points estimate changed since you reviewed them; read them again before approving.`);
  }
  const { result } = await writeTaskSerialized(workspace, ticket, withPointsLine(text, proposal.points), jobs, {
    expectedSha256: taskSha256(text),
    record: (written) => history.append(workspace.name, ticket, { kind: 'edited', by: 'you', sha256: written }),
  });
  return result.sha256;
}
