// Which jobs a job is compared with, and when it is unusual beside them (src/job-usual.ts; ADR 0008, "What
// is unusual").
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comparedJobs, jobsToMeasure, type MeasuredJob, type Unusual, unusualJob } from '../src/job-usual.js';

// Minutes from the start of 2026-12-15.
const at = (minutes: number): string => new Date(Date.parse('2026-12-15T00:00:00.000Z') + minutes * 60_000).toISOString();

function made(ticket: string, points: MeasuredJob['points'], usd: number, ended: number, extra: Partial<MeasuredJob> = {}): MeasuredJob {
  return {
    workspace: 'app', ticket, created_at: at(0), updated_at: at(ended), state: 'pushed', iteration: 1, gate_tokens: 0, ...(points === undefined ? {} : { points }), cost: { usd, complete: true }, ...extra,
  };
}

// Finished jobs of one size, the first of them the oldest.
const group = (count: number, points: MeasuredJob['points'], usd: number, first: number): MeasuredJob[] =>
  Array.from({ length: count }, (_, index) => made(`${points ?? 'N'}P-${first + index}`, points, usd, first + index));

const beside = (job: MeasuredJob, others: readonly MeasuredJob[]): Unusual | undefined => unusualJob(job, comparedJobs(others));

test('job usual: a job with points is compared with at least five finished jobs of the same points, not with those of another size', () => {
  const others = [...group(5, 1, 4, 100), ...group(10, 5, 30, 200)];
  assert.deepEqual(beside(made('J', 1, 13, 300, { state: 'working' }), others), { compared: 5, points: 1, cost: 4 });
  assert.equal(beside(made('J', 1, 12, 300, { state: 'working' }), others), undefined);
  assert.equal(beside(made('J', 5, 40, 300, { state: 'working' }), others), undefined);
});

test('job usual: with fewer than five others of its points, and without points, a job is compared with every size and does not count itself', () => {
  const four = [...group(4, 1, 4, 100), ...group(10, 5, 30, 200)];
  for (const points of [1, undefined] as const) {
    const job = made('J', points, 91, 300);
    assert.deepEqual(beside(job, [...four, job]), { compared: 14, cost: 30 });
  }
  // A job without points counts among all, and never among those of a size.
  assert.deepEqual(beside(made('J', 1, 91, 300), [...four, ...group(1, undefined, 30, 250)]), { compared: 15, cost: 30 });
});

test('job usual: the last thirty of its points count, also behind forty newer jobs of other points', () => {
  // Of the last thirty, twenty cost $4. The usual of all forty of its points would be $52.
  const others = [...group(20, 2, 100, 0), ...group(20, 2, 4, 20), ...group(40, 8, 90, 100)];
  assert.deepEqual(beside(made('J', 2, 13, 300), others), { compared: 30, points: 2, cost: 4 });
});

test('job usual: an older copy of its own record is the job itself; another run of the ticket and the same ticket of another workspace are not', () => {
  const job = made('J', 1, 13, 300, { state: 'working' });
  const four = group(4, 1, 4, 100);
  assert.equal(beside(job, [...four, made('J', 1, 4, 200)]), undefined);
  assert.deepEqual(beside(job, [...four, made('J', 1, 4, 200, { created_at: at(-60) })]), { compared: 5, points: 1, cost: 4 });
  assert.equal(beside(job, [...four, made('J', 1, 4, 200, { workspace: 'web' })]), undefined);
});

test('job usual: the rounds, the tokens and the floors are those of the chosen jobs; a completed run is neither compared nor unusual, and a usual of no tokens says nothing', () => {
  const others = [...group(5, 1, 1, 100).map((job) => ({ ...job, gate_tokens: 600_000 })), ...group(5, 5, 1, 200)];
  assert.deepEqual(beside(made('J', 1, 5, 300, { iteration: 5, gate_tokens: 2_100_000 }), others), { compared: 5, points: 1, cost: 1, tokens: 600_000, iterations: 1 });
  assert.equal(beside(made('J', 1, 4.99, 300, { iteration: 4 }), others), undefined);
  assert.equal(beside(made('J', 5, 1, 300, { gate_tokens: 2_100_000 }), others), undefined);
  assert.equal(beside(made('J', 1, 90, 300, { state: 'completed' }), others), undefined);
  assert.equal(beside(made('J', 1, 90, 300), [...group(4, 1, 4, 100), made('C', 1, 4, 200, { state: 'completed' })]), undefined);
});

test('job usual: the jobs to measure are the last 31 of every size and the last 31 of each number of points, or of the named ones alone; completed runs and unfinished jobs are none', () => {
  const ones = group(40, 1, 4, 0);
  const fives = group(40, 5, 4, 100);
  const bare = group(40, undefined, 4, 200);
  const jobs = [...ones, ...fives, ...bare, ...group(35, 5, 4, 300).map((job) => ({ ...job, state: 'completed' as const })), made('W', 1, 4, 400, { state: 'working' })];
  const newest = (from: readonly MeasuredJob[]): MeasuredJob[] => from.slice(-31).reverse();
  assert.deepEqual(jobsToMeasure(jobs), [...newest(bare), ...newest(fives), ...newest(ones)]);
  assert.deepEqual(jobsToMeasure(jobs, new Set([1])), [...newest(bare), ...newest(ones)]);
  assert.deepEqual(jobsToMeasure(jobs, new Set([undefined])), newest(bare));
});
