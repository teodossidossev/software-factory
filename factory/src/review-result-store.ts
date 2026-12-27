// Stores one JSON result per attempt as <stem>.result-<attempt>.json.
// Publish by linking the complete file into place. A crash can leave the temporary link behind.
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { iterationPath } from './decision-records.js';
import { readOwnEvidence, readOwnFile, readResultBytes } from './decision-settings.js';
import type { Job, JobStore } from './jobs.js';
import { Redactor } from './redact.js';
import type { ClaudeAttemptUsage } from './claude-usage.js';
import {
  ATTEMPT_ID, attemptId, type CheckExecutor, type CommandStep, DELIVERY_STEPS, type DeliveryResult, type DeliveryStep, metricsOf, parseResult, type ResultStep, type ReviewFailureReason, type ReviewResult, type Scrub, taskCheckResult,
} from './review-results.js';
import { factoryTokens } from './secrets.js';
import type { CheckRecord, CheckVerdict } from './task-check.js';

const ITERATION_STEMS: Readonly<Record<string, ResultStep>> = { review: 'claude_review', gate: 'codex_gate', 'last-review': 'last_review', 'design-review': 'design_review', simplify: 'simplify', skill: 'skill' };
// Task check stems use the first 16 hex digits of the Task text's SHA-256 (checkId).
const CHECK_STEM = /^[0-9a-f]{16}$/;
const COMMAND_STEMS: Readonly<Record<CommandStep, string>> = { tests: 'tests', e2e: 'e2e', merge_check: 'merge-check', dashboard_screenshots: 'dashboard-screenshots', visual: 'visual' };
const JOB_STEMS: Readonly<Record<string, CommandStep>> = { tests: 'tests', e2e: 'e2e', 'merge-check': 'merge_check', 'dashboard-screenshots': 'dashboard_screenshots', visual: 'visual' };
const JOB_STEM = /^(tests|e2e|merge-check|dashboard-screenshots|visual)-([1-9][0-9]*)$/;
const RESULT_NAME = /^(.+)\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/;

// Command results use <stem>-<iteration> in the job directory. The base file need not exist.
export const commandClassic = (jobDir: string, step: CommandStep, iteration: number): string => join(jobDir, `${COMMAND_STEMS[step]}-${iteration}.json`);
const NAME_TRIES = 3;

export function resultPath(classic: string, attempt: string): string {
  return join(dirname(classic), `${basename(classic).replace(/\.json$/, '')}.result-${attempt}.json`);
}

async function ownDirectory(dir: string): Promise<void> {
  const found = await lstat(dir);
  if (found.isSymbolicLink() || !found.isDirectory()) {
    throw new Error('not a directory of its own');
  }
}

// Link the complete mode-0600 file into place so an existing result cannot be replaced.
export async function publishOnce(target: string, value: unknown): Promise<void> {
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temp, target);
  } finally {
    // The result stands under its name, or its own error counts.
    await rm(temp, { force: true }).catch((error: unknown) => console.error(error));
  }
}

async function publish(classic: string, result: ReviewResult | DeliveryResult): Promise<string> {
  const target = resultPath(classic, result.attempt);
  await publishOnce(target, result);
  return target;
}

// A name collision gets a fresh attempt ID. Treat other write failures as final.
export async function publishFresh<T>(dir: string, startedAt: string, name: (id: string) => string, make: (id: string) => T): Promise<{ id: string; path: string }> {
  await ownDirectory(dir);
  for (let tries = 1; ; tries += 1) {
    const id = attemptId(startedAt);
    const path = join(dir, name(id));
    try {
      await publishOnce(path, make(id));
      return { id, path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= NAME_TRIES) {
        throw error;
      }
    }
  }
}

const resultName = (classic: string) => (attempt: string): string => basename(resultPath(classic, attempt));

export async function writeResult(classic: string, startedAt: string, make: (attempt: string) => ReviewResult): Promise<string> {
  return (await publishFresh(dirname(classic), startedAt, resultName(classic), make)).path;
}

