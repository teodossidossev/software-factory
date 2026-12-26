// Derive the dashboard's MR preparation status from events.jsonl.
// Ignore incomplete lines. Use events after the last state change only if it entered
// preparing_mr on this iteration. Otherwise show the MR writer with the job's updated_at.
import { open } from 'node:fs/promises';
import type { Job } from './jobs.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import { TICKET_PATTERN } from './task-file.js';

export interface PreparationNow {
  who: string;
  what: string;
  ts: string | null; // Null means the start time is unknown.
}

export interface Preparation {
  now: PreparationNow;
  label: string;
  cypress?: { board: string; detail: string };
}

type Job4Preparation = Pick<Job, 'iteration' | 'updated_at'>;
type EventLine = Record<string, unknown>;

export function preparationFields(preparation: Preparation | undefined, on: 'board' | 'detail'): { preparation_label?: string; cypress_progress?: string } {
  if (preparation === undefined) {
    return {};
  }
  return { preparation_label: preparation.label, ...(on === 'board' && preparation.cypress !== undefined ? { cypress_progress: preparation.cypress.board } : {}) };
}

const BLOCK_BYTES = 64 * 1024;
// The log uses compact JSON. These literal matches skip unrelated lines before parsing.
const KEPT = /"type":"(?:tests|e2e)/u;
const isStateLine = (line: string): boolean => line.includes('"state":');

function parsed(line: string): EventLine | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as EventLine : undefined;
  } catch { // Invalid JSON supplies no event.
    return undefined;
  }
}

const isState = (record: EventLine | undefined): record is EventLine & { state: { to?: unknown } } => typeof record?.state === 'object' && record.state !== null;

const enters = (record: EventLine | undefined, job: Job4Preparation): boolean => isState(record) && record.state.to === 'preparing_mr' && record.iteration === job.iteration;

// Pass the current time in milliseconds.
export function preparationOf(job: Job4Preparation, text: string, at: number): Preparation {
  const lines = text.split('\n');
  // A line without its closing newline may be a partial write.
  lines.pop();
  let index = lines.length - 1;
  while (index >= 0 && !(isStateLine(lines[index]!) && isState(parsed(lines[index]!)))) {
    index -= 1;
  }
  const entered = index >= 0 && enters(parsed(lines[index]!), job);
  return derive(job, entered ? lines.slice(index + 1).filter((line) => KEPT.test(line)).map(parsed).filter((record) => record !== undefined) : [], entered, at);
}

// Pass the current time in milliseconds. Log read errors are reported and fall back to the MR
// writer. A missing log gives the same fallback quietly.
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

// Read only as far back as the latest state change so long logs stay cheap to read.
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
    const events: EventLine[] = [];
    // Undefined keeps scanning. Either boolean stops at the state change.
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
    // Skip the trailing fragment until a newline marks a complete line.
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

interface Run {
  waited?: string;
  holder?: unknown;
  started?: EventLine & { ts: string };
  progress?: { ts: string; n: number; m: number };
  ended: boolean;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const KINDS: Readonly<Record<string, 'tests' | 'e2e'>> = {
  tests_waiting: 'tests', tests_started: 'tests', tests: 'tests', tests_reused: 'tests', e2e_waiting: 'e2e', e2e_started: 'e2e', e2e_progress: 'e2e', e2e: 'e2e',
};

// Map order records when each run first appeared in the log.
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

const newest = (runs: Map<string, Run>, open: (run: Run) => boolean): Run | undefined => [...runs.values()].filter(open).at(-1);

// A running e2e run takes priority over an e2e wait, then tests, then the MR writer.
function derive(job: Job4Preparation, events: readonly EventLine[], entered: boolean, at: number): Preparation {
  const made = (who: string, what: string, ts: string | null, cypress?: Preparation['cypress']): Preparation => ({
    now: { who, what, ts }, label: `${what.charAt(0).toUpperCase()}${what.slice(1)}`, ...(cypress !== undefined ? { cypress } : {}),
  });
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

// The first word of the e2e lock's holder string identifies the factory job, if any.
function holderRun(holder: unknown): string {
  const [workspace, ticket, ...rest] = (typeof holder === 'string' ? holder.split(' ')[0]! : '').split('/');
  return rest.length === 0 && ticket !== undefined && WORKSPACE_NAME_PATTERN.test(workspace!) && TICKET_PATTERN.test(ticket) ? `${ticket}'s end-to-end run` : 'another end-to-end run';
}

// A Cypress header marks the start of spec n, so the estimate counts that spec as unfinished.
// Omit the limit when e2e_started has no timeout_ms.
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

const limitText = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} min` : ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);
