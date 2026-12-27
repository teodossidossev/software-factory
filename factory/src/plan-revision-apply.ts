// Write revised Tasks under the queue's chain and ticket lock.
// Stage text before saving the intent so recovery can replay a write.
// On abandonment, save the cleared intent before deleting the stage.
import { FactoryError } from './errors.js';
import type { JobStore } from './jobs.js';
import type { QueueEntry, RunQueue } from './queue.js';
import { type RevisionAttempt, type RevisionFiles, type RevisionState, type StagedRevision } from './queue-store.js';
import { Redactor } from './redact.js';
import type { Workspace } from './registry.js';
import { belowCap, type RevisionStance } from './plan-revision-settings.js';
import { type CheckRecord, type CheckStore, currentCheckSha256, recordVerdict } from './task-check.js';
import { combinedCounts } from './task-check-codex.js';
import { readTask, taskSha256, type TicketRef, writeTask } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';

export const freshState =(textSha: string): RevisionState => ({ text_sha256: textSha, rounds: 0, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: null });
const keyOf = (ref: TicketRef): string => `${ref.workspace}/${ref.ticket}`;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function writable(entry: QueueEntry | undefined, textSha: string): RevisionState | undefined {
  const state = entry?.revision ?? null;
  if (entry === undefined || entry.force === true || (state !== null && (state.apply !== null || state.text_sha256 !== textSha))) {
    return undefined;
  }
  return state ?? freshState(textSha);
}

// A completed ticket brings no change to main, so a revision has nothing to wait for.
export const defers = (state: string, blockers: boolean): boolean => state === 'planned' || state === 'missing' || (blockers && (state === 'running' || state === 'pushed'));

export interface RevisionWrites {
  files: RevisionFiles;
  queue: Pick<RunQueue, 'reviseEntry' | 'revisionWaits'>;
  jobs: JobStore;
  history: TicketHistory;
  store: Pick<CheckStore, 'read'>;
  resolve: (name: string) => Promise<Workspace>;
  now: () => string;
  liveJob: (ref: TicketRef) => Promise<boolean>;
  stance: (workspace: string) => Promise<RevisionStance>;
}

export interface WriteTarget {
  workspace: Workspace;
  ticket: string;
  textSha: string;
  rounds: number;
  record: CheckRecord;
}

const recordOf = (w: RevisionWrites, ref: TicketRef) => (sha256: string): Promise<unknown> => w.history.append(ref.workspace, ref.ticket, { kind: 'revised', by: 'factory', sha256 });

async function markAttempt(w: RevisionWrites, ref: TicketRef, name: string | undefined, fields: Partial<RevisionAttempt>): Promise<void> {
  const attempt = name === undefined ? undefined : await w.files.attempt(ref, name).catch(() => undefined);
  if (name !== undefined && attempt !== undefined) {
    await w.files.writeAttempt(ref, name, { ...attempt, ...fields });
  }
}

async function deferred(w: RevisionWrites, entry: QueueEntry, record: CheckRecord): Promise<boolean> {
  const waits = await w.queue.revisionWaits(entry);
  return waits === 'gone' || waits.buildsOn !== null || waits.landsAfter.some((row) => defers(row.state, combinedCounts(record).blocker > 0));
}

export async function applyRevision(w: RevisionWrites, target: WriteTarget, text: string, attemptName: string, stopped: () => boolean): Promise<'saved' | 'failed' | 'dropped'> {
  const ws = target.workspace.name;
  const ref = { workspace: ws, ticket: target.ticket };
  return w.queue.reviseEntry(ws, target.ticket, async (entry, save) => {
    const state = writable(entry, target.textSha);
    if (stopped() || entry === undefined || state === undefined || state.rounds !== target.rounds || (await w.liveJob(entry)) || !belowCap(await w.stance(ws), state.rounds)) {
      return 'dropped';
    }
    const workspace = await w.resolve(ws);
    const task = await readTask(workspace, target.ticket).catch(() => undefined);
    if (task === undefined || taskSha256(task) !== target.textSha || (await w.history.approvedAt(ws, target.ticket, target.textSha)) !== undefined) {
      return 'dropped';
    }
    const record = await w.store.read(ws, target.ticket, await currentCheckSha256(workspace, target.ticket, task));
    if (record?.sha256 !== target.record.sha256 || record.started_at !== target.record.started_at || (await w.files.boundary(ref)) !== undefined || (await deferred(w, entry, record))) {
      return 'dropped';
    }
    // Save an intent even for unchanged text so recovery can count the round.
    // Keep the source check's identity so recovery can validate a replay.
    const newSha = taskSha256(text);
    await w.files.stage(ref, text, { intent_sha256: target.textSha, new_sha256: newSha, attempt: attemptName, check_sha256: record.sha256, check_started_at: record.started_at });
    if (stopped()) {
      await w.files.unstage(ref);
      return 'dropped';
    }
    entry.revision = { ...state, apply: { intent_sha256: target.textSha, new_sha256: newSha, at: w.now() } };
    await save();
    // Save the cleared intent before deleting the staged text.
    const clear = async (): Promise<void> => {
      entry.revision = { ...state, apply: null };
      await save();
      await w.files.unstage(ref);
    };
    // Cancellation or a policy change during the intent save can still stop the Task write.
    if (stopped() || !belowCap(await w.stance(ws), state.rounds)) {
      await clear();
      return 'dropped';
    }
    let written = newSha;
    try {
      if (newSha !== target.textSha) {
        written = (await writeTask(workspace, target.ticket, text, w.jobs, { expectedSha256: target.textSha, preserveFrontMatter: true, record: recordOf(w, ref) })).sha256;
      }
    } catch (error) {
      await clear();
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      // A concurrent change drops the revision without consuming a retry.
      if (error instanceof FactoryError && ['task_changed', 'job_active', 'task_not_found'].includes(error.code)) {
        return 'dropped';
      }
      await markAttempt(w, ref, attemptName, { error: new Redactor({ cwd: workspace.workCheckout }).failure(`The revised Task file could not be written: ${errorText(error)}`.slice(0, 1000)) });
      return 'failed';
    }
    await finalize(w, entry, written, attemptName);
    return 'saved';
  });
}

