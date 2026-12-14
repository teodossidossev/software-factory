// A journaled continuation's effects as its classic handler makes them (ADR 0006, an interrupted
// step; the journal: src/workflow-continuation-journal.ts, the saved inputs: src/continuation-inputs.ts).
//
// Core.continueOnFirstChange and the decision's continueWith run the handler inside the
// continuation's journal (journalScope) when its record has an intent. Each write the handler makes
// through journaled (a ledger, a gate override, a Skip, a waiver, a Fix, an event, a job.json write,
// a launch) is then one effect: on its first run its input is frozen (saved as a sidecar), the
// effect recorded, the write made and the effect marked done once its proof is seen; on a replay
// (the pickup, the gate barrier, the same command again) a done effect is skipped and its saved
// input returned, and an effect recorded but not done is probed first and written again from its
// saved input only when its proof is missing. Branches (journaledChoice) replay the saved choice.
//
// Every state change a journaled handler makes through Core.transition is a job_write
// transition/<to>/<n> and an event state/<to>/<n>, n its one-based ordinal among the handler's
// changes to that state (the same on a replay). job.json carries continuation_write with the
// effect's identity and the event its continuation and effect tags: those are their proofs. A
// missing state event is appended outside DecisionRecorder.record with its saved timestamp: the
// recorder's pending-row reconciliation owns the decision row.
//
// Outside a journal (a classic job, a legacy continuation) each write runs as it did.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import type { EventRecord } from '../job-events.js';
import type { Job, JobStore } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import { safeText, type Scrub } from '../review-results.js';
import { type BranchChoice, type GuardScan, readInput, saveInput } from '../continuation-inputs.js';
import { checkpointRedactor, WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { effectId, type JournalEffect, journalEntry, type JournalKind } from '../workflow-continuation-journal.js';
import { canonical } from '../workflow-snapshot.js';
import { launchProved } from './continuation-effects.js';

// The journal a handler runs in: the continuation's key, its job (by run), the store and the
// redaction its inputs are scrubbed with, and the ordinals of its state changes so far by state.
export interface JournalScope {
  key: string;
  workspace: string;
  ticket: string;
  createdAt: string;
  jobDir: string;
  jobs: JobStore;
  store: WorkflowCheckpointStore;
  scrub: Scrub;
  ordinals: Map<string, number>;
  // False once the handler returned: what it launched (a turn, a review, MR preparation's steps) runs
  // on in its async context, outside the journal.
  open: boolean;
  // A stock continuation's decision applied (Core.applyInFlight) before its first effect is recorded:
  // its first change; absent for a decision's continuation, consumed and staged in one write.
  apply?: () => Promise<void>;
  // The launches this run staged (planLaunch): launched without a probe, their proof still to come.
  staged: Set<string>;
  // Whether this run wrote a state change of the journal (Core's): its launch follows that publication
  // here, whatever an earlier run staged, so it runs without a probe.
  published: boolean;
}

export const journalScope = new AsyncLocalStorage<JournalScope>();

// The job a journaled write names: its workspace and ticket, and its run when the caller has it.
export type JournalJob = Pick<Job, 'workspace' | 'ticket'> & { created_at?: string };

// The journal of the job's run, when work runs in one (another job's or run's is none).
export function journalOf(job: JournalJob): JournalScope | undefined {
  const scope = journalScope.getStore();
  return scope !== undefined && scope.open && scope.workspace === job.workspace && scope.ticket === job.ticket && (job.created_at === undefined || scope.createdAt === job.created_at) ? scope : undefined;
}

// Runs work in the continuation's journal when the job's checkpoint holds its record with an intent;
// else (a legacy continuation, none, a classic job) as it is. Only in the runner, as the lock's owner.
export async function withJournal<T>(jobs: JobStore, stateDir: string, job: Job, key: string, work: () => Promise<T>, apply?: () => Promise<void>): Promise<T> {
  const scrub = await checkpointRedactor({ worktree: job.worktree ?? '', stateDir });
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const store = new WorkflowCheckpointStore(jobDir, job, scrub);
  const record = existsSync(join(jobDir, CHECKPOINT_FILE)) ? (await store.load())?.continuations?.[key] : undefined;
  if (record?.intent === undefined) {
    return work();
  }
  const scope: JournalScope = { key, workspace: job.workspace, ticket: job.ticket, createdAt: job.created_at, jobDir, jobs, store, scrub, ordinals: new Map(), open: true, staged: new Set(), published: false, ...(apply !== undefined ? { apply } : {}) };
  try {
    return await journalScope.run(scope, work);
  } finally {
    scope.open = false;
  }
}

const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

// The effect of a kind and selector in the scope's journal as the checkpoint holds it now.
async function entryOf(scope: JournalScope, kind: JournalKind, selector: string): Promise<JournalEffect | undefined> {
  return journalEntry((await scope.store.load())?.continuations?.[scope.key]?.intent, kind, selector);
}

// One effect (the file's header): fresh, the input a first run freezes (redacted by the caller with
// scope.scrub); probe, whether the saved input's write is there already; write, the write from it.
// The input used: the saved one on a replay. Outside a journal: fresh's input written, nothing kept.
export async function journaled<P>(job: JournalJob, kind: Exclude<JournalKind, 'say'>, selector: string, fresh: () => P | Promise<P>,
  probe: (saved: P) => Promise<boolean>, write: (saved: P) => Promise<void>): Promise<P> {
  const scope = journalOf(job);
  if (scope === undefined) {
    const input = await fresh();
    await write(input);
    return input;
  }
  const found = await entryOf(scope, kind, selector);
  if (found !== undefined) {
    const saved = await readInput<P>(scope.jobDir, kind, found.input_sha256!);
    if (!found.done) {
      if (!(await probe(saved))) {
        await write(saved);
      }
      await scope.store.markContinuationEffect(scope.key, kind, selector);
    }
    return saved;
  }
  const input = await recordEffect(scope, kind, selector, await fresh());
  await write(input);
  await scope.store.markContinuationEffect(scope.key, kind, selector);
  return input;
}

// An effect's input saved with its free text redacted (the scope's checkpointRedactor) and the effect
// recorded, the continuation's decision applied first. The input as saved: what its write uses.
export async function recordEffect<P>(scope: JournalScope, kind: Exclude<JournalKind, 'say'>, selector: string, input: P): Promise<P> {
  await scope.apply?.();
  const kept = redacted(scope, input);
  const digest = await saveInput(scope.jobDir, kind, kept);
  await scope.store.recordContinuationEffect(scope.key, { kind, selector, input_sha256: digest });
  return kept;
}

// A branch (go_on, fix, prepare): the choice decide makes, saved before anything depends on it, and
// the saved one on a replay. Outside a journal: decide's.
export async function journaledChoice<C extends BranchChoice>(job: JournalJob, selector: 'go_on' | 'fix' | 'prepare', decide: () => C | Promise<C>): Promise<C> {
  const saved = await journaled(job, 'branch', selector, async () => ({ choice: await decide() }), async () => true, async () => undefined);
  return saved.choice as C;
}

// A preparation's guard branch saved with the scan it was chosen on (decide's inputs), before anything
// depends on it; a replay takes the saved branch and scan, decide not run (no scan again). Outside a
// journal: decide's. A branch another step saved (staged_fix) has no inputs.
export function journaledGuard(job: JournalJob, decide: () => Promise<{ choice: BranchChoice; inputs: GuardScan }>): Promise<{ choice: BranchChoice; inputs?: GuardScan }> {
  return journaled(job, 'branch', 'prepare', decide, async () => true, async () => undefined);
}

// The choice saved under a branch's selector in the job's journal; undefined outside one or before it.
export async function savedChoice(job: JournalJob, selector: 'go_on' | 'fix' | 'prepare'): Promise<BranchChoice | undefined> {
  const scope = journalOf(job);
  return scope === undefined ? undefined : (await savedEffect<{ choice: BranchChoice }>(scope, 'branch', selector))?.input.choice;
}

// A going on's branch (TurnsPart.goOn), saved before anything depends on it: the user's Fix, or the
// round again, the review's record removed too unless both verdicts were stored (rerun_review), the
// gate's always. Replayed, the saved choice.
export function goOnChoice(jobs: Pick<JobStore, 'readReview' | 'readGate'>, job: Job, claude: boolean, fix: boolean): Promise<'fix' | 'rerun' | 'rerun_review'> {
  return journaledChoice(job, 'go_on', async () => {
    if (fix) {
      return 'fix';
    }
    const review = claude ? await jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined;
    const gate = job.error?.code === 'escalated' ? undefined : await jobs.readGate(job.workspace, job.ticket, job.iteration);
    return claude && !(gate !== undefined && 'verdict' in gate && review !== undefined && 'verdict' in review) ? 'rerun_review' : 'rerun';
  });
}

// A review record a going on removes so its reviewer runs again (review_reset gate or review): in a
// journal, bound to its iteration and the digest of the record selected, so a replay removes that
// record or none (one gone or replaced since is never touched); a record missing at the first run is
// no effect. Outside a journal, removed as it is.
export async function journaledReset(jobs: Pick<JobStore, 'readReview' | 'readGate' | 'removeReview' | 'removeGate'>, job: Job, which: 'gate' | 'review'): Promise<void> {
  const read = (iteration: number): Promise<unknown> => (which === 'gate' ? jobs.readGate(job.workspace, job.ticket, iteration) : jobs.readReview(job.workspace, job.ticket, iteration)).catch(() => undefined);
  const remove = (iteration: number): Promise<void> => (which === 'gate' ? jobs.removeGate(job.workspace, job.ticket, iteration) : jobs.removeReview(job.workspace, job.ticket, iteration));
  const scope = journalOf(job);
  if (scope === undefined) {
    return remove(job.iteration);
  }
  if ((await entryOf(scope, 'review_reset', which)) === undefined && (await read(job.iteration)) === undefined) {
    return;
  }
  await journaled(job, 'review_reset', which, async () => ({ iteration: job.iteration, record_sha256: digestOf(await read(job.iteration))! }),
    async (saved) => digestOf(await read(saved.iteration)) !== saved.record_sha256,
    async (saved) => (digestOf(await read(saved.iteration)) === saved.record_sha256 ? remove(saved.iteration) : undefined));
}

// The lines of the job's events.jsonl, parsed (a line cut off by a crash reads as nothing).
async function events(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>): Promise<Array<Record<string, unknown> | undefined>> {
  return (await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '')).split('\n').map((line) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch { // a cut line proves nothing
      return undefined;
    }
  });
}

