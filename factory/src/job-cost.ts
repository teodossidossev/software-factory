// Estimate API-equivalent Claude costs for current and archived jobs. Published rounds
// use meta.json. Later Implementer turns, reviews, explanations and arbiters use their
// records. An unknown cost is an entry with usd null and makes the total incomplete.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { explanationPath } from './explain.js';
import { readAttemptResult } from './implementer-results.js';
import type { Job, JobStore } from './jobs.js';
import { iterationResults } from './review-result-store.js';
import type { ReviewResult } from './review-results.js';
import { CHECKPOINT_FILE } from './workflow-checkpoint-schema.js';

// Design review, arbiter and workspace review steps count as last_review.
export type JobCostRole = 'implementer' | 'claude_review' | 'simplify' | 'last_review' | 'explanation';

// Null means unknown. at is the end time in ISO UTC.
interface Cost {
  role: JobCostRole;
  at: string | null;
  usd: number | null;
}

// The round is the published iteration that the cost belongs to, 0 for the workflow steps before the
// first change and null for what no round has.
export interface CostEntry extends Cost {
  round: number | null;
}

// Sum known costs only. With no entries, usd is null and complete is true.
export interface JobCost {
  usd: number | null;
  complete: boolean;
}

type CostJob = Pick<Job, 'iteration' | 'mr_attempts'>;

const IMPLEMENTER_RESULT = /^implementer\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/;
const ATTEMPT_START = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z/;
const ATTEMPT_START_CHARS = 'yyyymmddThhmmssmmmZ'.length;
const ARBITRATIONS = '"arbitrations"';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
export const costOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const unknownCost = (role: JobCostRole): Cost => ({ role, at: null, usd: null });

