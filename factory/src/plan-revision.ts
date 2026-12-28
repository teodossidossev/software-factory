// Revise queued Tasks with not_ready checks, one at a time across workspaces.
// Each counted round, even with unchanged text, requires a fresh check. It is full, or a follow-up
// after a targeted revision while targeted revisions act.
// Keep serving existing watches and recheck boundaries while revisions are off and checks run.
import { FactoryError } from './errors.js';
import { type JobStore, TERMINAL_STATES } from './jobs.js';
import { DEPENDENCY_RECHECK_MS, type QueueEntry, type RunQueue } from './queue.js';
import { dependenciesMerged, type DependencyLookup } from './queue-dependencies.js';
import type { PlanCheck, RevisionView } from './queue-plan.js';
import { type LookReads, lookTask, QueueReads } from './queue-reads.js';
import { shared } from './setup-reads.js';
import { type RecheckBoundary, type RevisionAttempt, RevisionFiles, type RevisionState } from './queue-store.js';
import type { Workspace } from './registry.js';
import { activeWait, allowsFollowUp, boundaryAnswer, CHECKING, type CheckGate, gateOrOn, heldPlanCheck, holdable, keepsReason, revisionHold, standingNote } from './plan-revision-admission.js';
import { applyRevision, defers, recoverRevision, removeAnswered, removeDeparted, resetRevision, type RevisionWrites, writable } from './plan-revision-apply.js';
import { belowCap, revisionCodexSettings, type RevisionStance, revisionStance } from './plan-revision-settings.js';
import { askedAbout, asksDecision, saveAsked, savedAnswers, type WaitNote, waitReason, waitsOf, waitView } from './plan-revision-wait.js';
import { Redactor } from './redact.js';
import { factoryTokens } from './secrets.js';
import { type CheckRecord, checkoutAtCommit, currentCheckSha256, placeImages, recordVerdict, type TaskChecks, taskImages } from './task-check.js';
import { type AutoChecks, type AutoTimers, planCheck } from './task-check-auto.js';
import {
  type CodexCheckSettings, combinedCounts, type QuestionReason, type RevisionCheckout, type RevisionFinding, revisionFindings, type RevisionOutcome, type RevisionQuestions, revisionQuestion,
} from './task-check-codex.js';
import { isDraft, readTask, taskSha256, type TicketRef } from './task-file.js';
import { lastWord, type LastWord, type TicketHistory } from './ticket-history.js';

export const REVISION_RETRY_MS = 10 * 60_000;
export const MAX_REVISION_FAILURES = 2;
// Poll watched landings even when the queue has no free slots.
export const REVISION_WATCH_MS = DEPENDENCY_RECHECK_MS;

export interface RevisionTarget {
  workspace: Workspace;
  ticket: string;
  task: string;
  textSha: string;
  record: CheckRecord;
  findings: RevisionFinding[];
  rounds: number;
  // Codex returns edits and answers. Set at the launch, and kept whatever the settings say later.
  targeted?: true;
  // Whose the last word on the text is. Set beside targeted.
  lastWord?: LastWord;
}

// Use the exact commit the check read.
export async function prepareRevision(target: RevisionTarget): Promise<RevisionCheckout> {
  const images = await taskImages(target.workspace, target.ticket, target.task);
  const checkout = await checkoutAtCommit(target.workspace.workCheckout, target.record.commit);
  try {
    return { root: checkout.root, images: (await placeImages(checkout.root, target.ticket, images)).map((ref) => ref.path), remove: checkout.remove };
  } catch (error) {
    await checkout.remove();
    throw error;
  }
}

// Clamp delays to Node's timer limit and let the process exit with a timer pending.
const REAL_TIMERS: AutoTimers = { setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 2 ** 31 - 1)).unref(), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) };

export interface PlanRevisionOptions {
  stateDir: string;
  // SF_TASK_CHECK_AUTO gates new work. Pending writes are reconciled either way.
  enabled: boolean;
  // With no reader, treat the check gate as on.
  gate?: (workspace: string) => Promise<CheckGate>;
  resolve: (name: string) => Promise<Workspace>;
  entries: () => Promise<QueueEntry[]>;
  queue: Pick<RunQueue, 'reviseEntry' | 'revisionWaits' | 'dependencyLookup' | 'withTicket'>;
  checks: Pick<TaskChecks, 'view' | 'store' | 'isRunning'>;
  // Look up automatic checks at use time because they may be set up later.
  auto: () => Pick<AutoChecks, 'isPending' | 'trigger'> | undefined;
  jobs: JobStore;
  history: TicketHistory;
  // The gate's settings supply defaults for each revision.
  codex: CodexCheckSettings;
  revise: (target: RevisionTarget, settings: CodexCheckSettings, signal: AbortSignal) => Promise<RevisionOutcome>;
  sandboxMissing: () => string | undefined;
  questions: RevisionQuestions;
  // Prevent new revisions during an update. Wake after the update to resume.
  updating?: () => boolean;
  // Observer errors are logged and cannot fail a revision.
  onChange?: () => void;
  // A note that held the plan is answered and gone. The settings can bring that without a check that ends.
  onAnswered?: () => void;
  clock?: () => number;
  timers?: AutoTimers;
}