// Keep the supplied attempt ID because evidence can already be filed under it.
// A name collision throws EEXIST.
export async function writeResultAt(classic: string, result: ReviewResult | DeliveryResult): Promise<string> {
  await ownDirectory(dirname(classic));
  return publish(classic, result);
}

export interface ResultSite {
  workspace: string;
  ticket: string;
  // Redaction reads the dashboard and MCP tokens here.
  stateDir: string;
  cwd: string; // Empty when there is no worktree.
}

export const resultGapLine = (site: Pick<ResultSite, 'workspace' | 'ticket'>, step: ResultStep | DeliveryStep): string =>
  `review results: ${site.workspace}/${site.ticket}: ${step}: an attempt's result could not be recorded; the classic outcome stands`;

// On failure, return undefined and log a fixed line because the error can contain secrets.
async function recordAttempt(site: ResultSite, step: ResultStep, classic: string, startedAt: string, make: (scrub: Scrub, attempt: string) => ReviewResult, log: (line: string) => void): Promise<string | undefined> {
  try {
    const redactor = new Redactor({ cwd: site.cwd, secrets: await factoryTokens({ stateDir: site.stateDir }) });
    return (await publishFresh(dirname(classic), startedAt, resultName(classic), (attempt) => make(redactor, attempt))).id;
  } catch { // redaction or publication failed, so log a gap
    log(resultGapLine(site, step));
    return undefined;
  }
}

// Recording failures resolve after one log line. Supply a logger that does not throw.
export async function recordResult(site: ResultSite, step: ResultStep, classic: string, startedAt: string, make: (scrub: Scrub, attempt: string) => ReviewResult, log: (line: string) => void = (line) => console.error(line)): Promise<void> {
  await recordAttempt(site, step, classic, startedAt, make, log);
}

export type ReviewerStep = 'claude_review' | 'codex_gate';

export interface ResultAttemptRef {
  id: string;
  path: string; // Relative to the job directory.
}

const REVIEWER_CLASSIC: Readonly<Record<ReviewerStep, string>> = { claude_review: 'review.json', codex_gate: 'gate.json' };

export const reviewerResultPath = (step: ReviewerStep, iteration: number, id: string): string =>
  iterationPath(iteration, basename(resultPath(REVIEWER_CLASSIC[step], id)));

// Returns a job-relative reference, or undefined on failure. The logger must not throw.
export async function recordPublishedResult(jobs: JobStore, job: Job, step: ReviewerStep | 'simplify' | 'last_review' | 'skill', iteration: number, startedAt: string, make: (scrub: Scrub, attempt: string) => ReviewResult, log: (line: string) => void = (line) => console.error(line)): Promise<ResultAttemptRef | undefined> {
  const site: ResultSite = { workspace: job.workspace, ticket: job.ticket, stateDir: dirname(jobs.root), cwd: job.worktree ?? '' };
  const classic = join(jobs.iterationDir(job.workspace, job.ticket, iteration), step === 'simplify' || step === 'skill' ? `${step}.json` : step === 'last_review' ? 'last-review.json' : REVIEWER_CLASSIC[step]);
  const id = await recordAttempt(site, step, classic, startedAt, make, log);
  const path = id === undefined ? undefined : canonicalResultPath(step, iteration, id);
  return id === undefined || path === undefined ? undefined : { id, path };
}

