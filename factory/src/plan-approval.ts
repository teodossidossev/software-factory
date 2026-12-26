// Approve the saved Task revision by SHA-256. Serialize the read and receipt with Task writes
// in this process. A combined approval saves points before recording the approval.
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

export const SHA256 = /^[0-9a-f]{64}$/;

// Repeated approvals retain the time of the first receipt.
export interface PlanApproval {
  sha256: string;
  approved_at: string;
  recorded: boolean; // False if this revision was already approved.
}

export const RECEIPT_FAILED_MESSAGE = 'Points were saved. The plan approval could not be recorded. Read the saved revision and approve the plan again.';

// Pass the digest the user reviewed. A proposal ID also requires that digest.
// If the approval receipt fails after points are saved, the points stay on disk.
export function approvePlan(workspace: Workspace, ticket: string, history: TicketHistory, jobs: JobStore, expectedSha256?: string, proposalId?: string): Promise<PlanApproval> {
  if ((expectedSha256 !== undefined && !SHA256.test(expectedSha256)) || (proposalId !== undefined && !SHA256.test(proposalId))) {
    return Promise.reject(new FactoryError('bad_request', 'The sha256 and the proposal must be 64 lowercase hexadecimal digits.'));
  }
  if (proposalId !== undefined && expectedSha256 === undefined) {
    return Promise.reject(new FactoryError('bad_request', 'A proposal is approved only with the sha256 of the revision you reviewed.'));
  }
  return serialized(async () => {
    const text = await readTask(workspace, ticket);
    // Check the digest first so a replaced plan prompts Reload even if replaced by a skeleton.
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

export const PLAN_APPROVAL_REQUIRED = 'plan_approval_required';

// Use the workspace workflow without Task overrides. Pass content to check the claim's copy.
// When approval is required, refuse the claim if History cannot be read.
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

// Call inside serialized. Recompute the proposal against the current check before saving points.
async function writeProposal(workspace: Workspace, ticket: string, text: string, history: TicketHistory, jobs: JobStore, proposalId: string): Promise<string> {
  const record = await new CheckStore(dirname(jobs.root)).read(workspace.name, ticket, await currentCheckSha256(workspace, ticket, text));
  const proposal = proposalFor(record, text, proposalSource(text, ticket));
  if (proposal === undefined || proposal.points === null || proposal.proposal_id !== proposalId) {
    throw new FactoryError('task_changed', `${TASK_DIR}/${ticket}.md or its points estimate changed since you reviewed them; read them again before approving.`);
  }
  const { result } = await writeTaskSerialized(workspace, ticket, withPointsLine(text, proposal.points), jobs, {
    expectedSha256: taskSha256(text),
    record: (written) => history.append(workspace.name, ticket, { kind: 'edited', by: 'you', sha256: written }),
  });
  return result.sha256;
}
