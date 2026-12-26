// Replay continuation effects from saved inputs. See ADR 0006, Snapshot and restart.
// Freeze each input before its write so replay can check the proof or repeat the same write.
// Plan state events before writing job.json so a missing event can be recovered after a crash.
// Replay missing state events outside DecisionRecorder, which reconciles its own pending rows.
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
  // Close the scope when the handler returns so work it launched cannot add effects.
  open: boolean;
  // Apply the command's decision before recording its first effect.
  apply?: () => Promise<void>;
  // Launches staged by this invocation can skip the proof check.
  staged: Set<string>;
  // This invocation's state write is enough to start the launch without checking old evidence.
  published: boolean;
}

export const journalScope = new AsyncLocalStorage<JournalScope>();

export type JournalJob = Pick<Job, 'workspace' | 'ticket'> & { created_at?: string };

export function journalOf(job: JournalJob): JournalScope | undefined {
  const scope = journalScope.getStore();
  return scope !== undefined && scope.open && scope.workspace === job.workspace && scope.ticket === job.ticket && (job.created_at === undefined || scope.createdAt === job.created_at) ? scope : undefined;
}

// Call only from the runner that owns the job lock.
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

async function entryOf(scope: JournalScope, kind: JournalKind, selector: string): Promise<JournalEffect | undefined> {
  return journalEntry((await scope.store.load())?.continuations?.[scope.key]?.intent, kind, selector);
}

// The probe must check durable evidence for the saved input.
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

// Use the returned redacted input for the write so replay uses the same values.
export async function recordEffect<P>(scope: JournalScope, kind: Exclude<JournalKind, 'say'>, selector: string, input: P): Promise<P> {
  await scope.apply?.();
  const kept = redacted(scope, input);
  const digest = await saveInput(scope.jobDir, kind, kept);
  await scope.store.recordContinuationEffect(scope.key, { kind, selector, input_sha256: digest });
  return kept;
}

// Freeze the choice before a handler can change what it was based on.
export async function journaledChoice<C extends BranchChoice>(job: JournalJob, selector: 'go_on' | 'fix' | 'prepare', decide: () => C | Promise<C>): Promise<C> {
  const saved = await journaled(job, 'branch', selector, async () => ({ choice: await decide() }), async () => true, async () => undefined);
  return saved.choice as C;
}

// Replay reuses the saved scan. The staged_fix branch takes a saved Fix before scanning.
export function journaledGuard(job: JournalJob, decide: () => Promise<{ choice: BranchChoice; inputs: GuardScan }>): Promise<{ choice: BranchChoice; inputs?: GuardScan }> {
  return journaled(job, 'branch', 'prepare', decide, async () => true, async () => undefined);
}

export async function savedChoice(job: JournalJob, selector: 'go_on' | 'fix' | 'prepare'): Promise<BranchChoice | undefined> {
  const scope = journalOf(job);
  return scope === undefined ? undefined : (await savedEffect<{ choice: BranchChoice }>(scope, 'branch', selector))?.input.choice;
}

export function goOnChoice(jobs: Pick<JobStore, 'readReview' | 'readGate'>, job: Job, claude: boolean, fix: boolean): Promise<'fix' | 'rerun' | 'rerun_review'> {
  return journaledChoice(job, 'go_on', async () => {
    if (fix) {
      return 'fix';
    }
    const review = claude ? await jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined;
    // At an escalation, ignore the stored gate verdict so Go on reruns Claude too if enabled.
    const gate = job.error?.code === 'escalated' ? undefined : await jobs.readGate(job.workspace, job.ticket, job.iteration);
    return claude && !(gate !== undefined && 'verdict' in gate && review !== undefined && 'verdict' in review) ? 'rerun_review' : 'rerun';
  });
}

// Match the iteration and digest so a replay cannot delete a replacement review.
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

async function events(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>): Promise<Array<Record<string, unknown> | undefined>> {
  return (await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '')).split('\n').map((line) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch { // A torn or empty line proves nothing.
      return undefined;
    }
  });
}

export async function hasTaggedEvent(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>, continuation: string, effect: string): Promise<boolean> {
  return (await events(jobs, job)).some((event) => event?.continuation === continuation && event.effect === effect);
}

export async function hasKeyedPrompt(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>, continuation: string): Promise<boolean> {
  return (await events(jobs, job)).some((event) => typeof event?.prompt === 'string' && event.launch === continuation);
}

export async function journaledEvent(jobs: Pick<JobStore, 'appendEvent'>, job: JournalJob, selector: string, record: () => EventRecord): Promise<void> {
  const scope = journalOf(job);
  const id = effectId('event', selector);
  await journaled(job, 'event', selector, () => ({ record: record() as unknown as Record<string, unknown> }),
    async () => scope !== undefined && (await hasTaggedEvent(scope.jobs, job, scope.key, id)),
    (saved) => jobs.appendEvent(job.workspace, job.ticket, { ...(saved.record as EventRecord), ...(scope !== undefined ? { continuation: scope.key, effect: id } : {}) }));
}