// Before the first change nothing has made the iteration's folder. Make a missing one only below
// folders of the factory's own, so a link cannot send the result elsewhere.
async function makeIterationDir(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket'>, iteration: number): Promise<string> {
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const dir = jobs.iterationDir(job.workspace, job.ticket, iteration);
  for (const parent of [jobs.root, dirname(jobDir), jobDir]) {
    await ownDirectory(parent);
  }
  for (const each of [dirname(dir), dir]) {
    await mkdir(each, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
    await ownDirectory(each);
  }
  return dir;
}

// Publish a skill session's result under the ID chosen before its launch. make may first write beside
// it, in the iteration's folder dir. A file that already has that ID stays, and the session has no
// result. Returns undefined on failure. The logger must not throw.
export async function recordLaunchedResult(jobs: JobStore, job: Job, iteration: number, session: string, make: (scrub: Scrub, attempt: string, dir: string) => ReviewResult | Promise<ReviewResult>, log: (line: string) => void = (line) => console.error(line)): Promise<ResultAttemptRef | undefined> {
  try {
    const dir = await makeIterationDir(jobs, job, iteration);
    const redactor = new Redactor({ cwd: job.worktree ?? '', secrets: await factoryTokens({ stateDir: dirname(jobs.root) }) });
    await writeResultAt(join(dir, 'skill.json'), await make(redactor, session, dir));
    return { id: session, path: canonicalResultPath('skill', iteration, session)! };
  } catch { // redaction or publication failed, so log a gap
    log(resultGapLine(job, 'skill'));
    return undefined;
  }
}

// Reject symbolic links from the job directory through the iteration directory.
export async function ownIterationDir(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket'>, iteration: number): Promise<string> {
  const dir = jobs.iterationDir(job.workspace, job.ticket, iteration);
  for (const each of [jobs.dir(job.workspace, job.ticket), dirname(dir), dir]) {
    await ownDirectory(each);
  }
  return dir;
}

// Never throws. An invalid reference or unreadable result returns undefined.
// Evidence rejects multiple hard links because another path could change the file.
export async function readReviewerResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket'>, step: ReviewerStep, iteration: number, ref: ResultAttemptRef): Promise<ReviewResult | undefined>;
export async function readReviewerResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket'>, step: ReviewerStep, iteration: number, ref: ResultAttemptRef, options: { evidence: true }): Promise<Evidenced<ReviewResult> | undefined>;
export async function readReviewerResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket'>, step: ReviewerStep, iteration: number, ref: ResultAttemptRef, options?: { evidence: true }): Promise<ReviewResult | Evidenced<ReviewResult> | undefined> {
  try {
    if (typeof ref.id !== 'string' || !ATTEMPT_ID.test(ref.id) || !Number.isSafeInteger(iteration) || iteration < 1 || ref.path !== reviewerResultPath(step, iteration, ref.id)) {
      return undefined;
    }
    const read = await readResultBytes(join(await ownIterationDir(jobs, job, iteration), basename(ref.path)), options?.evidence === true);
    const result = read === undefined ? undefined : parseResult(JSON.parse(read.bytes.toString('utf8')));
    return result !== undefined && result.step === step && result.iteration === iteration && result.attempt === ref.id ? evidenced(result, read!, options) : undefined;
  } catch { // unreadable, linked or malformed result, so the reference has no result
    return undefined;
  }
}

// Evidence binds the lowercase SHA-256 of the exact file bytes used to parse the result.
export type Evidenced<T> = { result: T; bytes: Buffer; sha256: string };

function evidenced<T>(result: T, read: { bytes: Buffer; sha256: string }, options: { evidence: true } | undefined): T | Evidenced<T> {
  return options?.evidence === true ? { result, bytes: read.bytes, sha256: read.sha256 } : result;
}

const DELIVERY_STEMS: Readonly<Record<DeliveryStep, 'mr' | 'job'>> = { mr_text: 'mr', commit: 'mr', handover: 'job', push: 'job' };

export interface DeliveryResultRef {
  attempt: string;
  path: string; // Relative to the job directory.
}

export const deliveryResultRef = (step: DeliveryStep, attempt: string): DeliveryResultRef => ({ attempt, path: `${DELIVERY_STEMS[step]}.result-${attempt}.json` });

