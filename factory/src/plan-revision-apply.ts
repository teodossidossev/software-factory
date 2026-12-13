// The plan revision's write of a revised Task file and its recovery after a restart
// (src/plan-revision.ts runs them, under the queue's chain and the ticket's lock: RunQueue.reviseEntry).
// The write looks at everything again first: the entry still queued and not forced by hand, the same
// text and rounds, no live job, no approval, the same check with no boundary, no dependency that
// defers it, and the revision still acting below its current cap (RevisionStance, read afresh). Then
// the text is staged, the intent saved in queue.json, the stance and the cap looked at again, the Task
// file written, the boundary written, and the round counted with the intent cleared in one queue
// write. A write that cannot go on saves its cleared intent before its staged text goes, so a stop in
// between leaves a staged text with no intent, never the reverse. After a restart an intent is
// finished once when the Task file holds its proposed text (an unchanged round too), whatever the
// policy says; with the input text on disk, the staged text written once only while the revision acts
// below its cap and the check it came from still holds; else cleared.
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

// The revision state of a text no round has touched yet.
export const freshState =(textSha: string): RevisionState => ({ text_sha256: textSha, rounds: 0, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: null });
const keyOf = (ref: TicketRef): string => `${ref.workspace}/${ref.ticket}`;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The revision state of the text of textSha that a write may change: the entry's own (fresh when it
// has none), or undefined when the entry left, is forced by hand, has a write under way or belongs to
// another text.
export function writable(entry: QueueEntry | undefined, textSha: string): RevisionState | undefined {
  const state = entry?.revision ?? null;
  if (entry === undefined || entry.force === true || (state !== null && (state.apply !== null || state.text_sha256 !== textSha))) {
    return undefined;
  }
  return state ?? freshState(textSha);
}

// Whether a lands_after row defers the revision (with blockers, a running or pushed one too).
export const defers = (state: string, blockers: boolean): boolean => state === 'planned' || state === 'missing' || (blockers && (state === 'running' || state === 'pushed'));

// What the write and the recovery read and change: the service's files, queue, stores and clock, a
// live job's look, and the revision's stance in a workspace now.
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

// What one write is about: the workspace, the ticket, the input text's sha256, the rounds counted
// before it and the not_ready record it came from.
export interface WriteTarget {
  workspace: Workspace;
  ticket: string;
  textSha: string;
  rounds: number;
  record: CheckRecord;
}

// The History's revised event of a write.
const recordOf = (w: RevisionWrites, ref: TicketRef) => (sha256: string): Promise<unknown> => w.history.append(ref.workspace, ref.ticket, { kind: 'revised', by: 'factory', sha256 });

// The attempt's record with fields changed: the text it saved, or the write's refusal.
async function markAttempt(w: RevisionWrites, ref: TicketRef, name: string | undefined, fields: Partial<RevisionAttempt>): Promise<void> {
  const attempt = name === undefined ? undefined : await w.files.attempt(ref, name).catch(() => undefined);
  if (name !== undefined && attempt !== undefined) {
    await w.files.writeAttempt(ref, name, { ...attempt, ...fields });
  }
}

// Whether the queue's dependency rows defer a revision from this record.
async function deferred(w: RevisionWrites, entry: QueueEntry, record: CheckRecord): Promise<boolean> {
  const waits = await w.queue.revisionWaits(entry);
  return waits === 'gone' || waits.buildsOn !== null || waits.landsAfter.some((row) => defers(row.state, combinedCounts(record).blocker > 0));
}

// The write, under the queue's chain and the ticket's lock, after every look again: saved (a round
// counted), failed (the writer refused it for anything but a change meanwhile) or dropped (nothing
// counted). A stop (stopped: a cancel or a shutdown), or the revision no longer acting below its
// current cap, up to the write drops it: looked at under the lock, before the intent is saved and once
// it is saved (the intent then cleared); a stop of the process after that is finished by the
// restart's recovery.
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
    // The intent first, an unchanged text's too (intent and new the same sha256), with the check it came
    // from: a restart finishes the round once, or replays the write only from that same check.
    const newSha = taskSha256(text);
    await w.files.stage(ref, text, { intent_sha256: target.textSha, new_sha256: newSha, attempt: attemptName, check_sha256: record.sha256, check_started_at: record.started_at });
    if (stopped()) {
      await w.files.unstage(ref);
      return 'dropped';
    }
    entry.revision = { ...state, apply: { intent_sha256: target.textSha, new_sha256: newSha, at: w.now() } };
    await save();
    // A stop while the intent was being saved, or the revision no longer acting below its cap: the
    // cleared intent is saved first, then the staged text goes.
    const clear = async (): Promise<void> => {
      entry.revision = { ...state, apply: null };
      await save();
      await w.files.unstage(ref);
    };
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
      // The text, the job or the entry changed meanwhile: nothing counted. Any other refusal (the content, a
      // folder or a disk the writer cannot use) is a failure, on the attempt's record: retried once later,
      // then the user is asked.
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

// A written (or unchanged) revision is finished: a write's History event recorded unless it has one,
// its boundary written, its attempt marked saved, the round counted with the intent cleared (the
// caller's queue write), the staged text gone.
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

// Whether a replay may write: the input text's check is still the one the revision came from (its
// sha256 and start), it has no boundary, and its dependencies defer nothing (as applyRevision looks).
async function replayable(w: RevisionWrites, entry: QueueEntry, workspace: Workspace, task: string, source: StagedRevision): Promise<boolean> {
  const record = await w.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task));
  return record !== undefined && record.sha256 === source.check_sha256 && record.started_at === source.check_started_at && recordVerdict(record) === 'not_ready'
    && (await w.files.boundary(entry)) === undefined && !(await deferred(w, entry, record));
}

// A write under way after a restart: the proposed text on disk finishes it without a write, once,
// whatever the policy says (an unchanged round too); the input text replays it once from the staged
// text while the entry, its force, its job, its approval, its check and its dependencies allow it and
// the revision acts below its current cap; else the intent is cleared, saved before the staged text
// goes (any other text: the state goes, the outside edit resets it). True when a round was counted.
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
