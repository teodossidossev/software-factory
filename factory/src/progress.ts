// Read a job's checklist and estimate readiness from finished jobs' durations.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeReviews, type Job, type JobDir, type JobStore, statesWith, TERMINAL_STATES } from './jobs.js';
import { linesWith } from './log-lines.js';
import { TASK_DIR } from './task-file.js';

const MAX_STEPS_BYTES = 64 * 1024;
const STEP_CHARS = 200;
export const HISTORY_TTL_MS = 60 * 60_000;
export const MIN_JOBS = 10;
const LAST_JOBS = 50;
const HISTORY_READS_AT_ONCE = 16;
const FINISHED = [...TERMINAL_STATES, ...statesWith('ready')];

export const PHASES = ['code', 'claude', 'codex', 'mr_text'] as const;
export type Phase = (typeof PHASES)[number];

export interface Step {
  text: string;
  done: boolean;
}

// Keep the checklist under TASK_DIR so it stays out of patches and commits.
export function stepsPath(ticket: string): string {
  return `${TASK_DIR}/${ticket}.steps.md`;
}

export function parseSteps(text: string): Step[] {
  const steps: Step[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*[-*+]\s+\[([ xX])\]\s+(\S.*?)\s*$/.exec(line);
    if (match !== null) {
      const words = match[2]!;
      steps.push({ text: words.length > STEP_CHARS ? `${words.slice(0, STEP_CHARS - 1)}…` : words, done: match[1] !== ' ' });
    }
  }
  return steps;
}

// Open without following links or waiting on a pipe in the worktree.
export async function readSteps(worktree: string | null, ticket: string): Promise<Step[]> {
  if (worktree === null) {
    return [];
  }
  let handle;
  try {
    handle = await open(join(worktree, stepsPath(ticket)), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch { // A missing, linked or unreadable file supplies no steps.
    return [];
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return [];
    }
    const buffer = Buffer.alloc(MAX_STEPS_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_STEPS_BYTES, 0);
    return parseSteps(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch { // A stat or read failure leaves no steps.
    return [];
  } finally {
    await handle.close();
  }
}

export interface Spread {
  p25: number;
  median: number;
  p75: number;
}

export function spread(values: readonly number[]): Spread | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => {
    const position = (sorted.length - 1) * q;
    const low = Math.floor(position);
    const high = Math.ceil(position);
    return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
  };
  return { p25: at(0.25), median: at(0.5), p75: at(0.75) };
}

// Durations are in milliseconds. Null means the history has no sample for that phase.
export interface Durations {
  working: Spread | null;
  claude: number | null;
  codex: number | null;
  mr_text: number | null;
}

// Samples are in milliseconds.
interface Samples {
  working: number[];
  claude: number[];
  codex: number[];
  mr_text: number[];
}

const span = (record: { started_at?: unknown; ended_at?: unknown } | undefined): number | null => {
  const ms = Date.parse(String(record?.ended_at)) - Date.parse(String(record?.started_at));
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};

// Prefer duration_ms so time spent waiting for a usage limit to reset does not inflate estimates.
const workingMs = (meta: { started_at?: unknown; ended_at?: unknown; duration_ms?: unknown } | undefined): number | null =>
  typeof meta?.duration_ms === 'number' && Number.isFinite(meta.duration_ms) && meta.duration_ms >= 0 ? meta.duration_ms : span(meta);

async function jobSamples(jobs: JobStore, dir: JobDir & { job: Job }): Promise<Samples> {
  const samples: Samples = { working: [], claude: [], codex: [], mr_text: [] };
  const add = (list: number[], ms: number | null): void => {
    if (ms !== null) {
      list.push(ms);
    }
  };
  const quiet = <T>(read: () => Promise<T>): Promise<T | undefined> => read().catch(() => undefined);
  for (let number = 1; number <= dir.job.iteration; number += 1) {
    add(samples.working, workingMs(await quiet(() => jobs.readMeta(dir.workspace, dir.name, number))));
    const review = await quiet(() => jobs.readReview(dir.workspace, dir.name, number));
    add(samples.claude, review !== undefined && 'verdict' in review ? span(review) : null);
    add(samples.codex, span(await quiet(() => jobs.readGate(dir.workspace, dir.name, number))));
  }
  samples.mr_text.push(...((await quiet(() => mrTextSpans(jobs.eventsPath(dir.workspace, dir.name)))) ?? []));
  return samples;
}

// Read only the log size seen at open. linesWith skips state lines longer than 64 KiB.
async function mrTextSpans(path: string): Promise<number[]> {
  const spans: number[] = [];
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return spans;
    }
    let since: number | null = null;
    for await (const line of linesWith(handle, info.size, ['"state":{'])) {
      let record: { ts?: unknown; state?: { to?: unknown } };
      try {
        record = JSON.parse(line) as typeof record;
      } catch { // Invalid JSON cannot describe a state change.
        continue;
      }
      const at = Date.parse(String(record.ts));
      if (record.state === undefined || record.state === null || Number.isNaN(at)) {
        continue;
      }
      if (since !== null) {
        spans.push(at - since);
      }
      since = record.state.to === 'preparing_mr' ? at : null;
    }
    return spans;
  } finally {
    await handle.close();
  }
}

