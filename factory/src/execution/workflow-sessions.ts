// The paid sessions a step's attempt runs, and what each measured (ADR 0006, "Budget fuse"). One
// attempt may run several: the Implementer's turns of its chain (a continuation after the turn limit,
// a stall's resend), the MR text's guard rewrites, a last review's retry. Each session leaves its own
// record: an Implementer turn implementer.result-<id>.json in the job's folder (by kind: an MR text
// turn is the MR text step's, a fix's or rebase's the Implementer step's, a question none), a
// reviewer's, the simplification's, the last review's or an own step's attempt result in the iteration's folder.
//
// A record is the attempt's session when its id (its file name) started at or after the attempt began.
// It is read without following a link and verified: a valid record of its kind (parseImplementerResult,
// parseResult) whose own attempt is that id, of the step, and of the iteration (an Implementer turn's:
// the job's iteration or the next it publishes). An applicable record that does not verify or cannot be
// read, a folder that cannot be listed, and a launch (admitted_at) that has ended with no session since
// it (its record lost) are sessions of unknown cost; a launch still running is none (attemptSessions).
// A fused run's Implementer turn stamped at its dequeue (admitted_turn, its start in admitted_at) is
// matched by its id alone: once ended without a record of that id, it is one session of unknown Claude
// cost keyed by that id, so it is settled once; an attempt without admitted_turn reads admitted_at.
// A Commit attempt's rebase conflict turn (turn_stamp, src/turn-admission.ts) is its only session:
// the verified Implementer rebase record of the stamped turn and iteration alone (none stamped: none,
// zero); once ended without a reading, unknown, unless the sandbox refusal bound to the attempt
// (turn_refusal) still proves the turn never started its provider (zero).
//
// Settlement (settleSessions): each session charged once, under the checkpoint's ownership, its id kept
// on the attempt (settled_sessions): its known readings added, an unknown one leaving its total
// incomplete beside what the others measured. Pending (pendingOf): the active attempts' sessions not
// settled yet, which the budget sees before they are (Resume, the reset, Send, a retry's admission).
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readOwnBytes, readOwnEvidence } from '../decision-settings.js';
import { attemptStart } from '../goals-records.js';
import { type ImplementerKind, parseImplementerResult } from '../implementer-results.js';
import type { Job, JobState, JobStore } from '../jobs.js';
import { parseResult } from '../review-results.js';
import { settleUsage } from '../workflow-checkpoint-budget.js';
import type { AttemptRecord, Usage, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { stepHandler } from './workflow-dispatch-adapters.js';

export type Readings = Partial<Record<'claude' | 'codex', number | null>>;
// A session: its record's id (none for a session whose record is missing or a folder not listed).
export interface Session { id?: string; readings: Readings }

type Where = { stem: string; kinds: readonly ImplementerKind[]; step?: undefined } | { stem: string; step: string; kinds?: undefined };
// Where an attempt's sessions leave their records, by its step's handler.
const SESSIONS: Readonly<Record<string, Where>> = {
  implement: { stem: 'implementer', kinds: ['implementation', 'rebase'] }, fix: { stem: 'implementer', kinds: ['implementation', 'rebase'] }, mr_text: { stem: 'implementer', kinds: ['mr_text'] },
  claude_review: { stem: 'review', step: 'claude_review' }, codex_gate: { stem: 'gate', step: 'codex_gate' }, simplify: { stem: 'simplify', step: 'simplify' }, last_review: { stem: 'last-review', step: 'last_review' },
  skill: { stem: 'skill', step: 'skill' },
};

// Whether the handler's attempts run sessions this file reads.
export const hasSessions = (handler: string | undefined): boolean => handler !== undefined && Object.hasOwn(SESSIONS, handler);

// One record's readings for the providers expected: Claude's cost, Codex's input plus output tokens;
// null where it holds none (all-zero tokens are none: a launch that reported nothing).
export function readingsOf(metrics: unknown, keys: readonly string[]): Readings {
  const read = metrics !== null && typeof metrics === 'object' ? metrics as { cost_usd?: unknown; tokens?: { input?: unknown; cached_input?: unknown; output?: unknown } | null } : {};
  const tokens = read.tokens;
  const counted = tokens !== null && tokens !== undefined && [tokens.input, tokens.cached_input, tokens.output].every((count) => typeof count === 'number') && (tokens.input as number) + (tokens.cached_input as number) + (tokens.output as number) > 0;
  return {
    ...(keys.includes('claude') ? { claude: typeof read.cost_usd === 'number' && read.cost_usd >= 0 ? read.cost_usd : null } : {}),
    ...(keys.includes('codex') ? { codex: counted ? (tokens!.input as number) + (tokens!.output as number) : null } : {}),
  };
}

// The record named id, verified (the file's header): its readings; unknown ones when it does not
// verify; undefined when it is another step's (an Implementer record of another kind, a skill result
// that names another step than stepId).
async function verified(dir: string, name: string, id: string, where: Where, job: Pick<Job, 'iteration'>, keys: readonly string[], stepId: string | undefined): Promise<Readings | undefined> {
  const value = await readOwnBytes(join(dir, name)).then((bytes) => (bytes === undefined ? undefined : JSON.parse(bytes.toString('utf8')) as unknown)).catch(() => undefined);
  if (where.kinds !== undefined) {
    const result = parseImplementerResult(value);
    if (result !== undefined && !where.kinds.includes(result.implementer.kind)) {
      return undefined;
    }
    const own = result !== undefined && result.attempt === id && (result.iteration === job.iteration || result.iteration === job.iteration + 1);
    return readingsOf(own ? result.metrics : undefined, keys);
  }
  const result = parseResult(value);
  if (result?.step === 'skill' && stepId !== undefined && result.step_id !== stepId) {
    return undefined;
  }
  const own = result !== undefined && result.step === where.step && result.attempt === id && result.iteration === job.iteration;
  return readingsOf(own ? result.metrics : undefined, keys);
}

// The sessions the attempt ran so far (the file's header), in the order they started; undefined for a
// handler without sessions. ended: the attempt's last launch has ended (an attempt no longer active;
// else the caller records its end: a relaunch's admission, the step's end, a stop's settlement). Only
// then is a launch with no record a missing session of unknown cost: a session still running has
// written none yet, and changes no budget check while it runs.
export async function attemptSessions(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, handler: string | undefined,
  record: Pick<AttemptRecord, 'startedAt' | 'usageKeys' | 'admitted_at'> & Partial<Pick<AttemptRecord, 'disposition' | 'admitted_turn' | 'stepId' | 'turn_stamp' | 'turn_refusal'>>,
  ended = record.disposition !== undefined && record.disposition !== 'active', identity?: AttemptIdentity): Promise<Session[] | undefined> {
  if (handler === 'commit' && (record.usageKeys.includes('claude') || record.turn_stamp !== undefined)) {
    return conflictTurnSessions(jobs.dir(job.workspace, job.ticket), job, record, ended, identity);
  }
  const where = handler !== undefined && Object.hasOwn(SESSIONS, handler) ? SESSIONS[handler]! : undefined;
  if (where === undefined) {
    return undefined;
  }
  const unknown = readingsOf(undefined, record.usageKeys);
  const dir = where.kinds !== undefined ? jobs.dir(job.workspace, job.ticket) : jobs.iterationDir(job.workspace, job.ticket, job.iteration);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    // No folder yet: no session wrote a record; one that cannot be listed hides what ran (an ended
    // stamped turn's record among it: that unknown keyed by the turn's id, so it is settled once).
    names = [];
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return [ended && record.admitted_turn !== undefined ? { id: record.admitted_turn, readings: { claude: null } } : { readings: unknown }];
    }
  }
  const pattern = new RegExp(`^${where.stem.replace('-', '\\-')}\\.result-(\\d{8}T\\d{9}Z-[0-9a-f]{8})\\.json$`);
  const since = Date.parse(record.startedAt);
  const sessions: Session[] = [];
  for (const name of names.sort()) {
    const id = pattern.exec(name)?.[1];
    const started = id === undefined ? null : attemptStart(id);
    if (started === null || Date.parse(started) < since) {
      continue;
    }
    const readings = await verified(dir, name, id!, where, job, record.usageKeys, record.stepId);
    if (readings !== undefined) {
      sessions.push({ id: id!, readings });
    }
  }
  if (!ended) {
    return sessions;
  }
  // A stamped turn that ended with no record of its own id: that turn's record is missing, keyed by its id (settled once).
  if (record.admitted_turn !== undefined) {
    if (!sessions.some((session) => session.id === record.admitted_turn)) {
      sessions.push({ id: record.admitted_turn, readings: { claude: null } });
    }
    return sessions;
  }
  // A launch that ended with no session since it: that session's record is missing.
  const launched = record.admitted_at === undefined ? undefined : Date.parse(record.admitted_at);
  if (launched !== undefined && !sessions.some((session) => Date.parse(attemptStart(session.id!)!) >= launched)) {
    sessions.push({ readings: unknown });
  }
  return sessions;
}

