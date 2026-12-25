// What a job's Claude sessions have cost: one list with an entry for each session that has ended or
// each published round, and its sum. The board, the job's page, Home, sf status and Stats show this
// one number, for current and archived jobs, on both engines. It is an estimate of the
// API-equivalent price, not a charge.
//
// The sources, all read and never written, in the job's folder:
//   iterations/NNN/meta.json          a published round, with every Implementer turn since the round before
//   implementer.result-<attempt>.json the Implementer's turns after the last published round: the MR
//                                     text, a rebase conflict, a round not published yet
//   iterations/NNN/*.result-*.json    the Claude review, the last review, the design review, the
//                                     simplification and the workspace's own steps, each attempt
//   iterations/NNN/review.json, simplify.json, last-review.json   where the iteration has no result of that step
//   explanation.json                  the explanation of the current stop
//   workflow.checkpoint.json          the arbiter's Claude attempts
// A cost that is not known, and a file that cannot be read, stays an entry with usd null: the sum is
// then not complete. No file makes a function here fail.
//
// Not in the number: a session that still runs, the plan checks (the ticket's), the Codex gate
// (tokens only), and what no record holds: a review that was cancelled, the explanations of earlier
// stops and the first try of an explanation that was made at the second.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { explanationPath } from './explain.js';
import { readAttemptResult } from './implementer-results.js';
import type { Job, JobStore } from './jobs.js';
import { iterationResults } from './review-result-store.js';
import type { ReviewResult } from './review-results.js';
import { CHECKPOINT_FILE } from './workflow-checkpoint-schema.js';

// A step of the workspace's own, the design review and the arbiter count as last_review.
export type JobCostRole = 'implementer' | 'claude_review' | 'simplify' | 'last_review' | 'explanation';

// usd null: not known. at: when it ended (ISO UTC); null: not known.
export interface CostEntry {
  role: JobCostRole;
  at: string | null;
  usd: number | null;
}

// usd: the sum of the known ones, null when none is known. complete: every entry is known. Without an
// entry { usd: null, complete: true }: no session has ended yet.
export interface JobCost {
  usd: number | null;
  complete: boolean;
}

type CostJob = Pick<Job, 'iteration' | 'mr_attempts'>;

// An Implementer record's name (src/implementer-results.ts) with its attempt, and the attempt's start.
const IMPLEMENTER_RESULT = /^implementer\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/;
const ATTEMPT_START = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z/;
const ATTEMPT_START_CHARS = 'yyyymmddThhmmssmmmZ'.length;
const ARBITRATIONS = '"arbitrations"';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
// A recorded cost, or null when it is none.
export const costOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const unknownCost = (role: JobCostRole): CostEntry => ({ role, at: null, usd: null });