// Never throws. On publication failure, return undefined so the caller can log the gap.
export async function recordDeliveryResult(jobDir: string, result: DeliveryResult): Promise<DeliveryResultRef | undefined> {
  try {
    await writeResultAt(join(jobDir, `${DELIVERY_STEMS[result.step]}.json`), result);
    return deliveryResultRef(result.step, result.attempt);
  } catch { // publication failed, so there is no reference to return
    return undefined;
  }
}

// Never throws. An invalid reference or unreadable result returns undefined.
// When reading evidence, the file must have exactly one hard link.
export async function readDeliveryResult(jobDir: string, ref: DeliveryResultRef, step: DeliveryStep, iteration: number): Promise<DeliveryResult | undefined>;
export async function readDeliveryResult(jobDir: string, ref: DeliveryResultRef, step: DeliveryStep, iteration: number, options: { evidence: true }): Promise<Evidenced<DeliveryResult> | undefined>;
export async function readDeliveryResult(jobDir: string, ref: DeliveryResultRef, step: DeliveryStep, iteration: number, options?: { evidence: true }): Promise<DeliveryResult | Evidenced<DeliveryResult> | undefined> {
  try {
    if (typeof ref !== 'object' || ref === null || typeof ref.attempt !== 'string' || !ATTEMPT_ID.test(ref.attempt) || !Number.isSafeInteger(iteration) || iteration < 1
      || ref.path !== deliveryResultRef(step, ref.attempt).path) {
      return undefined;
    }
    await ownDirectory(jobDir);
    const read = await readResultBytes(join(jobDir, ref.path), options?.evidence === true);
    const result = read === undefined ? undefined : parseResult(JSON.parse(read.bytes.toString('utf8')), [step]);
    return result !== undefined && result.step === step && result.iteration === iteration && result.attempt === ref.attempt ? evidenced(result as DeliveryResult, read!, options) : undefined;
  } catch { // unreadable, linked or malformed result, so the reference has no result
    return undefined;
  }
}

export interface CheckRunSettings {
  model?: string | undefined;
  effort?: string | undefined;
}

export interface CheckAttemptShadow {
  // Null means Claude provided no usable measurements.
  usage?: ClaudeAttemptUsage | null | undefined; // Undefined falls back to record.cost_usd.
  reason?: ReviewFailureReason | undefined;
  log?: (line: string) => void;
}

// Create the checks directory first. Use the record path even if the record was never written.
// Pass the effective verdict from recordVerdict.
export function recordCheckResult(stateDir: string, classic: string, record: CheckRecord, verdict: CheckVerdict | 'failed', settings: CheckRunSettings = {}, shadow: CheckAttemptShadow = {}): Promise<void> {
  const site = { workspace: record.workspace, ticket: record.ticket, stateDir, cwd: '' };
  const { usage } = shadow;
  // Task check records may omit the executor. Treat those as Claude.
  const executor: CheckExecutor = record.executor === 'codex' ? 'codex' : 'claude';
  const measured = executor === 'codex' ? { costUsd: null, tokens: record.codex_tokens ?? null, model: record.model, effort: record.effort ?? null }
    : { ...(usage === undefined ? { costUsd: record.cost_usd } : { costUsd: usage?.costUsd ?? null, tokens: usage?.tokens ?? null }), model: settings.model, reported: record.model, effort: settings.effort };
  return recordResult(site, 'task_check', classic, record.started_at, (scrub, attempt) => {
    const { codex } = record;
    const metrics = { ...metricsOf({ startedAt: record.started_at, endedAt: record.ended_at, ...measured, role: 'primary' }, scrub), executor };
    const part = codex === undefined ? {} : {
      codex: metricsOf({ startedAt: codex.started_at, endedAt: codex.ended_at, tokens: codex.tokens, model: codex.model, effort: codex.reasoning_effort, role: 'supplemental' }, scrub),
    };
    return taskCheckResult(record, verdict, { ...metrics, ...part }, scrub, attempt, shadow.reason);
  }, shadow.log);
}

