// The factory's plan revision: with the automatic Task checks on (SF_TASK_CHECK_AUTO and the
// workspace's plan check gate), in a workspace whose revision policy is on (src/plan-revision-settings.ts:
// its overlay's planning.plan_revision over its workspaces.json plan_revision, read afresh at every
// look, the view, the locked start, the force and the write), a queued ticket not forced by hand whose
// current Task file has a not_ready check (automatic or the dashboard's Check) is revised by Codex
// from both checks' findings (runRevision, src/task-check-codex.ts: the check's commit, the read-only
// wrapper only, the gate's Codex settings with the policy's model, effort and skills), up to the policy's
// rounds, each counted round checked again in full (after_revision) and held until a full check that
// started after it has a result. A failed or unusable revision is no round: it is tried once more
// REVISION_RETRY_MS later, then the user is asked; an unchanged text is a round. The queue starts the
// ticket by its own rules; with force_majors (workspaces.json only), a plan held only by majors after
// the final fresh check at the cap is forced (bound to that check's start, its majors and its text,
// all looked at again under the ticket's lock; an edit ends it; the run queue looks at it again under
// the ticket's lock before the start). Blockers left, majors with force_majors off, two failures, an
// approved plan with findings and a missing sandbox go to the user: one coordinator question per Task
// text, closed when the text changes or the entry leaves. A lands_after ticket planned or missing
// defers the revision, and with blockers a running or pushed one too, as does a builds_on ticket the
// queue cannot build on yet; those it defers for are watched, and a landing asks for a full check
// (after_landing). One revision runs at a time over every workspace, outside the queue's chain and its
// ticket locks; its write and a restart's recovery are src/plan-revision-apply.ts's. While the
// automatic checks run, watched landings and awaited boundaries are served whether the revision is on
// or off; it never revises, forces or asks while it is off. Where it does not act it holds the rest:
// src/plan-revision-admission.ts.
import { FactoryError } from './errors.js';
import { type JobStore, TERMINAL_STATES } from './jobs.js';
import { DEPENDENCY_RECHECK_MS, type QueueEntry, type RunQueue } from './queue.js';
import { dependenciesMerged, type DependencyLookup } from './queue-dependencies.js';
import type { PlanCheck, RevisionView } from './queue-plan.js';
import type { LookReads } from './queue-reads.js';
import { shared } from './setup-reads.js';
import { type RecheckBoundary, type RevisionAttempt, RevisionFiles, type RevisionState } from './queue-store.js';
import type { Workspace } from './registry.js';
import { boundaryAnswer, CHECKING, type CheckGate, gateOrOn, heldPlanCheck, revisionHold } from './plan-revision-admission.js';
import { applyRevision, defers, recoverRevision, type RevisionWrites, writable } from './plan-revision-apply.js';
import { belowCap, type RevisionPolicy, revisionCodexSettings, type RevisionStance, revisionStance } from './plan-revision-settings.js';
import { type CheckRecord, checkoutAtCommit, currentCheckSha256, placeImages, recordVerdict, type TaskChecks, taskImages } from './task-check.js';
import { type AutoChecks, type AutoTimers, planCheck } from './task-check-auto.js';
import {
  type CodexCheckSettings, combinedCounts, type QuestionReason, type RevisionCheckout, type RevisionFinding, revisionFindings, type RevisionOutcome, type RevisionQuestions, revisionQuestion,
} from './task-check-codex.js';
import { isDraft, readTask, taskSha256, type TicketRef } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';

// The time from a failed revision to its one retry, and the failures that go to the user.
export const REVISION_RETRY_MS = 10 * 60_000;
export const MAX_REVISION_FAILURES = 2;
// How often the watched lands_after tickets are looked at for a landing, whatever the free slots.
export const REVISION_WATCH_MS = DEPENDENCY_RECHECK_MS;

// What one revision is about: the Task text and its sha256, the not_ready record it starts from, its
// findings and the rounds counted before it.
export interface RevisionTarget {
  workspace: Workspace;
  ticket: string;
  task: string;
  textSha: string;
  record: CheckRecord;
  findings: RevisionFinding[];
  rounds: number;
}

// A revision's checkout as the check had it: the record's exact commit, the Task's images beside it.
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

// The questions (revisionQuestion, coordinatorQuestions) and the combined counts are in src/task-check-codex.ts.

