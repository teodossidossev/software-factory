// The records of the watcher (ADR 0008): what the model gets of a job, the check of its answer, the file
// watcher.json in the job's directory, and the answer of api/watcher.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as otherWork } from 'node:timers/promises';
import * as z from 'zod/v4';
import { writeFileAtomicWith } from './atomic.js';
import { MAX_MODEL_INPUT_CHARS } from './digest.js';
import { scrubText } from './execution/auto-land.js';
import { reportSections, taskGoal } from './explain.js';
import { type CostEntry, costSum, type JobCost } from './job-cost.js';
import { jobUserMessages } from './job-stream.js';
import type { Job, JobDir, JobStore } from './jobs.js';
import { dateOf, firstMonday, localTime } from './local-time.js';
import { watcherPrompt } from './prompts.js';
import type { RoundCauses, StopWait } from './round-causes.js';
import { parseFrontMatter } from './task-file.js';

export const WATCHER_FILE = 'watcher.json';
export const MAX_SUMMARY_WORDS = 90;
export const MAX_CLAIMS = 6;
const MAX_CHARS = { goal: 2500, message: 6000, report: 2500, finding: 900, input: 160, result: 240, stop: 200, text: 300, quote: 200, error: 200 } as const;
// Other work of the service gets its turn after this much of a log was looked through.
const TURN_CHARS = 8 * 1024 * 1024;

// ---------- The answer of the model ----------

export const CLAIM_KINDS = ['new_request', 'repeated_work', 'refused_tool', 'missing_in_text', 'other'] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

export const watcherOutput = z.strictObject({
  summary: z.string().trim().min(1).describe(`At most ${MAX_SUMMARY_WORDS} words, short sentences: why later rounds were needed or why the job waited.`),
  claims: z.array(z.strictObject({
    kind: z.enum(CLAIM_KINDS),
    text: z.string().trim().min(1).max(MAX_CHARS.text).describe('One cause in one or two short sentences.'),
    piece: z.string().describe('The ID of the piece or of the stop that the quote is from.'),
    quote: z.string().max(MAX_CHARS.quote).describe('Words copied from the text of that piece, unchanged.'),
    guess: z.boolean().describe('True when the data does not prove the cause.'),
    rounds: z.array(z.number()).describe('The later rounds that this cause opened.'),
    stops: z.array(z.string()).describe('The IDs of the stops that this cause led to.'),
  })).min(1).max(MAX_CLAIMS),
});
export type WatcherOutput = z.output<typeof watcherOutput>;
const { $schema: _draft, ...watcherSchema } = z.toJSONSchema(watcherOutput, { target: 'draft-7', io: 'input' });
export const WATCHER_SCHEMA: Record<string, unknown> = watcherSchema;

// ---------- The file ----------

const cost = z.object({ usd: z.number().min(0).nullable(), complete: z.boolean() });
const time = z.iso.datetime();
const round = z.number().int().min(0);

const claimSchema = z.object({
  kind: z.enum(CLAIM_KINDS),
  text: z.string(),
  quote: z.string(),
  guess: z.boolean(),
  // Those of the quoted piece. A stop has no round, a Report and a finding have no time.
  round: round.nullable(),
  at: time.nullable(),
  rounds: z.array(z.object({ number: round, ...cost.shape })),
  // Null means that the stop was still open.
  stops: z.array(z.object({ code: z.string(), at: time, waited_ms: z.number().min(0).nullable() })),
});
export type WatcherClaim = z.output<typeof claimSchema>;

// An unknown price is null.
const attemptSchema = z.object({ at: time, usd: z.number().min(0).nullable() });
export type WatcherAttempt = z.output<typeof attemptSchema>;

