// What the plan revision's state of a queued entry means for its start, read without acting
// (src/plan-revision.ts acts on it): the boundary rule (boundaryAnswer), whether the revision acts on
// a workspace (revisionActs) and the holds an entry keeps where it does not (revisionHold), which sf
// health's read of the queue shares (readOnlyPlanCheck).
//
// The revision acts only on a workspace whose automatic checks run: the machine's SF_TASK_CHECK_AUTO on
// and the workspace's plan check policy valid and enabled (its gate on). It looks again in managed,
// each look, the planCheck view, the locked dispatch, the force, the write (under the ticket's lock, and
// again once its intent is saved, before the Task file is written) and a restart's replay. Otherwise
// it neither revises, forces nor asks: managed is false, the view is planCheck's own, and wherever the
// policy is valid (its checks off, or SF_TASK_CHECK_AUTO off) the entry is held as checking while a
// write is reconciled, a landing is watched or a boundary is awaited (a failed check after the boundary
// stays failed), so a not_ready plan waits for a manual check that clears it or a manual Force. A write's intent left by a restart is
// still reconciled once: finished when the Task file holds its proposed text (an unchanged round too),
// else cleared (saved before its staged text goes), never replayed or counted. Passes keep looking at
// such entries, so the automatic re-checks a boundary awaits resume once the checks are on again.
import { type QueueEntry, type RecheckBoundary, RevisionFiles } from './queue-store.js';
import type { PlanCheck, PlanCheckOf } from './queue-plan.js';
import { type LookReads, lookTask } from './queue-reads.js';
import type { Workspace } from './registry.js';
import { shared } from './setup-reads.js';
import { type CheckRecord, type CheckStore, currentCheckSha256, recordMode } from './task-check.js';
import { type CheckGate, DEFAULT_TASK_CHECK_POLICY } from './task-check-settings.js';
import { taskSha256 } from './task-file.js';

export type { CheckGate } from './task-check-settings.js';

// The workspace's gate now (none: always on); never throws (a reader that throws: invalid).
export async function gateOrOn(gate: ((workspace: string) => Promise<CheckGate>) | undefined, workspace: string): Promise<CheckGate> {
  return gate === undefined ? { kind: 'on', policy: DEFAULT_TASK_CHECK_POLICY }
    : gate(workspace).catch((error: unknown): CheckGate => ({ kind: 'invalid', reason: error instanceof Error ? error.message : String(error) }));
}

// Whether the revision acts on the workspace now: SF_TASK_CHECK_AUTO on (enabled) and its gate on.
export async function revisionActs(enabled: boolean, gate: ((workspace: string) => Promise<CheckGate>) | undefined, workspace: string): Promise<boolean> {
  return enabled && (await gateOrOn(gate, workspace)).kind === 'on';
}

// Whether a record answers a boundary (after_revision, after_landing): a completed full check
// (status checked, with an output, mode full) that started after it; a failed one started after it is
// a result but no answer (failed_after: its retries go on); an earlier check, a follow-up or none
// leaves it awaited. A manual check is always full, so it answers too.
export function boundaryAnswer(record: CheckRecord | undefined, boundary: RecheckBoundary): 'answered' | 'failed_after' | 'awaited' {
  if (record === undefined || !(Date.parse(record.started_at) > Date.parse(boundary.at))) {
    return 'awaited';
  }
  if (record.status !== 'checked' || record.output === null) {
    return 'failed_after';
  }
  return recordMode(record.mode) === 'full' ? 'answered' : 'awaited';
}

// Why an entry is held while the revision does not act on it: checking while a revision's write is
// under way or must be reconciled after a restart (its intent, revision.apply), while tickets its
// current text waits for have not been confirmed landed (revision.recheck_after), or while a boundary
// of its current text is awaited (boundaryAnswer); undefined otherwise, a failed check after the
// boundary included (the plan's own verdict, failed, stands). Reads only; throws what reading the Task
// file throws. reads: a view's shared reads (src/queue-reads.ts): the Task text, its digest and the
// check record once per look.
export async function revisionHold(files: Pick<RevisionFiles, 'boundary'>, store: Pick<CheckStore, 'readShared'>, workspace: Workspace, entry: QueueEntry, reads?: LookReads): Promise<'checking' | undefined> {
  // A workspace without plan_revision has no revision to reconcile or await: nothing holds it.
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

// A plan check held as checking.
export const CHECKING: PlanCheck = { state: 'checking', blockers: 0, majors: 0 };

// The plan check of an entry with its holds (revisionHold): checking while one holds, else base. A
// hold that cannot be read leaves base.
export async function heldPlanCheck(base: PlanCheck, hold: () => Promise<'checking' | undefined>): Promise<PlanCheck> {
  try {
    return (await hold()) === 'checking' ? CHECKING : base;
  } catch { // no Task file or workspace to read: the plan's own verdict (base) is what holds it
    return base;
  }
}

// sf health's plan check of a queued entry (localQueueFacts, src/cli-main.ts), read without a revision
// of its own: base (planCheck with the workspace's gate) with the revision's holds of an entry not
// forced by hand (revisionHold), from the state directory's revision files; as sf serve, none for a
// workspace whose policy cannot be read (its base verdict stands). reads: a view's shared reads, given
// to base and the holds.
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