// Place is the iteration number, null for a Task check directory, or job for command results.
function stemOf(stem: string, place: number | null | 'job', last: number): { step: ResultStep; iteration: number | null } | undefined {
  if (place === 'job') {
    const match = JOB_STEM.exec(stem);
    const n = match === null ? undefined : Number(match[2]);
    return n === undefined || !Number.isSafeInteger(n) || n > last ? undefined : { step: JOB_STEMS[match![1]!]!, iteration: n };
  }
  const step = place === null ? (CHECK_STEM.test(stem) ? 'task_check' : undefined) : ITERATION_STEMS[stem];
  // Only a skill step reads the tree before the first change.
  return step === undefined || (place === 0 && step !== 'skill') ? undefined : { step, iteration: place };
}

export interface StemmedResult {
  stem: string; // Base file name without .json.
  result: ReviewResult;
}

export interface StemmedResults {
  results: StemmedResult[];
  // Recognized result files that were unreadable, invalid, or inconsistent with their names.
  failed: Array<{ stem: string; attempt: string }>;
  unreadable: number; // Failed files plus one for an unlisted directory.
  unlisted: boolean; // Directory contents unknown.
}

async function readResults(dir: string, place: number | null | 'job', last: number, only?: string): Promise<ReviewResult[]> {
  return (await readStemmed(dir, place, last, only)).results.map((entry) => entry.result);
}

// Scans report directory and file errors as gaps without throwing, so other results stay visible.
async function readStemmed(dir: string, place: number | null | 'job', last: number, only?: string): Promise<StemmedResults> {
  let names: string[];
  try {
    await ownDirectory(dir);
    names = await readdir(dir);
  } catch (error) { // A missing directory is empty. Other failures count as a gap.
    const unlisted = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    return { results: [], failed: [], unreadable: unlisted ? 1 : 0, unlisted };
  }
  const read: StemmedResults = { results: [], failed: [], unreadable: 0, unlisted: false };
  for (const name of names) {
    const match = RESULT_NAME.exec(name);
    const named = match === null ? undefined : stemOf(match[1]!, place, last);
    if (match === null || named === undefined || (only !== undefined && match[2] !== only)) {
      continue;
    }
    let result: ReviewResult | undefined;
    try {
      const text = await readOwnFile(join(dir, name));
      if (text === undefined) { // A file removed during the scan does not count as a gap.
        continue;
      }
      result = parseResult(JSON.parse(text));
    } catch { // an unreadable, linked or malformed file counts as a gap
      result = undefined;
    }
    if (result !== undefined && result.step === named.step && result.attempt === match[2] && result.iteration === named.iteration) {
      read.results.push({ stem: match[1]!, result });
    } else {
      read.failed.push({ stem: match[1]!, attempt: match[2]! });
      read.unreadable += 1;
    }
  }
  return read;
}

// Includes checks of every version of the ticket's Task file, sorted with job attempts by start.
// Iteration zero holds the skill results from before the first change.
export async function jobReviewResults(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<ReviewResult[]> {
  const results: ReviewResult[] = [];
  for (let number = 0; number <= job.iteration; number += 1) {
    results.push(...(await readResults(jobs.iterationDir(job.workspace, job.ticket, number), number, job.iteration)));
  }
  results.push(...(await readResults(jobs.dir(job.workspace, job.ticket), 'job', job.iteration)));
  results.push(...(await readResults(join(dirname(jobs.root), 'checks', job.workspace, job.ticket), null, job.iteration)));
  return results.sort((a, b) => (a.attempt < b.attempt ? -1 : a.attempt > b.attempt ? 1 : 0));
}

// Name is the job directory name, including for archived jobs.
export function iterationResults(jobs: JobStore, workspace: string, name: string, iteration: number): Promise<StemmedResults> {
  return readStemmed(jobs.iterationDir(workspace, name, iteration), iteration, iteration);
}

// Includes checks of every version of the Task file.
export function ticketCheckResults(jobs: JobStore, workspace: string, ticket: string): Promise<StemmedResults> {
  return readStemmed(join(dirname(jobs.root), 'checks', workspace, ticket), null, 0);
}

// Command steps claim IDs separately and may share one. Require the exact evidence path.
export async function jobCommandResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, attempt: string, path: string): Promise<ReviewResult | undefined> {
  if (!ATTEMPT_ID.test(attempt)) {
    return undefined;
  }
  const results = await readResults(jobs.dir(job.workspace, job.ticket), 'job', job.iteration, attempt);
  return results.find((result) => result.evidence.some((entry) => entry.path === path));
}