// A time in milliseconds as ISO UTC; null when it is none.
function isoOf(ms: number): string | null {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
const timeOf = (value: unknown): string | null => (typeof value === 'string' ? isoOf(Date.parse(value)) : null);

// The sum of a job's costs.
export function costSum(entries: readonly CostEntry[]): JobCost {
  const known = entries.flatMap((entry) => entry.usd ?? []);
  return { usd: known.length === 0 ? null : known.reduce((total, usd) => total + usd, 0), complete: known.length === entries.length };
}

// The entry of a recorded attempt, ended its seconds after its start; none for a session that never
// began: no cost, and no time spent.
function attemptEntry(role: JobCostRole, { attempt, metrics }: Pick<ReviewResult, 'attempt' | 'metrics'>): CostEntry[] {
  if (metrics.cost_usd === null && metrics.seconds === 0) {
    return [];
  }
  const start = Date.parse(attempt.replace(ATTEMPT_START, '$1-$2-$3T$4:$5:$6.$7Z').slice(0, 24));
  return [{ role, at: metrics.seconds === null ? null : isoOf(start + metrics.seconds * 1000), usd: costOf(metrics.cost_usd) }];
}

// The entry of a record that holds its own end and cost; one without an end is malformed: not known.
function recordEntry(role: JobCostRole, record: unknown): CostEntry {
  const at = isObject(record) ? timeOf(record.ended_at) : null;
  return { role, at, usd: at === null ? null : costOf((record as Record<string, unknown>).cost_usd) };
}

const roleOfStem = (stem: string): JobCostRole => (stem === 'review' ? 'claude_review' : stem === 'simplify' ? 'simplify' : 'last_review');

// The review sessions of one iteration: each attempt with a result file but the gate's, and the
// classic record of a step without one. A classic record of a failed session (error) holds no cost.
// A folder that cannot be listed (unlisted) names no step: one entry, not known.
async function reviewCosts(jobs: JobStore, workspace: string, name: string, number: number): Promise<CostEntry[]> {
  const { results, failed, unlisted } = await iterationResults(jobs, workspace, name, number);
  const entries = [
    ...results.filter(({ stem }) => stem !== 'gate').flatMap(({ stem, result }) => attemptEntry(roleOfStem(stem), result)),
    ...failed.filter(({ stem }) => stem !== 'gate').map(({ stem }) => unknownCost(roleOfStem(stem))),
    ...(unlisted ? [unknownCost('last_review')] : []),
  ];
  const recorded = new Set([...results, ...failed].map(({ stem }) => stem));
  // Each step's stem, the field a session that did not fail leaves in its classic record, and that record.
  const classics: Array<[string, string, () => Promise<unknown>]> = [
    ['review', 'verdict', () => jobs.readReview(workspace, name, number)],
    ['simplify', 'summary', () => jobs.readSimplify(workspace, name, number)],
    ['last-review', 'summary', () => jobs.readLastReview(workspace, name, number)],
  ];
  for (const [stem, field, read] of classics) {
    // null: there, but not readable.
    const record = recorded.has(stem) ? undefined : await read().catch(() => null);
    if (record === undefined || (isObject(record) && 'error' in record && !(field in record))) {
      continue;
    }
    entries.push(isObject(record) && field in record ? recordEntry(roleOfStem(stem), record) : unknownCost(roleOfStem(stem)));
  }
  return entries;
}

// The Implementer's turns that began at or after since (the end of the last published round that
// has one), all of them for null: a turn before it is in that round's cost. A question is no session.
// A job from before the turns were recorded, whose MR text's turn began, has one entry, not known.
async function laterTurns(jobs: JobStore, workspace: string, name: string, job: CostJob, since: string | null): Promise<CostEntry[]> {
  const dir = jobs.dir(workspace, name);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (!isMissing(error)) {
      return [unknownCost('implementer')];
    }
    names = [];
  }
  const attempts = names.flatMap((file) => IMPLEMENTER_RESULT.exec(file)?.[1] ?? []).sort();
  if (attempts.length === 0) {
    return job.mr_attempts > 0 ? [unknownCost('implementer')] : [];
  }
  const from = since === null ? '' : since.replace(/[-:.]/g, '');
  const entries: CostEntry[] = [];
  for (const attempt of attempts.filter((one) => one.slice(0, ATTEMPT_START_CHARS) >= from)) {
    const result = await readAttemptResult(dir, attempt);
    if (result === undefined) {
      entries.push(unknownCost('implementer'));
    } else if (result.implementer.kind !== 'question') {
      entries.push(...attemptEntry('implementer', result));
    }
  }
  return entries;
}

// The explanation of the current stop, once it has ended (ended_at null: it is being written).
async function explanationCost(jobs: JobStore, workspace: string, name: string): Promise<CostEntry[]> {
  try {
    const record: unknown = JSON.parse(await readFile(explanationPath(jobs, workspace, name), 'utf8'));
    return isObject(record) && record.ended_at === null ? [] : [recordEntry('explanation', record)];
  } catch (error) {
    return isMissing(error) ? [] : [unknownCost('explanation')];
  }
}

// The entry of one of the arbiter's attempts; none for one that runs or is Codex's. What is malformed
// in it is not known: its vendor too, as it may have been Claude.
function arbiterEntry(attempt: unknown): CostEntry[] {
  if (!isObject(attempt)) {
    return [unknownCost('last_review')];
  }
  const { receipt, outcome, ended_at: ended, usage } = attempt;
  if (outcome === 'running' || (isObject(receipt) && receipt.vendor === 'codex')) {
    return [];
  }
  return [{ role: 'last_review', at: timeOf(ended), usd: isObject(usage) ? costOf(usage.claude_usd) : null }];
}

