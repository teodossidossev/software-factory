// What a job in MR preparation does now, for the board's Now line, the job page's header and its
// progress strip: from the job record and the events of its current preparation in events.jsonl.
// The preparation's events are the complete lines after the log's newest complete state change,
// and count only when that change entered preparing_mr on the job's current iteration; without it
// only the job record speaks (a conflict turn, else the MR writer). Of those events, the ones of the
// current iteration are matched by their run, and the first row that applies says who acts:
//
// - a conflict turn (mr_conflict_turn): the Implementer resolves conflicts with the target;
// - an e2e run started without its end: the Factory runs the end-to-end tests;
// - an e2e wait without its run's start or end: the Factory waits for the lock's holder's run;
// - a test run waiting or started without its end (tests, tests_reused): the Factory runs the tests;
// - else the MR writer writes the MR text.
//
// The running e2e run's Cypress progress (its newest e2e_progress event) comes with it. The jobs
// payload reads the log backwards to that state change (readPreparation); the job's detail derives
// it from the log it already read (preparationOf).
import { open } from 'node:fs/promises';
import { sitsOnPart } from './builds-on.js';
import { targetBranch } from './continues.js';
import type { Job } from './jobs.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import { TICKET_PATTERN } from './task-file.js';

// Who acts now and what it does, since when (null: not known).
export interface PreparationNow {
  who: string;
  what: string;
  ts: string | null;
}

// A preparing job's Now line, its label (the Now line's what with a capital first letter) and, while
// an e2e run with Cypress progress runs, that progress for the board and for the job page's strip.
export interface Preparation {
  now: PreparationNow;
  label: string;
  cypress?: { board: string; detail: string };
}

type Job4Preparation = Pick<Job, 'iteration' | 'updated_at' | 'mr_conflict_turn' | 'base' | 'continues' | 'builds_on' | 'builds_on_commit'>;
type EventLine = Record<string, unknown>;

// What a job's object carries of its preparation: the label, and on the board the Cypress progress;
// nothing for a job not in MR preparation.
export function preparationFields(preparation: Preparation | undefined, on: 'board' | 'detail'): { preparation_label?: string; cypress_progress?: string } {
  if (preparation === undefined) {
    return {};
  }
  return { preparation_label: preparation.label, ...(on === 'board' && preparation.cypress !== undefined ? { cypress_progress: preparation.cypress.board } : {}) };
}

// How much of the log one backward read takes.
const BLOCK_BYTES = 64 * 1024;
// The event types the rows read: a line without one of them is not kept.
const KEPT = /"type":"(?:tests|e2e)/u;
const isStateLine = (line: string): boolean => line.includes('"state":');

// A line of the log as a JSON object; undefined for anything else.
function parsed(line: string): EventLine | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as EventLine : undefined;
  } catch { // a cut or foreign line says nothing
    return undefined;
  }
}

const isState = (record: EventLine | undefined): record is EventLine & { state: { to?: unknown } } => typeof record?.state === 'object' && record.state !== null;

// Whether the state change entered preparing_mr on the job's iteration.
const enters = (record: EventLine | undefined, job: Job4Preparation): boolean => isState(record) && record.state.to === 'preparing_mr' && record.iteration === job.iteration;

// The job's preparation from the whole text of its log (the job's detail): its complete lines after
// the newest complete state change, used only when that change entered preparing_mr on the job's
// iteration. at: now, in ms.
export function preparationOf(job: Job4Preparation, text: string, at: number): Preparation {
  const lines = text.split('\n');
  // The last piece has no line end: cut, or '' after the last one.
  lines.pop();
  let index = lines.length - 1;
  while (index >= 0 && !(isStateLine(lines[index]!) && isState(parsed(lines[index]!)))) {
    index -= 1;
  }
  const entered = index >= 0 && enters(parsed(lines[index]!), job);
  return derive(job, entered ? lines.slice(index + 1).filter((line) => KEPT.test(line)).map(parsed).filter((record) => record !== undefined) : [], entered, at);
}

