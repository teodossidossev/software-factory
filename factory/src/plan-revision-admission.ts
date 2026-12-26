// Keep an unfinished revision or recheck from admitting a queued ticket while revisions are off.
import { type QueueEntry, type RecheckBoundary, RevisionFiles } from './queue-store.js';
import type { PlanCheck, PlanCheckOf } from './queue-plan.js';
import { type LookReads, lookTask } from './queue-reads.js';
import type { Workspace } from './registry.js';
import { shared } from './setup-reads.js';
import { type CheckRecord, type CheckStore, currentCheckSha256, recordMode } from './task-check.js';
import { type CheckGate, DEFAULT_TASK_CHECK_POLICY } from './task-check-settings.js';
import { taskSha256 } from './task-file.js';

export type { CheckGate } from './task-check-settings.js';

// A rejected gate read returns an invalid policy result.
export async function gateOrOn(gate: ((workspace: string) => Promise<CheckGate>) | undefined, workspace: string): Promise<CheckGate> {
  return gate === undefined ? { kind: 'on', policy: DEFAULT_TASK_CHECK_POLICY }
    : gate(workspace).catch((error: unknown): CheckGate => ({ kind: 'invalid', reason: error instanceof Error ? error.message : String(error) }));
}

export async function revisionActs(enabled: boolean, gate: ((workspace: string) => Promise<CheckGate>) | undefined, workspace: string): Promise<boolean> {
  return enabled && (await gateOrOn(gate, workspace)).kind === 'on';
}

// A full check must start strictly after the boundary. A failed result after it leaves retries
// to the check scheduler. Manual checks are full.
export function boundaryAnswer(record: CheckRecord | undefined, boundary: RecheckBoundary): 'answered' | 'failed_after' | 'awaited' {
  if (record === undefined || !(Date.parse(record.started_at) > Date.parse(boundary.at))) {
    return 'awaited';
  }
  if (record.status !== 'checked' || record.output === null) {
    return 'failed_after';
  }
  return recordMode(record.mode) === 'full' ? 'answered' : 'awaited';
}

// An unfinished write holds the entry even if the Task changed.
// Waiting for a dependency to land or for a fresh full check holds only the matching Task text.
export async function revisionHold(files: Pick<RevisionFiles, 'boundary'>, store: Pick<CheckStore, 'readShared'>, workspace: Workspace, entry: QueueEntry, reads?: LookReads): Promise<'checking' | undefined> {
  if (workspace.planRevision === undefined) {
    return undefined;
  }
  const state = entry.revision ?? null;
  if (state !== null && state.apply !== null) {
    return 'checking';
  }
  const task = await lookTask(reads, workspace, entry.ticket);
  const textSha = taskSha256(task);
  if (state !== null && state.text_sha256 === textSha && state.recheck_after.length > 0) {
    return 'checking';
  }
  const boundary = await files.boundary(entry);
  if (boundary === undefined || boundary.text_sha256 !== textSha) {
    return undefined;
  }
  const digest = await shared(reads, `digest:${workspace.workCheckout}:${entry.ticket}:false`, () => currentCheckSha256(workspace, entry.ticket, task));
  const record = await store.readShared(entry.workspace, entry.ticket, digest, reads);
  return boundaryAnswer(record, boundary) === 'awaited' ? 'checking' : undefined;
}

export const CHECKING: PlanCheck = { state: 'checking', blockers: 0, majors: 0 };

export async function heldPlanCheck(base: PlanCheck, hold: () => Promise<'checking' | undefined>): Promise<PlanCheck> {
  try {
    return (await hold()) === 'checking' ? CHECKING : base;
  } catch { // no Task file or workspace to read: the plan's own verdict (base) is what holds it
    return base;
  }
}

export function readOnlyPlanCheck(stateDir: string, store: Pick<CheckStore, 'readShared'>, resolve: (name: string) => Promise<Workspace>, gate: (workspace: string) => Promise<CheckGate>,
  base: (workspace: string, ticket: string, reads?: LookReads) => Promise<PlanCheck>): PlanCheckOf {
  const files = new RevisionFiles(stateDir);
  return async (workspace, ticket, entry, reads) => {
    const plan = await base(workspace, ticket, reads);
    if (entry === undefined || entry.force === true || (await gateOrOn(gate, workspace)).kind === 'invalid') {
      return plan;
    }
    return heldPlanCheck(plan, async () => revisionHold(files, store, await shared(reads, `holdable:${workspace}`, () => resolve(workspace)), entry, reads));
  };
}