// Which attempt a record is, the snapshot of its checkpoint and the checkpoint's workflow iteration: what a bound refusal must name to prove zero.
export interface AttemptIdentity { attempt: string; snapshot: string; iterations: number }

// The identity of a checkpoint's attempt (AttemptIdentity).
export const identityOf = (checkpoint: Pick<WorkflowCheckpointV1, 'snapshot_digest' | 'counters'>, attempt: string): AttemptIdentity => ({ attempt, snapshot: checkpoint.snapshot_digest, iterations: checkpoint.counters.iterations });

// A Commit attempt's conflict turn as its one session (the file's header).
async function conflictTurnSessions(jobDir: string, job: Job, record: Partial<Pick<AttemptRecord, 'stepId' | 'turn_stamp' | 'turn_refusal'>>, ended: boolean, identity: AttemptIdentity | undefined): Promise<Session[]> {
  const stamp = record.turn_stamp;
  if (stamp === undefined) {
    return [];
  }
  const value = await readOwnBytes(join(jobDir, `implementer.result-${stamp.turn}.json`)).then((bytes) => (bytes === undefined ? undefined : JSON.parse(bytes.toString('utf8')) as unknown)).catch(() => undefined);
  const result = parseImplementerResult(value);
  const own = result !== undefined && result.implementer.kind === 'rebase' && result.attempt === stamp.turn && result.iteration === stamp.iteration;
  const reading = own ? readingsOf(result.metrics, ['claude']).claude : null;
  if (typeof reading === 'number') {
    return [{ id: stamp.turn, readings: { claude: reading } }];
  }
  return ended ? [{ id: stamp.turn, readings: { claude: (await refusalProvesZero(jobDir, job, record, identity)) ? 0 : null } }] : [];
}