// The job's preparation from its log at path, read backwards in blocks to its newest complete state
// change (the jobs payload: only that much of a long log is read). A log that is missing has no
// state change; one that cannot be read is logged and has none either.
export async function readPreparation(path: string, job: Job4Preparation, at: number): Promise<Preparation> {
  let found: { entered: boolean; events: EventLine[] };
  try {
    found = await backwards(path, job);
  } catch (error) {
    console.error(`The events of a job in MR preparation could not be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
    found = { entered: false, events: [] };
  }
  return derive(job, found.entered ? found.events : [], found.entered, at);
}

// The complete lines of the log after its newest complete state change, oldest first (only those
// the rows read), and whether that change entered preparing_mr on the job's iteration.
async function backwards(path: string, job: Job4Preparation): Promise<{ entered: boolean; events: EventLine[] }> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { entered: false, events: [] };
    }
    throw error;
  }
  try {
    const { size } = await handle.stat();
    // The kept events, newest first.
    const events: EventLine[] = [];
    // A complete line, newest first: a state change ends the read (whether it entered the
    // preparation), a kept event is kept; undefined while the read goes on.
    const line = (bytes: Buffer): boolean | undefined => {
      const text = bytes.toString('utf8');
      const record = isStateLine(text) || KEPT.test(text) ? parsed(text) : undefined;
      if (isState(record)) {
        return enters(record, job);
      }
      if (record !== undefined && KEPT.test(text)) {
        events.push(record);
      }
      return undefined;
    };
    const found = (entered: boolean): { entered: boolean; events: EventLine[] } => ({ entered, events: entered ? events.reverse() : [] });
    // The bytes from pos not yet cut into lines, and whether they end at a line end yet (the log's
    // last piece without one is not a line).
    let pos = size;
    let pending = Buffer.alloc(0);
    let whole = false;
    for (;;) {
      for (let end = pending.lastIndexOf(10); end !== -1; end = pending.lastIndexOf(10)) {
        const entered = whole ? line(pending.subarray(end + 1)) : undefined;
        if (entered !== undefined) {
          return found(entered);
        }
        pending = pending.subarray(0, end);
        whole = true;
      }
      if (pos === 0) {
        // The log's first line, when the read reached it whole.
        return found(whole && pending.length > 0 ? line(pending) ?? false : false);
      }
      const start = Math.max(0, pos - BLOCK_BYTES);
      const block = Buffer.alloc(pos - start);
      const { bytesRead } = await handle.read(block, 0, block.length, start);
      if (bytesRead !== block.length) {
        throw new Error('the log got shorter while it was read');
      }
      pending = Buffer.concat([block, pending]);
      pos = start;
    }
  } finally {
    await handle.close();
  }
}

// The run a test or e2e event belongs to: its first wait (and the holder it waits for), its start,
// its newest Cypress progress and whether it ended.
interface Run {
  waited?: string;
  holder?: unknown;
  started?: EventLine & { ts: string };
  progress?: { ts: string; n: number; m: number };
  ended: boolean;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
// The events the rows read, by their kind.
const KINDS: Readonly<Record<string, 'tests' | 'e2e'>> = {
  tests_waiting: 'tests', tests_started: 'tests', tests: 'tests', tests_reused: 'tests', e2e_waiting: 'e2e', e2e_started: 'e2e', e2e_progress: 'e2e', e2e: 'e2e',
};

// The runs of the preparation's events of the job's iteration, per kind, in the order they began.
function runsOf(job: Job4Preparation, events: readonly EventLine[]): Record<'tests' | 'e2e', Map<string, Run>> {
  const runs = { tests: new Map<string, Run>(), e2e: new Map<string, Run>() };
  for (const event of events) {
    const { type, run, ts } = event;
    const kind = typeof type === 'string' && Object.hasOwn(KINDS, type) ? KINDS[type]! : undefined;
    if (kind === undefined || event.iteration !== job.iteration || typeof run !== 'string' || typeof ts !== 'string') {
      continue;
    }
    const known = runs[kind].get(run) ?? { ended: false };
    runs[kind].set(run, known);
    if ((type === 'tests_waiting' || type === 'e2e_waiting') && known.waited === undefined) {
      Object.assign(known, { waited: ts, holder: event.holder });
    } else if (type === 'tests_started' || type === 'e2e_started') {
      known.started ??= { ...event, ts };
    } else if (type === 'e2e_progress' && isCount(event.n) && isCount(event.m) && event.n <= event.m) {
      known.progress = { ts, n: event.n, m: event.m };
    } else if (type === 'tests' || type === 'tests_reused' || type === 'e2e') {
      known.ended = true;
    }
  }
  return runs;
}

// The newest run of the map that passes open.
const newest = (runs: Map<string, Run>, open: (run: Run) => boolean): Run | undefined => [...runs.values()].filter(open).at(-1);

// The first row that applies, with the running e2e run's Cypress progress.
function derive(job: Job4Preparation, events: readonly EventLine[], entered: boolean, at: number): Preparation {
  const made = (who: string, what: string, ts: string | null, cypress?: Preparation['cypress']): Preparation => ({
    now: { who, what, ts }, label: `${what.charAt(0).toUpperCase()}${what.slice(1)}`, ...(cypress !== undefined ? { cypress } : {}),
  });
  if (job.mr_conflict_turn) {
    return made('Implementer', `resolving conflicts with ${sitsOnPart(job) ? job.builds_on! : targetBranch(job)}`, job.updated_at);
  }
  const runs = entered ? runsOf(job, events) : { tests: new Map<string, Run>(), e2e: new Map<string, Run>() };
  const running = newest(runs.e2e, (run) => run.started !== undefined && !run.ended);
  if (running?.started !== undefined) {
    return made('Factory', 'running the end-to-end tests', running.started.ts, cypressText(running, at));
  }
  const waiting = newest(runs.e2e, (run) => run.waited !== undefined && run.started === undefined && !run.ended);
  if (waiting?.waited !== undefined) {
    return made('Factory', `waiting for ${holderRun(waiting.holder)}`, waiting.waited);
  }
  const testing = newest(runs.tests, (run) => (run.waited !== undefined || run.started !== undefined) && !run.ended);
  if (testing !== undefined) {
    return made('Factory', 'running the tests', testing.started?.ts ?? testing.waited ?? null);
  }
  return made('MR writer', 'writing the MR text', job.updated_at);
}

// Whose e2e run a wait waits for, from the lock's holder line of its e2e_waiting: its first
// space-delimited word is "<workspace>/<ticket>" when a job of the factory holds the lock.
function holderRun(holder: unknown): string {
  const [workspace, ticket, ...rest] = (typeof holder === 'string' ? holder.split(' ')[0]! : '').split('/');
  return rest.length === 0 && ticket !== undefined && WORKSPACE_NAME_PATTERN.test(workspace!) && TICKET_PATTERN.test(ticket) ? `${ticket}'s end-to-end run` : 'another end-to-end run';
}

// The Cypress progress of a running e2e run, without one before its first spec header. Through spec
// 3 the counts alone; from spec 4 the minutes left, estimated from the time between the run's start
// and its latest spec's: that time per spec done, times the specs left with the latest one, rounded
// up. The job page's strip adds the whole minutes since the start (at: now, in ms) and the run's
// limit (timeout_ms of its start: whole minutes in min, whole seconds in s, else ms; none in older
// logs).
function cypressText(run: Run, at: number): Preparation['cypress'] {
  const { progress, started } = run;
  if (progress === undefined || started === undefined) {
    return undefined;
  }
  const { n, m } = progress;
  const counts = `Cypress: ${n} of ${m} specs`;
  if (n <= 3) {
    return { board: counts, detail: counts };
  }
  const start = Date.parse(started.ts);
  const left = Math.ceil((Math.max(0, Date.parse(progress.ts) - start) * (m - n + 1)) / ((n - 1) * 60_000));
  const elapsed = Math.floor(Math.max(0, at - start) / 60_000);
  const limit = isCount(started.timeout_ms) ? ` (limit ${limitText(started.timeout_ms)})` : '';
  return { board: `${counts}, about ${left} min left`, detail: `${counts}, ${elapsed} min so far, about ${left} min left${limit}` };
}

// A run's limit in words: whole minutes in min, whole seconds in s, else ms.
const limitText = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} min` : ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);