// Never throws. An invalid or unreadable result returns undefined.
// When reading evidence, the file must have exactly one hard link.
export async function readCommandAttempt(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, step: CommandStep, iteration: number, attempt: string): Promise<ReviewResult | undefined>;
export async function readCommandAttempt(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, step: CommandStep, iteration: number, attempt: string, options: { evidence: true }): Promise<Evidenced<ReviewResult> | undefined>;
export async function readCommandAttempt(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, step: CommandStep, iteration: number, attempt: string, options?: { evidence: true }): Promise<ReviewResult | Evidenced<ReviewResult> | undefined> {
  if (typeof attempt !== 'string' || !ATTEMPT_ID.test(attempt) || !Number.isSafeInteger(iteration) || iteration < 1 || iteration > job.iteration) {
    return undefined;
  }
  try {
    const classic = commandClassic(jobs.dir(job.workspace, job.ticket), step, iteration);
    await ownDirectory(dirname(classic));
    const read = await readResultBytes(resultPath(classic, attempt), options?.evidence === true);
    const result = read === undefined ? undefined : parseResult(JSON.parse(read.bytes.toString('utf8')));
    return result !== undefined && result.step === step && result.iteration === iteration && result.attempt === attempt ? evidenced(result, read!, options) : undefined;
  } catch { // unreadable, linked or malformed result, so the attempt has no result
    return undefined;
  }
}

export type BoundRef = DeliveryResultRef & { step: ResultStep | DeliveryStep; iteration: number; sha256: string };

// Paths are job-relative. Task checks belong to the ticket and have no such path.
export function canonicalResultPath(step: BoundRef['step'], iteration: number, attempt: string): string | undefined {
  switch (step) {
    case 'claude_review':
    case 'codex_gate':
      return reviewerResultPath(step, iteration, attempt);
    case 'last_review':
      return iterationPath(iteration, basename(resultPath('last-review.json', attempt)));
    case 'design_review':
      return iterationPath(iteration, basename(resultPath('design-review.json', attempt)));
    case 'simplify':
    case 'skill':
      return iterationPath(iteration, basename(resultPath(`${step}.json`, attempt)));
    case 'tests':
    case 'e2e':
    case 'merge_check':
    case 'dashboard_screenshots':
    case 'visual':
      return basename(resultPath(commandClassic('', step, iteration), attempt));
    case 'implementer':
      return `implementer.result-${attempt}.json`;
    case 'mr_text':
    case 'commit':
    case 'handover':
    case 'push':
      return deliveryResultRef(step, attempt).path;
    case 'task_check':
      return undefined;
  }
}

