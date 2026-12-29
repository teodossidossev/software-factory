// Counts what opened each round of a job, what it cost and how long each stop waited (ADR 0008, "How it
// is counted"). It reads the records alone, without a model. A round is a published iteration. No file
// that cannot be read rejects the count: a Fix then counts as one without a title, and a cost is not known.
import { CONFLICT_TITLE } from './execution/onto-target.js';
import { E2E_TITLE } from './execution/e2e-step.js';
import { TESTS_TITLE } from './execution/test-step.js';
import { headingTitle, parsePointer } from './fix-history.js';
import { type CostEntry, costSum, type JobCost, keptJobCosts, timeOf } from './job-cost.js';
import { lineEntries, streamContext, type StreamEntry } from './job-stream.js';
import type { Job, JobStore } from './jobs.js';
import { CHECKS_NAME } from './ledger.js';
import { canonicalStop, DECISION_REQUESTED, type StopCode, STOPS } from './stops.js';

export type RoundCause = 'first' | 'review' | 'tests' | 'message' | 'other' | 'unknown';
// What stands beside a cause: which kind of "other" it is, or that a message answered a stop.
export type CauseNote = 'guard' | 'conflict' | 'checks' | 'answer';

interface Cause {
  cause: RoundCause;
  note: CauseNote | null;
}

// Both times are ISO in UTC. A stop without an end is open.
export interface StopWait {
  code: StopCode;
  message: string | null;
  at: string;
  until: string | null;
}

// before has the costs of the workflow steps before the first change, outside those that no round has.
// Null means that there are none.
export interface RoundCauses {
  rounds: Array<{ number: number } & Cause & JobCost>;
  before: JobCost | null;
  outside: JobCost | null;
  stops: StopWait[];
}

type CountedJob = Pick<Job, 'ticket' | 'iteration' | 'mr_attempts'>;