// Save the event before publishing the job change so reconciliation can append it after a crash.
export async function planEvent(job: JournalJob, selector: string, record: () => EventRecord): Promise<void> {
  const scope = journalOf(job);
  if (scope === undefined || (await entryOf(scope, 'event', selector)) !== undefined) {
    return;
  }
  await recordEffect(scope, 'event', selector, { record: record() as unknown as Record<string, unknown> });
}

export interface JobWriteInput {
  set: Record<string, unknown>;
  remove: string[];
  transition?: { action: string; from: Job['state']; to: Job['state']; error: { code: string; message: string } | null; iteration: number; updated_at: string };
}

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

export function applyJobWrite(job: Job, input: Pick<JobWriteInput, 'set' | 'remove'>, tag: Job['continuation_write']): Job {
  const next: Record<string, unknown> = { ...job, ...input.set };
  for (const field of [...input.remove, 'continuation_write']) {
    delete next[field];
  }
  return { ...(next as Job), ...(tag !== undefined ? { continuation_write: tag } : {}) };
}

export async function journaledJobWrite(jobs: JobStore, selector: 'restore_stop' | 'publish' | 'restart', next: Job): Promise<void> {
  const scope = journalOf(next);
  const tag = scope === undefined ? undefined : { continuation: scope.key, effect: effectId('job_write', selector) };
  const now = async (): Promise<Job> => (await jobs.read(next.workspace, next.ticket)) ?? next;
  await journaled(next, 'job_write', selector, async () => jobDiff(await now(), next), async () => tag !== undefined && (await now()).continuation_write?.effect === tag.effect && (await now()).continuation_write?.continuation === tag.continuation,
    async (saved) => jobs.write(scope === undefined ? next : applyJobWrite(await now(), saved, tag)));
}

// Refuse to replay a write over a ledger whose digest differs from the saved prior digest.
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

export const launchKey = (job: JournalJob): string | undefined => journalOf(job)?.key;

// Pickup can retry an interrupted launch from these states. See ADR 0006, Snapshot and restart.
export const LAUNCH_STATES: Readonly<Record<'fix' | 'review' | 'mr_prep', Job['state']>> = { fix: 'working', review: 'awaiting_review', mr_prep: 'preparing_mr' };

// A numeric binding is the iteration for a Fix or review, or mr_attempts for MR preparation.
async function launchInput(scope: JournalScope, counter: number, check: string | null): Promise<{ binding: string | number; check: string | null }> {
  const record = (await scope.store.load())?.continuations?.[scope.key];
  return { binding: record?.route === 'workflow' && record.destination_attempt !== null ? record.destination_attempt : counter, check };
}

// Record the launch before writing the new job state so pickup knows to check for launch proof.
export async function planLaunch(job: JournalJob, selector: 'fix' | 'review' | 'mr_prep', counter: number, check: string | null): Promise<void> {
  const scope = journalOf(job);
  if (scope === undefined || (await entryOf(scope, 'launch', selector)) !== undefined) {
    return;
  }
  await recordEffect(scope, 'launch', selector, await launchInput(scope, counter, check));
  scope.staged.add(selector);
}

// A launch stays open until its durable proof exists. Returning from launch proves nothing.
// On replay, a launch staged by another invocation is probed unless this one published the state.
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

// Use a one-based ordinal per destination state so a replay produces the same selector.
export function nextOrdinal(scope: JournalScope, to: string): number {
  const n = (scope.ordinals.get(to) ?? 0) + 1;
  scope.ordinals.set(to, n);
  return n;
}

export async function savedEffect<P>(scope: JournalScope, kind: Exclude<JournalKind, 'say'>, selector: string): Promise<{ entry: JournalEffect; input: P } | undefined> {
  const entry = await entryOf(scope, kind, selector);
  return entry === undefined ? undefined : { entry, input: await readInput<P>(scope.jobDir, kind, entry.input_sha256!) };
}

// If a gate already applied a decision, replay its pending publication without deciding again.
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

export const scrubbed = (job: JournalJob, text: string): string => {
  const scope = journalOf(job);
  return scope === undefined ? text : safeText(text, scope.scrub);
};

const FREE_TEXT = new Set(['text', 'message', 'note', 'title', 'body', 'reason', 'detail', 'problem', 'expected', 'evidence', 'response', 'summary', 'what', 'why', 'tail', 'said']);

export function scrubTexts<T>(job: JournalJob, value: T): T {
  const scope = journalOf(job);
  return scope === undefined ? value : redacted(scope, value);
}

// Redact free text at any depth while preserving identifiers and digests needed for replay.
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

// Hash the canonical value so formatting changes do not affect the digest.
export const digestOf = (value: unknown): string | null => (value === undefined ? null : sha256(canonical(value)));

export const journalDone = (record: ContinuationRecord | undefined): boolean => record?.intent !== undefined && record.intent.effects.every((effect) => effect.done);

// Reconcile after publication so a saved event is appended only for a job change that happened.
// For effects other than events, job writes and branch choices, the caller provides proof.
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