// Whether the log holds the event a continuation's effect appended (its tags).
export async function hasTaggedEvent(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>, continuation: string, effect: string): Promise<boolean> {
  return (await events(jobs, job)).some((event) => event?.continuation === continuation && event.effect === effect);
}

// Whether the log holds a turn's prompt keyed with the continuation's launch (a Fix launch's proof).
export async function hasKeyedPrompt(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>, continuation: string): Promise<boolean> {
  return (await events(jobs, job)).some((event) => typeof event?.prompt === 'string' && event.launch === continuation);
}

// An event of the job (event selector): in a journal, its exact record saved and appended once with
// the continuation's and the effect's tags; outside one, appended as it is.
export async function journaledEvent(jobs: Pick<JobStore, 'appendEvent'>, job: JournalJob, selector: string, record: () => EventRecord): Promise<void> {
  const scope = journalOf(job);
  const id = effectId('event', selector);
  await journaled(job, 'event', selector, () => ({ record: record() as unknown as Record<string, unknown> }),
    async () => scope !== undefined && (await hasTaggedEvent(scope.jobs, job, scope.key, id)),
    (saved) => jobs.appendEvent(job.workspace, job.ticket, { ...(saved.record as EventRecord), ...(scope !== undefined ? { continuation: scope.key, effect: id } : {}) }));
}