const FIRST: Cause = { cause: 'first', note: null };
const UNKNOWN: Cause = { cause: 'unknown', note: null };
// By the title that the factory gives its own Fixes. Every other Fix counts under the reviews. The titles
// are read in the call because their modules can load after this one.
function titleCause(title: string | null): Cause {
  switch (title) {
    case 'Guard': return { cause: 'other', note: 'guard' };
    case CONFLICT_TITLE: return { cause: 'other', note: 'conflict' };
    case CHECKS_NAME: return { cause: 'other', note: 'checks' };
    case TESTS_TITLE:
    case E2E_TITLE: return { cause: 'tests', note: null };
    default: return { cause: 'review', note: null };
  }
}
// A question of the workflow, a usage limit and an offer to simplify are no stop because of a problem.
const NO_PROBLEM: readonly StopCode[] = ['workflow_question', 'workflow_edge_question', 'usage_limit', 'simplify_offered'];
const DECISION_WORDS = 'Waiting for a decision: ';
const ARCHIVED_AT = /\.(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u;

const asRecord = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

// A line that is no record counts as an empty one. Most lines of a log hold none of these words, so
// they are not parsed.
function recordOf(raw: string): Record<string, unknown> {
  if (!['"prompt"', '"state"', '"decision_requested"'].some((word) => raw.includes(word))) {
    return {};
  }
  try {
    return asRecord(JSON.parse(raw));
  } catch { // a torn line: the Stream passes it over too
    return {};
  }
}

function fixCause(text: string): Cause {
  const heading = text.split('\n')[0]!;
  const pointer = parsePointer(heading);
  return titleCause(pointer === undefined ? headingTitle(heading) : pointer.title);
}

function messageCause(answered: StopCode | null): Cause {
  const group = answered === null ? null : STOPS[answered].group;
  if (answered === 'escalated' || answered === 'review_failed' || group === 'gate' || group === 'ledger' || group === 'limit') {
    return { cause: 'review', note: 'answer' };
  }
  return group === 'tests' ? { cause: 'tests', note: 'answer' } : { cause: 'message', note: null };
}

function promptCause(entry: StreamEntry, answered: StopCode | null): Cause {
  if (entry.t === 'user') {
    return messageCause(answered);
  }
  const kind = entry.t === 'prompt' ? entry.kind : null;
  return entry.t === 'prompt' && kind === 'fix' ? fixCause(entry.fix ?? '') : { cause: 'other', note: kind === 'conflict' ? 'conflict' : null };
}

// A decision request holds the job with its own code, so the stop is the one that the request names.
// The message of the hold can begin with the words of that stop, which tell some of them apart. Two rare
// cases stay as the log has them, because it does not join a hold with its request: a hold published
// again after a restart, whose request stands elsewhere, counts under its own code, and a usage limit that
// became a request counts as the failed session that the request names.
function stopCode(error: Record<string, unknown>, requested: string | null, at: string): StopCode {
  const [code, message] = [textOf(error.code), textOf(error.message)];
  const named = code === DECISION_REQUESTED && requested !== null;
  return canonicalStop(named ? requested : code, named ? message?.split(DECISION_WORDS)[0]!.trimEnd() : message, new Date(at));
}

const later = (from: string, to: string): string => (to < from ? from : to);

// The log of one job: the cause of each later round that a prompt began, and the stops.
async function readLog(jobs: JobStore, workspace: string, name: string, rounds: number, events: string): Promise<{ causes: Map<number, Cause>; stops: StopWait[] }> {
  const stream = streamContext(jobs, workspace, name);
  // A Fix that cannot be read counts as one without a title.
  const context = { ...stream, fix: (n: number): Promise<string> => stream.fix!(n).catch(() => '') };
  const causes = new Map<number, Cause>();
  const stops: StopWait[] = [];
  let open: StopWait | undefined;
  // The stop at which the job stands, and the one that the last change of state left.
  let held: StopCode | null = null;
  let left: StopCode | null = null;
  // The stop that the last decision request since the last change of state names.
  let requested: string | null = null;
  // Whether the turn of the merge request text goes on. A prompt that continues it begins no round either.
  let mrText = false;
  for (const [index, raw] of events.split('\n').entries()) {
    const record = recordOf(raw);
    if (typeof record.prompt === 'string') {
      const [entry] = await lineEntries(raw, index, context);
      if (entry === undefined || entry.it === 1 || entry.it > rounds || causes.has(entry.it)) {
        continue;
      }
      if (entry.t === 'prompt' && (entry.kind === 'mr' || (entry.kind === 'continue' && mrText))) {
        mrText = true;
      } else {
        causes.set(entry.it, promptCause(entry, left));
      }
      continue;
    }
    if (record.type === DECISION_REQUESTED) {
      requested = textOf(record.stop_code);
      continue;
    }
    const { from, to, error } = asRecord(record.state);
    const at = timeOf(record.ts);
    if (typeof to !== 'string' || at === null) {
      continue;
    }
    left = from === 'needs_human' && to !== 'needs_human' ? held : null;
    held = to === 'needs_human' ? stopCode(asRecord(error), requested, at) : null;
    requested = null;
    mrText &&= to !== 'working';
    if (open !== undefined) {
      open.until = later(open.at, at);
      open = undefined;
    }
    if (held !== null && !NO_PROBLEM.includes(held)) {
      open = { code: held, message: textOf(asRecord(error).message), at, until: null };
      stops.push(open);
    }
  }
  return { causes, stops };
}

// The name of an archived directory ends with the time of the archiving.
const archivedAt = (name: string, ticket: string): string | null => (name === ticket ? null : timeOf(ARCHIVED_AT.exec(name)?.[0].replace(ARCHIVED_AT, '$1-$2-$3T$4:$5:$6Z')));

// name is the job's directory from JobStore.listAll, an archived one too, and events the text of its
// log. Undefined means that the job has neither a round nor a stop because of a problem.
export async function roundCauses(jobs: JobStore, workspace: string, name: string, job: CountedJob, events: string): Promise<RoundCauses | undefined> {
  const { causes, stops } = await readLog(jobs, workspace, name, job.iteration, events);
  if (job.iteration === 0 && stops.length === 0) {
    return undefined;
  }
  const archived = archivedAt(name, job.ticket);
  const costs = await keptJobCosts(jobs, workspace, name, job);
  const of = (round: number | null): CostEntry[] => costs.filter((entry) => entry.round === round);
  const line = (round: 0 | null): JobCost | null => (of(round).length === 0 ? null : costSum(of(round)));
  return {
    rounds: Array.from({ length: job.iteration }, (_, index) => ({ number: index + 1, ...(index === 0 ? FIRST : causes.get(index + 1) ?? UNKNOWN), ...costSum(of(index + 1)) })),
    before: line(0), outside: line(null),
    stops: archived === null ? stops : stops.map((stop) => ({ ...stop, until: stop.until ?? later(stop.at, archived) })),
  };
}