// Whether the sandbox refusal bound to a Commit attempt (turn_refusal) still proves its stamped turn never
// started its provider: bound to that very turn, attempt (identity), snapshot and the workflow iteration the
// checkpoint expects (identity, the one the turn was stamped at); the record read back through no link with the
// bound SHA-256, of the job's run, that attempt's step, snapshot and workflow iteration, the rebase role, Claude
// and the Commit handler, refused at or after the turn's stamp. No identity: no proof.
export async function refusalProvesZero(jobDir: string, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, record: Partial<Pick<AttemptRecord, 'stepId' | 'turn_stamp' | 'turn_refusal'>>, identity: AttemptIdentity | undefined): Promise<boolean> {
  const bound = record.turn_refusal;
  const stamp = record.turn_stamp;
  if (bound === undefined || stamp === undefined || identity === undefined || bound.turn !== stamp.turn || bound.attempt !== identity.attempt || bound.snapshot_digest !== identity.snapshot
    || bound.iterations !== identity.iterations || stamp.iterations !== identity.iterations) {
    return false;
  }
  const read = await readOwnEvidence(join(jobDir, bound.path)).catch(() => undefined);
  if (read === undefined || read.sha256 !== bound.sha256) {
    return false;
  }
  try {
    const value = JSON.parse(read.bytes.toString('utf8')) as Record<string, unknown>;
    const executor = value.executor as { handler?: unknown; vendor?: unknown } | undefined;
    return value.workspace === job.workspace && value.ticket === job.ticket && value.created_at === job.created_at && value.step_id === record.stepId && value.role === 'rebase'
      && value.attempt === bound.attempt && value.snapshot_digest === bound.snapshot_digest && value.iterations === bound.iterations
      && executor?.handler === 'commit' && executor.vendor === 'claude' && typeof value.refused_at === 'string' && Date.parse(value.refused_at) >= Date.parse(stamp.at);
  } catch { // a record that does not parse proves nothing
    return false;
  }
}