// An event a handler appends only after its publication, recorded in its journal before that
// publication (its exact record saved now, appended later by journaledEvent or, after a cut, by the
// reconciliation): a publication never finalizes a journal that misses it. Outside a journal, nothing.
export async function planEvent(job: JournalJob, selector: string, record: () => EventRecord): Promise<void> {
  const scope = journalOf(job);
  if (scope === undefined || (await entryOf(scope, 'event', selector)) !== undefined) {
    return;
  }
  await recordEffect(scope, 'event', selector, { record: record() as unknown as Record<string, unknown> });
}

// A job.json write as a journal keeps it: the exact fields set and removed, and a transition's
// action, source, destination, error, iteration and time.
export interface JobWriteInput {
  set: Record<string, unknown>;
  remove: string[];
  transition?: { action: string; from: Job['state']; to: Job['state']; error: { code: string; message: string } | null; iteration: number; updated_at: string };
}

// The fields next sets and removes against job (continuation_write aside).
export function jobDiff(job: Job, next: Job): Pick<JobWriteInput, 'set' | 'remove'> {
  const set: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(next)) {
    if (field !== 'continuation_write' && canonical(value) !== canonical((job as Record<string, unknown>)[field])) {
      set[field] = value;
    }
  }
  const remove = Object.keys(job).filter((field) => field !== 'continuation_write' && !Object.hasOwn(next, field));
  return { set, remove };
}