function durationsOf(all: readonly Samples[]): Durations {
  const flat = (key: keyof Samples): number[] => all.flatMap((samples) => samples[key]);
  const median = (key: keyof Samples): number | null => spread(flat(key))?.median ?? null;
  return { working: spread(flat('working')), claude: median('claude'), codex: median('codex'), mr_text: median('mr_text') };
}

// Share a dashboard build's cached reads of iteration records.
export interface HistoryReads {
  store: JobStore;
  current: readonly Job[];
}

// Cache the history across workspaces for an hour. Pool samples from every workspace
// when a workspace has fewer than MIN_JOBS finished jobs.
export class History {
  #read: { at: number; samples: Promise<Map<string, Samples[]>> } | undefined;

  constructor(private readonly jobs: JobStore, private readonly clock: () => number = Date.now) {}

  async of(workspace: string, reads?: HistoryReads): Promise<Durations> {
    const now = this.clock();
    if (this.#read === undefined || now - this.#read.at >= HISTORY_TTL_MS) {
      // A failed read gives no history and lets the next call retry.
      this.#read = { at: now, samples: this.#samples(reads).catch((error: unknown) => {
        console.error(error);
        this.#read = undefined;
        return new Map<string, Samples[]>();
      }) };
    }
    const byWorkspace = await this.#read.samples;
    const own = byWorkspace.get(workspace) ?? [];
    return durationsOf(own.length >= MIN_JOBS ? own : [...byWorkspace.values()].flat());
  }

  async #samples(reads?: HistoryReads): Promise<Map<string, Samples[]>> {
    const byWorkspace = new Map<string, Samples[]>();
    const store = reads?.store ?? this.jobs;
    const last = lastJobs((await this.jobs.listAll(reads?.current)).flatMap((dir) => (dir.job !== undefined && FINISHED.includes(dir.job.state) ? [{ ...dir, job: dir.job }] : [])));
    for (let start = 0; start < last.length; start += HISTORY_READS_AT_ONCE) {
      const batch = last.slice(start, start + HISTORY_READS_AT_ONCE);
      const read = await Promise.all(batch.map((dir) => jobSamples(store, dir)));
      batch.forEach((dir, index) => byWorkspace.set(dir.workspace, [...(byWorkspace.get(dir.workspace) ?? []), read[index]!]));
    }
    return byWorkspace;
  }
}

function lastJobs<D extends JobDir & { job: Job }>(dirs: readonly D[]): D[] {
  const newest = [...dirs].sort((a, b) => Date.parse(b.job.updated_at) - Date.parse(a.job.updated_at) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  const taken = new Map<string, number>();
  return newest.filter(({ workspace }) => {
    const count = (taken.get(workspace) ?? 0) + 1;
    taken.set(workspace, count);
    return count <= LAST_JOBS;
  });
}

// Share cached history across dashboard builds that use the same job store.
const histories = new WeakMap<JobStore, History>();
export function historyOf(jobs: JobStore): History {
  let history = histories.get(jobs);
  if (history === undefined) {
    history = new History(jobs);
    histories.set(jobs, history);
  }
  return history;
}

// Use these defaults when history has no working turns.
const MINUTE = 60_000;
const BASE_WORKING: Spread = { p25: 10 * MINUTE, median: 19 * MINUTE, p75: 32 * MINUTE };
export const BASE_DURATIONS: Durations = { working: BASE_WORKING, claude: 2 * MINUTE, codex: 2 * MINUTE, mr_text: MINUTE };

// Readiness times are ISO timestamps.
export interface Progress {
  steps: Step[];
  phase: Phase;
  fix_round: number;
  ready_from: string;
  ready_to: string;
}

export function phaseOf(job: Pick<Job, 'state' | 'claude_review'>, claudeDone: boolean): Phase | null {
  switch (job.state) {
    case 'starting':
    case 'working':
      return 'code';
    case 'awaiting_review':
      return claudeReviews(job) && !claudeDone ? 'claude' : 'codex';
    case 'preparing_mr':
      return 'mr_text';
    default:
      return null;
  }
}

// The upper estimate budgets one fix round until the job has had its first fix.
export function progressOf(job: Pick<Job, 'state' | 'claude_review' | 'fixes'>, input: { steps: Step[]; done: { claude: boolean; codex: boolean }; durations: Durations; now: number }): Progress | null {
  const { steps, done, now } = input;
  const durations = input.durations.working === null ? BASE_DURATIONS : input.durations;
  const phase = phaseOf(job, done.claude);
  if (phase === null) {
    return null;
  }
  const working = input.durations.working ?? BASE_WORKING;
  const claude = durations.claude ?? 0;
  const codex = durations.codex ?? 0;
  const left = phase !== 'code' ? 0 : steps.length === 0 ? 1 : steps.filter((step) => !step.done).length / steps.length;
  const ahead = (phase === 'code' || phase === 'claude' ? (claudeReviews(job) ? claude : 0) : 0)
    + (phase === 'code' || phase === 'claude' || (phase === 'codex' && !done.codex) ? codex : 0)
    + (durations.mr_text ?? 0);
  const fixRound = job.fixes === 0 ? working.median + (claudeReviews(job) ? claude : 0) + codex : 0;
  const at = (ms: number): string => new Date(now + Math.round(ms)).toISOString();
  return {
    steps, phase, fix_round: job.fixes,
    ready_from: at(left * working.p25 + ahead),
    ready_to: at(left * working.p75 + ahead + fixRound),
  };
}