interface EndedWatches { landed: TicketRef[]; completed: TicketRef[] }

type Decision =
  | { kind: 'none'; again?: true }
  | { kind: 'reset' | 'recover' }
  | { kind: 'watch_ended'; ended: EndedWatches; textSha: string }
  | { kind: 'await_check'; reason: RecheckBoundary['reason']; trigger: boolean }
  | { kind: 'defer'; watch: TicketRef[]; textSha: string }
  | { kind: 'retry_wait'; at: number }
  | { kind: 'ask'; reason: QuestionReason; textSha: string }
  | { kind: 'force'; textSha: string; majors: number; at: string }
  | { kind: 'revise'; target: RevisionTarget };

const keyOf = (ref: TicketRef): string => `${ref.workspace}/${ref.ticket}`;
const refOf = (ref: TicketRef): TicketRef => ({ workspace: ref.workspace, ticket: ref.ticket });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Undefined where the factory refuses the read, for example without a Task file. Any other error stays one.
const readable = <T>(read: () => Promise<T>): Promise<T | undefined> => read().catch((error: unknown) => {
  if (error instanceof FactoryError) {
    return undefined;
  }
  throw error;
});

// Confirm merged states with a fresh read before triggering the recheck. The completed state comes
// from job records, which every read takes anew.
async function endedOf(lookup: DependencyLookup, refs: readonly TicketRef[]): Promise<EndedWatches> {
  const fetched = new Map<string, boolean>();
  const ended: EndedWatches = { landed: [], completed: [] };
  for (const ref of refs) {
    const merged = await dependenciesMerged(lookup, [ref], fetched);
    const state = (await lookup.setup.dependencyStates([ref], { fresh: merged }))[0]?.state;
    if (merged && state === 'merged') {
      ended.landed.push(refOf(ref));
    } else if (state === 'completed') {
      ended.completed.push(refOf(ref));
    }
  }
  return ended;
}

const boundTo = (forced: RevisionState['forced'] | undefined, final: { textSha: string; majors: number; at: string }): boolean =>
  forced != null && forced.text_sha256 === final.textSha && forced.majors === final.majors && forced.at === final.at;

export class PlanRevisions {
  readonly files: RevisionFiles;
  readonly #o: PlanRevisionOptions;
  readonly #clock: () => number;
  readonly #timers: AutoTimers;
  #chain: Promise<void> = Promise.resolve();
  #queued: Promise<void> | undefined;
  #running: { key: string; ref: TicketRef; textSha: string; rounds: number; controller: AbortController } | undefined;
  #runDone: Promise<void> = Promise.resolve();
  // If a revision finishes during a pass, skip launches from that pass's possibly stale queue read.
  // The finishing revision wakes a fresh pass.
  #ended = 0;
  #askRefused = false;
  // Cache sandbox startup failures until the service restarts.
  #sandboxDown: string | undefined;
  #retryTimer: unknown;
  #watchTimer: unknown;
  #closed = false;
  readonly #writes: RevisionWrites;