// ------------------------------------------------------------------ the service

// The service's timers: real ones by default (unref'd, setTimeout's bound kept), a fake clock in the tests.
const REAL_TIMERS: AutoTimers = { setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 2 ** 31 - 1)).unref(), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) };

export interface PlanRevisionOptions {
  stateDir: string;
  // SF_TASK_CHECK_AUTO: off, the service acts on no workspace (it still reconciles a write's intent).
  enabled: boolean;
  // A workspace's plan check gate, read afresh: the service acts only on one that is on (none: always),
  // by the revision's patch it carries (TaskCheckPolicy.revisionPatch).
  gate?: (workspace: string) => Promise<CheckGate>;
  // A workspace read afresh: its workspaces.json plan_revision (Workspace.planRevision).
  resolve: (name: string) => Promise<Workspace>;
  // queue.json's entries (QueueStore.read) and the run queue.
  entries: () => Promise<QueueEntry[]>;
  queue: Pick<RunQueue, 'reviseEntry' | 'revisionWaits' | 'dependencyLookup' | 'withTicket'>;
  checks: Pick<TaskChecks, 'view' | 'store' | 'isRunning'>;
  // The automatic checks, read when used (sf serve makes them after the service).
  auto: () => Pick<AutoChecks, 'isPending' | 'trigger'> | undefined;
  jobs: JobStore;
  history: TicketHistory;
  // The gate's Codex settings (codexSettings), the base of every revision's.
  codex: CodexCheckSettings;
  // Runs one revision with the Codex settings resolved at its start under the ticket's lock
  // (revisionCodexSettings; sf serve: runRevision with prepareRevision).
  revise: (target: RevisionTarget, settings: CodexCheckSettings, signal: AbortSignal) => Promise<RevisionOutcome>;
  // Why no revision can run in a sandbox now (SF_SANDBOX off, no bwrap), or undefined.
  sandboxMissing: () => string | undefined;
  questions: RevisionQuestions;
  // The updating marker: while it is true no revision starts; the catch-up after the update asks for a pass (wake).
  updating?: () => boolean;
  // A question asked or closed, a revision started, ended or saved; never throws.
  onChange?: () => void;
  clock?: () => number;
  timers?: AutoTimers;
}

// What a look at a queued entry decided; none with again: not acted on now, looked at again later.
type Decision =
  | { kind: 'none'; again?: true }
  | { kind: 'reset' | 'recover' }
  | { kind: 'landed'; landed: TicketRef[]; textSha: string }
  | { kind: 'await_check'; reason: RecheckBoundary['reason']; trigger: boolean }
  | { kind: 'defer'; watch: TicketRef[]; textSha: string }
  | { kind: 'retry_wait'; at: number }
  | { kind: 'ask'; reason: QuestionReason; textSha: string }
  | { kind: 'force'; textSha: string; majors: number; at: string }
  | { kind: 'revise'; target: RevisionTarget };

const keyOf = (ref: TicketRef): string => `${ref.workspace}/${ref.ticket}`;
const refOf = (ref: TicketRef): TicketRef => ({ workspace: ref.workspace, ticket: ref.ticket });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
// The workspace as revisionHold reads it: that rule skips one without workspaces.json's plan_revision,
// but an overlay may turn the revision on without it, so its holds are read whatever the entry says
// (here and in sf health's readOnlyPlanCheck).
export const holdable = (workspace: Workspace): Workspace => (workspace.planRevision !== undefined ? workspace : { ...workspace, planRevision: { rounds: 1, forceMajors: false } });

// The watched tickets that landed: the run queue's merged check with a fetch, confirmed by fresh states.
async function landedOf(lookup: DependencyLookup, refs: readonly TicketRef[]): Promise<TicketRef[]> {
  const fetched = new Map<string, boolean>();
  const result: TicketRef[] = [];
  for (const ref of refs) {
    if ((await dependenciesMerged(lookup, [ref], fetched)) && (await lookup.setup.dependencyStates([ref], { fresh: true }))[0]?.state === 'merged') {
      result.push(refOf(ref));
    }
  }
  return result;
}

