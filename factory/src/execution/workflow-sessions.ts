// Account for each paid session of an attempt (ADR 0006, Budget fuse).
// An attempt can span several sessions. Unknown readings mark the known totals incomplete.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readOwnBytes } from '../decision-settings.js';
import { attemptStart } from '../goals-records.js';
import { type ImplementerKind, parseImplementerResult } from '../implementer-results.js';
import type { Job, JobState, JobStore } from '../jobs.js';
import { parseResult, type ReviewResult } from '../review-results.js';
import { settleUsage } from '../workflow-checkpoint-budget.js';
import type { AttemptRecord, OwnLaunch, Usage, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { stepHandler } from './workflow-dispatch-adapters.js';

export type Readings = Partial<Record<'claude' | 'codex', number | null>>;
// An ID can come from admission even when the session's record is missing.
export interface Session { id?: string; readings: Readings }

type Where = { stem: string; kinds: readonly ImplementerKind[]; step?: undefined } | { stem: string; step: string; kinds?: undefined };
const SESSIONS: Readonly<Record<string, Where>> = {
  implement: { stem: 'implementer', kinds: ['implementation', 'rebase'] }, fix: { stem: 'implementer', kinds: ['implementation', 'rebase'] }, mr_text: { stem: 'implementer', kinds: ['mr_text'] },
  claude_review: { stem: 'review', step: 'claude_review' }, codex_gate: { stem: 'gate', step: 'codex_gate' }, simplify: { stem: 'simplify', step: 'simplify' }, last_review: { stem: 'last-review', step: 'last_review' },
  skill: { stem: 'skill', step: 'skill' },
};

export const hasSessions = (handler: string | undefined): boolean => handler !== undefined && Object.hasOwn(SESSIONS, handler);

// Claude usage is in USD. Codex counts input plus output tokens. All-zero token fields
// mean unknown usage.
export function readingsOf(metrics: unknown, keys: readonly string[]): Readings {
  const read = metrics !== null && typeof metrics === 'object' ? metrics as { cost_usd?: unknown; tokens?: { input?: unknown; cached_input?: unknown; output?: unknown } | null } : {};
  const tokens = read.tokens;
  const counted = tokens !== null && tokens !== undefined && [tokens.input, tokens.cached_input, tokens.output].every((count) => typeof count === 'number') && (tokens.input as number) + (tokens.cached_input as number) + (tokens.output as number) > 0;
  return {
    ...(keys.includes('claude') ? { claude: typeof read.cost_usd === 'number' && read.cost_usd >= 0 ? read.cost_usd : null } : {}),
    ...(keys.includes('codex') ? { codex: counted ? (tokens!.input as number) + (tokens!.output as number) : null } : {}),
  };
}

// Read without following a symlink. Invalid records give unknown usage. Implementer records
// of another kind and skill records for another step or another visit are skipped.
async function verified(dir: string, name: string, id: string, where: Where, job: Pick<Job, 'iteration'>, keys: readonly string[], stepId: string | undefined, visit: string | undefined): Promise<Readings | undefined> {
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
  if (result?.step === 'skill' && ((stepId !== undefined && result.step_id !== stepId) || (result.own !== undefined && result.own.workflow_attempt !== visit))) {
    return undefined;
  }
  const own = result !== undefined && result.step === where.step && result.attempt === id && result.iteration === job.iteration;
  return readingsOf(own ? result.metrics : undefined, keys);
}

// The mark names the visit's one unsettled session: admission settles the session before it in the
// write that replaces the mark. A result that disagrees with the mark, or cannot be read, leaves
// its usage unknown. Before the launch is over, a missing result says nothing yet.
async function markedSession(jobs: Pick<JobStore, 'iterationDir'>, job: Job, { session: id, iteration }: OwnLaunch, { usageKeys, stepId }: { usageKeys: readonly string[]; stepId?: string }, visit: string | undefined, ended: boolean): Promise<Session[]> {
  let result: ReviewResult | undefined;
  try {
    const bytes = await readOwnBytes(join(jobs.iterationDir(job.workspace, job.ticket, iteration), `skill.result-${id}.json`));
    if (bytes === undefined && !ended) {
      return [];
    }
    result = bytes === undefined ? undefined : parseResult(JSON.parse(bytes.toString('utf8')));
  } catch { // unreadable, linked or malformed, so the session's usage is unknown
    result = undefined;
  }
  const own = result?.step === 'skill' && result.step_id === stepId && result.attempt === id && result.iteration === iteration && result.own !== undefined && result.own.workflow_attempt === visit;
  return [{ id, readings: readingsOf(own ? result!.metrics : undefined, usageKeys) }];
}

// Include records dated at or after the attempt's start. Set ended when the last launch is over.
// Only then does the absence of a launch record count as unknown usage. visit is the attempt's ID:
// an own step's result can name the visit it belongs to.
export async function attemptSessions(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, handler: string | undefined,
  record: Pick<AttemptRecord, 'startedAt' | 'usageKeys' | 'admitted_at'> & Partial<Pick<AttemptRecord, 'disposition' | 'admitted_turn' | 'stepId' | 'own_launch'>>,
  ended = record.disposition !== undefined && record.disposition !== 'active', visit?: string): Promise<Session[] | undefined> {
  const where = handler !== undefined && Object.hasOwn(SESSIONS, handler) ? SESSIONS[handler]! : undefined;
  if (where === undefined) {
    return undefined;
  }
  if (where.step === 'skill' && record.own_launch !== undefined) {
    return markedSession(jobs, job, record.own_launch, record, visit, ended);
  }
  const unknown = readingsOf(undefined, record.usageKeys);
  const dir = where.kinds !== undefined ? jobs.dir(job.workspace, job.ticket) : jobs.iterationDir(job.workspace, job.ticket, job.iteration);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    // Treat an absent directory as empty. Other read errors may hide paid sessions.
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
    const readings = await verified(dir, name, id!, where, job, record.usageKeys, record.stepId, visit);
    if (readings !== undefined) {
      sessions.push({ id: id!, readings });
    }
  }
  if (!ended) {
    return sessions;
  }
  // Match a stamped turn by ID. A later record for another turn cannot account for it.
  // Charge missing usage under that same ID so it is settled only once.
  if (record.admitted_turn !== undefined) {
    if (!sessions.some((session) => session.id === record.admitted_turn)) {
      sessions.push({ id: record.admitted_turn, readings: { claude: null } });
    }
    return sessions;
  }
  const launched = record.admitted_at === undefined ? undefined : Date.parse(record.admitted_at);
  if (launched !== undefined && !sessions.some((session) => Date.parse(attemptStart(session.id!)!) >= launched)) {
    sessions.push({ readings: unknown });
  }
  return sessions;
}