// A saved job.json write applied to the job as it is now, tagged with the effect.
export function applyJobWrite(job: Job, input: Pick<JobWriteInput, 'set' | 'remove'>, tag: Job['continuation_write']): Job {
  const next: Record<string, unknown> = { ...job, ...input.set };
  for (const field of [...input.remove, 'continuation_write']) {
    delete next[field];
  }
  return { ...(next as Job), ...(tag !== undefined ? { continuation_write: tag } : {}) };
}

// A job.json write outside a transition (job_write restore_stop, pin, publish, restart): in a journal,
// its fields frozen against job.json as it is before it, written with continuation_write and proved by
// it; outside one, next written as it is.
export async function journaledJobWrite(jobs: JobStore, selector: 'restore_stop' | 'pin' | 'publish' | 'restart', next: Job): Promise<void> {
  const scope = journalOf(next);
  const tag = scope === undefined ? undefined : { continuation: scope.key, effect: effectId('job_write', selector) };
  const now = async (): Promise<Job> => (await jobs.read(next.workspace, next.ticket)) ?? next;
  await journaled(next, 'job_write', selector, async () => jobDiff(await now(), next), async () => tag !== undefined && (await now()).continuation_write?.effect === tag.effect && (await now()).continuation_write?.continuation === tag.continuation,
    async (saved) => jobs.write(scope === undefined ? next : applyJobWrite(await now(), saved, tag)));
}

// A ledger write (ledger accept, settle or fix): the ledger compute makes from the one it read (and an
// Accept's unapplied findings), saved with the prior ledger's digest; proved by the ledger's digest.
// The input used: the saved one on a replay, never computed again. A missing write is made only over
// the ledger it was computed from (the saved prior digest): one changed since is checkpoint_conflict.
export async function journaledLedger(jobs: Pick<JobStore, 'readLedger' | 'writeLedger'>, job: JournalJob, selector: 'accept' | 'settle' | 'fix', compute: () => { ledger: LedgerEntry[]; unapplied?: unknown[] } | Promise<{ ledger: LedgerEntry[]; unapplied?: unknown[] }>):
  Promise<{ ledger: LedgerEntry[]; unapplied?: unknown[] }> {
  const saved = await journaled(job, 'ledger', selector, async () => {
    const prior = digestOf(await jobs.readLedger(job.workspace, job.ticket));
    const made = await compute();
    return { prior_sha256: prior, ledger: made.ledger as unknown as Record<string, unknown>[], ...(made.unapplied !== undefined ? { unapplied: scrubTexts(job, made.unapplied) as Record<string, unknown>[] } : {}) };
  }, async (input) => digestOf(await jobs.readLedger(job.workspace, job.ticket)) === digestOf(input.ledger), async (input) => {
    if (digestOf(await jobs.readLedger(job.workspace, job.ticket)) !== input.prior_sha256) {
      throw new FactoryError('checkpoint_conflict', 'The ledger changed since its write was recorded.');
    }
    await jobs.writeLedger(job.workspace, job.ticket, input.ledger as unknown as LedgerEntry[]);
  });
  return { ledger: saved.ledger as unknown as LedgerEntry[], ...(saved.unapplied !== undefined ? { unapplied: saved.unapplied } : {}) };
}

// The key a launch's turn is keyed with (its prompt's launch): the journal's continuation; none outside one.
export const launchKey = (job: JournalJob): string | undefined => journalOf(job)?.key;

