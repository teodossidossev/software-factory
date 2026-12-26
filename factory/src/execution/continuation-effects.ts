// Continuation effects and their proof after a restart.
// A Fix's continuation marker links its text to the ticket history.
import { createHash } from 'node:crypto';
import { type FixStage, fixTaskText, fixText, type FixVisibility, headingTitle } from '../fix-history.js';
import { type Job, type JobStore, now, TERMINAL_STATES } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { handedSays, owedSays, retireSay, sayDelivered, sayMarker, sayScope } from '../runner.js';
import { appendFix, type FixRequest, MAX_TASK_BYTES, readTask } from '../task-file.js';
import { canonical } from '../workflow-snapshot.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { digestOf, hasKeyedPrompt, journaled, journalOf, reconcileJournal, scrubbed, scrubTexts } from './continuation-journal.js';
import { TicketHistory } from '../ticket-history.js';
import type { ContinuationRecord } from '../workflow-checkpoint-schema.js';
import { hasEvent } from './review-result-hooks.js';
import { continuationScope } from './workflow-dispatch.js';
import { checkpointStore, RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { readdir, readFile, stat } from 'node:fs/promises';
import { IMPLEMENTER_SCRATCH_KEY, scratchRoot } from '../agent-scratch.js';
import { ACTIVE_RECEIPT, type ImplementerOutcome, parseImplementerResult, parseReceipt, providerMessage } from '../implementer-results.js';
import { effectId } from '../workflow-continuation-journal.js';
import { FOLLOW_UP_CODE } from './workflow-decisions.js';
import { SETTLEMENT_STOPS, unpublishedSettlement } from './workflow-dispute-settlement.js';
import { sitsOnPart } from '../builds-on.js';
import { partMove } from './workflow-command.js';

export const fixMarker = (continuation: string): string => `<!-- continuation: ${continuation} -->`;

// Check fix.md too. A shortened or omitted Fix section in the Task can hide its marker.
export async function hasContinuationFix(workspace: Workspace, ticket: string, continuation: string | undefined, saved?: { jobs: JobStore; job: Job }): Promise<boolean> {
  if (continuation === undefined) {
    return false;
  }
  const full = saved === undefined ? undefined : await saved.jobs.readFix(saved.job.workspace, ticket, { kind: 'iteration', n: saved.job.iteration }).catch(() => undefined);
  return (full ?? '').split('\n').includes(fixMarker(continuation)) || (await readTask(workspace, ticket)).split('\n').includes(fixMarker(continuation));
}

// Use the same key in the Fix and fix_added so replay can fill a gap in history.
export async function keyedFix(history: TicketHistory, workspaceName: string, ticket: string, fix: number, content: string):
  Promise<{ content: string; record?: (sha256: string, saved: FixStage) => Promise<unknown> }> {
  const continuation = continuationScope.getStore();
  const keyed = continuation === undefined ? {} : { continuation };
  const recorded = continuation !== undefined && (await history.read(workspaceName, ticket)).some((event) => event.kind === 'fix_added' && event.continuation === continuation);
  return {
    content: continuation === undefined ? content : `${fixMarker(continuation)}\n\n${content}`,
    ...(recorded ? {} : { record: (sha256: string, saved: FixStage) => history.append(workspaceName, ticket, { kind: 'fix_added', by: saved.by, sha256, fix, ...keyed }) }),
  };
}

export interface FixInput {
  title: string | null;
  body: string;
  stage: Record<string, unknown>;
  task_before_sha256: string;
  task_after_sha256: string | null;
}

type Appended = { text: string; fullFix: string; visibility: FixVisibility };
export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const changed = (): FactoryError => new FactoryError('invalid_state', 'The Task file or the saved Fix changed since the Fix was recorded.');

// The rendered Task digest can match even when the Task omits the Fix section.
export async function fixParts(workspace: Workspace, jobs: JobStore, job: Job, fix: number, input: FixInput): Promise<{ ledger: boolean; body: boolean; task: boolean }> {
  const ledger = await jobs.readFixLedger(job.workspace, job.ticket, fix).catch(() => undefined);
  const body = await jobs.readFix(job.workspace, job.ticket, { kind: 'iteration', n: fix }).catch(() => undefined);
  const task = await readTask(workspace, job.ticket).catch(() => undefined);
  return {
    ledger: ledger !== undefined && canonical(ledger) === canonical(input.stage), body: body === fixText(fix, input.title, input.body),
    task: task !== undefined && input.task_after_sha256 !== null && sha256(task) === input.task_after_sha256,
  };
}

// Refuse a Task that matches neither saved digest before writing anything.
// Restore a missing ledger first because appendFix requires it when fix.md exists.
export async function makeFix(workspace: Workspace, jobs: JobStore, job: Job, fix: number, input: FixInput, record?: FixRequest['record'], repair = false): Promise<Appended> {
  const now = sha256(await readTask(workspace, job.ticket));
  if (now !== input.task_before_sha256 && now !== input.task_after_sha256) {
    throw changed();
  }
  const parts = await fixParts(workspace, jobs, job, fix, input);
  if (!parts.ledger && (await jobs.readFix(job.workspace, job.ticket, { kind: 'iteration', n: fix })) !== undefined) {
    await jobs.writeFixLedger(job.workspace, job.ticket, fix, input.stage as FixStage);
  }
  const appended = await appendFix(workspace, jobs, job, { fix, content: input.body, ...(input.title === null ? {} : { title: input.title }), stage: input.stage as FixStage, ...(record !== undefined ? { record } : {}), ...(repair ? { repair: true as const } : {}) });
  if (input.task_after_sha256 !== null && sha256(appended.text) !== input.task_after_sha256) {
    throw changed();
  }
  return appended;
}

function savedParts(fix: number, full: string): { title: string | null; body: string } | undefined {
  const heading = full.split('\n')[0]!;
  const parts = { title: headingTitle(heading), body: full.slice(heading.length + 2, -1) };
  return fixText(fix, parts.title, parts.body) === full ? parts : undefined;
}

// Freeze the Fix and both Task digests before writing its files.
// Journal fix_added separately so it can be recovered after the Task write.
// Reuse a valid fix.md when freezing the input so replay preserves the saved Fix.
export async function appendKeyedFix(workspace: Workspace, jobs: JobStore, history: TicketHistory, job: Job, fix: number, content: string, title: string | undefined, stage: FixStage): Promise<Appended> {
  const keyed = await keyedFix(history, job.workspace, job.ticket, fix, content);
  const journal = journalOf(job);
  if (journal === undefined) {
    return appendFix(workspace, jobs, job, { fix, ...keyed, ...(title === undefined ? {} : { title }), stage });
  }
  const record = (input: FixInput) => async (): Promise<void> => {
    await journaled(job, 'fix_history', String(fix), () => ({ fix, by: (input.stage as FixStage).by, task_sha256: input.task_after_sha256! }),
      async () => (await history.read(job.workspace, job.ticket)).some((event) => event.kind === 'fix_added' && event.continuation === journal.key && event.fix === fix),
      (saved) => history.append(job.workspace, job.ticket, { kind: 'fix_added', by: saved.by, sha256: saved.task_sha256, fix: saved.fix, continuation: journal.key }).then(() => undefined));
  };
  let appended: Appended | undefined;
  const saved = await journaled<FixInput>(job, 'fix', String(fix), async () => {
    const before = await readTask(workspace, job.ticket);
    const staged = await jobs.readFix(job.workspace, job.ticket, { kind: 'iteration', n: fix });
    const parts = (staged === undefined ? undefined : savedParts(fix, staged)) ?? { title: title === undefined ? null : scrubbed(job, title), body: scrubbed(job, keyed.content) };
    const held = staged === undefined ? stage : (await jobs.readFixLedger(job.workspace, job.ticket, fix)) ?? stage;
    const { text } = await fixTaskText(jobs, job, before, fix, staged ?? fixText(fix, parts.title, parts.body), MAX_TASK_BYTES);
    return { ...parts, stage: scrubTexts(job, held) as unknown as Record<string, unknown>, task_before_sha256: sha256(before), task_after_sha256: sha256(text) };
  }, async (input) => Object.values(await fixParts(workspace, jobs, job, fix, input)).every(Boolean), async (input) => {
    appended = await makeFix(workspace, jobs, job, fix, input, record(input));
  });
  return appended ?? makeFix(workspace, jobs, job, fix, saved, record(saved), true);
}

// Repair only records with this continuation's key. Later writes may belong to another command.
export async function repairEffects(ports: WorkflowPorts, job: Job, key: string, record: ContinuationRecord, repair: boolean): Promise<boolean> {
  const { jobs } = ports.store;
  const missing: Array<() => Promise<void>> = [];
  const event = async (type: string, fields: Record<string, unknown>): Promise<void> => {
    if (!(await hasEvent(jobs, job, type, key))) {
      missing.push(() => jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type, ...fields, continuation: key } as never));
    }
  };
  const override = await jobs.readGateOverride(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (override?.continuation === key) {
    await event('gate_overridden', { code: override.code, unapplied: Array.isArray(override.unapplied) ? override.unapplied.length : 0 });
  }
  const simplify = await jobs.readSimplify(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const suggestions = simplify !== undefined && 'suggestions' in simplify ? simplify.suggestions.length : 0;
  if (simplify !== undefined && 'suggestions' in simplify && simplify.continuation === key) {
    await event('simplify_chosen', { choice: 'skip', suggestions });
  }
  if (record.action === 'simplify') {
    const workspace = await ports.settings.resolve?.(job.workspace).catch(() => undefined);
    const text = workspace === undefined ? undefined : await readTask(workspace, job.ticket).catch(() => undefined);
    const lines = text?.split('\n') ?? [];
    const at = lines.indexOf(fixMarker(key));
    const fix = at < 0 ? undefined : Number(/^## Fix (\d+)/.exec(lines.slice(0, at).reverse().find((line) => line.startsWith('## Fix ')) ?? '')?.[1]);
    const history = new TicketHistory(ports.settings.config.stateDir);
    if (fix !== undefined && Number.isInteger(fix) && !(await history.read(job.workspace, job.ticket)).some((each) => each.kind === 'fix_added' && each.continuation === key)) {
      missing.push(() => history.append(job.workspace, job.ticket, { kind: 'fix_added', by: 'factory', sha256: createHash('sha256').update(text!, 'utf8').digest('hex'), fix, continuation: key }));
    }
    if (fix !== undefined) {
      await event('simplify_chosen', { choice: 'simplify', suggestions });
    }
  }
  if (repair) {
    for (const make of missing) {
      await make();
    }
  }
  return repair || missing.length === 0;
}

// Unreadable turn records throw because they may belong to the turn being checked.
async function turnRecords(jobDir: string): Promise<Array<{ name: string; value: unknown }>> {
  const names = [ACTIVE_RECEIPT, ...(await readdir(jobDir)).filter((name) => /^implementer\.result-.+\.json$/.test(name))];
  const records: Array<{ name: string; value: unknown }> = [];
  for (const name of names) {
    const text = await readFile(join(jobDir, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return undefined;
    });
    if (text !== undefined) {
      records.push({ name, value: JSON.parse(text) });
    }
  }
  return records;
}
const iterationOf = (value: unknown): unknown => (value as { iteration?: unknown } | null)?.iteration;

// Allow for file timestamps lagging the event clock.
const FILE_TIME_LAG_MS = 20;

// Failure and interruption can be recorded before the provider starts.
const PROVIDER_RAN: readonly ImplementerOutcome[] = ['done', 'turn_limit', 'stall'];

// A keyed prompt is written before the scratch lease and does not prove a launch.
// Without provider evidence, a lease near the prompt or a torn line after it leaves uncertainty.
// Unreadable records can throw.
export async function fixTurn(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, key: string, binding: string): Promise<'ran' | 'unsent' | 'uncertain'> {
  const dir = jobs.dir(job.workspace, job.ticket);
  const keyed = new Set<unknown>();
  let since: number | undefined;
  let torn = false;
  for (const line of (await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8')).split('\n').filter((each) => each !== '')) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch { // A torn line after the prompt may be the provider's first message.
      torn ||= since !== undefined;
      continue;
    }
    if (typeof event.prompt === 'string' && event.launch === key) {
      keyed.add(event.attempt);
      since ??= Date.parse(String(event.ts));
    } else if (providerMessage(event.message) && event.attempt !== undefined && keyed.has(event.attempt)) {
      return 'ran';
    }
  }
  const iteration = job.iteration + 1;
  const admitted = checkpoint.attempts[binding]?.admitted_turn;
  const turns: string[] = admitted === undefined ? [] : [admitted];
  let invalid = false;
  for (const { name, value } of await turnRecords(dir)) {
    const receipt = name === ACTIVE_RECEIPT ? parseReceipt(value) : undefined;
    const result = name === ACTIVE_RECEIPT ? undefined : parseImplementerResult(value);
    if (receipt === undefined && (result === undefined || name !== `implementer.result-${result.attempt}.json`)) {
      const other = iterationOf(value);
      invalid ||= typeof other !== 'number' || other === iteration || [...keyed].some((attempt) => name.includes(String(attempt)));
      continue;
    }
    if ((receipt ?? result)!.iteration !== iteration || (receipt !== undefined && receipt.created_at !== job.created_at)) {
      continue;
    }
    if (result !== undefined && PROVIDER_RAN.includes(result.implementer.outcome) && keyed.has(result.attempt)) {
      return 'ran';
    }
    turns.push((receipt ?? result)!.attempt);
  }
  if (torn || invalid || turns.some((attempt) => !keyed.has(attempt))) {
    return 'uncertain';
  }
  // Taking or releasing a lease changes the scratch folder's mtime.
  const leased = since === undefined ? undefined : await stat(join(scratchRoot(dir), IMPLEMENTER_SCRATCH_KEY)).then((folder) => folder.mtimeMs, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return undefined;
  });
  return leased !== undefined && !(leased + FILE_TIME_LAG_MS < since!) ? 'uncertain' : 'unsent';
}

const settlesDispute = (record: ContinuationRecord | undefined): record is Extract<ContinuationRecord, { route: 'workflow' }> => record?.action === 'settle_findings' && record.route === 'workflow' && SETTLEMENT_STOPS.includes(record.original_stop.code) && record.intent !== undefined;

// A settlement may publish a stop without launching a turn. Require the stop to follow
// its tagged working event with no intervening state change. Unreadable evidence throws.
async function launchEnded(jobs: JobStore, { workspace, ticket }: Job, checkpoint: WorkflowCheckpointV1, key: string): Promise<boolean> {
  const record = checkpoint.continuations?.[key];
  const working = record?.intent?.effects.findLast((effect) => effect.kind === 'event' && effect.selector.startsWith('state/working/'));
  const job = await jobs.read(workspace, ticket);
  if (!settlesDispute(record) || working === undefined || job?.state !== 'needs_human' || job.error === undefined || record.destination_attempt === null || checkpoint.position.attempt !== record.destination_attempt) {
    return false;
  }
  const effect = effectId('event', working.selector);
  const lines = (await readFile(jobs.eventsPath(workspace, ticket), 'utf8')).split('\n').filter((line) => line !== '');
  const at = lines.findLastIndex((line) => line.includes(`"continuation":"${key}"`) && line.includes(`"effect":"${effect}"`));
  const [own, ...since] = (at < 0 ? [] : lines.slice(at)).map((line) => JSON.parse(line) as { iteration?: unknown; continuation?: unknown; effect?: unknown; state?: { from?: unknown; to?: unknown; error?: { code?: unknown } } });
  const [stop, ...more] = since.filter((row) => row.state !== undefined);
  return own?.continuation === key && own.effect === effect && own.state?.to === 'working' && more.length === 0
    && stop?.state?.from === 'working' && stop.state.to === 'needs_human' && Number.isInteger(own.iteration) && stop.iteration === own.iteration && stop.state.error?.code === job.error.code;
}

// A settlement's Fix needs stronger evidence than a keyed prompt.
// For review and MR preparation, durable admission suffices because recovery resumes the step.
// Without proof the launch stays open for pickup.
export async function launchProved(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, key: string, selector: string, input: { binding: string | number }): Promise<boolean> {
  const { binding } = input;
  if (TERMINAL_STATES.includes(job.state)) {
    return true; // A terminal job has nothing left to launch.
  }
  const attempts = typeof binding === 'string' ? [binding, ...Object.values(checkpoint.joins?.[binding]?.childAttempts ?? {})] : [];
  const bound = attempts.some((attempt) => checkpoint.attempts[attempt]?.resultRef !== undefined);
  const ended = typeof binding === 'string' && checkpoint.attempts[binding] !== undefined && checkpoint.attempts[binding]!.disposition !== 'active';
  if (selector === 'fix' && typeof binding === 'string' && settlesDispute(checkpoint.continuations?.[key])) {
    return bound || ended || (await fixTurn(jobs, job, checkpoint, key, binding).catch((error: unknown) => console.error(error))) === 'ran';
  }
  if (selector === 'fix') {
    return bound || ended || (typeof binding === 'number' && job.iteration > binding) || (await hasKeyedPrompt(jobs, job, key)) || (typeof binding === 'number' && (await turnRecords(jobs.dir(job.workspace, job.ticket))).some(({ value }) => iterationOf(value) === binding + 1));
  }
  if (selector === 'review') {
    const stop = checkpoint.continuations?.[key]?.original_stop.code;
    const atStop = job.state === 'needs_human' && (job.error?.code === stop || job.error?.code === 'decision_requested');
    return typeof binding === 'string' ? bound || ended || checkpoint.attempts[binding] !== undefined : job.iteration > binding || (job.iteration === binding && !atStop);
  }
  const move = checkpoint.continuations?.[key];
  return typeof binding === 'string' ? (checkpoint.attempts[binding] !== undefined && checkpoint.joins?.[binding] !== undefined) || (move !== undefined && partMove(move) && ended) : job.mr_attempts >= binding;
}

// Retry a failed checkpoint read before resending without a continuation key.
export async function pendingFixLaunch(ports: WorkflowPorts, job: Job): Promise<string | undefined> {
  if (!existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return undefined;
  }
  const store = await checkpointStore(ports, job);
  let checkpoint = await store.load().catch(() => undefined);
  for (let reads = 1; checkpoint === undefined && reads < 4; reads += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    checkpoint = await store.load().catch(() => undefined);
  }
  return Object.entries(checkpoint?.continuations ?? {}).find(([, record]) => record.continued_at === null && record.intent?.effects.some((effect) => effect.kind === 'launch' && effect.selector === 'fix' && !effect.done))?.[0];
}

// A rerun, settlement or part move can finish its recorded effects before publishing the change.
// Finalize the continuation and its consumed request together before retiring the Say request.
export async function settleJournal(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, key: string): Promise<boolean> {
  const { jobs } = ports.store;
  const dir = jobs.dir(job.workspace, job.ticket);
  const record = checkpoint.continuations?.[key];
  if (record?.intent === undefined || unpublishedFollowUp(job, checkpoint, key) || (partMove(record) && atOriginalStop(job, checkpoint, record, key))) {
    return false;
  }
  const payload = record.action === 'settle_findings' ? (await store.snapshot())?.payload : undefined;
  if (payload !== undefined && unpublishedSettlement(record, payload)) {
    return false;
  }
  const history = new TicketHistory(ports.settings.config.stateDir);
  const workspace = await ports.settings.resolve?.(job.workspace).catch(() => undefined);
  const done = await reconcileJournal(jobs, job, store, checkpoint, key, {
    say: (entry) => sayDelivered(dir, entry.selector, { sha256: entry.input_sha256!, continuation: key, journal: true }),
    launch: async (entry, input) => (await launchProved(jobs, job, checkpoint, key, entry.selector, input as { binding: string | number }))
      || (entry.selector === 'fix' && (await launchEnded(jobs, job, checkpoint, key).catch((error: unknown) => (console.error(error), false)))),
    ledger: async (_entry, input) => digestOf(await jobs.readLedger(job.workspace, job.ticket).catch(() => undefined)) === digestOf((input as { ledger: unknown }).ledger),
    gate_override: async (_entry, input) => (await jobs.readGateOverride(job.workspace, job.ticket, (input as { source_iteration: number }).source_iteration).catch(() => undefined))?.continuation === key,
    skip: async (_entry, input) => ((await jobs.readSimplify(job.workspace, job.ticket, (input as { source_iteration: number }).source_iteration).catch(() => undefined)) as { skipped_at?: string } | undefined)?.skipped_at === (input as { skipped_at: string }).skipped_at,
    check_waiver: async (entry, input) => (await jobs.readTests(job.workspace, job.ticket, record.intent!.iteration, entry.selector as 'tests' | 'e2e').catch(() => undefined))?.accepted_at === (input as { accepted_at: string }).accepted_at,
    fix: async (entry, input) => {
      const fix = Number(entry.selector);
      if (workspace === undefined || !Object.values(await fixParts(workspace, jobs, job, fix, input as FixInput)).some((part) => !part)) {
        return workspace !== undefined;
      }
      await makeFix(workspace, jobs, job, fix, input as FixInput, undefined, true);
      return true;
    },
    fix_history: async (_entry, input) => {
      const saved = input as { fix: number; by: 'you' | 'factory'; task_sha256: string };
      if (!(await history.read(job.workspace, job.ticket)).some((event) => event.kind === 'fix_added' && event.continuation === key && event.fix === saved.fix)) {
        await history.append(job.workspace, job.ticket, { kind: 'fix_added', by: saved.by, sha256: saved.task_sha256, fix: saved.fix, continuation: key });
      }
      return true;
    },
  });
  if (!done) {
    return false;
  }
  const resolution = key.startsWith('decision:') ? key.slice('decision:'.length) : undefined;
  const request = resolution === undefined ? undefined : Object.entries(checkpoint.decision_requests ?? {}).find(([, entry]) => entry.consumed === resolution)?.[0];
  await store.finalizeContinuation(key, now(), request);
  const say = record.input?.request_id;
  if (say !== undefined) {
    await retireSay(dir, say);
    handedSays.delete(say);
    owedSays.delete(say);
  }
  return true;
}

// For journaled continuations, the job write publishes the change even if the cursor moved first.
// A part move may end in the same state and iteration. Check if it still builds on another part.
// For Say on a finished job, the stop code is the state and the iteration is the staged one.
export function atOriginalStop(job: Job, checkpoint: WorkflowCheckpointV1, record: ContinuationRecord, key: string): boolean {
  if (partMove(record)) return job.state === 'ready_for_human_review' && job.iteration === record.intent?.iteration && sitsOnPart(job);
  if (job.state === 'ready_for_human_review' || job.state === 'handed_over') return job.state === record.original_stop.code && job.iteration === record.intent?.iteration;
  const destination = record.route === 'workflow' ? record.destination_attempt : null;
  const stayed = record.intent !== undefined || destination === null || (checkpoint.position.attempt === destination && checkpoint.attempts[destination]?.disposition === 'active');
  return stayed && ((job.state === 'needs_human' && (job.error?.code === record.original_stop.code || job.error?.code === 'decision_requested')) || atRestoredFollowUp(job, checkpoint, key));
}

export const BUDGET_STOPS: readonly string[] = ['workflow_cost_cap', 'workflow_usage_incomplete'];

const followUpKey = (checkpoint: WorkflowCheckpointV1, key: string): boolean =>
  Object.values(checkpoint.decision_requests ?? {}).some((entry) => entry.request.cause.kind === 'follow_up' && entry.consumed !== null && `decision:${entry.consumed}` === key);

// A budget refusal can keep the follow-up's restore tag. Match it only to that continuation.
function atRestoredFollowUp(job: Job, checkpoint: WorkflowCheckpointV1, key: string): boolean {
  const restored = job.continuation_write?.continuation === key && job.continuation_write.effect === effectId('job_write', 'restore_stop');
  const code = job.error?.code ?? '';
  return job.state === 'needs_human' && (code === FOLLOW_UP_CODE || BUDGET_STOPS.includes(code)) && restored && job.workflow_decision !== key && followUpKey(checkpoint, key);
}

// Budget decisions do not publish the follow-up's rerun.
function unpublishedFollowUp(job: Job, checkpoint: WorkflowCheckpointV1, key: string): boolean {
  const { pending, applied } = checkpoint.decisions;
  const at = applied.indexOf(key);
  const decided = pending?.id === key || (at >= 0 && applied.slice(at + 1).every((id) => id.startsWith('budget:')));
  return decided && job.workflow_decision !== key && followUpKey(checkpoint, key);
}

// Finalize proved journals before the next gate can change their evidence.
export async function settleDecisionJournals(ports: WorkflowPorts, given: Job, checkpoint: WorkflowCheckpointV1): Promise<void> {
  // The caller's job may describe a transition that has yet to reach job.json.
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  const store = await checkpointStore(ports, job);
  for (const entry of Object.values(checkpoint.decision_requests ?? {})) {
    const key = `decision:${entry.consumed}`;
    const record = entry.consumed === null || entry.continued ? undefined : checkpoint.continuations?.[key];
    if (record?.intent !== undefined && record.continued_at === null && !atOriginalStop(job, checkpoint, record, key)) {
      await settleJournal(ports, job, store, (await store.load())!, key).catch((error: unknown) => console.error(error));
    }
  }
}

// Leave incomplete journals for pickup without running their handlers.
export async function finalizeJournals(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1): Promise<void> {
  await settleDecisionJournals(ports, job, checkpoint);
  const store = await checkpointStore(ports, job);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    // settleJournal checks whether the part moved even if the job is in the same state.
    const atStop = !partMove(record) && job.state === 'needs_human' && (job.error?.code === record.original_stop.code || job.error?.code === 'decision_requested');
    if (key.startsWith('command:') && record.intent !== undefined && record.continued_at === null && checkpoint.decisions.applied.includes(key) && !atStop) {
      await settleJournal(ports, job, store, (await store.load())!, key).catch((error: unknown) => console.error(error));
    }
  }
}

// Invalid recovery data or a mismatched journal binding throws and leaves the Say held.
// Undefined means no journaled continuation binds this Say request.
export async function sayBindingOf(ports: WorkflowPorts, job: Job, id: string): Promise<{ sha256: string; continuation: string } | undefined> {
  if (!existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return undefined;
  }
  const { checkpoint } = await validateRecovery(ports, job);
  const found = Object.entries(checkpoint?.continuations ?? {}).find(([, record]) => record.intent !== undefined && record.input?.request_id === id);
  if (found === undefined) {
    return undefined;
  }
  const [continuation, record] = found;
  if (!record.intent!.effects.some((entry) => entry.kind === 'say' && entry.selector === id && entry.input_sha256 === record.input!.sha256)) {
    throw new FactoryError(RECOVERY_INVALID, 'The journal of the Say\'s continuation does not bind its request.');
  }
  return { sha256: record.input!.sha256, continuation };
}

export function sayEvidence(): string | undefined {
  const request = sayScope.getStore();
  return request === undefined ? undefined : sayMarker(request, continuationScope.getStore());
}