export const unsettled = (record: Pick<AttemptRecord, 'settled_sessions'>, sessions: readonly Session[]): Session[] =>
  sessions.filter((session) => session.id === undefined || !(record.settled_sessions ?? []).includes(session.id));

// Only sessions with an ID can be deduplicated across settlements.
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

const TURN_STATES: ReadonlySet<JobState> = new Set(['starting', 'working', 'preparing_mr']);

// Outside the states that can run an Implementer turn, an admitted turn counts as ended.
export async function pendingOf(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, only?: ReadonlySet<string>): Promise<Readings[]> {
  const readings: Readings[] = [];
  for (const [id, record] of Object.entries(checkpoint.attempts)) {
    if (record.disposition === 'active' && record.usageKeys.length > 0 && (only === undefined || only.has(id))) {
      const ended = record.admitted_turn !== undefined && !TURN_STATES.has(job.state);
      readings.push(...unsettled(record, (await attemptSessions(jobs, job, stepHandler(workflow, record.stepId), record, ended, id)) ?? []).map((session) => session.readings));
    }
  }
  return readings;
}

// Call under the runner's lock once the launches have ended, before publishing a stop.
// The checkpoint must include the spend that the stop reports.
export async function settleActive(jobs: Pick<JobStore, 'dir' | 'iterationDir'>, job: Job, store: Pick<WorkflowCheckpointStore, 'load' | 'amend'>, workflow: EffectiveWorkflow): Promise<void> {
  const read = await store.load();
  const sessions = new Map<string, Session[]>();
  for (const [id, record] of Object.entries(read?.attempts ?? {})) {
    if (record.disposition === 'active' && record.usageKeys.length > 0) {
      sessions.set(id, unsettled(record, (await attemptSessions(jobs, job, stepHandler(workflow, record.stepId), record, true, id)) ?? []));
    }
  }
  if ([...sessions.values()].some((open) => open.length > 0)) {
    await store.amend((next) => [...sessions].map(([id, open]) => next.attempts[id]?.disposition === 'active' && settleSessions(next, next.attempts[id], open)).some(Boolean));
  }
}

export function withPending(usage: WorkflowCheckpointV1['usage'], pending: readonly Readings[]): WorkflowCheckpointV1['usage'] {
  const add = (total: { total: number; complete: boolean }, value: number | null | undefined): { total: number; complete: boolean } =>
    (value === undefined ? { ...total } : value === null ? { ...total, complete: false } : { ...total, total: total.total + value });
  return pending.reduce((sum, reading) => ({ claude_usd: add(sum.claude_usd, reading.claude), codex_tokens: add(sum.codex_tokens, reading.codex) }), { claude_usd: { ...usage.claude_usd }, codex_tokens: { ...usage.codex_tokens } });
}
