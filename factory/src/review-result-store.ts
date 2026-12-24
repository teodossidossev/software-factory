// The sidecar files of the unified review results (src/review-results.ts): one file per attempt,
// <classic stem>.result-<attempt>.json beside the classic file of its step (review.json, gate.json,
// last-review.json and simplify.json in the iteration's directory, and there design-review.json, the
// Design review's, and skill.json, a workspace's own steps', which have no classic file of their own; a Task check's <sha256, first 16
// hex>.json in the ticket's checks directory; a command step's tests-<N>.json, e2e-<N>.json,
// merge-check-<N>.json and dashboard-screenshots-<N>.json in the job's directory, N the iteration,
// the last two with no classic file of their own; their evidence: src/result-evidence.ts). A file is written once, complete (a temp file linked
// into place, never over another attempt's) and mode 0600, into a directory of its own (not a
// symbolic link). Writing never reaches the classic code: any failure is caught here and logged as
// one fixed line with the job's identity. The dashboard reads the files back (jobReviewResults), and
// a review round reads its reviewers' attempts by reference (readReviewerResult): a missing,
// unreadable or unsupported file is left out, as a gap.
import { randomUUID } from 'node:crypto';
import { link, lstat, open, readdir, rm } from 'node:fs/promises';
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

// The classic stems of the steps of a job's iteration.
const ITERATION_STEMS: Readonly<Record<string, ResultStep>> = { review: 'claude_review', gate: 'codex_gate', 'last-review': 'last_review', 'design-review': 'design_review', simplify: 'simplify', skill: 'skill' };
// A Task check's stem: the first 16 hex of its sha256 (checkId of src/task-check.ts).
const CHECK_STEM = /^[0-9a-f]{16}$/;
// The stems of the command steps in the job's directory: <stem>-<N>, N the iteration (the classic
// tests-<N>.json and e2e-<N>.json; the merge check and the dashboard's capture have no classic file
// of their own).
// The paired screenshots' visual-<N> has no classic file of its own either (src/visual-result.ts).
const COMMAND_STEMS: Readonly<Record<CommandStep, string>> = { tests: 'tests', e2e: 'e2e', merge_check: 'merge-check', dashboard_screenshots: 'dashboard-screenshots', visual: 'visual' };
const JOB_STEMS: Readonly<Record<string, CommandStep>> = { tests: 'tests', e2e: 'e2e', 'merge-check': 'merge_check', 'dashboard-screenshots': 'dashboard_screenshots', visual: 'visual' };
const JOB_STEM = /^(tests|e2e|merge-check|dashboard-screenshots|visual)-([1-9][0-9]*)$/;
const RESULT_NAME = /^(.+)\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/;

// The classic path a command step's results go beside, in the job's directory jobDir:
// <stem>-<iteration>.json.
export const commandClassic = (jobDir: string, step: CommandStep, iteration: number): string => join(jobDir, `${COMMAND_STEMS[step]}-${iteration}.json`);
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

// The value written as JSON at target, once: a complete mode-0600 temp file beside it, linked to
// its name (EEXIST when the name is taken: nothing is replaced), then the temp file goes.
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
    await rm(temp, { force: true });
  }
}

// The result written beside classic under its own attempt id (publishOnce). Returns the path written.
async function publish(classic: string, result: ReviewResult | DeliveryResult): Promise<string> {
  const target = resultPath(classic, result.attempt);
  await publishOnce(target, result);
  return target;
}

// Publishes what make builds for a fresh id (attemptId of startedAt) into dir, a directory of its
// own, with publishOnce at the path name gives for that id; a name that is taken tries a new id, up
// to NAME_TRIES. Returns the id that won, and its path.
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

// The file name of an attempt's result beside the classic file at classic.
const resultName = (classic: string) => (attempt: string): string => basename(resultPath(classic, attempt));

// Writes the result make builds for a fresh attempt id (from startedAt) beside classic (publish; a
// name that is taken tries a new id). Returns the path written.
export async function writeResult(classic: string, startedAt: string, make: (attempt: string) => ReviewResult): Promise<string> {
  return (await publishFresh(dirname(classic), startedAt, resultName(classic), make)).path;
}

