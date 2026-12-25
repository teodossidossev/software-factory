// The effects a workflow continuation's classic handler leaves for the Implementer, each found again
// by the continuation's key (repairEffects, and src/execution/workflow-continuations.ts's
// pickUpContinuations): the Fix section it appends (its marker line, fix_added with the key) and the
// Say it hands on (its delivery evidence, runner.ts's sayMarker); and what a settlement's Fix turn left
// (fixTurn). The stopped round's records, which it is admitted on, are
// src/execution/settled-round-evidence.ts's.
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
import { continuationScope, jobEngine } from './workflow-dispatch.js';
import { readInput } from '../continuation-inputs.js';
import { checkpointStore, RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { readdir, readFile, stat } from 'node:fs/promises';
import { IMPLEMENTER_SCRATCH_KEY, scratchRoot } from '../agent-scratch.js';
import { ACTIVE_RECEIPT, type ImplementerOutcome, parseImplementerResult, parseReceipt, providerMessage } from '../implementer-results.js';
import { effectId } from '../workflow-continuation-journal.js';
import { FOLLOW_UP_CODE } from './workflow-decisions.js';
import { SETTLEMENT_STOPS, unpublishedSettlement } from './workflow-dispute-settlement.js';
import { sitsOnPart } from '../builds-on.js';
import { partMove } from './workflow-command.js';

// The line a continuation's Fix section carries under its heading: the continuation's key.
export const fixMarker = (continuation: string): string => `<!-- continuation: ${continuation} -->`;

// Whether the Fix section a continuation appended is there (its marker): in the Task file, or, given
// the job, in the saved full text of its iteration's Fix (fix.md), which a Task that shows the
// section cut or not at all still has; false outside a continuation.
export async function hasContinuationFix(workspace: Workspace, ticket: string, continuation: string | undefined, saved?: { jobs: JobStore; job: Job }): Promise<boolean> {
  if (continuation === undefined) {
    return false;
  }
  const full = saved === undefined ? undefined : await saved.jobs.readFix(saved.job.workspace, ticket, { kind: 'iteration', n: saved.job.iteration }).catch(() => undefined);
  return (full ?? '').split('\n').includes(fixMarker(continuation)) || (await readTask(workspace, ticket)).split('\n').includes(fixMarker(continuation));
}

// The content and record of a Fix appended at iteration fix (task-file.ts's FixRequest). Run as a
// continuation's adapter (continuationScope: the Simplify edge's Fix), the content carries its key
// under the heading and fix_added carries it too; a replay takes the saved Fix as it is (appendFix)
// and records fix_added only when none carries the key yet (record absent then).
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

// A journaled Fix's saved input: its title, its marked body, its FixStage, the Task's digest it was
// frozen on and the digest of the Task it renders.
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

// Which saved parts of a journaled Fix are there, each probed apart: fix-ledger.json (the saved
// FixStage), fix.md (the full text of the saved title and body) and the Task file (the saved rendered
// digest; a Task showing the section cut or not at all is still that digest).
export async function fixParts(workspace: Workspace, jobs: JobStore, job: Job, fix: number, input: FixInput): Promise<{ ledger: boolean; body: boolean; task: boolean }> {
  const ledger = await jobs.readFixLedger(job.workspace, job.ticket, fix).catch(() => undefined);
  const body = await jobs.readFix(job.workspace, job.ticket, { kind: 'iteration', n: fix }).catch(() => undefined);
  const task = await readTask(workspace, job.ticket).catch(() => undefined);
  return {
    ledger: ledger !== undefined && canonical(ledger) === canonical(input.stage), body: body === fixText(fix, input.title, input.body),
    task: task !== undefined && input.task_after_sha256 !== null && sha256(task) === input.task_after_sha256,
  };
}

// A journaled Fix made whole from its saved input (repair: one the job applied already): the Task must
// be the one it was frozen on or the one it renders (else invalid_state, nothing written); a saved
// fix.md missing its fix-ledger.json gets the saved FixStage first; appendFix then writes what is
// missing (the Fix's files, the rendered Task), and the Task it leaves must have the saved rendered
// digest (else invalid_state).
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

// The title and body of a saved full Fix text (fixText's form); undefined for another form.
function savedParts(fix: number, full: string): { title: string | null; body: string } | undefined {
  const heading = full.split('\n')[0]!;
  const parts = { title: headingTitle(heading), body: full.slice(heading.length + 2, -1) };
  return fixText(fix, parts.title, parts.body) === full ? parts : undefined;
}

// The job's Fix at iteration fix appended (task-file.ts's appendFix, keyedFix's content and record).
// In a continuation's journal (src/execution/continuation-journal.ts) it is two effects. fix <n>: its
// title, marked body and FixStage (a Fix saved before, as saved), the Task's digest and the digest of
// the Task it renders (fixTaskText), all frozen before anything of it is written; replayed, its three
// parts are probed apart (fixParts) and made whole from the saved input (makeFix), the Task checked
// against both digests. fix_history <n>: fix_added with the saved rendered digest and FixStage.by.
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
  // Done before (a replay): its parts are there; appendFix takes the saved Fix as it is and writes nothing new.
  return appended ?? makeFix(workspace, jobs, job, fix, saved, record(saved), true);
}