// Use the canonical path through directories without symlinks. Verify the digest and identity
// against the bytes parsed. Evidence also requires exactly one hard link.
// Never throws. An invalid or unreadable binding returns undefined.
export async function readBoundResult(jobDir: string, ref: BoundRef): Promise<ReviewResult | DeliveryResult | undefined>;
export async function readBoundResult(jobDir: string, ref: BoundRef, options: { evidence: true }): Promise<Evidenced<ReviewResult | DeliveryResult> | undefined>;
export async function readBoundResult(jobDir: string, ref: BoundRef, options?: { evidence: true }): Promise<ReviewResult | DeliveryResult | Evidenced<ReviewResult | DeliveryResult> | undefined> {
  try {
    if (ref.path !== canonicalResultPath(ref.step, ref.iteration, ref.attempt) || !/^[0-9a-f]{64}$/.test(ref.sha256) || !(await throughOwnDirectories(jobDir, ref.path))) {
      return undefined;
    }
    const read = await readResultBytes(join(jobDir, ref.path), options?.evidence === true);
    if (read === undefined || read.sha256 !== ref.sha256) {
      return undefined;
    }
    const value: unknown = JSON.parse(read.bytes.toString('utf8'));
    const delivery = (DELIVERY_STEPS as readonly string[]).includes(ref.step) ? ref.step as DeliveryStep : undefined;
    const result = delivery === undefined ? parseResult(value) : parseResult(value, [delivery]);
    if (result === undefined || result.step !== ref.step || result.iteration !== ref.iteration || result.attempt !== ref.attempt) {
      return undefined;
    }
    if (delivery !== undefined && (await readDeliveryResult(jobDir, { attempt: ref.attempt, path: ref.path }, delivery, ref.iteration)) === undefined) {
      return undefined;
    }
    return evidenced(result, read, options);
  } catch { // unreadable, linked or malformed result, so the binding is invalid
    return undefined;
  }
}

// The publication of one session of a workspace's own step, at its canonical path. The digest is of
// the bytes parsed.
// Never throws. A missing, unreadable or invalid publication returns undefined.
export async function readOwnStepResult(jobDir: string, stepId: string, iteration: number, session: string): Promise<{ result: ReviewResult; sha256: string } | undefined> {
  try {
    const path = ATTEMPT_ID.test(session) && Number.isSafeInteger(iteration) && iteration >= 0 ? canonicalResultPath('skill', iteration, session) : undefined;
    if (path === undefined || !(await throughOwnDirectories(jobDir, path))) {
      return undefined;
    }
    const read = await readResultBytes(join(jobDir, path), false);
    const result = read === undefined ? undefined : parseResult(JSON.parse(read.bytes.toString('utf8')));
    return result?.step === 'skill' && result.step_id === stepId && result.iteration === iteration && result.attempt === session ? { result, sha256: read!.sha256 } : undefined;
  } catch { // missing, unreadable, linked or malformed result, so the session left none to use
    return undefined;
  }
}

async function throughOwnDirectories(jobDir: string, path: string): Promise<boolean> {
  let dir = jobDir;
  for (const part of [undefined, ...path.split('/').slice(0, -1)]) {
    dir = part === undefined ? dir : join(dir, part);
    const found = await lstat(dir);
    if (found.isSymbolicLink() || !found.isDirectory()) {
      return false;
    }
  }
  return true;
}

// Triage requires a passing result from a regular file with a single link.
// If given, the digest must match the bytes parsed as evidence.
// Never throws. Missing or invalid proof returns undefined.
export async function readLastReviewResult(jobDir: string, iteration: number, attempt: string, sha256?: string): Promise<Evidenced<ReviewResult> | undefined> {
  try {
    const path = typeof attempt === 'string' && ATTEMPT_ID.test(attempt) && Number.isSafeInteger(iteration) && iteration >= 1 ? iterationPath(iteration, `last-review.result-${attempt}.json`) : undefined;
    if (path === undefined || path !== canonicalResultPath('last_review', iteration, attempt) || !(await throughOwnDirectories(jobDir, path))) {
      return undefined;
    }
    const read = await readOwnEvidence(join(jobDir, path));
    if (read === undefined || (sha256 !== undefined && read.sha256 !== sha256)) {
      return undefined;
    }
    const result = parseResult(JSON.parse(read.bytes.toString('utf8')));
    return result !== undefined && result.step === 'last_review' && result.status === 'pass' && result.iteration === iteration && result.attempt === attempt ? { result, bytes: read.bytes, sha256: read.sha256 } : undefined;
  } catch { // unreadable, linked or malformed result, so triage has no proof
    return undefined;
  }
}