// Writes the result beside classic under the attempt it names, chosen and claimed by its caller
// (src/result-evidence.ts, a delivery attempt's own id): never under another id; a name that is
// taken throws EEXIST.
export async function writeResultAt(classic: string, result: ReviewResult | DeliveryResult): Promise<string> {
  await ownDirectory(dirname(classic));
  return publish(classic, result);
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
export const resultGapLine = (site: Pick<ResultSite, 'workspace' | 'ticket'>, step: ResultStep | DeliveryStep): string =>
  `review results: ${site.workspace}/${site.ticket}: ${step}: an attempt's result could not be recorded; the classic outcome stands`;

// The shared writer of recordResult and recordPublishedResult: the redaction of the site, then the
// result make maps with it, then its file beside classic (publishFresh). The id that won; undefined
// after a failure anywhere, logged as resultGapLine only.
async function recordAttempt(site: ResultSite, step: ResultStep, classic: string, startedAt: string, make: (scrub: Scrub, attempt: string) => ReviewResult, log: (line: string) => void): Promise<string | undefined> {
  try {
    const redactor = new Redactor({ cwd: site.cwd, secrets: await factoryTokens({ stateDir: site.stateDir }) });
    return (await publishFresh(dirname(classic), startedAt, resultName(classic), (attempt) => make(redactor, attempt))).id;
  } catch { // the shadow record only: the gap is logged, the classic outcome is untouched
    log(resultGapLine(site, step));
    return undefined;
  }
}

// Records one attempt's result: the redaction of its site, then the result make maps with it, then
// its file beside classic. Never throws: a failure anywhere is logged as resultGapLine only.
export async function recordResult(site: ResultSite, step: ResultStep, classic: string, startedAt: string, make: (scrub: Scrub, attempt: string) => ReviewResult, log: (line: string) => void = (line) => console.error(line)): Promise<void> {
  await recordAttempt(site, step, classic, startedAt, make, log);
}

// The steps of a review round's reviewers.
export type ReviewerStep = 'claude_review' | 'codex_gate';

// A reviewer's attempt as a round names it: its id and its result's path relative to the job's
// directory (iterations/NNN/review.result-<id>.json, or gate.result-<id>.json).
export interface ResultAttemptRef {
  id: string;
  path: string;
}

const REVIEWER_CLASSIC: Readonly<Record<ReviewerStep, string>> = { claude_review: 'review.json', codex_gate: 'gate.json' };

// The job-relative path of a reviewer's attempt id of the iteration.
export const reviewerResultPath = (step: ReviewerStep, iteration: number, id: string): string =>
  iterationPath(iteration, basename(resultPath(REVIEWER_CLASSIC[step], id)));

// Records a reviewer's, the simplification pass's, the last review's or an own step's attempt of the
// iteration as recordResult does, at the job's site, beside the step's classic file (an own step has
// none: by the name skill.json). Returns the id that won and its canonical path; undefined after a
// failure, logged as resultGapLine. Never throws.
export async function recordPublishedResult(jobs: JobStore, job: Job, step: ReviewerStep | 'simplify' | 'last_review' | 'skill', iteration: number, startedAt: string, make: (scrub: Scrub, attempt: string) => ReviewResult, log: (line: string) => void = (line) => console.error(line)): Promise<ResultAttemptRef | undefined> {
  const site: ResultSite = { workspace: job.workspace, ticket: job.ticket, stateDir: dirname(jobs.root), cwd: job.worktree ?? '' };
  const classic = join(jobs.iterationDir(job.workspace, job.ticket, iteration), step === 'simplify' || step === 'skill' ? `${step}.json` : step === 'last_review' ? 'last-review.json' : REVIEWER_CLASSIC[step]);
  const id = await recordAttempt(site, step, classic, startedAt, make, log);
  const path = id === undefined ? undefined : canonicalResultPath(step, iteration, id);
  return id === undefined || path === undefined ? undefined : { id, path };
}

// The directory of the job's iteration once every directory from the job's through it is one of its
// own (not a symbolic link, a directory); throws otherwise.
export async function ownIterationDir(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket'>, iteration: number): Promise<string> {
  const dir = jobs.iterationDir(job.workspace, job.ticket, iteration);
  for (const each of [jobs.dir(job.workspace, job.ticket), dirname(dir), dir]) {
    await ownDirectory(each);
  }
  return dir;
}

// A reviewer's attempt of the iteration read back by its reference: undefined unless the id has the
// attempt form, the path is the canonical one for the step, the iteration and the id, every
// directory from the job's through the iteration's is one of its own, the file is a regular one
// (readResultBytes: of a single link too with evidence) and its result parses (parseResult) and
// names the same step, iteration and attempt. With evidence: the result with the bytes read and
// their SHA-256. Never throws.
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
  } catch { // a linked, missing or malformed attempt: none, the caller logs the gap
    return undefined;
  }
}