// Whether the bypass is bound to this text, these majors and the final check that started at at.
const boundTo = (forced: RevisionState['forced'] | undefined, final: { textSha: string; majors: number; at: string }): boolean =>
  forced != null && forced.text_sha256 === final.textSha && forced.majors === final.majors && forced.at === final.at;

// The plan revisions of sf serve (see the top of this file).
export class PlanRevisions {
  readonly files: RevisionFiles;
  readonly #o: PlanRevisionOptions;
  readonly #clock: () => number;
  readonly #timers: AutoTimers;
  #chain: Promise<void> = Promise.resolve();
  #queued: Promise<void> | undefined;
  #running: { key: string; ref: TicketRef; textSha: string; rounds: number; controller: AbortController } | undefined;
  #runDone: Promise<void> = Promise.resolve();
  // The revisions ended so far: a pass that read queue.json before one ended launches none (its read
  // may lack what that one wrote); the end's own pass looks again.
  #ended = 0;
  // An ask the coordinator refused in this pass: a timer brings the pass back.
  #askRefused = false;
  // Why a run found no sandbox it can hold (a platform bwrap cannot), until sf serve restarts.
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
      files: this.files, queue: options.queue, jobs: options.jobs, history: options.history, store: options.checks.store, resolve: options.resolve, now: () => this.#now(),
      liveJob: (ref) => this.#liveJob(ref), stance: async (workspace) => (await this.#stance(workspace)).stance,
    };
  }

  #changed = (): void => void Promise.resolve().then(() => this.#o.onChange?.()).catch((error: unknown) => console.error(error));

  #now = (): string => new Date(this.#clock()).toISOString();
  // The workspace and what the revision may do in it now (revisionStance), both read afresh: its
  // workspaces.json entry, then its gate with the overlay's patch.
  async #stance(name: string): Promise<{ workspace: Workspace; stance: RevisionStance }> {
    const workspace = await this.#o.resolve(name);
    return { workspace, stance: revisionStance(this.#o.enabled, await gateOrOn(this.#o.gate, name), workspace) };
  }
  // Asks for a pass; one waiting to begin covers this one too. Never rejects. It runs whatever the switches say.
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

  // Settles once the passes and the revision asked for so far have ended (tests).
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

  // Whether a revision is at work: its run and the write of its outcome.
  get running(): boolean {
    return this.#running !== undefined;
  }

  // The ticket of that revision, or none (serve-busy).
  get atWork(): TicketRef[] {
    return this.#running === undefined ? [] : [this.#running.ref];
  }

  // sf serve stops: no pass any more, the running revision is cancelled (nothing counted), no timer.
  close(): void {
    this.#closed = true;
    this.#running?.controller.abort();
    this.#timers.clearTimeout(this.#retryTimer);
    this.#timers.clearTimeout(this.#watchTimer);
  }

  // Whether a boundary of the ticket's current text is awaited: its next check must be full (fullDue).
  async boundaryPending(workspace: string, ticket: string): Promise<boolean> {
    try {
      const boundary = await this.files.boundary({ workspace, ticket });
      return boundary !== undefined && boundary.text_sha256 === taskSha256(await readTask(await this.#o.resolve(workspace), ticket));
    } catch { // no Task file or workspace: nothing is awaited
      return false;
    }
  }

  // Whether the revision acts on the ticket's not_ready checks: a queued entry not forced by hand in a
  // workspace whose automatic checks run and whose revision policy is on (managed: no notice of them).
  async managed(workspace: string, ticket: string): Promise<boolean> {
    try {
      const entry = (await this.#o.entries()).find((other) => other.workspace === workspace && other.ticket === ticket);
      return entry !== undefined && entry.force !== true && (await this.#stance(workspace)).stance.acts;
    } catch { // the queue or the workspace cannot be read: not managed, so the notice is sent
      return false;
    }
  }

  // The run queue's planCheck: planCheck's, with the revision's view where it acts (a boundary awaited after a landing
  // reads as checking); else planCheck's own, held (revisionHold) unless the workspace's policy cannot be read.
  // reads: a view's shared reads (src/queue-reads.ts): the check, the workspace's stance and the holds' reads once per look.
  async planCheck(workspace: string, ticket: string, entry?: QueueEntry, reads?: LookReads): Promise<PlanCheck> {
    const base = await planCheck(this.#o.checks, this.#o.auto(), workspace, ticket, this.#o.gate, reads);
    if (entry === undefined || entry.force === true) {
      return base;
    }
    try {
      const { workspace: resolved, stance } = await shared(reads, `stance:${workspace}`, () => this.#stance(workspace));
      if (!stance.acts) {
        return stance.checks === 'invalid' ? base : await heldPlanCheck(base, async () => revisionHold(this.files, this.#o.checks.store, holdable(resolved), entry, reads));
      }
      const view = await this.#view(entry, base, resolved, stance.policy!);
      return view === undefined ? base : view === 'checking' ? CHECKING : { ...base, revision: view };
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return base;
    }
  }

  // The revision's view of an entry of a workspace where it acts, by its policy now (cap: policy.rounds).
  async #view(entry: QueueEntry, base: PlanCheck, workspace: Workspace, policy: RevisionPolicy): Promise<RevisionView | 'checking' | undefined> {
    const settings = { rounds: policy.rounds!, forceMajors: policy.forceMajors };
    if (this.#running?.key === keyOf(entry) || (entry.revision?.apply ?? null) !== null) {
      return { state: 'revising' };
    }
    const task = await readTask(workspace, entry.ticket);
    const textSha = taskSha256(task);
    const state = entry.revision?.text_sha256 === textSha ? entry.revision : null;
    const rounds = state?.rounds ?? 0;
    // Watched tickets not yet confirmed landed: held, so a landing the queue sees first never starts it
    // before its landing check.
    if (state !== null && state.recheck_after.length > 0) {
      return 'checking';
    }
    const record = await this.#o.checks.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task));
    const boundary = await this.files.boundary(entry);
    const answer = boundary?.text_sha256 === textSha ? boundaryAnswer(record, boundary) : 'answered';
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

  // One pass: the sidecars and questions of tickets that left the queue or were forced by hand go; the
  // running revision is cancelled when its entry no longer holds; each entry not forced is looked at
  // in queue order and what it needs is done; one revision starts when none runs.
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
        watching ||= (entry.revision?.recheck_after.length ?? 0) > 0 || (decision.kind === 'defer' && decision.watch.length > 0) || (decision.kind === 'none' && decision.again === true);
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
    // Watched tickets are looked at again later, and so is an ask the coordinator refused.
    if (watching || this.#askRefused) {
      this.#watchTimer = this.#timers.setTimeout(() => void this.wake(), REVISION_WATCH_MS);
    }
  }

  #act(entry: QueueEntry, decision: Decision): Promise<void> | undefined {
    const kind = decision.kind;
    return kind === 'reset' ? this.#reset(entry) : kind === 'recover' ? this.#recover(entry) : kind === 'landed' ? this.#landed(entry, decision.landed, decision.textSha)
      : kind === 'defer' ? this.#watch(entry, decision.watch, decision.textSha) : kind === 'ask' ? this.#ask(entry, decision.reason, decision.textSha)
        : kind === 'force' ? this.#force(entry, decision) : undefined;
  }

  // What the entry needs (see the top of this file): a write's intent is reconciled whatever the
  // switches say; with the automatic checks on, an outside edit resets the state, watched landings and
  // awaited boundaries are served; only a revision that acts revises, defers, forces or asks.
  async #look(entry: QueueEntry): Promise<Decision> {
    const state = entry.revision ?? null;
    if (state !== null && state.apply !== null) {
      return { kind: 'recover' };
    }
    const { workspace, stance } = await this.#stance(entry.workspace);
    if (stance.checks !== 'on') {
      // Looked at again later where a revision may have left a re-check to ask for once the checks are on.
      const revisable = state !== null || stance.policy?.enabled === true || workspace.planRevision !== undefined;
      return this.#o.enabled && revisable ? { kind: 'none', again: true } : { kind: 'none' };
    }
    const task = await readTask(workspace, entry.ticket);
    if (isDraft(task) || (await this.#liveJob(entry))) {
      return { kind: 'none' };
    }
    const textSha = taskSha256(task);
    const intent = await this.files.question(entry);
    if ((state !== null && state.text_sha256 !== textSha) || (intent !== undefined && intent.text_sha256 !== textSha)) {
      return { kind: 'reset' };
    }
    if (state !== null && state.recheck_after.length > 0) {
      const landed = await landedOf(this.#o.queue.dependencyLookup, state.recheck_after);
      if (landed.length > 0) {
        return { kind: 'landed', landed, textSha };
      }
    }
    const busy = this.#o.checks.isRunning(entry.workspace, entry.ticket) || this.#o.auto()?.isPending(entry.workspace, entry.ticket) === true;
    const record = await this.#o.checks.store.read(entry.workspace, entry.ticket, await currentCheckSha256(workspace, entry.ticket, task));
    const boundary = await this.files.boundary(entry);
    if (boundary !== undefined) {
      const answer = boundary.text_sha256 === textSha ? boundaryAnswer(record, boundary) : 'answered';
      if (answer !== 'answered') {
        return { kind: 'await_check', reason: boundary.reason, trigger: answer === 'awaited' && !busy };
      }
      await this.files.removeBoundary(entry);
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

  async #liveJob(ref: TicketRef): Promise<boolean> {
    const job = await this.#o.jobs.read(ref.workspace, ref.ticket);
    return job !== undefined && !TERMINAL_STATES.includes(job.state);
  }

  async #departed(entries: readonly QueueEntry[]): Promise<void> {
    const kept = new Set(entries.filter((entry) => entry.force !== true).map(keyOf));
    for (const ref of (await this.files.tickets()).filter((other) => !kept.has(keyOf(other)))) {
      try {
        await this.#closeQuestion(ref);
        await this.files.removeAll(ref);
      } catch (error) {
        console.error(error);
      }
    }
  }

  // The running revision is cancelled (nothing counted) when its entry left, was forced by hand or
  // approved, its job runs, its text changed or the revision no longer acts on its workspace below its cap.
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

  // Closes the ticket's question: an intent without its id (a stop between the ask and its id) is
  // recovered by attribution and time first; then the intent goes.
  async #closeQuestion(ref: TicketRef): Promise<void> {
    const intent = await this.files.question(ref);
    const id = intent === undefined ? undefined : intent.id ?? (await this.#o.questions.recover(refOf(ref), intent.asked_at));
    if (id !== undefined) {
      await this.#o.questions.answer(id);
      this.#changed();
    }
    await this.files.removeQuestion(ref);
  }

  // An outside edit: the entry's revision state, its question and its sidecars go.
  // A boundary of the text on disk (a round saved after the old question) stays: its re-check is awaited.
  async #reset(entry: QueueEntry): Promise<void> {
    await this.#closeQuestion(entry);
    const onDisk = async (): Promise<string> => taskSha256(await readTask(await this.#o.resolve(entry.workspace), entry.ticket));
    await this.#o.queue.reviseEntry(entry.workspace, entry.ticket, async (current) => {
      if (current?.revision != null && current.revision.apply === null && current.revision.text_sha256 !== (await onDisk())) {
        current.revision = null;
      }
    });
    await this.files.unstage(entry);
    const boundary = await this.files.boundary(entry);
    if (boundary !== undefined && boundary.text_sha256 !== (await onDisk())) {
      await this.files.removeBoundary(entry);
    }
  }

  // Watched tickets landed: they leave the watch, the boundary is set and a full check asked for.
  async #landed(entry: QueueEntry, landed: readonly TicketRef[], textSha: string): Promise<void> {
    const changed = await this.#o.queue.reviseEntry(entry.workspace, entry.ticket, async (current) => {
      const state = writable(current, textSha);
      if (current === undefined || state === undefined) {
        return false;
      }
      await this.files.writeBoundary(entry, { text_sha256: textSha, at: this.#now(), reason: 'after_landing' });
      current.revision = { ...state, recheck_after: state.recheck_after.filter((ref) => !landed.some((other) => keyOf(other) === keyOf(ref))) };
      return true;
    });
    if (changed) {
      this.#o.auto()?.trigger(entry.workspace, entry.ticket, 'after_landing');
    }
  }

  // The tickets the revision waits for are watched for their landing.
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

  // The bypass of a plan held only by majors after the last round, bound to the final check. Under the
  // ticket's lock, all looked at again: the revision acting with force_majors (workspaces.json) and its
  // cap spent, the same text, no approval, and that text's check the same final one (its start), not
  // ready by majors alone and as many.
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

  // Asks once per Task text: the intent with its time first, the id after the ask; an intent without
  // an id is recovered by attribution and time (an answered receipt too), else asked again. A refused
  // ask is logged and tried again at a later pass. Right before the ask, the policy is read again
  // (#stillAsks); a question that no longer stands asks nothing and puts back the intent it replaced.
  async #ask(entry: QueueEntry, reason: QuestionReason, textSha: string): Promise<void> {
    const about = refOf(entry);
    const intent = await this.files.question(entry);
    if (intent?.text_sha256 === textSha) {
      const id = intent.id ?? (await this.#o.questions.recover(about, intent.asked_at));
      if (id !== undefined) {
        if (intent.id === null) {
          await this.files.writeQuestion(entry, { ...intent, id });
        }
        return this.#keepQuestionId(entry, textSha, id);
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
    return this.#keepQuestionId(entry, textSha, id);
  }

  // Whether a question #look decided on still stands now: the revision acting (the checks on and it
  // enabled with a cap); about what the last round left, its cap still spent and, for majors alone,
  // force_majors still off.
  async #stillAsks(entry: QueueEntry, reason: QuestionReason): Promise<boolean> {
    const { stance } = await this.#stance(entry.workspace);
    if (reason.kind !== 'blockers' && reason.kind !== 'majors') {
      return stance.acts;
    }
    return stance.acts && !belowCap(stance, reason.rounds) && (reason.kind === 'blockers' || !stance.policy!.forceMajors);
  }

  async #keepQuestionId(entry: QueueEntry, textSha: string, id: string): Promise<void> {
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

  // A revision starts under the ticket's lock (the approvals' and the writers'), after a last look:
  // still queued and not forced by hand, no revision ended since the pass read the queue, the same
  // text and rounds (no write under way), not a skeleton, no live job, no approval of it, still acting
  // below the cap read now (the write looks at the check and the dependencies again), and last no
  // update: with nothing awaited between that look and the launch, a revision that sf update's drain
  // does not see in serve-busy never starts. The Codex settings it runs with are resolved here, from
  // the same policy. An approval after the start is the running revision's cancel.
  async #dispatch(target: RevisionTarget, ended: number): Promise<void> {
    const ws = target.workspace.name;
    await this.#o.queue.withTicket(ws, target.ticket, async () => {
      const entry = (await this.#o.entries()).find((other) => other.workspace === ws && other.ticket === target.ticket);
      const text = await readTask(target.workspace, target.ticket).catch(() => undefined);
      if (this.#running !== undefined || this.#ended !== ended || this.#closed || entry === undefined || text === undefined || taskSha256(text) !== target.textSha || isDraft(text)
        || writable(entry, target.textSha)?.rounds !== target.rounds || (await this.#liveJob(entry)) || (await this.#o.history.approvedAt(ws, target.ticket, target.textSha)) !== undefined) {
        return;
      }
      const { stance } = await this.#stance(ws);
      if (belowCap(stance, target.rounds) && this.#o.updating?.() !== true) {
        this.#launch(target, revisionCodexSettings(this.#o.codex, stance.policy!));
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

  // One revision: the run, its attempt record, then its failure or its write; cancelled, nothing counts.
  async #revise(target: RevisionTarget, settings: CodexCheckSettings, signal: AbortSignal): Promise<void> {
    const ref = { workspace: target.workspace.name, ticket: target.ticket };
    const name = RevisionFiles.attemptName(target.record.sha256, target.rounds + 1);
    const at = this.#now();
    const outcome = await this.#o.revise(target, settings, signal);
    const cancelled = signal.aborted || (!outcome.ok && outcome.kind === 'cancelled');
    const attempt: RevisionAttempt = {
      at, round: target.rounds + 1, findings: target.findings, tokens: outcome.tokens, input_sha256: target.textSha, saved_sha256: null,
      error: outcome.ok ? (cancelled ? 'The plan revision was cancelled.' : null) : outcome.error, ...outcome.names,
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
      this.#o.auto()?.trigger(ref.workspace, ref.ticket, 'after_revision');
    }
  }

  // A write under way after a restart (recoverRevision): a round it counted asks for its full re-check.
  async #recover(entry: QueueEntry): Promise<void> {
    if (await recoverRevision(this.#writes, entry)) {
      this.#o.auto()?.trigger(entry.workspace, entry.ticket, 'after_revision');
      this.#changed();
    }
  }
}