const recordSchema = z.object({
  // created_at of the job whose records were read, and its last round then.
  run: z.string(),
  round,
  expensive: z.boolean(),
  stopped: z.boolean(),
  // What the job had cost by then.
  job: cost,
  model: z.string(),
  read_at: time,
  // The price of this reading alone.
  cost,
  // Null in a failed reading, whose reason is in error.
  summary: z.string().nullable(),
  claims: z.array(claimSchema),
  error: z.string().nullable(),
  // Those of the earlier readings of this run too.
  attempts: z.array(attemptSchema),
});
export type WatcherRecord = z.output<typeof recordSchema>;
export type WatcherShown = Omit<WatcherRecord, 'attempts'>;

// name is the job's directory, an archived one too.
export const watcherPath = (jobs: JobStore, workspace: string, name: string): string => join(jobs.dir(workspace, name), WATCHER_FILE);

// Never throws. Undefined means that this run has no reading.
export async function readWatcher(jobs: JobStore, workspace: string, name: string, run: string): Promise<WatcherRecord | 'unreadable' | undefined> {
  try {
    const { data } = recordSchema.safeParse(JSON.parse(await readFile(watcherPath(jobs, workspace, name), 'utf8')));
    return data === undefined ? 'unreadable' : data.run === run ? data : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'unreadable';
  }
}

// What the pages show. The attempts are for Stats alone.
export async function shownWatcher(jobs: JobStore, workspace: string, name: string, run: string): Promise<WatcherShown | undefined> {
  const record = await readWatcher(jobs, workspace, name, run);
  if (typeof record !== 'object') {
    return undefined;
  }
  const { attempts: _attempts, ...shown } = record;
  return shown;
}

// Writes into the directory only while it is that of the run. The temporary file moves with its
// directory, so its rename fails when the run was archived after the look at created_at.
export async function writeWatcher(jobs: JobStore, workspace: string, name: string, record: WatcherRecord): Promise<void> {
  const earlier = await readWatcher(jobs, workspace, name, record.run);
  const all: WatcherRecord = { ...record, attempts: [...(typeof earlier === 'object' ? earlier.attempts : []), ...record.attempts] };
  await writeFileAtomicWith(watcherPath(jobs, workspace, name), async (handle) => {
    await handle.writeFile(`${JSON.stringify(all, null, 2)}\n`);
    const { created_at: run } = JSON.parse(await readFile(join(jobs.dir(workspace, name), 'job.json'), 'utf8')) as Partial<Job>;
    if (run !== record.run) {
      throw new Error(`${workspace}/${name} holds another run than the one that was read.`);
    }
  });
}

// ---------- What the model gets ----------

type PieceKind = 'message' | 'report' | 'finding' | 'failed_call';

interface Piece {
  id: string;
  kind: PieceKind;
  round: number;
  at?: string;
  // The part of the Report.
  part?: string;
  text: string;
}

export interface WatcherInput {
  task: { goal: string };
  rounds: Array<Omit<RoundCauses['rounds'][number], 'complete'> & { usd_complete: boolean }>;
  // waited_ms is null for a stop that is open.
  stops: Array<{ id: string; reason: string; message: string; at: string; waited_ms: number | null }>;
  pieces: Piece[];
  left_out: Record<PieceKind, number>;
}

// The order in which pieces are left out.
const DROPPED: readonly PieceKind[] = ['failed_call', 'report', 'finding', 'message'];

const asRecord = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

// Secrets are taken out of the whole text before it is cut. A surrogate pair stays whole.
function cutText(text: string, limit: number): string {
  const clean = scrubText(text).trim();
  if (clean.length <= limit) {
    return clean;
  }
  const code = clean.charCodeAt(limit - 2);
  return `${clean.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 2 : limit - 1)}…`;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  return Array.isArray(content) ? content.map((part) => asRecord(part).text).filter((text) => typeof text === 'string').join('\n') : '';
}