// The keyed effects a continuation's handler made, checked by its key in the handler's order, each
// missing one made now when repair is set (its record found by the key, its event or history record
// added from it); true when none is missing (any longer: repaired). A waiver (gate-override.json) or a Skip (simplify.json)
// carrying the key without its event; the Fix section carrying the key (its marker) without its
// fix_added or its simplify_chosen event. Effects of no record carrying the key are not this
// continuation's: nothing to check.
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

// The records of the job's turns as their files hold them (src/implementer-results.ts's, in the job's
// folder): the Implementer's receipt of the turn running, and each recorded result. Throws when one of
// them is there and cannot be read: it could be the turn's that is looked for.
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

// How far file times may lag the clock the events are stamped with.
const FILE_TIME_LAG_MS = 20;

// The outcomes of a turn's result that only a turn whose provider ran comes to. A failure, a usage
// limit (read from the failure's message) and an interruption may come before the provider started.
const PROVIDER_RAN: readonly ImplementerOutcome[] = ['done', 'turn_limit', 'stall'];

// What the records show of the turn a dispute's settlement (key, its Fix bound to the workflow attempt
// binding) sent. A session records its turn, then its prompt, and only then starts the provider in the
// Implementer's scratch, whose lease it takes first (src/agent-scratch.ts): the prompt alone proves no
// launch.
// - ran: a provider message of a turn whose prompt carries the key, or that turn's own valid result
//   with an outcome only a provider that ran comes to (PROVIDER_RAN);
// - unsent: no turn of the iteration at all, or none but those whose keyed prompt is recorded (a
//   failure before the provider's start may be recorded for them), with the scratch never leased since
//   the first of them;
// - uncertain: anything else (a turn with no keyed prompt, a record of a turn that is not valid, a
//   lease taken, a log line cut off since).
// Throws when a record it judges by cannot be read.
export async function fixTurn(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, key: string, binding: string): Promise<'ran' | 'unsent' | 'uncertain'> {
  const dir = jobs.dir(job.workspace, job.ticket);
  const keyed = new Set<unknown>();
  let since: number | undefined;
  let torn = false;
  for (const line of (await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8')).split('\n').filter((each) => each !== '')) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch { // after the prompt, it may be the provider's first message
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
      const other = iterationOf(value); // one that names another iteration, and no turn of this Fix, is not this turn's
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
  // The scratch's folder changes with each lease taken or given back.
  const leased = since === undefined ? undefined : await stat(join(scratchRoot(dir), IMPLEMENTER_SCRATCH_KEY)).then((folder) => folder.mtimeMs, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return undefined;
  });
  return leased !== undefined && !(leased + FILE_TIME_LAG_MS < since!) ? 'uncertain' : 'unsent';
}

// Whether a continuation is a dispute's or an escalation's settlement, whose Fix is proved by fixTurn.
const settlesDispute = (record: ContinuationRecord | undefined): record is Extract<ContinuationRecord, { route: 'workflow' }> => record?.action === 'settle_findings' && record.route === 'workflow' && SETTLEMENT_STOPS.includes(record.original_stop.code) && record.intent !== undefined;

// Whether the Fix launch of a dispute's settlement (key) ended at a published stop, whatever its turn
// left: job.json at a stop, the cursor still at the settlement's destination, and after the settlement's
// own state row into working (its tags) one state row more: from working to that stop, of the same
// iteration, with job.json's code. Throws, no proof, when job.json, the log or a line of it since that
// row (it could be another state row) cannot be read.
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

// A launch's proof (journaledLaunch's binding: the workflow destination's attempt, else the job's
// counter): a Fix turn by its keyed prompt (a dispute's settlement: by what its turn left, fixTurn),
// a turn of the iteration it opens (its receipt or result), its destination's bound result, or that
// iteration published; a review by its destination's bound
// results or ended attempt, else by its durable admission: the job at that round or past it (a round
// without its verdict is resumed by the step's recovery, StartPart.resumable); MR preparation by its
// durable admission, which the step's recovery picks up: its destination begun with its join (a part's
// move, whose destination is Clean: that attempt ended, by the gate that begins the join), else its
// attempt counted on job.json (mr_attempts). Without one, the launch stays open (unmarked) while the
// runner's pickup runs the interrupted step again.
export async function launchProved(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, key: string, selector: string, input: { binding: string | number }): Promise<boolean> {
  const { binding } = input;
  if (TERMINAL_STATES.includes(job.state)) {
    return true; // an ended job (an Abort, a Stop) runs no step: nothing is left to launch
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

// The journaled continuation whose Fix launch is recorded without its proof (a runner cut before its
// turn's prompt): the key a resent turn is keyed with (Execution's resend); undefined otherwise.
export async function pendingFixLaunch(ports: WorkflowPorts, job: Job): Promise<string | undefined> {
  if (!existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return undefined;
  }
  const guard = await pendingGuardFix(ports, job).catch(() => undefined); // unreadable still: the lookup below, as for any other Fix
  if (guard !== undefined) {
    return guard.key;
  }
  const checkpoint = await (await checkpointStore(ports, job)).load().catch(() => undefined);
  return Object.entries(checkpoint?.continuations ?? {}).find(([, record]) => record.continued_at === null && record.intent?.effects.some((effect) => effect.kind === 'launch' && effect.selector === 'fix' && !effect.done))?.[0];
}

// Whether an open journal is of a native command that ran: a stock command edge's whose decision was
// applied, or a user's decision's whose request consumed that very resolution and is not carried out.
function commandRan(checkpoint: WorkflowCheckpointV1, key: string): boolean {
  return key.startsWith('decision:')
    ? Object.values(checkpoint.decision_requests ?? {}).some((entry) => entry.consumed === key.slice('decision:'.length) && !entry.continued)
    : key.startsWith('command:') && checkpoint.decisions.applied.includes(key);
}

// The Guard Fix of a native command's journal (a stock command edge's, or a consumed decision's
// classic route: commandRan) whose turn a cut left unqueued on a pinned run (MrPart.prepareMr's
// pinGuardFix: the pin, then the Fix, its working and its launch): a workflow run working at the
// Fix's iteration whose validated checkpoint holds the pin (job.json's mirror may be cut off), and
// that open journal with the Guard Fix saved at that iteration and its fix launch without its proof
// (launchProved). The continuation's key and the run's pin, which the runner's pickup mirrors and
// sends the classic turn again with, keyed with that key (Execution's resend, pendingFixLaunch) so
// the journal finalizes; undefined only when none is owed. A read that fails (the checkpoint, a saved
// input) tells nothing: probed again, PROBES times in all, then the failure is the caller's.
export async function pendingGuardFix(ports: WorkflowPorts, job: Job): Promise<PendingGuardFix | undefined> {
  for (let probe = 1; ; probe += 1) {
    try {
      return await probeGuardFix(ports, job);
    } catch (error) {
      if (probe >= PROBES) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, PROBE_PAUSE_MS));
    }
  }
}

type PendingGuardFix = { key: string; superseded: NonNullable<WorkflowCheckpointV1['superseded']> };
const PROBES = 4;
const PROBE_PAUSE_MS = 100;

// pendingGuardFix's one probe; throws when a record it needs cannot be read or fails its checks.
async function probeGuardFix(ports: WorkflowPorts, job: Job): Promise<PendingGuardFix | undefined> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  if (job.state !== 'working' || (ports.settings.engine ?? jobEngine)(job) !== 'workflow' || !existsSync(join(dir, CHECKPOINT_FILE))) {
    return undefined;
  }
  const { checkpoint } = await validateRecovery(ports, job);
  if (checkpoint?.superseded === undefined) {
    return undefined;
  }
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    const effects = record.intent?.effects ?? [];
    const launch = effects.find((effect) => effect.kind === 'launch' && effect.selector === 'fix');
    const fix = effects.find((effect) => effect.kind === 'fix' && effect.selector === String(job.iteration));
    if (record.continued_at !== null || !commandRan(checkpoint, key) || launch === undefined || launch.done || fix === undefined) {
      continue;
    }
    const saved = await readInput<FixInput>(dir, 'fix', fix.input_sha256!);
    const binding = await readInput<{ binding: string | number }>(dir, 'launch', launch.input_sha256!);
    await readFile(ports.store.jobs.eventsPath(job.workspace, job.ticket)); // unreadable, it would show no keyed prompt: a turn sent twice
    if (saved.title === 'Guard' && !(await launchProved(ports.store.jobs, job, checkpoint, key, 'fix', binding))) {
      return { key, superseded: checkpoint.superseded };
    }
  }
  return undefined;
}