// The arbiter's attempts on Claude that have ended. Each record and each attempt is read by itself, so
// a malformed one is one entry, with what is known of it, and those after it count. The checkpoint is
// large: it is parsed only when its text holds arbitrations.
async function arbiterCosts(jobs: JobStore, workspace: string, name: string): Promise<CostEntry[]> {
  try {
    const bytes = await readFile(join(jobs.dir(workspace, name), CHECKPOINT_FILE));
    if (!bytes.includes(ARBITRATIONS)) {
      return [];
    }
    const checkpoint: unknown = JSON.parse(bytes.toString('utf8'));
    const { arbitrations = {} } = isObject(checkpoint) ? checkpoint : { arbitrations: null };
    if (!isObject(arbitrations)) {
      return [unknownCost('last_review')];
    }
    return Object.values(arbitrations).flatMap((record) => (isObject(record) && Array.isArray(record.attempts) ? record.attempts.flatMap(arbiterEntry) : [unknownCost('last_review')]));
  } catch (error) {
    return isMissing(error) ? [] : [unknownCost('last_review')];
  }
}

// The costs of a job, current or archived, read from its files now. name: its folder's name, as
// JobStore.listAll gives it. Never throws.
export async function jobCosts(jobs: JobStore, workspace: string, name: string, job: CostJob): Promise<readonly CostEntry[]> {
  const entries: CostEntry[] = [];
  let published: string | null = null;
  for (let number = 1; number <= job.iteration; number += 1) {
    const meta: unknown = await jobs.readMeta(workspace, name, number).catch(() => undefined);
    const at = isObject(meta) ? timeOf(meta.ended_at) : null;
    published = at ?? published;
    entries.push({ role: 'implementer', at, usd: isObject(meta) ? costOf(meta.cost_usd) : null });
    entries.push(...(await reviewCosts(jobs, workspace, name, number)));
  }
  entries.push(...(await laterTurns(jobs, workspace, name, job, published)));
  entries.push(...(await explanationCost(jobs, workspace, name)));
  entries.push(...(await arbiterCosts(jobs, workspace, name)));
  return entries;
}

// ---------- The lists kept in memory (sf serve's board and Stats) ----------

// A folder that changed this recently is not kept: another change in the same moment might not show in its time.
const SETTLED_MS = 1000;

interface Kept {
  signature: string;
  entries: readonly CostEntry[];
}

// By the workspace's folder: the time it had when its lists were last held against its folders, and
// the list of each job folder by name.
const memory = new Map<string, { changed: number; lists: Map<string, Kept> }>();

const changedAt = (path: string): Promise<number | null> => stat(path).then((info) => info.mtimeMs, () => null);

// The lists kept for a workspace, without those of folders that are gone: a job's folder that comes,
// goes or is renamed (archived) changes the time of the workspace's folder.
async function keptLists(dir: string): Promise<Map<string, Kept>> {
  const changed = await changedAt(dir);
  if (changed === null) {
    memory.delete(dir);
    return new Map();
  }
  let known = memory.get(dir);
  if (known === undefined) {
    known = { changed, lists: new Map() };
    memory.set(dir, known);
  } else if (known.changed !== changed) {
    known.changed = changed;
    const present = new Set(await readdir(dir).catch(() => []));
    for (const name of known.lists.keys()) {
      if (!present.has(name)) {
        known.lists.delete(name);
      }
    }
  }
  return known.lists;
}

// jobCosts, kept while the job's iteration and mr_attempts and the times of its folder and of its
// iterations' folders stay the same: every writer there puts a file in place by a rename or a link,
// which changes them. The times are read before the files, so a change during the read is seen next time;
// jobs must therefore read the files themselves, not answer from an earlier read (setup-reads.ts buildStore).
export async function keptJobCosts(jobs: JobStore, workspace: string, name: string, job: CostJob): Promise<readonly CostEntry[]> {
  const lists = await keptLists(join(jobs.root, workspace));
  const asked = Date.now();
  const iterations = Array.from({ length: job.iteration }, (_, index) => jobs.iterationDir(workspace, name, index + 1));
  const times = await Promise.all([jobs.dir(workspace, name), ...iterations].map(changedAt));
  const signature = [job.iteration, job.mr_attempts, ...times].join('|');
  const kept = lists.get(name);
  if (kept !== undefined && kept.signature === signature) {
    return kept.entries;
  }
  const entries = await jobCosts(jobs, workspace, name, job);
  if (times[0] !== null && times.every((time) => time === null || asked - time >= SETTLED_MS)) {
    lists.set(name, { signature, entries });
  } else {
    lists.delete(name);
  }
  return entries;
}