// The records of the Implementer's messages in lines that hold the mark. The calls of the reviews have a type.
async function* messagesOf(events: string, mark: RegExp): AsyncGenerator<{ ts: unknown; round: number; blocks: Array<Record<string, unknown>> }> {
  let turn = TURN_CHARS;
  for (let start = 0; start < events.length;) {
    const next = events.indexOf('\n', start);
    const end = next < 0 ? events.length : next;
    const raw = events.slice(start, end);
    start = end + 1;
    if (start > turn) {
      turn = start + TURN_CHARS;
      await otherWork();
    }
    if (!mark.test(raw)) {
      continue;
    }
    let record: Record<string, unknown>;
    try {
      record = asRecord(JSON.parse(raw));
    } catch { // a torn line: the Stream passes it over too
      continue;
    }
    const { content } = asRecord(asRecord(record.message).message);
    if (record.type === undefined && Array.isArray(content)) {
      yield { ts: record.ts, round: typeof record.iteration === 'number' ? Math.max(1, record.iteration) : 1, blocks: content.map(asRecord) };
    }
  }
}

async function failedCalls(events: string): Promise<Array<Omit<Piece, 'id'>>> {
  const failures = new Map<string, { round: number; ts: unknown; result: string; call?: string }>();
  for await (const { ts, round: number, blocks } of messagesOf(events, /"is_error"\s*:\s*true/)) {
    for (const block of blocks) {
      if (block.type === 'tool_result' && block.is_error === true && typeof block.tool_use_id === 'string' && !failures.has(block.tool_use_id)) {
        failures.set(block.tool_use_id, { round: number, ts, result: cutText(resultText(block.content), MAX_CHARS.result) });
      }
    }
  }
  if (failures.size === 0) {
    return [];
  }
  for await (const { blocks } of messagesOf(events, /"tool_use"/)) {
    for (const block of blocks) {
      const failure = block.type === 'tool_use' && typeof block.id === 'string' ? failures.get(block.id) : undefined;
      if (failure !== undefined && typeof block.name === 'string') {
        failure.call = `${block.name}: ${cutText(callInput(block.input), MAX_CHARS.input)}`;
      }
    }
  }
  return [...failures.values()].flatMap(({ round: number, ts, result, call }) => (
    call === undefined ? [] : [{ kind: 'failed_call' as const, round: number, ...(isTime(ts) ? { at: ts } : {}), text: `${call}\n${result}` }]));
}

// A command says more than the JSON around it. JSON escapes the quotes of a text, so the secrets are taken
// out of each text before.
function callInput(input: unknown): string {
  const { command } = asRecord(input);
  return typeof command === 'string' ? command : JSON.stringify(input ?? {}, (_key, value: unknown) => (typeof value === 'string' ? scrubText(value) : value));
}

const isTime = (value: unknown): value is string => time.safeParse(value).success;

async function reports(jobs: JobStore, { workspace, name, job }: EndedRun): Promise<Array<Omit<Piece, 'id'>>> {
  const pieces: Array<Omit<Piece, 'id'>> = [];
  for (let number = 1; number <= job.iteration; number += 1) {
    const text = await readFile(join(jobs.iterationDir(workspace, name, number), 'report.md'), 'utf8').catch(() => undefined);
    const { done, open_questions: questions } = reportSections(text);
    for (const [part, body] of [['Done', done], ['Open questions', questions]] as const) {
      pieces.push({ kind: 'report', round: number, part, text: cutText(body, MAX_CHARS.report) });
    }
  }
  return pieces;
}

const findingText = ({ severity, path, problem, expected, response }: { severity: string; path: string; problem: string; expected: string; response: string }): string => (
  [`[${severity}] ${path}: ${problem}`, `Expected: ${expected}`, ...(response === '' ? [] : [`Answer: ${response}`])].join('\n'));

const waited = ({ at, until }: StopWait): number | null => (until === null ? null : Date.parse(until) - Date.parse(at));

// A directory of a job that has ended.
export type EndedRun = Pick<JobDir, 'workspace' | 'name' | 'archived'> & { job: Job };

