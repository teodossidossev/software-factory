// Write revised Tasks under the queue's chain and ticket lock.
// Stage text before saving the intent so recovery can replay a write.
// On abandonment, save the cleared intent before deleting the stage.
import { FactoryError } from './errors.js';
import type { JobStore } from './jobs.js';
import type { QueueEntry, RunQueue } from './queue.js';
import { type RecheckBoundary, type RevisionAttempt,type RevisionFiles, type RevisionState, type StagedRevision } from './queue-store.js';
import { Redactor } from './redact.js';
import type { Workspace } from './registry.js';
import { belowCap, type RevisionStance } from './plan-revision-settings.js';
import { type CheckRecord, type CheckStore, currentCheckSha256, recordVerdict } from './task-check.js';
import { combinedCounts } from './task-check-codex.js';
import { readTask, taskSha256, type TicketRef, writeTask } from './task-file.js';
import { lastWord, type LastWord, type TicketHistory } from './ticket-history.js';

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
  queue: Pick<RunQueue, 'reviseEntry' | 'revisionWaits' | 'withTicket'>;
  entries: () => Promise<QueueEntry[]>;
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
  // The case that the edits of a targeted revision were judged by.
  lastWord?: LastWord;
}

const wordOn = async (w: RevisionWrites, ref: TicketRef, textSha: string): Promise<LastWord> => lastWord(await w.history.read(ref.workspace, ref.ticket), textSha);

// inputSha is the digest of the text that was revised. When the last word on that text is the planner's
// as the event is recorded, the event says so: the revised text then counts as the planner's too.
const recordOf = (w: RevisionWrites, ref: TicketRef, inputSha: string) => async (sha256: string): Promise<void> => {
  const planner = (await wordOn(w, ref, inputSha)) === 'planner';
  await w.history.append(ref.workspace, ref.ticket, { kind: 'revised', by: 'factory', sha256, ...(planner ? { planner } : {}) });
};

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
    // The same text can have been written again by someone else while Codex ran.
    if (target.lastWord !== undefined && (await wordOn(w, ref, target.textSha)) !== target.lastWord) {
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
        written = (await writeTask(workspace, target.ticket, text, w.jobs, { expectedSha256: target.textSha, preserveFrontMatter: true, record: recordOf(w, ref, target.textSha) })).sha256;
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
    await finalize(w, entry, save, written, attemptName);
    return 'saved';
  });
}

// The note of this very write: for the text on disk, at or after the intent.
async function published(w: RevisionWrites, entry: QueueEntry, written: string, since: number): Promise<boolean> {
  const note = await w.files.boundary(entry);
  return note !== undefined && note.reason === 'after_revision' && note.text_sha256 === written && Date.parse(note.at) >= since;
}

// Write the boundary before saving the round so the queue waits for a new check. It carries what the
// attempt says is waiting for a decision, and whether that check may be a follow-up. A failure on the
// way leaves the intent on disk, and recovery ends the round: it keeps a note that this write published
// already. The stage goes after the saved round, because it names the attempt that recovery makes the
// note from.
async function finalize(w: RevisionWrites, entry: QueueEntry, save: () => Promise<void>, written: string, attemptName: string | undefined): Promise<void> {
  const state = entry.revision!;
  const since = Date.parse(state.apply?.at ?? '') || 0;
  const unchanged = state.apply?.intent_sha256 === state.apply?.new_sha256;
  if (!unchanged && !(await w.history.read(entry.workspace, entry.ticket)).some((event) => event.kind === 'revised' && event.sha256 === written && Date.parse(event.ts) >= since)) {
    await recordOf(w, entry, state.apply!.intent_sha256)(written);
  }
  if (!(await published(w, entry, written, since))) {
    // Without a readable attempt the note is an ordinary one, whose full check finds the plan's state.
    // Saved answers, also an empty list, say that the revision was targeted.
    const attempt = attemptName === undefined ? undefined : await w.files.attempt(entry, attemptName).catch(() => undefined);
    await w.files.writeBoundary(entry, {
      text_sha256: written, at: w.now(), reason: 'after_revision', ...(attempt?.waits === undefined ? {} : { waits: attempt.waits }),
      ...(Array.isArray(attempt?.answers) ? { allow_follow_up: true as const } : {}),
    });
  }
  await markAttempt(w, entry, attemptName, { saved_sha256: written });
  entry.revision = { ...state, text_sha256: written, rounds: state.rounds + 1, failures: 0, retry_at: null, forced: null, apply: null };
  await save();
  await w.files.unstage(entry);
}