// A journaled continuation reconciled (continuation-journal.ts's reconcileJournal, with the probes
// the dispatch alone has: a Say's delivery by the journal's evidence, sayDelivered's journal; a
// launch by its proof, launchProved, or a dispute's settlement's Fix ended at a published stop,
// launchEnded; the written records by their saved input, a Fix's parts made again from it) and, once
// every effect has its proof, finalized with its consumed request in one write and a Say's request
// retired; a follow-up's rerun not published yet (unpublishedFollowUp) and a dispute's settlement whose
// journal holds no publication (unpublishedSettlement) never are, nor is a part's move while the part has not
// moved (atOriginalStop). True when finalized; false leaves it open (its guards hold).
export async function settleJournal(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, key: string): Promise<boolean> {
  const { jobs } = ports.store;
  const dir = jobs.dir(job.workspace, job.ticket);
  const record = checkpoint.continuations?.[key];
  if (record?.intent === undefined || unpublishedFollowUp(job, checkpoint, key) || (partMove(record) && atOriginalStop(job, checkpoint, record, key))) {
    return false;
  }
  const payload = record.action === 'settle_findings' ? (await store.snapshot())?.payload : undefined;
  if (payload !== undefined && unpublishedSettlement(record, payload)) {
    return false; // a dispute's settlement cut before its publication: its recorded effects are not all of it
  }
  const history = new TicketHistory(ports.settings.config.stateDir);
  const workspace = await ports.settings.resolve?.(job.workspace).catch(() => undefined);
  const done = await reconcileJournal(jobs, job, store, checkpoint, key, {
    say: (entry) => sayDelivered(dir, entry.selector, { sha256: entry.input_sha256!, continuation: key, journal: true }),
    launch: async (entry, input) => (await launchProved(jobs, job, checkpoint, key, entry.selector, input as { binding: string | number }))
      || (entry.selector === 'fix' && (await launchEnded(jobs, job, checkpoint, key).catch((error: unknown) => (console.error(error), false)))),
    // The written records probed by their saved input; fix_added (a best-effort write) made again from it.
    ledger: async (_entry, input) => digestOf(await jobs.readLedger(job.workspace, job.ticket).catch(() => undefined)) === digestOf((input as { ledger: unknown }).ledger),
    gate_override: async (_entry, input) => (await jobs.readGateOverride(job.workspace, job.ticket, (input as { source_iteration: number }).source_iteration).catch(() => undefined))?.continuation === key,
    skip: async (_entry, input) => ((await jobs.readSimplify(job.workspace, job.ticket, (input as { source_iteration: number }).source_iteration).catch(() => undefined)) as { skipped_at?: string } | undefined)?.skipped_at === (input as { skipped_at: string }).skipped_at,
    check_waiver: async (entry, input) => (await jobs.readTests(job.workspace, job.ticket, record.intent!.iteration, entry.selector as 'tests' | 'e2e').catch(() => undefined))?.accepted_at === (input as { accepted_at: string }).accepted_at,
    // A Fix by its three parts probed apart, each one missing made again from the saved input (makeFix).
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

// Whether a continuation's handler never moved the job on: the job still at the stop it answers (a
// held request's stop included) and the cursor still at the destination it began, active (or not
// begun). A job that went on and came back to the same stop code moved on.
// A journaled continuation is judged by the job alone: its publication is a job.json write of its journal, whatever the cursor did at a gate before it.
// A follow-up's going on restores decision_follow_up, not its saved stop: that stop counts as the original one for its own continuation alone (atRestoredFollowUp).
// A message to a finished job (its state is the stop's code: workflow-command.ts) is at its stop in that state at the iteration it was staged at, not at the next one's.
// A part's move (partMove) often ends in the state and the iteration it began in: it is over once the change no longer sits on the other ticket's commit, which only
// the change to preparing_mr clears. While it does, in that state and iteration, the move is not carried out, with or without the job's prepared commit.
export function atOriginalStop(job: Job, checkpoint: WorkflowCheckpointV1, record: ContinuationRecord, key: string): boolean {
  if (partMove(record)) return job.state === 'ready_for_human_review' && job.iteration === record.intent?.iteration && sitsOnPart(job);
  if (job.state === 'ready_for_human_review' || job.state === 'handed_over') return job.state === record.original_stop.code && job.iteration === record.intent?.iteration;
  const destination = record.route === 'workflow' ? record.destination_attempt : null;
  const stayed = record.intent !== undefined || destination === null || (checkpoint.position.attempt === destination && checkpoint.attempts[destination]?.disposition === 'active');
  return stayed && ((job.state === 'needs_human' && (job.error?.code === record.original_stop.code || job.error?.code === 'decision_requested')) || atRestoredFollowUp(job, checkpoint, key));
}

// The workflow's native budget stops (src/execution/workflow-dispatch.ts's workflowStop): a reached
// cost cap (dollars or Codex tokens) and incomplete usage.
export const BUDGET_STOPS: readonly string[] = ['workflow_cost_cap', 'workflow_usage_incomplete'];

// Whether key is the continuation of a follow-up request's consumed resolution.
const followUpKey = (checkpoint: WorkflowCheckpointV1, key: string): boolean =>
  Object.values(checkpoint.decision_requests ?? {}).some((entry) => entry.request.cause.kind === 'follow_up' && entry.consumed !== null && `decision:${entry.consumed}` === key);

// The job at the stop a follow-up's going on restored (src/execution/workflow-decision-continue.ts's
// goOn: decision_follow_up), or at the native budget stop a refusal published over it in place (its
// held write keeps the restore's tag), for the continuation key alone: key is the continuation of a
// follow-up request's consumed resolution, job.json carries that continuation's journaled restore_stop
// write, and the decision it publishes under key is not published yet.
function atRestoredFollowUp(job: Job, checkpoint: WorkflowCheckpointV1, key: string): boolean {
  const restored = job.continuation_write?.continuation === key && job.continuation_write.effect === effectId('job_write', 'restore_stop');
  const code = job.error?.code ?? '';
  return job.state === 'needs_human' && (code === FOLLOW_UP_CODE || BUDGET_STOPS.includes(code)) && restored && job.workflow_decision !== key && followUpKey(checkpoint, key);
}

// A follow-up's rerun whose decision under key is staged, or applied and not published: job.json does
// not carry it (workflow_decision) and no decision but a budget stop (budget:<…>, whose publication
// marks none) was applied after it. Never finalized (settleJournal): the rerun stays unfinished.
function unpublishedFollowUp(job: Job, checkpoint: WorkflowCheckpointV1, key: string): boolean {
  const { pending, applied } = checkpoint.decisions;
  const at = applied.indexOf(key);
  const decided = pending?.id === key || (at >= 0 && applied.slice(at + 1).every((id) => id.startsWith('budget:')));
  return decided && job.workflow_decision !== key && followUpKey(checkpoint, key);
}

// The consumed decisions' journaled continuations that left their stop (published) and whose effects
// all have their proof now, finalized with their requests (settleJournal): the gate barrier's step for
// decisions, so a launch proved after the continuation's own end (a Fix turn's keyed prompt) finalizes
// it before the job's next boundary routes. One held at its stop is the pickup's (resumeDecisions).
export async function settleDecisionJournals(ports: WorkflowPorts, given: Job, checkpoint: WorkflowCheckpointV1): Promise<void> {
  // Judged by the job as job.json holds it (a caller's copy may already show the state it moves to).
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

// RunnerWork.finalize's step: every journaled continuation of the job that left its stop (a stock
// command's, a consumed decision's) and whose effects all have their proof now, finalized
// (settleJournal); one still at its stop, or missing a proof, is left to the pickup. Runs no handler.
export async function finalizeJournals(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1): Promise<void> {
  await settleDecisionJournals(ports, job, checkpoint);
  const store = await checkpointStore(ports, job);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    // A part's move ends at any stop; one that has not moved the part is left to settleJournal, which does not finalize it.
    const atStop = !partMove(record) && job.state === 'needs_human' && (job.error?.code === record.original_stop.code || job.error?.code === 'decision_requested');
    if (key.startsWith('command:') && record.intent !== undefined && record.continued_at === null && checkpoint.decisions.applied.includes(key) && !atStop) {
      await settleJournal(ports, job, store, (await store.load())!, key).catch((error: unknown) => console.error(error));
    }
  }
}

// The journal binding of a held Say (RunnerWork.sayBinding): the journaled continuation that saved
// its request (its key) and the SHA-256 it saved, checked against the job's validated checkpoint, on a
// run pinned to classic since too (its journal still binds the Say, whose delivery keeps the journal's
// evidence); undefined for a Say no journaled continuation binds (legacy or unbound). Recovery data
// that fails its checks, or a journal whose Say effect is not the request's, throws
// (workflow_recovery_invalid): the Say stays held.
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

// The delivery evidence a held Say's prompt is recorded with (runner.ts's sayMarker: the ID of the
// request the runner applies, and the continuation's that sends it); none outside a held Say.
export function sayEvidence(): string | undefined {
  const request = sayScope.getStore();
  return request === undefined ? undefined : sayMarker(request, continuationScope.getStore());
}