// events is the text of the run's log, causes what roundCauses counts in it. A record that cannot be
// read gives no piece.
export async function watcherInput(jobs: JobStore, run: EndedRun, events: string, causes: RoundCauses | undefined): Promise<WatcherInput> {
  const { workspace, name } = run;
  const none = (): [] => [];
  const task = await jobs.readTaskCopy(workspace, name).catch(() => undefined);
  const messages = await jobUserMessages(jobs, workspace, name).catch(none);
  const ledger = await jobs.readLedger(workspace, name).catch(none);
  const pieces: Array<Omit<Piece, 'id'>> = [
    ...messages.map(({ iteration, at, text }) => ({ kind: 'message' as const, round: iteration, ...(isTime(at) ? { at } : {}), text: cutText(text, MAX_CHARS.message) })),
    ...(await reports(jobs, run)),
    ...ledger.filter((entry) => entry.severity !== 'nit').map((entry) => ({ kind: 'finding' as const, round: entry.iteration, text: cutText(findingText(entry), MAX_CHARS.finding) })),
    ...(await failedCalls(events)),
  ];
  return {
    task: { goal: cutText(taskGoal(task).goal, MAX_CHARS.goal) },
    rounds: (causes?.rounds ?? []).map(({ complete, ...one }) => ({ ...one, usd_complete: complete })),
    stops: (causes?.stops ?? []).map((stop, index) => ({ id: `S${index + 1}`, reason: stop.code, message: cutText(stop.message ?? '', MAX_CHARS.stop), at: stop.at, waited_ms: waited(stop) })),
    pieces: pieces.filter((piece) => piece.text !== '').map((piece, index) => ({ id: `P${index + 1}`, ...piece })),
    left_out: { failed_call: 0, report: 0, finding: 0, message: 0 },
  };
}

// The longest prompt that still fits, with its input, or why none can be asked. A kind goes whole before
// the next one loses a piece, its lowest round first.
export function watcherAsk(language: string, input: WatcherInput, max = MAX_MODEL_INPUT_CHARS): { prompt: string; input: WatcherInput } | { error: string } {
  const stopWords = input.stops.some((stop) => stop.message !== '');
  if (input.pieces.length === 0 && !stopWords) {
    return { error: 'the records have nothing to quote' };
  }
  const kept = new Set(input.pieces);
  const left: WatcherInput['left_out'] = { ...input.left_out };
  const ask = (): { prompt: string; input: WatcherInput } => {
    const fitted = { ...input, pieces: input.pieces.filter((piece) => kept.has(piece)), left_out: left };
    return { prompt: watcherPrompt(language, fitted), input: fitted };
  };
  let over = ask().prompt.length - max;
  for (const kind of DROPPED) {
    for (const piece of input.pieces.filter((one) => one.kind === kind).sort((a, b) => a.round - b.round)) {
      if (over <= 0) {
        break;
      }
      kept.delete(piece);
      left[kind] += 1;
      // The comma after a piece goes with it. The number of those left out can grow by one digit.
      over -= JSON.stringify(piece).length + (kept.size > 0 ? 1 : 0) - (String(left[kind]).length - String(left[kind] - 1).length);
    }
  }
  const asked = ask();
  return asked.prompt.length > max || (kept.size === 0 && !stopWords) ? { error: 'the records are too long' } : asked;
}

// ---------- The check of the answer ----------

const oneSpace = (text: string): string => text.replace(/\s+/gu, ' ').trim();