// An edit of the Task ends what stands for the text before it. An unfinished write keeps its stage and
// its note, because recovery makes the round from them. The caller can have seen an older entry or
// text, so both are read again here. The state goes first: after a stop on the way the next look still
// finds the older note.
export async function resetRevision(w: RevisionWrites, ref: TicketRef): Promise<void> {
  await w.queue.reviseEntry(ref.workspace, ref.ticket, async (current, save) => {
    if (current?.revision?.apply != null) {
      return;
    }
    const onDisk = taskSha256(await readTask(await w.resolve(ref.workspace), ref.ticket));
    if (current?.revision != null && current.revision.text_sha256 !== onDisk) {
      current.revision = null;
      await save();
    }
    await w.files.unstage(ref);
    const note = await w.files.boundary(ref);
    if (note !== undefined && note.text_sha256 !== onDisk) {
      await w.files.removeBoundary(ref);
    }
  });
}

// The entry as saved, under the ticket lock and without a change of the queue: a revision saves its
// intent before it gives the lock back.
const locked = (w: RevisionWrites, ref: TicketRef, work: (current: QueueEntry | undefined) => Promise<void>): Promise<void> =>
  w.queue.withTicket(ref.workspace, ref.ticket, async () => work((await w.entries()).find((entry) => keyOf(entry) === keyOf(ref))));

// Remove the note that a check answered, and no later one.
export const removeAnswered = (w: RevisionWrites, ref: TicketRef, note: RecheckBoundary): Promise<void> => locked(w, ref, async (current) => {
  const now = await w.files.boundary(ref);
  if (current?.revision?.apply == null && now?.text_sha256 === note.text_sha256 && now.at === note.at) {
    await w.files.removeBoundary(ref);
  }
});

// Remove everything of a ticket that left the queue, or that the user started anyway.
export const removeDeparted = (w: RevisionWrites, ref: TicketRef): Promise<void> => locked(w, ref, async (current) => {
  if (current === undefined || current.force === true) {
    await w.files.removeAll(ref);
  }
});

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
      await finalize(w, current, save, apply.new_sha256, attemptName);
      return true;
    }
    if (onDisk === apply.intent_sha256 && current.force !== true && !(await w.liveJob(current)) && (await w.history.approvedAt(entry.workspace, entry.ticket, apply.intent_sha256)) === undefined
      && staged?.meta.intent_sha256 === apply.intent_sha256 && taskSha256(staged.text) === apply.new_sha256 && (await replayable(w, current, workspace, task!, staged.meta))
      && belowCap(await w.stance(entry.workspace), state.rounds)) {
      const written = await writeTask(workspace, entry.ticket, staged.text, w.jobs, { expectedSha256: apply.intent_sha256, preserveFrontMatter: true, record: recordOf(w, entry, apply.intent_sha256) }).then((result) => result.sha256, (error: unknown) => {
        console.error(`warning: the plan revision of ${keyOf(entry)} could not be written again after a restart (${errorText(error)}); it is dropped.`);
        return undefined;
      });
      if (written !== undefined) {
        await finalize(w, current, save, written, attemptName);
        return true;
      }
    }
    current.revision = onDisk === apply.intent_sha256 ? { ...state, apply: null } : null;
    await save();
    await w.files.unstage(entry);
    return false;
  });
}