// The sessions the attempt has not settled yet.
export const unsettled = (record: Pick<AttemptRecord, 'settled_sessions'>, sessions: readonly Session[]): Session[] =>
  sessions.filter((session) => session.id === undefined || !(record.settled_sessions ?? []).includes(session.id));

// The sessions charged once to the checkpoint's totals (the file's header); true when one was.
export function settleSessions(next: WorkflowCheckpointV1, record: AttemptRecord, sessions: readonly Session[]): boolean {
  const open = unsettled(record, sessions);
  for (const session of open) {
    settleUsage(next, record, Object.fromEntries(Object.entries(session.readings).filter(([, value]) => value !== null)) as Usage);
    if (session.id !== undefined) {
      record.settled_sessions = [...(record.settled_sessions ?? []), session.id];
    }
  }
  return open.length > 0;
}

// The job states in which an Implementer turn may be running.
const TURN_STATES: ReadonlySet<JobState> = new Set(['starting', 'working', 'preparing_mr']);

// The unsettled sessions of the job's active attempts (the file's header), each one's readings; only:
// those attempts alone. An active attempt's stamped turn has ended once the job is in no state a turn
// runs in (parked on a usage limit, paused): its missing record is then pending unknown cost.
export async function pendingOf(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, only?: ReadonlySet<string>): Promise<Readings[]> {
  const readings: Readings[] = [];
  for (const [id, record] of Object.entries(checkpoint.attempts)) {
    if (record.disposition === 'active' && record.usageKeys.length > 0 && (only === undefined || only.has(id))) {
      const ended = (record.admitted_turn ?? record.turn_stamp) !== undefined && !TURN_STATES.has(job.state);
      readings.push(...unsettled(record, (await attemptSessions(jobs, job, stepHandler(workflow, record.stepId), record, ended, identityOf(checkpoint, id))) ?? []).map((session) => session.readings));
    }
  }
  return readings;
}

// The active attempts' unsettled sessions charged now, each once (a budget stop published from pending
// spend, a wake's or a Send's: the totals then hold what the stop names). Only under the runner's lock.
export async function settleActive(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, store: Pick<WorkflowCheckpointStore, 'load' | 'amend'>, workflow: EffectiveWorkflow): Promise<void> {
  const read = await store.load();
  const sessions = new Map<string, Session[]>();
  for (const [id, record] of Object.entries(read?.attempts ?? {})) {
    if (record.disposition === 'active' && record.usageKeys.length > 0) {
      sessions.set(id, unsettled(record, (await attemptSessions(jobs, job, stepHandler(workflow, record.stepId), record, true, identityOf(read!, id))) ?? [])); // at a stop: its sessions ended
    }
  }
  if ([...sessions.values()].some((open) => open.length > 0)) {
    await store.amend((next) => [...sessions].map(([id, open]) => next.attempts[id]?.disposition === 'active' && settleSessions(next, next.attempts[id], open)).some(Boolean));
  }
}

// The checkpoint's totals with pending sessions: each known reading added, an unknown one leaving its
// total incomplete beside what the others measured.
export function withPending(usage: WorkflowCheckpointV1['usage'], pending: readonly Readings[]): WorkflowCheckpointV1['usage'] {
  const add = (total: { total: number; complete: boolean }, value: number | null | undefined): { total: number; complete: boolean } =>
    (value === undefined ? { ...total } : value === null ? { ...total, complete: false } : { ...total, total: total.total + value });
  return pending.reduce((sum, reading) => ({ claude_usd: add(sum.claude_usd, reading.claude), codex_tokens: add(sum.codex_tokens, reading.codex) }), { claude_usd: { ...usage.claude_usd }, codex_tokens: { ...usage.codex_tokens } });
}