// A verified result with the exact bytes it was parsed from and their lowercase SHA-256: what a
// decision request binds as evidence.
export type Evidenced<T> = { result: T; bytes: Buffer; sha256: string };

// The result alone, or with its bytes and digest when the caller asked for evidence.
function evidenced<T>(result: T, read: { bytes: Buffer; sha256: string }, options: { evidence: true } | undefined): T | Evidenced<T> {
  return options?.evidence === true ? { result, bytes: read.bytes, sha256: read.sha256 } : result;
}

// The virtual classic files the delivery attempts' results go beside, in the job's directory: the
// MR text's and the commit's beside mr.json, the hand-over's and the push's beside job.json. Neither
// stem is a command step's, so no scan of the job's results (readStemmed) reads them.
const DELIVERY_STEMS: Readonly<Record<DeliveryStep, 'mr' | 'job'>> = { mr_text: 'mr', commit: 'mr', handover: 'job', push: 'job' };

// A delivery attempt as its caller names it: its id and its result's path relative to the job's
// directory (<stem>.result-<attempt>.json).
export interface DeliveryResultRef {
  attempt: string;
  path: string;
}

// The reference of a delivery step's attempt.
export const deliveryResultRef = (step: DeliveryStep, attempt: string): DeliveryResultRef => ({ attempt, path: `${DELIVERY_STEMS[step]}.result-${attempt}.json` });

// Writes a delivery attempt's result into the job's directory jobDir (a directory of its own), under
// its own attempt id beside its step's virtual classic file (writeResultAt). Returns its reference;
// undefined after a failure (the caller logs the gap). Never throws.
export async function recordDeliveryResult(jobDir: string, result: DeliveryResult): Promise<DeliveryResultRef | undefined> {
  try {
    await writeResultAt(join(jobDir, `${DELIVERY_STEMS[result.step]}.json`), result);
    return deliveryResultRef(result.step, result.attempt);
  } catch { // the shadow record only: the caller logs the gap, the classic outcome is untouched
    return undefined;
  }
}

// A delivery attempt read back by its reference: undefined unless the attempt has the id form, the
// path is the canonical one for the step and the attempt, the job's directory is one of its own, the
// file is a regular one (readResultBytes: of a single link too with evidence) and its result parses as a delivery
// result of the step (parseResult) naming the same step, iteration and attempt. With evidence: the
// result with its bytes and their SHA-256. Never throws.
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
  } catch { // a linked, missing or malformed attempt: none
    return undefined;
  }
}

// The settings a Task check ran with, as its caller knows them: the review's model and effort.
export interface CheckRunSettings {
  model?: string | undefined;
  effort?: string | undefined;
}

// What a Task check's attempt adds to its record: the Claude session's usage (absent when its
// session was never launched: the record's cost_usd stands), the reason the attempt itself failed
// (taskCheckResult), and where a gap is logged.
export interface CheckAttemptShadow {
  usage?: ClaudeAttemptUsage | null | undefined;
  reason?: ReviewFailureReason | undefined;
  log?: (line: string) => void;
}

