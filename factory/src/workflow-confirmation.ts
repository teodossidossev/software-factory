// Reads frozen decision batches and manual follow-ups from a run's verified checkpoint.
// See ADR 0006, Decision modes, batches and the arbiter.
import { lstat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { type Job, type JobStore, oldRun, TERMINAL_STATES } from './jobs.js';
import { type Scrub, safeReason } from './review-results.js';
import { currentProposal, settlementVerified } from './workflow-arbiter.js';
import { checkpointRedactor, WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { type BatchAnswer, type DecisionBatchMember, evidenceIntact, insideJob, URGENT_CATEGORIES, type WorkflowDecisionBatchV1 } from './workflow-decision-records.js';
import { canonical } from './workflow-snapshot.js';

export interface WorkflowDecisionBatchReceipt {
  batch_id: string;
  answer: BatchAnswer;
  // UTC ISO 8601.
  answered_at: string;
}

export type BatchDisposition = 'pending' | 'yes' | 'no' | 'manual' | 'stale';

export interface WorkflowDecisionBatchView {
  // <workspace>/<ticket>@<batch ID>.
  selector: string;
  kind: WorkflowDecisionBatchV1['kind'];
  disposition: BatchDisposition;
  // The action ID is workflow-local. A missing offer gives a null handler.
  proposals: Array<{ request_id: string; head: string | null; action: string; handler: string | null; reason: string; payload: unknown }>;
  receipt: WorkflowDecisionBatchReceipt | null;
}

export interface WorkflowConfirmationView {
  batches: WorkflowDecisionBatchView[];
  // Correction IDs.
  manual_follow_up: string[];
}

const LEDGER_FILE = 'ledger.json';

export const batchSelector = (batch: Pick<WorkflowDecisionBatchV1, 'workspace' | 'ticket' | 'id'>): string => `${batch.workspace}/${batch.ticket}@${batch.id}`;

export const batchReceipt = (batch: WorkflowDecisionBatchV1): WorkflowDecisionBatchReceipt | null =>
  (batch.receipt === null ? null : { batch_id: batch.id, answer: batch.receipt.answer, answered_at: batch.receipt.answered_at });

// Choose the lowest unresolved urgent request ID. It stays unresolved until consumed,
// even if its proposal is declined or stale.
export const firstUrgent = (checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>): string | undefined =>
  Object.values(checkpoint.decision_requests ?? {}).filter((entry) => entry.consumed === null && URGENT_CATEGORIES.includes(entry.request.category)).map((entry) => entry.request.id).sort()[0];

const urgentPending =(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>): boolean => firstUrgent(checkpoint) !== undefined;

// Only the first unresolved urgent request can take a batch answer. Ordinary batches wait.
export const batchOpen = (batch: Pick<WorkflowDecisionBatchV1, 'kind' | 'members'>, checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>): boolean =>
  (batch.kind === 'ordinary' ? !urgentPending(checkpoint) : batch.members[0]!.request_id === firstUrgent(checkpoint));

export function memberCurrent(member: DecisionBatchMember, checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests' | 'arbitrations'>): boolean {
  const entry = checkpoint.decision_requests?.[member.request_id];
  const proposal = entry === undefined ? undefined : currentProposal(entry, checkpoint.arbitrations?.[member.request_id]);
  return entry !== undefined && entry.consumed === null && entry.head === member.head && proposal !== undefined
    && canonical(proposal) === canonical({ action: member.action, payload: member.payload, reason: member.reason });
}

// List the latest user corrections to applied reviewer disputes that got no follow-up request.
export function manualFollowUps(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>): string[] {
  const requests = Object.values(checkpoint.decision_requests ?? {});
  const offered = new Set(requests.flatMap((entry) => (entry.request.cause.kind === 'follow_up' ? [entry.request.cause.correction] : [])));
  return requests.flatMap((entry) => {
    const consumedAt = entry.resolutions.findIndex((each) => each.id === entry.consumed);
    const latest = entry.resolutions.at(-1);
    const corrected = entry.request.category === 'reviewer_dispute' && entry.request.cause.kind === 'dispute' && entry.continued && consumedAt >= 0 && consumedAt < entry.resolutions.length - 1;
    return corrected && latest !== undefined && latest.actor === 'user' && !offered.has(latest.id) ? [latest.id] : [];
  });
}

const handlerOf = (member: DecisionBatchMember, checkpoint: WorkflowCheckpointV1): string | null =>
  checkpoint.decision_requests?.[member.request_id]?.request.offers.find((offer) => offer.action === member.action)?.handler ?? null;

// Treat an unreadable ledger as empty so an unverified settlement cannot stay pending.
async function dispositionOf(jobs: Pick<JobStore, 'dir' | 'readLedger'>, job: Job, batch: WorkflowDecisionBatchV1, checkpoint: WorkflowCheckpointV1): Promise<BatchDisposition> {
  if (batch.receipt !== null) {
    return batch.receipt.answer;
  }
  if (batch.manual) {
    return 'manual';
  }
  const ledger = batch.members.some((member) => handlerOf(member, checkpoint) === 'settle_findings') ? await jobs.readLedger(job.workspace, job.ticket).catch(() => []) : [];
  for (const member of batch.members) {
    if (oldRun(job) || TERMINAL_STATES.includes(job.state) || !memberCurrent(member, checkpoint) || !(await evidenceIntact(jobs.dir(job.workspace, job.ticket), member.evidence))
      || (handlerOf(member, checkpoint) === 'settle_findings' && !settlementVerified(member.payload, ledger))) {
      return 'stale';
    }
  }
  return 'pending';
}

// Make worktree paths relative before safeReason withholds outside paths and scrubs secrets.
// Match the root at the start of a path so lookalike paths stay absolute.
export function shownReason(reason: string, worktree: string | null, scrub: Scrub): string {
  const root = (worktree ?? '').replace(/\/+$/, '');
  if (root === '') {
    return safeReason(reason, scrub);
  }
  const under = new RegExp(`(?<![\\p{L}\\p{N}/~.\\\\_+@%-])${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`, 'gu');
  return safeReason(reason.replace(under, ''), scrub);
}

// A missing checkpoint or any read failure gives a null view.
export const readWorkflowConfirmation = (jobs: Pick<JobStore, 'dir' | 'root' | 'readLedger'>, job: Job): Promise<WorkflowConfirmationView | null> =>
  readConfirmation(jobs, job).then(({ view }) => view, () => null);

// Return evidence and ledger paths whose changes can affect a batch's disposition.
// A missing checkpoint gives a null view. Checkpoint and redactor failures propagate.
export async function readConfirmation(jobs: Pick<JobStore, 'dir' | 'root' | 'readLedger'>, job: Job): Promise<{ view: WorkflowConfirmationView | null; inputs: string[] }> {
  const dir = jobs.dir(job.workspace, job.ticket);
  const scrub = await checkpointRedactor({ worktree: job.worktree ?? '', stateDir: dirname(jobs.root) });
  const checkpoint = await new WorkflowCheckpointStore(dir, job, scrub).load();
  if (checkpoint === undefined) {
    return { view: null, inputs: [] };
  }
  const deferred = urgentPending(checkpoint);
  const batches: WorkflowDecisionBatchView[] = [];
  const inputs: string[] = [];
  for (const batch of Object.values(checkpoint.decision_batches ?? {}).sort((a, b) => a.frozen_at.localeCompare(b.frozen_at) || a.id.localeCompare(b.id))) {
    // Watch only paths inside the job folder. Evidence outside it cannot verify.
    const open = batch.receipt === null && !batch.manual;
    inputs.push(...(open ? batch.members.flatMap((member) => member.evidence.filter((item) => insideJob(item.path)).map((item) => join(dir, item.path))) : []));
    inputs.push(...(open && batch.members.some((member) => handlerOf(member, checkpoint) === 'settle_findings') && !inputs.includes(join(dir, LEDGER_FILE)) ? [join(dir, LEDGER_FILE)] : []));
    const disposition = await dispositionOf(jobs, job, batch, checkpoint);
    // Hide all ordinary batches during an urgent hold. Only pending urgent batches wait their turn.
    if (batch.kind === 'ordinary' ? deferred : disposition === 'pending' && !batchOpen(batch, checkpoint)) {
      continue;
    }
    batches.push({
      selector: batchSelector(batch), kind: batch.kind, disposition, receipt: batchReceipt(batch),
      proposals: batch.members.map((member) => ({
        request_id: member.request_id, head: member.head, action: member.action, handler: handlerOf(member, checkpoint),
        reason: shownReason(member.reason, job.worktree, scrub), payload: member.payload,
      })),
    });
  }
  return { view: { batches, manual_follow_up: manualFollowUps(checkpoint) }, inputs };
}

export const confirmationStamp = async (dir: string, inputs: readonly string[]): Promise<string> =>
  (await Promise.all([fileStamp(join(dir, CHECKPOINT_FILE)), ...inputs.map((input) => inputStamp(dir, input))])).join('|');

// Use lstat to see link changes. A chmod or a new hard link also changes ctime.
const fileStamp = (path: string): Promise<string> => lstat(path).then((found) => `${found.ino}:${found.mode}:${found.nlink}:${found.size}:${found.mtimeMs}:${found.ctimeMs}`, () => 'none');
// Detect replaced folders and symlinks along the evidence path.
const folderStamp = (path: string): Promise<string> => lstat(path).then((found) => `${found.ino}:${found.mode}`, () => 'none');
async function inputStamp(dir: string, path: string): Promise<string> {
  const parts = relative(dir, path).split(sep);
  const folders = parts.slice(0, -1).map((_, index) => join(dir, ...parts.slice(0, index + 1)));
  return (await Promise.all([...[dir, ...folders].map(folderStamp), fileStamp(path)])).join(',');
}