// The state a launch runs in: a Fix turn's working, a review's awaiting_review, MR preparation's
// preparing_mr; the runner's pickup starts a launch interrupted there again (an interrupted step's
// new attempt, ADR 0006).
export const LAUNCH_STATES: Readonly<Record<'fix' | 'review' | 'mr_prep', Job['state']>> = { fix: 'working', review: 'awaiting_review', mr_prep: 'preparing_mr' };

// A launch's input: bound to the workflow destination's attempt, else the job's counter (its
// iteration, or MR preparation's attempts), and a Retry's named check.
async function launchInput(scope: JournalScope, counter: number, check: string | null): Promise<{ binding: string | number; check: string | null }> {
  const record = (await scope.store.load())?.continuations?.[scope.key];
  return { binding: record?.route === 'workflow' && record.destination_attempt !== null ? record.destination_attempt : counter, check };
}

// A launch staged before the state change that publishes it: every effect a handler makes after its
// publication is then in its journal before the job moves, so a pickup that finds the job moved on
// never takes the recorded prefix for the whole journal. Recorded once; outside a journal, nothing.
export async function planLaunch(job: JournalJob, selector: 'fix' | 'review' | 'mr_prep', counter: number, check: string | null): Promise<void> {
  const scope = journalOf(job);
  if (scope === undefined || (await entryOf(scope, 'launch', selector)) !== undefined) {
    return;
  }
  await recordEffect(scope, 'launch', selector, await launchInput(scope, counter, check));
  scope.staged.add(selector);
}

// A launch (launch fix, review, mr_prep): staged (planLaunch) or recorded before it runs, and never
// marked here: it is marked done only once its proof is seen (continuation-effects.ts's launchProved:
// a keyed prompt, a bound result, a durable admission; at the settlement, the gate barrier or the
// pickup), so a cut after it never finalizes its continuation without it. A launch an earlier run
// recorded (a replay) launches nothing when its proof is there (marked now), else again (the
// interrupted step's new attempt). A done launch: nothing. Outside a journal, launch runs as it is.
export async function journaledLaunch(job: JournalJob, selector: 'fix' | 'review' | 'mr_prep', counter: number, check: string | null, launch: () => unknown): Promise<void> {
  const scope = journalOf(job);
  if (scope === undefined) {
    await launch();
    return;
  }
  const found = await entryOf(scope, 'launch', selector);
  if (found?.done === true) {
    return;
  }
  if (found === undefined) {
    await recordEffect(scope, 'launch', selector, await launchInput(scope, counter, check));
  } else if (!scope.staged.has(selector) && !scope.published) {
    const checkpoint = (await scope.store.load())!;
    const current = (await scope.jobs.read(scope.workspace, scope.ticket))!;
    if (await launchProved(scope.jobs, current, checkpoint, scope.key, selector, await readInput<{ binding: string | number }>(scope.jobDir, 'launch', found.input_sha256!))) {
      await scope.store.markContinuationEffect(scope.key, 'launch', selector);
      return;
    }
  }
  await launch();
}

// The next ordinal of a state change to the state in the scope (one-based).
export function nextOrdinal(scope: JournalScope, to: string): number {
  const n = (scope.ordinals.get(to) ?? 0) + 1;
  scope.ordinals.set(to, n);
  return n;
}

// A saved effect's entry and input, when the scope's journal has it.
export async function savedEffect<P>(scope: JournalScope, kind: Exclude<JournalKind, 'say'>, selector: string): Promise<{ entry: JournalEffect; input: P } | undefined> {
  const entry = await entryOf(scope, kind, selector);
  return entry === undefined ? undefined : { entry, input: await readInput<P>(scope.jobDir, kind, entry.input_sha256!) };
}

// Whether the journal the job's handler replays in holds a state change recorded and not yet proved
// whose saved fields publish the decision (workflow_decision): a gate that applied the decision before
// the cut lets the replay go on to that publication instead of deciding again.
export async function journalPublishes(job: JournalJob, decisionId: string): Promise<boolean> {
  const scope = journalOf(job);
  for (const entry of (await scope?.store.load())?.continuations?.[scope!.key]?.intent?.effects ?? []) {
    if (entry.kind === 'job_write' && !entry.done && entry.selector.startsWith('transition/')
      && (await readInput<JobWriteInput>(scope!.jobDir, 'job_write', entry.input_sha256!)).set.workflow_decision === decisionId) {
      return true;
    }
  }
  return false;
}