// Records the result of a Task check (classic: its record's path, or where it would be) by its
// effective verdict (verdict: recordVerdict of the record); the primary check's measurements with its
// executor (metrics.executor): a Claude primary's tokens and USD from its session's usage, a Codex
// primary's tokens (codex_tokens), model and effort from its record, no USD; the supplemental Codex
// part's measurements, tokens only, under metrics.codex.
export function recordCheckResult(stateDir: string, classic: string, record: CheckRecord, verdict: CheckVerdict | 'failed', settings: CheckRunSettings = {}, shadow: CheckAttemptShadow = {}): Promise<void> {
  const site = { workspace: record.workspace, ticket: record.ticket, stateDir, cwd: '' };
  const { usage } = shadow;
  // A record without an executor (an older one) is Claude's.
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

// The step and iteration a result's stem names in its directory: in an iteration's (iteration), a
// review step's classic stem; in a ticket's checks directory (null), a Task check's; in the job's
// directory ('job'), a command step's <stem>-<N> with N up to the job's iteration (last).
function stemOf(stem: string, place: number | null | 'job', last: number): { step: ResultStep; iteration: number | null } | undefined {
  if (place === 'job') {
    const match = JOB_STEM.exec(stem);
    const n = match === null ? undefined : Number(match[2]);
    return n === undefined || !Number.isSafeInteger(n) || n > last ? undefined : { step: JOB_STEMS[match![1]!]!, iteration: n };
  }
  const step = place === null ? (CHECK_STEM.test(stem) ? 'task_check' : undefined) : ITERATION_STEMS[stem];
  return step === undefined ? undefined : { step, iteration: place };
}

// A result read back with the classic stem its file name carries (review, gate, a Task check's
// 16 hex, tests-<N>, ...): what matches it to its classic record.
export interface StemmedResult {
  stem: string;
  result: ReviewResult;
}

// What readStemmed read: the results; failed: the stem and attempt id of each file named as a result
// that could not be read (linked, not a regular file, a failed read), parsed, or agree with its name;
// unreadable: those files, plus one when the directory is there but cannot be listed or is not one of
// its own; unlisted: that directory is so, and its results are not known.
export interface StemmedResults {
  results: StemmedResult[];
  failed: Array<{ stem: string; attempt: string }>;
  unreadable: number;
  unlisted: boolean;
}

// The results in dir whose stem names a step (stemOf), each one the name, the step and the
// iteration it claims agree with; any other file, or one that cannot be read, is left out. last: the
// job's iteration; only: the one attempt to read, when given.
async function readResults(dir: string, place: number | null | 'job', last: number, only?: string): Promise<ReviewResult[]> {
  return (await readStemmed(dir, place, last, only)).results.map((entry) => entry.result);
}

// readResults with each result's stem, and the files it left out (a file gone since the listing is
// not one).
async function readStemmed(dir: string, place: number | null | 'job', last: number, only?: string): Promise<StemmedResults> {
  let names: string[];
  try {
    await ownDirectory(dir);
    names = await readdir(dir);
  } catch (error) { // no directory (yet): no results there; one not of its own or not listed: one left out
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
      if (text === undefined) { // gone since the listing
        continue;
      }
      result = parseResult(JSON.parse(text));
    } catch { // an unreadable, linked or malformed file: a gap, the other results still show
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

// The results of a job, for its page: every iteration's, the command steps' of the job's directory
// (of an iteration up to the job's), then the ticket's Task checks (of any version of its Task
// file), in the order the attempts started. Never throws.
export async function jobReviewResults(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<ReviewResult[]> {
  const results: ReviewResult[] = [];
  for (let number = 1; number <= job.iteration; number += 1) {
    results.push(...(await readResults(jobs.iterationDir(job.workspace, job.ticket, number), number, job.iteration)));
  }
  results.push(...(await readResults(jobs.dir(job.workspace, job.ticket), 'job', job.iteration)));
  results.push(...(await readResults(join(dirname(jobs.root), 'checks', job.workspace, job.ticket), null, job.iteration)));
  return results.sort((a, b) => (a.attempt < b.attempt ? -1 : a.attempt > b.attempt ? 1 : 0));
}

// The results of one iteration of a job directory, current or archived (name: its directory's name,
// as JobStore.listAll gives it), each with its stem (review, gate, last-review, design-review, simplify, skill),
// as jobReviewResults reads them, and the files left out. Never throws.
export function iterationResults(jobs: JobStore, workspace: string, name: string, iteration: number): Promise<StemmedResults> {
  return readStemmed(jobs.iterationDir(workspace, name, iteration), iteration, iteration);
}

// The results of a ticket's Task checks, of every version of its Task file, each with its stem (the
// first 16 hex of the checked text's sha256: its classic record's name), as jobReviewResults reads
// them, and the files left out. Never throws.
export function ticketCheckResults(jobs: JobStore, workspace: string, ticket: string): Promise<StemmedResults> {
  return readStemmed(join(dirname(jobs.root), 'checks', workspace, ticket), null, 0);
}

// The result of the job's command step at attempt that lists the evidence file at path, read back
// as jobReviewResults reads it: a sidecar named for one of the job's iterations up to its own. Each
// step claims its ids apart, so two steps may share one: the result is the one whose evidence holds
// path. Undefined when there is none, or it cannot be read. The evidence GET serves only that file.
export async function jobCommandResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, attempt: string, path: string): Promise<ReviewResult | undefined> {
  if (!ATTEMPT_ID.test(attempt)) {
    return undefined;
  }
  const results = await readResults(jobs.dir(job.workspace, job.ticket), 'job', job.iteration, attempt);
  return results.find((result) => result.evidence.some((entry) => entry.path === path));
}

// The one result of the job's command step at iteration (a safe integer from 1 up to the job's
// iteration) and attempt (an attempt id): the file <stem>-<iteration>.result-<attempt>.json of the
// job's directory, a directory of its own, the file a regular one (readResultBytes: of a single link
// too with evidence), read back by parseResult, its step, iteration and attempt those asked for. With
// evidence: the result with its bytes and their SHA-256. Undefined otherwise, or when it cannot be
// read. Never throws.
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
  } catch { // no directory of its own, a linked or unreadable file, malformed JSON: no such result
    return undefined;
  }
}

// A bound result's reference: its canonical path relative to the job's folder, its attempt, step
// and iteration, and the lowercase SHA-256 of the bytes it was bound with.
export type BoundRef = DeliveryResultRef & { step: ResultStep | DeliveryStep; iteration: number; sha256: string };

// The canonical path, relative to the job's folder, of a step's unified result at an iteration and
// attempt; undefined for a step whose results are not the job's (a Task check).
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

// The unified result a bound reference names, read back: only at its canonical path, through
// directories of their own from the job's folder (no symbolic link), from a regular file opened
// without following a link (readResultBytes: of a single link too with evidence), whose bytes' lowercase SHA-256 is the
// reference's, and which parses as a result of the reference's step, iteration and attempt (a
// delivery step's through readDeliveryResult too). With evidence: the result with its bytes and
// their SHA-256. Undefined otherwise; never throws.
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
  } catch { // a missing, linked or malformed sidecar binds nothing: the caller treats it as invalid
    return undefined;
  }
}

// Whether every directory from the job's folder down to the file at the relative path is one of
// its own (no symbolic link, a directory); throws when one cannot be read.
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

// A last review's published attempt of the iteration, read back as proof (the triage's): only at
// its canonical path iterations/NNN/last-review.result-<attempt>.json (iterationPath), through
// directories of the job's own (as readBoundResult), from a regular file of a single link opened
// without following one (readOwnEvidence), its bytes' SHA-256 the one given (when given) and the
// result parsed from those same bytes a passing last_review of the iteration and attempt. With the
// bytes and their SHA-256; undefined otherwise. Never throws.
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
  } catch { // a missing, linked, hard-linked or malformed sidecar proves nothing: the triage holds
    return undefined;
  }
}
