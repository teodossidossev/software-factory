// Keep an unfinished revision or recheck from admitting a queued ticket while revisions are off
// or the settings are invalid, and say when the findings of a targeted revision hold it for a decision.
import { type QueueEntry, type RecheckBoundary, RevisionFiles } from './queue-store.js';
import { type RevisionStance, revisionStance } from './plan-revision-settings.js';
import { endsWait, namesWait, type WaitNote, waitsAct, waitView } from './plan-revision-wait.js';
import { type PlanCheck, type PlanCheckOf, planStatus } from './queue-plan.js';
import { type LookReads, lookTask } from './queue-reads.js';
import type { Workspace } from './registry.js';
import { shared } from './setup-reads.js';
import { type CheckRecord, type CheckStore, recordMode, sharedCheckSha256 } from './task-check.js';
import { type CheckGate, DEFAULT_TASK_CHECK_POLICY } from './task-check-settings.js';
import { readTask, taskSha256 } from './task-file.js';

export type { CheckGate } from './task-check-settings.js';

// A rejected gate read returns an invalid policy result.
export async function gateOrOn(gate: ((workspace: string) => Promise<CheckGate>) | undefined, workspace: string): Promise<CheckGate> {
  return gate === undefined ? { kind: 'on', policy: DEFAULT_TASK_CHECK_POLICY }
    : gate(workspace).catch((error: unknown): CheckGate => ({ kind: 'invalid', reason: error instanceof Error ? error.message : String(error) }));
}

export async function revisionActs(enabled: boolean, gate: ((workspace: string) => Promise<CheckGate>) | undefined, workspace: string): Promise<boolean> {
  return enabled && (await gateOrOn(gate, workspace)).kind === 'on';
}

// The note of a targeted revision allows a follow-up while targeted revisions act. Whether the check
// then is one, the conditions of every follow-up decide.
export const allowsFollowUp = (note: RecheckBoundary, stance: RevisionStance): boolean => note.allow_follow_up === true && note.reason === 'after_revision' && waitsAct(stance);

// The answer must start strictly after the note. A full check gives it, and a follow-up where the note
// and the current settings allow one. A failed result after the note leaves retries to the check
// scheduler. Manual checks are full.
export function boundaryAnswer(record: CheckRecord | undefined, boundary: RecheckBoundary, stance: RevisionStance): 'answered' | 'failed_after' | 'awaited' {
  if (record === undefined || !(Date.parse(record.started_at) > Date.parse(boundary.at))) {
    return 'awaited';
  }
  if (record.status !== 'checked' || record.output === null) {
    return 'failed_after';
  }
  return recordMode(record.mode) === 'full' || allowsFollowUp(boundary, stance) ? 'answered' : 'awaited';
}

// The note that stands for the ticket's current text.
export async function standingNote(files: Pick<RevisionFiles, 'boundary'>, workspace: Workspace, ticket: string): Promise<RecheckBoundary | undefined> {
  const note = await files.boundary({ workspace: workspace.name, ticket });
  return note !== undefined && note.text_sha256 === taskSha256(await readTask(workspace, ticket)) ? note : undefined;
}

// An unfinished write holds the entry even if the Task changed.
// Waiting for a dependency to land or for the check that answers the note holds only the matching Task text.
export async function revisionHold(files: Pick<RevisionFiles, 'boundary'>, store: Pick<CheckStore, 'readShared'>, workspace: Workspace, stance: RevisionStance, entry: QueueEntry, reads?: LookReads): Promise<'checking' | undefined> {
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
  const digest = await sharedCheckSha256(reads, workspace, entry.ticket, task);
  const record = await store.readShared(entry.workspace, entry.ticket, digest, reads);
  return boundaryAnswer(record, boundary, stance) === 'awaited' ? 'checking' : undefined;
}

// The registry's own workspace decides whether revisions act. These holds apply without its plan_revision too.
export const holdable = (workspace: Workspace): Workspace => (workspace.planRevision !== undefined ? workspace : { ...workspace, planRevision: { rounds: 1, forceMajors: false } });

// Takes the workspace as registered, before holdable completes it.
export async function activeWait(files: Pick<RevisionFiles, 'boundary'>, store: Pick<CheckStore, 'readShared'>, workspace: Workspace, stance: RevisionStance, entry: QueueEntry, reads?: LookReads): Promise<WaitNote | undefined> {
  if (!waitsAct(stance)) {
    return undefined;
  }
  const note = await files.boundary(entry);
  if (note?.waits === undefined) {
    return undefined;
  }
  const task = await lookTask(reads, workspace, entry.ticket);
  if (!namesWait(note, entry, taskSha256(task))) {
    return undefined;
  }
  // A check that cannot be read has not ended the wait.
  const record = await sharedCheckSha256(reads, workspace, entry.ticket, task).then((digest) => store.readShared(entry.workspace, entry.ticket, digest, reads)).catch((error: unknown) => void console.error(error));
  return record !== undefined && endsWait(record, note) ? undefined : note;
}

export const CHECKING: PlanCheck = { state: 'checking', blockers: 0, majors: 0 };

// While the settings are invalid no check starts, so a plan that is held anyway keeps its own reason.
// One that could start still goes through the holds that apply while revisions are off.
export const keepsReason = (plan: PlanCheck, checks: RevisionStance['checks']): boolean => checks === 'invalid' && !planStatus(plan).eligible;

export async function heldPlanCheck(base: PlanCheck, hold: () => Promise<'checking' | undefined>): Promise<PlanCheck> {
  try {
    return (await hold()) === 'checking' ? CHECKING : base;
  } catch { // no Task file or workspace to read: the plan's own verdict (base) is what holds it
    return base;
  }
}

// enabled is SF_TASK_CHECK_AUTO. resolve gives the workspace as registered.
export function readOnlyPlanCheck(stateDir: string, store: Pick<CheckStore, 'readShared'>, resolve: (name: string) => Promise<Workspace>, gate: (workspace: string) => Promise<CheckGate>,
  base: (workspace: string, ticket: string, reads?: LookReads) => Promise<PlanCheck>, enabled: boolean): PlanCheckOf {
  const files = new RevisionFiles(stateDir);
  return async (workspace, ticket, entry, reads) => {
    const plan = await base(workspace, ticket, reads);
    const policy = entry === undefined || entry.force === true ? undefined : await gateOrOn(gate, workspace);
    if (entry === undefined || policy === undefined || keepsReason(plan, policy.kind)) {
      return plan;
    }
    const registered = (): Promise<Workspace> => shared(reads, `registered:${workspace}`, () => resolve(workspace));
    const wait = await registered().then((found) => activeWait(files, store, found, revisionStance(enabled, policy, found), entry, reads)).catch(() => undefined);
    return wait !== undefined ? { ...plan, revision: waitView(wait.waits) } : heldPlanCheck(plan, async () => {
      const found = await registered();
      return revisionHold(files, store, holdable(found), revisionStance(enabled, policy, found), entry, reads);
    });
  };
}