function isoOf(ms: number): string | null {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
export const timeOf = (value: unknown): string | null => (typeof value === 'string' ? isoOf(Date.parse(value)) : null);

export function costSum(entries: readonly CostEntry[]): JobCost {
  const known = entries.flatMap((entry) => entry.usd ?? []);
  return { usd: known.length === 0 ? null : known.reduce((total, usd) => total + usd, 0), complete: known.length === entries.length };
}

// Skip attempts with zero elapsed time and no recorded cost. An own step's ID is chosen before its
// launch, so its end cannot be worked out from the ID and the duration.
function attemptEntry(role: JobCostRole, { attempt, metrics, own }: Pick<ReviewResult, 'attempt' | 'metrics' | 'own'>): Cost[] {
  if (metrics.cost_usd === null && metrics.seconds === 0) {
    return [];
  }
  if (own !== undefined) {
    return [{ role, at: timeOf(own.ended_at), usd: costOf(metrics.cost_usd) }];
  }
  const start = Date.parse(attempt.replace(ATTEMPT_START, '$1-$2-$3T$4:$5:$6.$7Z').slice(0, 24));
  return [{ role, at: metrics.seconds === null ? null : isoOf(start + metrics.seconds * 1000), usd: costOf(metrics.cost_usd) }];
}

// A record without a valid end time has unknown cost.
function recordEntry(role: JobCostRole, record: unknown): Cost {
  const at = isObject(record) ? timeOf(record.ended_at) : null;
  return { role, at, usd: at === null ? null : costOf((record as Record<string, unknown>).cost_usd) };
}

const roleOfStem = (stem: string): JobCostRole => (stem === 'review' ? 'claude_review' : stem === 'simplify' ? 'simplify' : 'last_review');

// Codex reports no dollars, so a step that it read is neither a cost nor a gap.
const byCodex = ({ step, metrics }: Pick<ReviewResult, 'step' | 'metrics'>): boolean => step === 'skill' && metrics.executor === 'codex';

// An attempt file, even unreadable, rules out the per-step file to avoid double-counting.
async function reviewCosts(jobs: JobStore, workspace: string, name: string, number: number): Promise<Cost[]> {
  const { results, failed, unlisted } = await iterationResults(jobs, workspace, name, number);
  const entries = [
    ...results.filter(({ stem, result }) => stem !== 'gate' && !byCodex(result)).flatMap(({ stem, result }) => attemptEntry(roleOfStem(stem), result)),
    ...failed.filter(({ stem }) => stem !== 'gate').map(({ stem }) => unknownCost(roleOfStem(stem))),
    ...(unlisted ? [unknownCost('last_review')] : []),
  ];
  // Before the first change only own steps run, and they leave no per-step file.
  if (number === 0) {
    return entries;
  }
  const recorded = new Set([...results, ...failed].map(({ stem }) => stem));
  // The field distinguishes a completed record from an error-only record.
  const classics: Array<[string, string, () => Promise<unknown>]> = [
    ['review', 'verdict', () => jobs.readReview(workspace, name, number)],
    ['simplify', 'summary', () => jobs.readSimplify(workspace, name, number)],
    ['last-review', 'summary', () => jobs.readLastReview(workspace, name, number)],
  ];
  for (const [stem, field, read] of classics) {
    // Undefined skips the step. Null means the per-step file could not be read.
    const record = recorded.has(stem) ? undefined : await read().catch(() => null);
    if (record === undefined || (isObject(record) && 'error' in record && !(field in record))) {
      continue;
    }
    entries.push(isObject(record) && field in record ? recordEntry(roleOfStem(stem), record) : unknownCost(roleOfStem(stem)));
  }
  return entries;
}

// Count only turns starting at or after the last known published end time to avoid
// double-counting. With no attempt files, any MR attempt leaves an unknown cost.
async function laterTurns(jobs: JobStore, workspace: string, name: string, job: CostJob, since: string | null): Promise<Cost[]> {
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
  const entries: Cost[] = [];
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

// A null ended_at marks an explanation in progress.
async function explanationCost(jobs: JobStore, workspace: string, name: string): Promise<Cost[]> {
  try {
    const record: unknown = JSON.parse(await readFile(explanationPath(jobs, workspace, name), 'utf8'));
    return isObject(record) && record.ended_at === null ? [] : [recordEntry('explanation', record)];
  } catch (error) {
    return isMissing(error) ? [] : [unknownCost('explanation')];
  }
}

// Keep an attempt with an unknown vendor because it may have used Claude.
function arbiterEntry(attempt: unknown): Cost[] {
  if (!isObject(attempt)) {
    return [unknownCost('last_review')];
  }
  const { receipt, outcome, ended_at: ended, usage } = attempt;
  if (outcome === 'running' || (isObject(receipt) && receipt.vendor === 'codex')) {
    return [];
  }
  return [{ role: 'last_review', at: timeOf(ended), usd: isObject(usage) ? costOf(usage.claude_usd) : null }];
}

// Skip JSON parsing unless the checkpoint mentions arbitrations. A malformed entry can still
// contribute the fields we can read.
async function arbiterCosts(jobs: JobStore, workspace: string, name: string): Promise<Cost[]> {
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

// Use the job directory name from JobStore.listAll, including for archives.
// File read and parse failures do not reject this call.
export async function jobCosts(jobs: JobStore, workspace: string, name: string, job: CostJob): Promise<readonly CostEntry[]> {
  const entries: CostEntry[] = [];
  const add = (round: number | null, costs: readonly Cost[]): void => {
    entries.push(...costs.map((cost) => ({ ...cost, round })));
  };
  add(0, await reviewCosts(jobs, workspace, name, 0));
  let published: string | null = null;
  for (let number = 1; number <= job.iteration; number += 1) {
    const meta: unknown = await jobs.readMeta(workspace, name, number).catch(() => undefined);
    const at = isObject(meta) ? timeOf(meta.ended_at) : null;
    published = at ?? published;
    add(number, [{ role: 'implementer', at, usd: isObject(meta) ? costOf(meta.cost_usd) : null }, ...(await reviewCosts(jobs, workspace, name, number))]);
  }
  add(null, await laterTurns(jobs, workspace, name, job, published));
  add(null, await explanationCost(jobs, workspace, name));
  add(null, await arbiterCosts(jobs, workspace, name));
  return entries;
}

// ---------- The lists kept in memory (sf serve's board and Stats) ----------

// Avoid caching recent changes because successive writes can share a directory timestamp.
const SETTLED_MS = 1000;

interface Kept {
  signature: string;
  entries: readonly CostEntry[];
}

const memory = new Map<string, { changed: number; lists: Map<string, Kept> }>();

const changedAt = (path: string): Promise<number | null> => stat(path).then((info) => info.mtimeMs, () => null);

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

// Cost writers publish by renaming or linking, which updates directory mtimes.
// Read mtimes first so the next lookup sees a write during the read. Use a JobStore
// that reads files afresh. buildStore can reuse a read from before the mtime check.
export async function keptJobCosts(jobs: JobStore, workspace: string, name: string, job: CostJob): Promise<readonly CostEntry[]> {
  const lists = await keptLists(join(jobs.root, workspace));
  const asked = Date.now();
  const iterations = Array.from({ length: job.iteration + 1 }, (_, number) => jobs.iterationDir(workspace, name, number));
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