// Free text as a journal saves it: redacted with the scope's redaction (outside one, as it is).
export const scrubbed = (job: JournalJob, text: string): string => {
  const scope = journalOf(job);
  return scope === undefined ? text : safeText(text, scope.scrub);
};

// The keys whose string values are free text a saved input redacts: a finding's text, problem,
// expected and evidence, a ledger entry's response, a note, a message (a stop's error among them), a
// title, a body, a reason, a summary, a suggestion's what and why, a run's output tail, a user's words.
const FREE_TEXT = new Set(['text', 'message', 'note', 'title', 'body', 'reason', 'detail', 'problem', 'expected', 'evidence', 'response', 'summary', 'what', 'why', 'tail', 'said']);

// A value with its free text redacted with the journal's redaction, at any depth (a plain string
// too); outside a journal as it is.
export function scrubTexts<T>(job: JournalJob, value: T): T {
  const scope = journalOf(job);
  return scope === undefined ? value : redacted(scope, value);
}

// A saved input's free text (the values of FREE_TEXT keys, at any depth) redacted with the scope's
// redaction; every other value as it is (ids, codes, states, times, paths, digests). A plain string
// is free text.
function redacted<T>(scope: JournalScope, value: T): T {
  const walk = (item: unknown, free: boolean): unknown => {
    if (typeof item === 'string') {
      return free ? safeText(item, scope.scrub) : item;
    }
    if (Array.isArray(item)) {
      return item.map((each) => walk(each, free));
    }
    return item !== null && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, each]) => [key, walk(each, FREE_TEXT.has(key))])) : item;
  };
  return walk(value, typeof value === 'string') as T;
}

// A file's SHA-256 (a ledger's, a record's) as the journal compares it; null when it is missing.
export const digestOf = (value: unknown): string | null => (value === undefined ? null : sha256(canonical(value)));

// Whether a journaled continuation's effects all have their proof (the finalization's condition).
export const journalDone = (record: ContinuationRecord | undefined): boolean => record?.intent !== undefined && record.intent.effects.every((effect) => effect.done);

// The journal's reconciliation of a continuation whose publication was made (the shared step of the
// live dispatch, the pickup, the gate barrier and the decision's publication): each recorded effect
// not done is marked done once its proof is found: an event by its tags (a missing one appended now
// from its saved record), a job.json write by its continuation_write, a branch by its record, any
// other kind by the caller's probe for it (none: left open). True when every effect is done.
export async function reconcileJournal(jobs: JobStore, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, key: string, probes: Partial<Record<JournalKind, (entry: JournalEffect, input: unknown) => Promise<boolean>>> = {}): Promise<boolean> {
  const record = checkpoint.continuations?.[key];
  const jobDir = jobs.dir(job.workspace, job.ticket);
  for (const entry of record?.intent?.effects ?? []) {
    if (entry.done) {
      continue;
    }
    const id = effectId(entry.kind, entry.selector);
    const input = entry.kind === 'say' || entry.input_sha256 === null ? undefined : await readInput<unknown>(jobDir, entry.kind, entry.input_sha256);
    let proved = false;
    if (entry.kind === 'event') {
      proved = await hasTaggedEvent(jobs, job, key, id);
      if (!proved) {
        await jobs.appendEvent(job.workspace, job.ticket, { ...((input as { record: EventRecord }).record), continuation: key, effect: id });
        proved = true;
      }
    } else if (entry.kind === 'job_write') {
      const current = (await jobs.read(job.workspace, job.ticket)) ?? job;
      proved = current.continuation_write?.continuation === key && current.continuation_write.effect === id;
    } else if (entry.kind === 'branch') {
      proved = true;
    } else {
      proved = (await probes[entry.kind]?.(entry, input)) ?? false;
    }
    if (proved) {
      await store.markContinuationEffect(key, entry.kind, entry.selector);
    }
  }
  return journalDone((await store.load())?.continuations?.[key]);
}