// The claims with a proven quote, or why the answer counts as failed. When a claim was left out, the
// summary could speak of it, so the first claim that stays takes its place.
export function checkedAnswer({ summary, claims }: WatcherOutput, input: WatcherInput, causes: RoundCauses | undefined): Pick<WatcherRecord, 'summary' | 'claims'> | { error: string } {
  if (summary.split(/\s+/u).filter((word) => word !== '').length > MAX_SUMMARY_WORDS) {
    return { error: 'the summary was too long' };
  }
  const sources = new Map<string, { text: string; round: number | null; at: string | null }>([
    ...input.pieces.map((piece) => [piece.id, { text: piece.text, round: piece.round, at: piece.at ?? null }] as const),
    ...input.stops.map((stop) => [stop.id, { text: stop.message, round: null, at: stop.at }] as const),
  ]);
  // Each stays with the first claim that names it.
  const rounds = new Map((causes?.rounds ?? []).filter(({ number }) => number > 1).map((one) => [one.number, one]));
  const stops = new Map(input.stops.map((stop) => [stop.id, stop]));
  const take = <K, V>(from: Map<K, V>, keys: readonly K[]): V[] => keys.flatMap((key) => {
    const value = from.get(key);
    from.delete(key);
    return value === undefined ? [] : [value];
  });
  const proven = claims.flatMap(({ piece, quote, rounds: numbers, stops: ids, ...claim }): WatcherClaim[] => {
    const source = sources.get(piece);
    const words = oneSpace(quote);
    if (source === undefined || words === '' || !oneSpace(source.text).includes(words)) {
      return [];
    }
    return [{
      ...claim, quote: words, round: source.round, at: source.at,
      rounds: take(rounds, numbers).map(({ number, usd, complete }) => ({ number, usd, complete })),
      stops: take(stops, ids).map(({ reason, at, waited_ms }) => ({ code: reason, at, waited_ms })),
    }];
  });
  return proven.length === 0 ? { error: 'no claim had a proof' } : { summary: proven.length === claims.length ? summary : proven[0]!.text, claims: proven };
}

// The first line of a failed session's message, whose secrets can go over several lines.
export const errorLine = (message: string): string => cutText(scrubText(message).trim().split('\n')[0]!, MAX_CHARS.error);

// ---------- The answer of api/watcher ----------

export interface WatcherReading extends WatcherShown, Pick<Job, 'workspace' | 'ticket' | 'state'> {
  title: string | null;
  archived: boolean;
}

export interface WatcherView {
  generated_at: string;
  // Local days, both included.
  period: { from: string; to: string };
  // Whether the explanations are turned on.
  on: boolean;
  // What the readings cost, and what their jobs had cost.
  cost: JobCost;
  job: JobCost;
  readings: WatcherReading[];
}

function sumOf(costs: readonly JobCost[]): JobCost {
  const { usd } = costSum(costs.map((one): CostEntry => ({ role: 'explanation', at: null, round: null, usd: one.usd })));
  return { usd, complete: costs.every((one) => one.complete) };
}

// The readings of the weeks among the newest maxJobs runs, whenever those ended.
export async function watcherView(jobs: JobStore, options: { weeks: number; workspace: string | null; on: boolean; maxJobs: number; now?: Date }): Promise<WatcherView> {
  const { weeks, workspace, on, maxJobs, now = new Date() } = options;
  const period = { from: firstMonday(now, weeks), to: dateOf(now) };
  const runs = (await jobs.listAll()).flatMap((dir): EndedRun[] => (dir.job === undefined || (workspace !== null && dir.workspace !== workspace) ? [] : [{ ...dir, job: dir.job }]))
    .sort((a, b) => b.job.created_at.localeCompare(a.job.created_at)).slice(0, maxJobs);
  const readings: WatcherReading[] = [];
  for (const { workspace: of, name, archived, job } of runs) {
    const shown = await shownWatcher(jobs, of, name, job.created_at);
    const day = localTime(shown?.read_at)?.slice(0, 10) ?? '';
    if (shown !== undefined && day >= period.from && day <= period.to) {
      const task = await jobs.readTaskCopy(of, name).catch(() => undefined);
      readings.push({ ...shown, workspace: of, ticket: job.ticket, state: job.state, title: (task === undefined ? undefined : parseFrontMatter(task)?.get('title')) ?? null, archived });
    }
  }
  readings.sort((a, b) => b.read_at.localeCompare(a.read_at));
  return { generated_at: now.toISOString(), period, on, cost: sumOf(readings.map((one) => one.cost)), job: sumOf(readings.map((one) => one.job)), readings };
}
