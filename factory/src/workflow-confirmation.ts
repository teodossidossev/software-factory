// What a job's workflow confirmation shows (ADR 0006, decision modes, batches): the frozen decision
// batches of its current run and the corrected disputes that need a manual follow-up, read from its
// checkpoint as the store validates it (the job's run and snapshot), on either engine and in any
// workspace mode, with nothing written.
//
// A batch's disposition: yes or no once its receipt is recorded; manual for an incompatible set
// (frozen to spend the run's ordinary opportunity, its members left to manual resolution); stale,
// derived here, when a member's request is gone, consumed or answered meanwhile, the arbiter's
// proposal for it is no longer the frozen one, its evidence no longer reads back with its recorded
// bytes, a settlement's entries no longer pass the arbiter's settlement rule in the ledger as it is now
// (settlementVerified: settled since, or no longer a blocker or major finding), the run went to the
// classic engine, or the job finished (an Abort among them: nothing answers
// it any more); else pending. While an urgent request of the run is
// unresolved (declined or stale included), no ordinary batch is shown, whatever its disposition, and
// an urgent batch waiting for its answer is shown only for the lowest unresolved urgent request
// (batchOpen). The proposals keep the batch's order, each with its local action and the handler the
// request's offer resolves it to;
// each reason is scrubbed again before it is shown (shownReason: paths under the job's worktree made
// relative, any other absolute path withheld, the factory's tokens and secrets redacted).
//
// A manual follow-up: an applied reviewer dispute (its continuation carried out) the user corrected
// afterwards, whose latest correction has no follow-up request of its own (none could be offered when
// it was recorded: the job not at a stop, another request pending): its correction ID.
import { lstat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { type Job, type JobStore, TERMINAL_STATES } from './jobs.js';
import { type Scrub, safeReason } from './review-results.js';
import { currentProposal, settlementVerified } from './workflow-arbiter.js';
import { checkpointRedactor, WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { type BatchAnswer, type DecisionBatchMember, evidenceIntact, insideJob, URGENT_CATEGORIES, type WorkflowDecisionBatchV1 } from './workflow-decision-records.js';
import { canonical } from './workflow-snapshot.js';

export interface WorkflowDecisionBatchReceipt {
  batch_id: string;
  answer: BatchAnswer;
  // UTC, ISO 8601.
  answered_at: string;
}

export type BatchDisposition = 'pending' | 'yes' | 'no' | 'manual' | 'stale';

export interface WorkflowDecisionBatchView {
  // <workspace>/<ticket>@<batch ID>: what sf decide and the dashboard's answer name.
  selector: string;
  kind: WorkflowDecisionBatchV1['kind'];
  disposition: BatchDisposition;
  // action: the workflow's local action ID (what sf decide settles); handler: what it does, the request's
  // offer resolved (null when the request no longer offers it).
  proposals: Array<{ request_id: string; head: string | null; action: string; handler: string | null; reason: string; payload: unknown }>;
  receipt: WorkflowDecisionBatchReceipt | null;
}

export interface WorkflowConfirmationView {
  batches: WorkflowDecisionBatchView[];
  // The correction IDs whose follow-up is manual.
  manual_follow_up: string[];
}

// The job's findings ledger in its folder (JobStore.readLedger's file).
const LEDGER_FILE = 'ledger.json';

// A batch's selector.
export const batchSelector = (batch: Pick<WorkflowDecisionBatchV1, 'workspace' | 'ticket' | 'id'>): string => `${batch.workspace}/${batch.ticket}@${batch.id}`;

// A batch's receipt as it is answered and shown; null before the user's answer.
export const batchReceipt = (batch: WorkflowDecisionBatchV1): WorkflowDecisionBatchReceipt | null =>
  (batch.receipt === null ? null : { batch_id: batch.id, answer: batch.receipt.answer, answered_at: batch.receipt.answered_at });

// The run's lowest unresolved urgent request (request-ID order; unresolved: no resolution consumed,
// declined or stale proposals included), the only one whose batch is shown and answered; undefined
// when none is unresolved.
export const firstUrgent = (checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>): string | undefined =>
  Object.values(checkpoint.decision_requests ?? {}).filter((entry) => entry.consumed === null && URGENT_CATEGORIES.includes(entry.request.category)).map((entry) => entry.request.id).sort()[0];

// Whether an urgent request of the run is unresolved (firstUrgent).
const urgentPending =(checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>): boolean => firstUrgent(checkpoint) !== undefined;

// Whether a batch is shown and answered now: an ordinary one only while no urgent request is
// unresolved; an urgent one waiting for its answer only when its request is the lowest unresolved one.
export const batchOpen = (batch: Pick<WorkflowDecisionBatchV1, 'kind' | 'members'>, checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests'>): boolean =>
  (batch.kind === 'ordinary' ? !urgentPending(checkpoint) : batch.members[0]!.request_id === firstUrgent(checkpoint));

// Whether a frozen member still stands for its request: unconsumed at the head it was frozen for,
// the arbiter's current proposal exactly the frozen one.
export function memberCurrent(member: DecisionBatchMember, checkpoint: Pick<WorkflowCheckpointV1, 'decision_requests' | 'arbitrations'>): boolean {
  const entry = checkpoint.decision_requests?.[member.request_id];
  const proposal = entry === undefined ? undefined : currentProposal(entry, checkpoint.arbitrations?.[member.request_id]);
  return entry !== undefined && entry.consumed === null && entry.head === member.head && proposal !== undefined
    && canonical(proposal) === canonical({ action: member.action, payload: member.payload, reason: member.reason });
}

// The latest correction of each applied reviewer dispute that has no follow-up request (the header).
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

// The handler a member's request resolves its action to (null when the request no longer offers it).
const handlerOf = (member: DecisionBatchMember, checkpoint: WorkflowCheckpointV1): string | null =>
  checkpoint.decision_requests?.[member.request_id]?.request.offers.find((offer) => offer.action === member.action)?.handler ?? null;

// A batch's disposition (the header), its evidence read back from the job's folder and a settlement's
// entries from the ledger as it is now (one that cannot be read holds none).
async function dispositionOf(jobs: Pick<JobStore, 'dir' | 'readLedger'>, job: Job, batch: WorkflowDecisionBatchV1, checkpoint: WorkflowCheckpointV1): Promise<BatchDisposition> {
  if (batch.receipt !== null) {
    return batch.receipt.answer;
  }
  if (batch.manual) {
    return 'manual';
  }
  const ledger = batch.members.some((member) => handlerOf(member, checkpoint) === 'settle_findings') ? await jobs.readLedger(job.workspace, job.ticket).catch(() => []) : [];
  for (const member of batch.members) {
    if (checkpoint.superseded !== undefined || TERMINAL_STATES.includes(job.state) || !memberCurrent(member, checkpoint) || !(await evidenceIntact(jobs.dir(job.workspace, job.ticket), member.evidence))
      || (handlerOf(member, checkpoint) === 'settle_findings' && !settlementVerified(member.payload, ledger))) {
      return 'stale';
    }
  }
  return 'pending';
}

// The job's confirmation view (the header); null for a job without a checkpoint, or one that does not
// load for this run (the job's own checks report it).
// A proposal's reason as shown: a path under the job's worktree, where a path starts, relative to it
// (the worktree's own path, a sibling whose name only starts the same and a longer path that only
// holds it stay absolute), then safeReason (any absolute path left as [path withheld], keys, the
// factory's tokens and environment values redacted).
export function shownReason(reason: string, worktree: string | null, scrub: Scrub): string {
  const root = (worktree ?? '').replace(/\/+$/, '');
  if (root === '') {
    return safeReason(reason, scrub);
  }
  const under = new RegExp(`(?<![\\p{L}\\p{N}/~.\\\\_+@%-])${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`, 'gu');
  return safeReason(reason.replace(under, ''), scrub);
}

export const readWorkflowConfirmation = (jobs: Pick<JobStore, 'dir' | 'root' | 'readLedger'>, job: Job): Promise<WorkflowConfirmationView | null> =>
  readConfirmation(jobs, job).then(({ view }) => view, () => null);

// The job's confirmation view with the files it read besides the checkpoint (inputs: the evidence of
// each batch not answered and not manual, and the ledger when such a batch holds a settlement, whose
// stale disposition turns on them), for a follower that reads it again only when one of them changed
// (src/runner.ts's followJobs). view null for a job without a checkpoint; a read that fails (its
// redactor, a checkpoint that does not load) throws.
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
    // Only paths that stay in the job's folder (evidenceIntact holds any other one changed).
    const open = batch.receipt === null && !batch.manual;
    inputs.push(...(open ? batch.members.flatMap((member) => member.evidence.filter((item) => insideJob(item.path)).map((item) => join(dir, item.path))) : []));
    inputs.push(...(open && batch.members.some((member) => handlerOf(member, checkpoint) === 'settle_findings') && !inputs.includes(join(dir, LEDGER_FILE)) ? [join(dir, LEDGER_FILE)] : []));
    const disposition = await dispositionOf(jobs, job, batch, checkpoint);
    // Ordinary batches wait out the urgent hold whatever their disposition; an urgent batch waits for its turn.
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

// What a follower compares to tell whether the view of the job whose folder is dir may have changed
// since readConfirmation named its inputs: the checkpoint file's stamp and each input's (inputStamp).
export const confirmationStamp = async (dir: string, inputs: readonly string[]): Promise<string> =>
  (await Promise.all([fileStamp(join(dir, CHECKPOINT_FILE)), ...inputs.map((input) => inputStamp(dir, input))])).join('|');

// A file's identity as a follower compares it (the link itself, none when missing): its inode, type and
// permissions, link count, size and times (a new hard link or a chmod changes the change time too).
const fileStamp = (path: string): Promise<string> => lstat(path).then((found) => `${found.ino}:${found.mode}:${found.nlink}:${found.size}:${found.mtimeMs}:${found.ctimeMs}`, () => 'none');
// A folder's: its inode, type and permissions (a symbolic link or another folder put in its place).
const folderStamp = (path: string): Promise<string> => lstat(path).then((found) => `${found.ino}:${found.mode}`, () => 'none');
// An evidence file's (a path inside the job's folder dir), all that evidenceIntact
// (src/workflow-decision-records.ts) checks: the job's folder, each folder on the path, and the file.
async function inputStamp(dir: string, path: string): Promise<string> {
  const parts = relative(dir, path).split(sep);
  const folders = parts.slice(0, -1).map((_, index) => join(dir, ...parts.slice(0, index + 1)));
  return (await Promise.all([...[dir, ...folders].map(folderStamp), fileStamp(path)])).join(',');
}
