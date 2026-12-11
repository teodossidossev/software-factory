// The sidecar files of the unified review results (src/review-results.ts): one file per attempt,
// <classic stem>.result-<attempt>.json beside the classic file of its step (review.json, gate.json,
// last-review.json and simplify.json in the iteration's directory; a Task check's <sha256, first 16
// hex>.json in the ticket's checks directory). A file is written once, complete (a temp file linked
// into place, never over another attempt's) and mode 0600, into a directory of its own (not a
// symbolic link). Writing never reaches the classic code: any failure is caught here and logged as
// one fixed line with the job's identity. Only the dashboard reads the files back (jobReviewResults):
// a missing, unreadable or unsupported file is left out, as a gap.
import { randomUUID } from 'node:crypto';
import { link, lstat, open, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readOwnFile } from './decision-settings.js';
import type { Job, JobStore } from './jobs.js';
import { Redactor } from './redact.js';
import { attemptId, metricsOf, parseResult, type ResultStep, type ReviewResult, type Scrub, taskCheckResult } from './review-results.js';
import { factoryTokens } from './secrets.js';
import type { CheckRecord, CheckVerdict } from './task-check.js';

// The classic stems of the steps of a job's iteration.
const ITERATION_STEMS: Readonly<Record<string, ResultStep>> = { review: 'claude_review', gate: 'codex_gate', 'last-review': 'last_review', simplify: 'simplify' };
// A Task check's stem: the first 16 hex of its sha256 (checkId of src/task-check.ts).
const CHECK_STEM = /^[0-9a-f]{16}$/;
const RESULT_NAME = /^(.+)\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/;
// How many fresh ids a write tries when an attempt's file name is taken already.
const NAME_TRIES = 3;

// The path of an attempt's result beside the classic file at classic.
export function resultPath(classic: string, attempt: string): string {
  return join(dirname(classic), `${basename(classic).replace(/\.json$/, '')}.result-${attempt}.json`);
}

// The directory, when it is one of its own: not a symbolic link, a directory.
async function ownDirectory(dir: string): Promise<void> {
  const found = await lstat(dir);
  if (found.isSymbolicLink() || !found.isDirectory()) {
    throw new Error('not a directory of its own');
  }
}

// Writes the result make builds for a fresh attempt id (from startedAt) beside classic: a complete
// temp file, linked to its name (which fails when the name is taken: a new id is tried then), then
// the temp file goes. Returns the path written.
export async function writeResult(classic: string, startedAt: string, make: (attempt: string) => ReviewResult): Promise<string> {
  const dir = dirname(classic);
  await ownDirectory(dir);
  for (let tries = 1; ; tries += 1) {
    const result = make(attemptId(startedAt));
    const target = resultPath(classic, result.attempt);
    const temp = join(dir, `.${basename(target)}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(result, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await link(temp, target);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= NAME_TRIES) {
        throw error;
      }
    } finally {
      await rm(temp, { force: true });
    }
  }
}

// Whose attempt a result is, for the log, and where the redaction reads its secrets.
export interface ResultSite {
  workspace: string;
  ticket: string;
  // The factory's state directory: the dashboard and MCP tokens are literal secrets of the redaction.
  stateDir: string;
  // The worktree the reviewer read ('' for none).
  cwd: string;
}

// The one line a failed record logs: the job's identity, the step and a fixed sentence.
export const resultGapLine = (site: Pick<ResultSite, 'workspace' | 'ticket'>, step: ResultStep): string =>
  `review results: ${site.workspace}/${site.ticket}: ${step}: an attempt's result could not be recorded; the classic outcome stands`;

// Records one attempt's result: the redaction of its site, then the result make maps with it, then
// its file beside classic. Never throws: a failure anywhere is logged as resultGapLine only.
export async function recordResult(site: ResultSite, step: ResultStep, classic: string, startedAt: string, make: (scrub: Scrub, attempt: string) => ReviewResult, log: (line: string) => void = (line) => console.error(line)): Promise<void> {
  try {
    const redactor = new Redactor({ cwd: site.cwd, secrets: await factoryTokens({ stateDir: site.stateDir }) });
    await writeResult(classic, startedAt, (attempt) => make(redactor, attempt));
  } catch { // the shadow record only: the gap is logged, the classic outcome is untouched
    log(resultGapLine(site, step));
  }
}

// The settings a Task check ran with, as its caller knows them: the review's model and effort.
export interface CheckRunSettings {
  model?: string | undefined;
  effort?: string | undefined;
}

// Records the result of a stored Task check (classic: its record's path) by its effective verdict
// (verdict: recordVerdict of the record); its Codex part's measurements under metrics.codex.
export function recordCheckResult(stateDir: string, classic: string, record: CheckRecord, verdict: CheckVerdict | 'failed', settings: CheckRunSettings = {}, log?: (line: string) => void): Promise<void> {
  const site = { workspace: record.workspace, ticket: record.ticket, stateDir, cwd: '' };
  return recordResult(site, 'task_check', classic, record.started_at, (scrub, attempt) => {
    const { codex } = record;
    const metrics = metricsOf({ startedAt: record.started_at, endedAt: record.ended_at, costUsd: record.cost_usd, model: settings.model, reported: record.model, effort: settings.effort, role: 'primary' }, scrub);
    const part = codex === undefined ? {} : {
      codex: metricsOf({ startedAt: codex.started_at, endedAt: codex.ended_at, tokens: codex.tokens, model: codex.model, effort: codex.reasoning_effort, role: 'supplemental' }, scrub),
    };
    return taskCheckResult(record, verdict, { ...metrics, ...part }, scrub, attempt);
  }, log);
}

// The results in dir whose stem names a step (iteration: the job's iteration of an iteration's
// directory; null: a ticket's checks directory), each one the name, the step and the iteration it
// claims agree with; any other file, or one that cannot be read, is left out.
async function readResults(dir: string, iteration: number | null): Promise<ReviewResult[]> {
  let names: string[];
  try {
    await ownDirectory(dir);
    names = await readdir(dir);
  } catch { // no directory (yet), or not one of its own: no results there
    return [];
  }
  const results: ReviewResult[] = [];
  for (const name of names) {
    const match = RESULT_NAME.exec(name);
    const step = match === null ? undefined : iteration === null ? (CHECK_STEM.test(match[1]!) ? 'task_check' : undefined) : ITERATION_STEMS[match[1]!];
    if (match === null || step === undefined) {
      continue;
    }
    try {
      const text = await readOwnFile(join(dir, name));
      const result = text === undefined ? undefined : parseResult(JSON.parse(text));
      if (result !== undefined && result.step === step && result.attempt === match[2] && result.iteration === iteration) {
        results.push(result);
      }
    } catch { // an unreadable, linked or malformed file: a gap, the other results still show
      continue;
    }
  }
  return results;
}

// The results of a job, for its page: every iteration's, then the ticket's Task checks (of any
// version of its Task file), in the order the attempts started. Never throws.
export async function jobReviewResults(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<ReviewResult[]> {
  const results: ReviewResult[] = [];
  for (let number = 1; number <= job.iteration; number += 1) {
    results.push(...(await readResults(jobs.iterationDir(job.workspace, job.ticket, number), number)));
  }
  results.push(...(await readResults(join(dirname(jobs.root), 'checks', job.workspace, job.ticket), null)));
  return results.sort((a, b) => (a.attempt < b.attempt ? -1 : a.attempt > b.attempt ? 1 : 0));
}