// Write the boundary before saving the round so the queue waits for a new check.
// Deleting staged text before the queue save is safe once the proposed Task text is on disk.
async function finalize(w: RevisionWrites, entry: QueueEntry, written: string, attemptName: string | undefined): Promise<void> {
  const state = entry.revision!;
  const since = Date.parse(state.apply?.at ?? '') || 0;
  const unchanged = state.apply?.intent_sha256 === state.apply?.new_sha256;
  if (!unchanged && !(await w.history.read(entry.workspace, entry.ticket)).some((event) => event.kind === 'revised' && event.sha256 === written && Date.parse(event.ts) >= since)) {
    await recordOf(w, entry)(written);
  }
  await w.files.writeBoundary(entry, { text_sha256: written, at: w.now(), reason: 'after_revision' });
  await markAttempt(w, entry, attemptName, { saved_sha256: written });
  entry.revision = { ...state, text_sha256: written, rounds: state.rounds + 1, failures: 0, retry_at: null, forced: null, apply: null };
  await w.files.unstage(entry);
}

async function replayable(w: RevisionWrites, entry: QueueEntry, workspace: Workspace, task: string, source: StagedRevision): Promise<boolean> {
  const record = await w.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task));
  return record !== undefined && record.sha256 === source.check_sha256 && record.started_at === source.check_started_at && recordVerdict(record) === 'not_ready'
    && (await w.files.boundary(entry)) === undefined && !(await deferred(w, entry, record));
}

// Proposed text on disk finishes the round even if revisions are disabled or the stage is gone.
// If the input text is on disk, replay needs the stage, the source check and permission to revise.
// Return true only if recovery counted a round.
export async function recoverRevision(w: RevisionWrites, entry: QueueEntry): Promise<boolean> {
  return w.queue.reviseEntry(entry.workspace, entry.ticket, async (current, save) => {
    const state = current?.revision ?? null;
    const apply = state?.apply ?? null;
    if (current === undefined || state === null || apply === null) {
      return false;
    }
    const workspace = await w.resolve(entry.workspace);
    const task = await readTask(workspace, entry.ticket).catch(() => undefined);
    const onDisk = task === undefined ? undefined : taskSha256(task);
    const staged = await w.files.staged(entry);
    const attemptName = staged?.meta.new_sha256 === apply.new_sha256 ? staged.meta.attempt : undefined;
    if (onDisk === apply.new_sha256) {
      await finalize(w, current, apply.new_sha256, attemptName);
      return true;
    }
    if (onDisk === apply.intent_sha256 && current.force !== true && !(await w.liveJob(current)) && (await w.history.approvedAt(entry.workspace, entry.ticket, apply.intent_sha256)) === undefined
      && staged?.meta.intent_sha256 === apply.intent_sha256 && taskSha256(staged.text) === apply.new_sha256 && (await replayable(w, current, workspace, task!, staged.meta))
      && belowCap(await w.stance(entry.workspace), state.rounds)) {
      try {
        const written = (await writeTask(workspace, entry.ticket, staged.text, w.jobs, { expectedSha256: apply.intent_sha256, preserveFrontMatter: true, record: recordOf(w, entry) })).sha256;
        await finalize(w, current, written, attemptName);
        return true;
      } catch (error) {
        console.error(`warning: the plan revision of ${keyOf(entry)} could not be written again after a restart (${errorText(error)}); it is dropped.`);
      }
    }
    current.revision = onDisk === apply.intent_sha256 ? { ...state, apply: null } : null;
    await save();
    await w.files.unstage(entry);
    return false;
  });
}