  constructor(options: PlanRevisionOptions) {
    this.#o = options;
    this.files = new RevisionFiles(options.stateDir);
    this.#clock = options.clock ?? Date.now;
    this.#timers = options.timers ?? REAL_TIMERS;
    this.#writes = {
      files: this.files, queue: options.queue, entries: options.entries, jobs: options.jobs, history: options.history, store: options.checks.store, resolve: options.resolve, now: () => this.#now(),
      liveJob: (ref) => this.#liveJob(ref), stance: async (workspace) => (await this.#stance(workspace)).stance,
    };
  }

  #changed = (): void => void Promise.resolve().then(() => this.#o.onChange?.()).catch((error: unknown) => console.error(error));

  #now = (): string => new Date(this.#clock()).toISOString();
  async #stance(name: string): Promise<{ workspace: Workspace; stance: RevisionStance }> {
    const workspace = await this.#o.resolve(name);
    return { workspace, stance: revisionStance(this.#o.enabled, await gateOrOn(this.#o.gate, name), workspace) };
  }
  // Coalesce pending passes. Always resolve, regardless of the policy or pass errors.
  wake(): Promise<void> {
    if (this.#closed) {
      return Promise.resolve();
    }
    if (this.#queued === undefined) {
      const next = this.#chain.then(async () => {
        this.#queued = undefined;
        await this.#pass();
      }).catch((error: unknown) => console.error(error));
      this.#chain = next;
      this.#queued = next;
    }
    return this.#queued;
  }

  async idle(): Promise<void> {
    for (;;) {
      const [chain, run] = [this.#chain, this.#runDone];
      await chain;
      await run;
      if (chain === this.#chain && run === this.#runDone) {
        return;
      }
    }
  }

  // Includes writing the revision's outcome.
  get running(): boolean {
    return this.#running !== undefined;
  }

  get atWork(): TicketRef[] {
    return this.#running === undefined ? [] : [this.#running.ref];
  }

  close(): void {
    this.#closed = true;
    this.#running?.controller.abort();
    this.#timers.clearTimeout(this.#retryTimer);
    this.#timers.clearTimeout(this.#watchTimer);
  }

  // Without a Task file or a workspace to read no note stands.
  #standing(name: string, ticket: string): Promise<{ note: RecheckBoundary; stance: RevisionStance } | undefined> {
    return readable(async () => {
      const { workspace, stance } = await this.#stance(name);
      const note = await standingNote(this.files, workspace, ticket);
      return note === undefined ? undefined : { note, stance };
    });
  }

  // A matching boundary makes automatic checks run in full, unless followUpAllowed.
  boundaryPending = async (workspace: string, ticket: string): Promise<boolean> => (await this.#standing(workspace, ticket)) !== undefined;
  followUpAllowed = (workspace: string, ticket: string): Promise<boolean> => this.#standing(workspace, ticket).then((found) => found !== undefined && allowsFollowUp(found.note, found.stance));
  // record is the one of the ticket's current text.
  unanswered = (workspace: string, ticket: string, record: CheckRecord | undefined): Promise<boolean> =>
    this.#standing(workspace, ticket).then((found) => found !== undefined && boundaryAnswer(record, found.note, found.stance) === 'awaited');

  // Runs a due automatic start under the ticket lock that publishes a revision's note, so that the
  // start and the note see each other. later: an unfinished write decides first, and the next look
  // ends it. drop: the text waits for a decision. A queue that cannot be read holds only a ticket
  // that a revision has left files of. The file can change without the lock, so the start of a queued
  // ticket is for the text that was judged here. Without an entry no text can wait.
  startGate(workspace: string, ticket: string, start: (judged?: string | null) => Promise<void>): Promise<'started' | 'later' | 'drop'> {
    return this.#o.queue.withTicket(workspace, ticket, async () => {
      const entries = await this.#o.entries().catch(async (error: unknown) => {
        if ((await this.files.tickets()).some((ref) => ref.workspace === workspace && ref.ticket === ticket)) {
          throw error;
        }
        return [];
      });
      const entry = entries.find((other) => other.workspace === workspace && other.ticket === ticket && other.force !== true);
      if (entry?.revision?.apply != null) {
        void this.wake();
        return 'later';
      }
      if (entry === undefined) {
        await start();
        return 'started';
      }
      const reads = new QueueReads(); // One read of the Task for the wait and the digest.
      if ((await this.#waitOf(entry, undefined, reads)) !== undefined) {
        return 'drop';
      }
      await start((await readable(async () => taskSha256(await lookTask(reads, await this.#o.resolve(workspace), ticket)))) ?? null);
      return 'started';
    });
  }

  // Without a Task file or a workspace to read there is no text that waits.
  #waitOf(entry: QueueEntry, found?: { workspace: Workspace; stance: RevisionStance }, reads?: LookReads): Promise<WaitNote | undefined> {
    return readable(async () => {
      const { workspace, stance } = found ?? (await this.#stance(entry.workspace));
      return activeWait(this.files, this.#o.checks.store, workspace, stance, entry, reads);
    });
  }

  // Suppress not_ready notices for tickets the revision service handles.
  async managed(workspace: string, ticket: string): Promise<boolean> {
    try {
      const entry = (await this.#o.entries()).find((other) => other.workspace === workspace && other.ticket === ticket);
      return entry !== undefined && entry.force !== true && (await this.#stance(workspace)).stance.acts;
    } catch { // the queue or the workspace cannot be read: not managed, so the notice is sent
      return false;
    }
  }

  async planCheck(workspace: string, ticket: string, entry?: QueueEntry, reads?: LookReads): Promise<PlanCheck> {
    const base = await planCheck(this.#o.checks, this.#o.auto(), workspace, ticket, this.#o.gate, reads);
    if (entry === undefined || entry.force === true) {
      return base;
    }
    try {
      const { workspace: resolved, stance } = await shared(reads, `stance:${workspace}`, () => this.#stance(workspace));
      if (!stance.acts) {
        return keepsReason(base, stance.checks) ? base : await heldPlanCheck(base, async () => revisionHold(this.files, this.#o.checks.store, holdable(resolved), stance, entry, reads));
      }
      const view = await this.#view(entry, base, resolved, stance);
      return view === undefined ? base : view === 'checking' ? CHECKING : { ...base, revision: view };
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return base;
    }
  }

  async #view(entry: QueueEntry, base: PlanCheck, workspace: Workspace, stance: RevisionStance): Promise<RevisionView | 'checking' | undefined> {
    const policy = stance.policy!;
    const settings = { rounds: policy.rounds!, forceMajors: policy.forceMajors };
    if (this.#running?.key === keyOf(entry) || (entry.revision?.apply ?? null) !== null) {
      return { state: 'revising' };
    }
    const wait = await activeWait(this.files, this.#o.checks.store, workspace, stance, entry);
    if (wait !== undefined) {
      return waitView(wait.waits);
    }
    const task = await readTask(workspace, entry.ticket);
    const textSha = taskSha256(task);
    const state = entry.revision?.text_sha256 === textSha ? entry.revision : null;
    const rounds = state?.rounds ?? 0;
    // Keep the ticket queued if dispatch sees the landing before the revision's recheck.
    if (state !== null && state.recheck_after.length > 0) {
      return 'checking';
    }
    const record = await this.#o.checks.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task));
    const boundary = await this.files.boundary(entry);
    const answer = boundary?.text_sha256 === textSha ? boundaryAnswer(record, boundary, stance) : 'answered';
    if (answer === 'awaited') {
      return rounds > 0 && boundary?.reason === 'after_revision' ? { state: 'revised', rounds, max: settings.rounds } : 'checking';
    }
    if (answer === 'failed_after' || base.state !== 'not_ready' || record === undefined || recordVerdict(record) !== 'not_ready') {
      return undefined;
    }
    const counts = combinedCounts(record);
    const needs: RevisionView = counts.blocker > 0 ? { state: 'needs_blockers', count: counts.blocker } : { state: 'needs_majors', count: counts.major };
    if ((await this.#o.history.approvedAt(entry.workspace, entry.ticket, textSha)) !== undefined) {
      return needs;
    }
    if (rounds >= settings.rounds) {
      if (counts.blocker > 0 || !settings.forceMajors) {
        return needs;
      }
      return boundTo(state?.forced, { textSha, majors: counts.major, at: record.started_at }) ? { state: 'forced', rounds, majors: counts.major } : { state: 'revised', rounds, max: settings.rounds };
    }
    if ((state?.failures ?? 0) >= MAX_REVISION_FAILURES) {
      return { state: 'failed' };
    }
    if (state?.retry_at != null && Date.parse(state.retry_at) > this.#clock()) {
      return { state: 'retry' };
    }
    return this.#sandboxMissing() === undefined ? undefined : { state: 'sandbox' };
  }

  #sandboxMissing(): string | undefined {
    return this.#sandboxDown ?? this.#o.sandboxMissing();
  }

  async #pass(): Promise<void> {
    this.#timers.clearTimeout(this.#retryTimer);
    this.#timers.clearTimeout(this.#watchTimer);
    const ended = this.#ended;
    this.#askRefused = false;
    const entries = await this.#o.entries();
    await this.#departed(entries);
    await this.#checkRunning(entries);
    let retryAt = Number.POSITIVE_INFINITY;
    let watching = false;
    for (const entry of entries.filter((other) => other.force !== true)) {
      if (this.#closed) {
        return;
      }
      try {
        const decision = await this.#look(entry);
        // Look again later while a landing is watched, a note awaits its check or the look asks for it: the
        // settings can drop the due check of a note, or let the checks count again, without an event.
        watching ||= (entry.revision?.recheck_after.length ?? 0) > 0 || (decision.kind === 'defer' && decision.watch.length > 0) || decision.kind === 'await_check' || (decision.kind === 'none' && decision.again === true);
        if (decision.kind === 'retry_wait') {
          retryAt = Math.min(retryAt, decision.at);
        } else if (decision.kind === 'await_check' && decision.trigger) {
          this.#o.auto()?.trigger(entry.workspace, entry.ticket, decision.reason);
        } else if (decision.kind === 'revise' && this.#running === undefined && this.#ended === ended) {
          await this.#dispatch(decision.target, ended);
        } else {
          await this.#act(entry, decision);
        }
      } catch (error) {
        // The look failed, so look again later while a write is unfinished or a note stands or cannot be read.
        watching ||= entry.revision?.apply != null || (await this.files.boundary(entry).then((note) => note !== undefined, () => true));
        if (!(error instanceof FactoryError)) {
          console.error(error);
        }
      }
    }
    if (this.#closed) {
      return;
    }
    if (retryAt !== Number.POSITIVE_INFINITY) {
      this.#retryTimer = this.#timers.setTimeout(() => void this.wake(), Math.max(0, retryAt - this.#clock()));
    }
    // Retry refused questions on the watch timer.
    if (watching || this.#askRefused) {
      this.#watchTimer = this.#timers.setTimeout(() => void this.wake(), REVISION_WATCH_MS);
    }
  }

  #act(entry: QueueEntry, decision: Decision): Promise<void> | undefined {
    const kind = decision.kind;
    return kind === 'reset' ? this.#reset(entry) : kind === 'recover' ? this.#recover(entry) : kind === 'watch_ended' ? this.#endWatches(entry, decision.ended, decision.textSha)
      : kind === 'defer' ? this.#watch(entry, decision.watch, decision.textSha) : kind === 'ask' ? this.#ask(entry, decision.reason, decision.textSha)
        : kind === 'force' ? this.#force(entry, decision) : undefined;
  }

  // Recover pending writes before applying the check switches.
  async #look(entry: QueueEntry): Promise<Decision> {
    const state = entry.revision ?? null;
    if (state !== null && state.apply !== null) {
      return { kind: 'recover' };
    }
    const { workspace, stance } = await this.#stance(entry.workspace);
    const reads = new QueueReads(); // The wait and the rest of the look judge one read of the Task.
    const wait = await this.#waitOf(entry, { workspace, stance }, reads);
    // Settings that cannot be read say nothing about the wait, so its question stays open.
    if (wait === undefined && stance.checks !== 'invalid') {
      await this.#closeDecision(entry);
    }
    // An edit ends what stands for the older text, whatever the settings say and for a draft too, so
    // that the same text written again later finds nothing of it.
    const task = await lookTask(reads, workspace, entry.ticket).catch((error: unknown) => {
      if (stance.checks === 'on') {
        throw error;
      }
      return undefined;
    });
    const textSha = task === undefined ? '' : taskSha256(task);
    const boundary = await this.files.boundary(entry);
    if (task !== undefined && [state, await this.files.question(entry), boundary].some((about) => about != null && about.text_sha256 !== textSha)) {
      return { kind: 'reset' };
    }
    if (task === undefined || stance.checks !== 'on') {
      if (stance.checks === 'off' && task !== undefined && boundary?.waits !== undefined) {
        await this.#dropAnswered(entry, workspace, task, boundary, stance);
      }
      // Retry the look in case the workspace's checks are enabled again.
      const revisable = state !== null || boundary !== undefined || stance.policy?.enabled === true || workspace.planRevision !== undefined;
      return this.#o.enabled && revisable ? { kind: 'none', again: true } : { kind: 'none' };
    }
    if (isDraft(task) || (await this.#liveJob(entry))) {
      return { kind: 'none' };
    }
    // Look again later: the settings can end the wait without an event. A watched landing is taken up
    // after the wait and then gets its full check.
    if (wait !== undefined) {
      return askedAbout(entry, textSha) ? { kind: 'none', again: true } : { kind: 'ask', reason: waitReason(wait), textSha };
    }
    if (state !== null && state.recheck_after.length > 0) {
      const ended = await endedOf(this.#o.queue.dependencyLookup, state.recheck_after);
      if (ended.landed.length > 0 || ended.completed.length > 0) {
        return { kind: 'watch_ended', ended, textSha };
      }
    }
    const busy = this.#o.checks.isRunning(entry.workspace, entry.ticket) || this.#o.auto()?.isPending(entry.workspace, entry.ticket) === true;
    const record = await this.#o.checks.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task));
    if (boundary !== undefined) {
      const answer = boundaryAnswer(record, boundary, stance);
      if (answer !== 'answered') {
        return { kind: 'await_check', reason: boundary.reason, trigger: answer === 'awaited' && !busy };
      }
      // A check that runs can replace the record that answers. Its failure is retried by the note.
      if (this.#o.checks.isRunning(entry.workspace, entry.ticket)) {
        return { kind: 'none' };
      }
      await removeAnswered(this.#writes, entry, boundary);
      this.#o.onAnswered?.();
    }
    if (!stance.acts || busy || record === undefined || recordVerdict(record) !== 'not_ready') {
      return { kind: 'none' };
    }
    const settings = { rounds: stance.policy!.rounds!, forceMajors: stance.policy!.forceMajors };
    const findings = revisionFindings(record);
    const counts = combinedCounts(record);
    if ((await this.#o.history.approvedAt(entry.workspace, entry.ticket, textSha)) !== undefined) {
      return { kind: 'ask', reason: { kind: 'approved', findings }, textSha };
    }
    const waits = await this.#o.queue.revisionWaits(entry);
    if (waits === 'gone') {
      return { kind: 'none' };
    }
    const deferring = waits.landsAfter.filter((row) => defers(row.state, counts.blocker > 0)).map(refOf);
    if (deferring.length > 0 || waits.buildsOn !== null) {
      return { kind: 'defer', watch: deferring, textSha };
    }
    const rounds = state?.rounds ?? 0;
    if (rounds >= settings.rounds) {
      if (counts.blocker > 0 || !settings.forceMajors) {
        return { kind: 'ask', reason: { kind: counts.blocker > 0 ? 'blockers' : 'majors', rounds, findings }, textSha };
      }
      return { kind: 'force', textSha, majors: counts.major, at: record.started_at };
    }
    if ((state?.failures ?? 0) >= MAX_REVISION_FAILURES) {
      const error = (await this.files.attempts(entry)).filter((attempt) => attempt.input_sha256 === textSha && attempt.error !== null).at(-1)?.error ?? null;
      return { kind: 'ask', reason: { kind: 'failed', error }, textSha };
    }
    if (state?.retry_at != null && Date.parse(state.retry_at) > this.#clock()) {
      return { kind: 'retry_wait', at: Date.parse(state.retry_at) };
    }
    const missing = this.#sandboxMissing();
    if (missing !== undefined) {
      return { kind: 'ask', reason: { kind: 'sandbox', detail: missing }, textSha };
    }
    return { kind: 'revise', target: { workspace, ticket: entry.ticket, task, textSha, record, findings, rounds } };
  }

  // While automatic checks are off, a full check by the user answers the note of a wait as any other
  // note, so that switching on again does not bring the wait back.
  async #dropAnswered(entry: QueueEntry, workspace: Workspace, task: string, note: RecheckBoundary, stance: RevisionStance): Promise<void> {
    if (boundaryAnswer(await this.#o.checks.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task)), note, stance) === 'answered') {
      await removeAnswered(this.#writes, entry, note);
    }
  }

  async #liveJob(ref: TicketRef): Promise<boolean> {
    const job = await this.#o.jobs.read(ref.workspace, ref.ticket);
    return job !== undefined && !TERMINAL_STATES.includes(job.state);
  }

  async #departed(entries: readonly QueueEntry[]): Promise<void> {
    const kept = new Set(entries.filter((entry) => entry.force !== true).map(keyOf));
    for (const ref of (await this.files.tickets()).filter((other) => !kept.has(keyOf(other)))) {
      try {
        await this.#closeQuestion(ref);
        await removeDeparted(this.#writes, ref);
      } catch (error) {
        console.error(error);
      }
    }
  }

  async #checkRunning(entries: readonly QueueEntry[]): Promise<void> {
    const running = this.#running;
    const entry = running === undefined ? undefined : entries.find((other) => keyOf(other) === running.key);
    if (running === undefined) {
      return;
    }
    let holds = entry !== undefined && entry.force !== true;
    if (holds && entry !== undefined) {
      const task = await this.#o.resolve(entry.workspace).then((workspace) => readTask(workspace, entry.ticket)).catch(() => undefined);
      holds = task !== undefined && taskSha256(task) === running.textSha && !(await this.#liveJob(entry)) && (await this.#o.history.approvedAt(entry.workspace, entry.ticket, running.textSha)) === undefined
        && belowCap((await this.#stance(entry.workspace)).stance, running.rounds);
    }
    if (!holds) {
      running.controller.abort();
    }
  }

  // Recover the question by ticket and time if the service stopped before saving its ID.
  async #closeQuestion(ref: TicketRef): Promise<void> {
    const intent = await this.files.question(ref);
    const id = intent === undefined ? undefined : intent.id ?? (await this.#o.questions.recover(refOf(ref), intent.asked_at));
    if (id !== undefined) {
      await this.#o.questions.answer(id);
      this.#changed();
    }
    await this.files.removeQuestion(ref);
  }

  // Close the question about a wait that ended or no longer counts. The text stays asked about, also
  // when the service stopped before saving the question's ID.
  async #closeDecision(entry: QueueEntry): Promise<void> {
    const intent = await this.files.question(entry);
    if (intent === undefined || !asksDecision(intent)) {
      return;
    }
    const id = intent.id ?? (await this.#o.questions.recover(refOf(entry), intent.asked_at));
    if (id !== undefined) {
      await saveAsked(this.#o.queue, entry, intent.text_sha256, id);
    }
    await this.#closeQuestion(entry);
  }

  // An old question can outlive a saved revision. Keep the recheck required for the saved text.
  async #reset(entry: QueueEntry): Promise<void> {
    await this.#closeQuestion(entry);
    await resetRevision(this.#writes, entry);
  }

  // Write the recheck boundary before clearing the watch so the queue keeps holding the ticket.
  // Only a landing needs the recheck: a completed ticket left main as it was.
  // A text that waits for a decision keeps its note and its watch until the wait ends.
  async #endWatches(entry: QueueEntry, { landed, completed }: EndedWatches, textSha: string): Promise<void> {
    const endedKeys = new Set([...landed, ...completed].map(keyOf));
    const changed = await this.#o.queue.reviseEntry(entry.workspace, entry.ticket, async (current) => {
      const state = writable(current, textSha);
      if (current === undefined || state === undefined || (await this.#waitOf(current)) !== undefined) {
        return false;
      }
      if (landed.length > 0) {
        await this.files.writeBoundary(entry, { text_sha256: textSha, at: this.#now(), reason: 'after_landing' });
      }
      current.revision = { ...state, recheck_after: state.recheck_after.filter((ref) => !endedKeys.has(keyOf(ref))) };
      return true;
    });
    if (changed && landed.length > 0) {
      this.#o.auto()?.trigger(entry.workspace, entry.ticket, 'after_landing');
    }
  }

  async #watch(entry: QueueEntry, watch: readonly TicketRef[], textSha: string): Promise<void> {
    const known = entry.revision?.recheck_after ?? [];
    if (watch.every((ref) => known.some((other) => keyOf(other) === keyOf(ref)))) {
      return;
    }
    await this.#o.queue.reviseEntry(entry.workspace, entry.ticket, async (current) => {
      const state = writable(current, textSha);
      if (current !== undefined && state !== undefined) {
        current.revision = { ...state, recheck_after: [...state.recheck_after, ...watch.filter((ref) => !state.recheck_after.some((other) => keyOf(other) === keyOf(ref)))] };
      }
    });
  }

  // Bind the majors bypass to the final check so it cannot carry over to another result.
  // Recheck the policy, Task text and approval under the ticket lock.
  async #force(entry: QueueEntry, decision: Extract<Decision, { kind: 'force' }>): Promise<void> {
    if (boundTo(entry.revision?.forced, decision)) {
      return;
    }
    await this.#o.queue.reviseEntry(entry.workspace, entry.ticket, async (current) => {
      const state = writable(current, decision.textSha);
      const { workspace, stance } = await this.#stance(entry.workspace);
      if (current === undefined || state === undefined || !stance.acts || !stance.policy!.forceMajors || state.rounds < stance.policy!.rounds!) {
        return;
      }
      const task = await readTask(workspace, entry.ticket).catch(() => undefined);
      if (task === undefined || taskSha256(task) !== decision.textSha || (await this.#o.history.approvedAt(entry.workspace, entry.ticket, decision.textSha)) !== undefined) {
        return;
      }
      const record = await this.#o.checks.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task));
      const counts = record === undefined ? undefined : combinedCounts(record);
      if (record?.started_at === decision.at && recordVerdict(record) === 'not_ready' && counts!.blocker === 0 && counts!.major === decision.majors) {
        current.revision = { ...state, forced: { text_sha256: decision.textSha, majors: decision.majors, at: decision.at } };
      }
    });
  }

  // Save the intent before asking so restart can recover even an answered question.
  // Restore the prior intent if a fresh policy check rules out the question.
  async #ask(entry: QueueEntry, reason: QuestionReason, textSha: string): Promise<void> {
    const about = refOf(entry);
    let intent = await this.files.question(entry);
    if (intent !== undefined && reason.kind === 'waits' && !asksDecision(intent)) {
      await this.#closeQuestion(entry);
      intent = undefined;
    }
    if (intent?.text_sha256 === textSha) {
      const id = intent.id ?? (await this.#o.questions.recover(about, intent.asked_at));
      if (id !== undefined) {
        if (intent.id === null) {
          await this.files.writeQuestion(entry, { ...intent, id });
        }
        return this.#keepQuestionId(entry, textSha, id, reason);
      }
    }
    const at = new Date(this.#clock());
    const next = { text_sha256: textSha, asked_at: at.toISOString(), reason: reason.kind, id: null };
    await this.files.writeQuestion(entry, next);
    let stands = false;
    try {
      stands = await this.#stillAsks(entry, reason);
    } finally {
      if (!stands) {
        await (intent === undefined ? this.files.removeQuestion(entry) : this.files.writeQuestion(entry, intent));
      }
    }
    if (!stands) {
      return undefined;
    }
    let id: string;
    try {
      id = await this.#o.questions.ask(revisionQuestion(entry.workspace, entry.ticket, reason), at, about);
    } catch (error) {
      this.#askRefused = true;
      console.error(`warning: the plan revision of ${keyOf(entry)} could not ask the coordinator (${errorText(error)}); it asks again at a later pass.`);
      return undefined;
    }
    await this.files.writeQuestion(entry, { ...next, id });
    this.#changed();
    return this.#keepQuestionId(entry, textSha, id, reason);
  }

  async #stillAsks(entry: QueueEntry, reason: QuestionReason): Promise<boolean> {
    if (reason.kind === 'waits') {
      return (await this.#waitNow(entry)) !== undefined;
    }
    const { stance } = await this.#stance(entry.workspace);
    if (reason.kind !== 'blockers' && reason.kind !== 'majors') {
      return stance.acts;
    }
    return stance.acts && !belowCap(stance, reason.rounds) && (reason.kind === 'blockers' || !stance.policy!.forceMajors);
  }

  async #keepQuestionId(entry: QueueEntry, textSha: string, id: string, reason: QuestionReason): Promise<void> {
    if (reason.kind === 'waits') {
      return saveAsked(this.#o.queue, entry, textSha, id);
    }
    if (entry.revision?.question_id === id) {
      return;
    }
    await this.#o.queue.reviseEntry(entry.workspace, entry.ticket, async (current) => {
      const state = writable(current, textSha);
      if (current !== undefined && state !== undefined) {
        current.revision = { ...state, question_id: id };
      }
    });
  }

  // Recheck approval under the ticket lock. Keep the final update check and launch synchronous
  // so the update drain sees every revision that starts.
  async #dispatch(target: RevisionTarget, ended: number): Promise<void> {
    const ws = target.workspace.name;
    await this.#o.queue.withTicket(ws, target.ticket, async () => {
      const entry = (await this.#o.entries()).find((other) => other.workspace === ws && other.ticket === target.ticket);
      const text = await readTask(target.workspace, target.ticket).catch(() => undefined);
      const word = lastWord(await this.#o.history.read(ws, target.ticket), target.textSha);
      if (this.#running !== undefined || this.#ended !== ended || this.#closed || entry === undefined || text === undefined || taskSha256(text) !== target.textSha || isDraft(text)
        || writable(entry, target.textSha)?.rounds !== target.rounds || (await this.#liveJob(entry)) || (await this.#o.history.approvedAt(ws, target.ticket, target.textSha)) !== undefined) {
        return;
      }
      const { stance } = await this.#stance(ws);
      if (belowCap(stance, target.rounds) && this.#o.updating?.() !== true) {
        this.#launch({ ...target, ...(stance.policy!.targeted ? { targeted: true, lastWord: word } : {}) }, revisionCodexSettings(this.#o.codex, stance.policy!));
      }
    });
  }

  #launch(target: RevisionTarget, settings: CodexCheckSettings): void {
    const controller = new AbortController();
    const ref = { workspace: target.workspace.name, ticket: target.ticket };
    this.#running = { key: keyOf(ref), ref, textSha: target.textSha, rounds: target.rounds, controller };
    this.#changed();
    this.#runDone = this.#revise(target, settings, controller.signal).catch((error: unknown) => console.error(error)).finally(() => {
      this.#ended += 1;
      this.#running = undefined;
      this.#changed();
      void this.wake();
    });
  }

  async #revise(target: RevisionTarget, settings: CodexCheckSettings, signal: AbortSignal): Promise<void> {
    const ref = { workspace: target.workspace.name, ticket: target.ticket };
    const name = RevisionFiles.attemptName(target.record.sha256, target.rounds + 1);
    const at = this.#now();
    const outcome = await this.#o.revise(target, settings, signal);
    const cancelled = signal.aborted || (!outcome.ok && outcome.kind === 'cancelled');
    const answers = outcome.ok ? outcome.answers : undefined;
    const redactor = answers === undefined ? undefined : new Redactor({ cwd: target.workspace.workCheckout, secrets: await factoryTokens({ stateDir: this.#o.stateDir }) });
    const waits = answers === undefined ? undefined : waitsOf(ref, target.findings, answers, (text) => redactor!.freeText(text));
    const attempt: RevisionAttempt = {
      at, round: target.rounds + 1, findings: target.findings, tokens: outcome.tokens, input_sha256: target.textSha, saved_sha256: null,
      error: outcome.ok ? (cancelled ? 'The plan revision was cancelled.' : null) : outcome.error, ...outcome.names,
      ...(answers === undefined ? {} : { answers: savedAnswers(answers) }), ...(waits === undefined ? {} : { waits }),
    };
    await this.files.writeAttempt(ref, name, attempt);
    if (cancelled || this.#closed) {
      return;
    }
    if (!outcome.ok && outcome.kind === 'sandbox') {
      this.#sandboxDown = outcome.error;
      return;
    }
    const applied = outcome.ok ? await applyRevision(this.#writes, target, outcome.task, name, () => signal.aborted || this.#closed) : 'failed';
    if (applied === 'failed') {
      await this.#o.queue.reviseEntry(ref.workspace, ref.ticket, async (current) => {
        const state = writable(current, target.textSha);
        if (current !== undefined && state !== undefined && state.rounds === target.rounds) {
          const failures = state.failures + 1;
          current.revision = { ...state, failures, retry_at: failures < MAX_REVISION_FAILURES ? new Date(this.#clock() + REVISION_RETRY_MS).toISOString() : null };
        }
      });
    } else if (applied === 'saved') {
      await this.#checkRevised(ref);
    }
  }

  async #recover(entry: QueueEntry): Promise<void> {
    if (await recoverRevision(this.#writes, entry)) {
      await this.#checkRevised(entry);
      this.#changed();
    }
  }

  async #checkRevised(ref: TicketRef): Promise<void> {
    if ((await this.#waitNow(ref)) === undefined) {
      this.#o.auto()?.trigger(ref.workspace, ref.ticket, 'after_revision');
    }
  }

  async #waitNow(ref: TicketRef): Promise<WaitNote | undefined> {
    const entry = (await this.#o.entries()).find((other) => keyOf(other) === keyOf(ref));
    return entry === undefined ? undefined : this.#waitOf(entry);
  }
}
