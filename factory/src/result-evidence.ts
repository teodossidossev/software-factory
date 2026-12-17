// The output evidence of the command steps' results (src/review-results.ts: the workspace's tests,
// the merge check's rounds, the e2e command): the command's combined stdout and stderr as it comes,
// bounded to its last MAX_EVIDENCE_BYTES (OutputTail), cut to its first whole line, cleaned as the
// classic records clean output, redacted as reviewer output is (Redactor.freeText) with each line
// that shows or names a home file replaced by a fixed line (Redactor.maskedLog) and kept as
// evidence/<step>/<attempt>/output.log of the job's directory, mode 0600, beside the attempt's
// result (empty for a test command that printed nothing). Unless the output is withheld whole (Redactor.maskedLog: an environment dump among others), the redaction cannot be built
// or the file cannot be written: then the result says so in omissions, with a fixed reason. The
// write, for every attempt, a log or not: the attempt's id first, claimed by an exclusive mkdir of
// its own folder (a taken id tries a fresh one), the log through a temp file and a rename, then the
// result under that same id (writeResultAt), which never retries under another; a result that
// cannot be written takes its folder with it. An attempt whose folder cannot be claimed (a linked
// or unwritable evidence folder, every try taken) records no result. Nothing here throws to the
// classic code: any failure is logged as one fixed line.
// An e2e attempt also keeps its runner's report (src/e2e-artifacts.ts), sanitized with the same
// redaction (sanitizeArtifacts) after its log, in the same folder and the same way: summary.txt and
// failed-<N>.png (N: the screenshot's position in the runner's manifest) as evidence, its exclusions
// on the result, every file not kept as an omission; a file that cannot be written is one too. An
// e2e attempt of a workflow claim that opts into the E2E comparison keeps that comparison too, as
// baseline-comparison.txt (keepComparison), before its report; the target run's output is never kept.
// The dashboard's capture (saveDashboardScreenshots) keeps its screenshots the same way, as
// dashboard-<N>.png beside its result, but throws on any failure: its caller stops the job. The
// paired screenshots (recordVisualResult) keep theirs as <role>-<index>.png under the checkpoint's
// own attempt id, never another, and throw too, taking back what they wrote.
// The dashboard reads a file back only through evidenceBytes: one its result lists, a regular file
// of at most MAX_EVIDENCE_BYTES (a screenshot: MAX_SCREENSHOT_BYTES) in the attempt's own folder,
// no link on the way.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ownDir } from './decision-settings.js';
import { type E2eArtifacts, MAX_SCREENSHOT_BYTES, PNG_SIGNATURE, sanitizeArtifacts } from './e2e-artifacts.js';
import { comparisonText, type E2eBaselineComparison } from './e2e-baseline-report.js';
import { FactoryError } from './errors.js';
import { Redactor } from './redact.js';
import type { Job, JobStore } from './jobs.js';
import { commandClassic, readCommandAttempt, resultGapLine, resultPath, type ResultSite, writeResultAt } from './review-result-store.js';
import {
  ATTEMPT_ID, attemptId, type CommandStep, COMPARISON_EVIDENCE, DASHBOARD_STEP, dashboardEvidence, dashboardScreenshotsResult, evidenceFolder, pairedDashboardLabels, type ResultEvidence, type ResultOmission,
  type ReviewResult, type Scrub, screenshotEvidence, SUMMARY_EVIDENCE, visualResult,
} from './review-results.js';
import { factoryTokens } from './secrets.js';
import { cleanOutput } from './test-command.js';
import type { VisualCollection } from './visual-artifacts.js';
import { VISUAL_REASONS, VISUAL_ROLES, VISUAL_STEP, type VisualCase, visualEvidence, visualFolder } from './visual-result.js';

// The most of an output a log keeps, and the largest evidence file the dashboard serves, in bytes.
export const MAX_EVIDENCE_BYTES = 256 * 1024;
// The name of an attempt's output log in its folder.
export const EVIDENCE_LOG = 'output.log';
// How many fresh ids a claim tries when an attempt's folder is taken already.
const CLAIM_TRIES = 3;

// The BEGIN and END markers of a private key block: the redaction matches a key from its BEGIN
// marker on (to its END marker, or the text's end), so the lines of a key whose BEGIN marker was
// cut off would pass it. They are read on bytes decoded as latin1 (one character per byte; the
// markers are ASCII) and normalized as cleanOutput normalizes output before the redaction sees it:
// its escape sequences removed, then its NULs (cleanOutput's patterns, in its order).
const KEY_MARKER = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/gu;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/u;
// eslint-disable-next-line no-control-regex
const NORMALIZED_OUT = [/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, /\0/gu];
// The raw bytes before each new chunk read again with it: enough for an escape sequence left
// unfinished at a chunk's end and the longest marker (with sequences inside it) that runs on into
// the next chunk.
const MARKER_CARRY = 256;

// Raw text (latin1) as the markers are read: normalized, and where each normalized character stands
// in the raw text, so a match can be placed among the raw bytes.
function normalized(raw: string): { text: string; rawEnd: (end: number) => number } {
  let text = raw;
  // at[i]: the raw index of the i-th character of text.
  let at = Array.from({ length: raw.length }, (_, index) => index);
  for (const pattern of NORMALIZED_OUT) {
    let kept = '';
    const keptAt: number[] = [];
    let from = 0;
    const keep = (to: number): void => {
      kept += text.slice(from, to);
      for (let index = from; index < to; index += 1) {
        keptAt.push(at[index]!);
      }
    };
    for (const match of text.matchAll(pattern)) {
      keep(match.index);
      from = match.index + match[0].length;
    }
    keep(text.length);
    text = kept;
    at = keptAt;
  }
  // The raw index just after the normalized character before end.
  return { text, rawEnd: (end) => (end === 0 ? 0 : at[end - 1]! + 1) };
}

// Whether a private key is open after carry + fresh (raw latin1), starting from open: each marker
// counts once, in the read where it ends among the fresh bytes (one that ends in the carry was
// counted with the bytes before), and the last one decides (BEGIN opens, END closes).
function keyOpenAfter(carry: string, fresh: string, open: boolean): boolean {
  const read = normalized(carry + fresh);
  let state = open;
  for (const match of read.text.matchAll(KEY_MARKER)) {
    if (read.rawEnd(match.index + match[0].length) > carry.length) {
      state = match[1] === 'BEGIN';
    }
  }
  return state;
}

// The bytes of a tail that starts inside an open key, redacted: from its start to the end of the
// next END marker as [redacted], the rest as it is; all of it when no END marker follows.
function redactOpenKey(bytes: Buffer): Buffer {
  const read = normalized(bytes.toString('latin1'));
  const end = KEY_END.exec(read.text);
  const redacted = Buffer.from('[redacted]', 'utf8');
  return end === null ? redacted : Buffer.concat([redacted, bytes.subarray(read.rawEnd(end.index + end[0].length))]);
}

// The last bytes of a command's output as they come: at most MAX_EVIDENCE_BYTES (and one chunk)
// held at a time; received counts every byte. Of the bytes let go it keeps only whether they leave
// a private key open, and their last MARKER_CARRY bytes.
export class OutputTail {
  readonly #chunks: Buffer[] = [];
  #held = 0;
  // Whether the bytes held start in the middle of a line: the last byte let go was not an LF.
  #midLine = false;
  // Whether the bytes let go end inside a private key (keyOpenAfter), and their last bytes (latin1).
  #keyOpen = false;
  #carry = '';
  received = 0;

  // Takes the next chunk; the oldest chunks go once the rest holds MAX_EVIDENCE_BYTES without them.
  push(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    this.#chunks.push(chunk);
    this.#held += chunk.length;
    this.received += chunk.length;
    while (this.#held - this.#chunks[0]!.length >= MAX_EVIDENCE_BYTES) {
      const gone = this.#chunks.shift()!;
      this.#held -= gone.length;
      this.#midLine = gone.at(-1) !== 0x0a;
      const fresh = gone.toString('latin1');
      this.#keyOpen = keyOpenAfter(this.#carry, fresh, this.#keyOpen);
      this.#carry = (this.#carry + fresh).slice(-MARKER_CARRY);
    }
  }

  // The bytes kept: lastBytes of what is held, then, when a private key is open where they start
  // (keyOpenAfter the bytes let go and what lastBytes left out), redacted to the key's END marker
  // (redactOpenKey). cut: when anything of the output was left out.
  bytes(): { bytes: Buffer; cut: boolean } {
    const held = Buffer.concat(this.#chunks);
    const kept = lastBytes(held, this.#midLine);
    const open = keyOpenAfter(this.#carry, held.subarray(0, held.length - kept.bytes.length).toString('latin1'), this.#keyOpen);
    return { bytes: open ? redactOpenKey(kept.bytes) : kept.bytes, cut: kept.cut || this.received > this.#held };
  }
}

// The last MAX_EVIDENCE_BYTES of bytes. When they start in the middle of a line (the bytes before
// them, or before bytes itself when midLine, do not end with an LF), that partial line goes, up to
// and with its LF, before any redaction sees it (a secret cut there would no longer match); one
// without any LF is all partial line, so nothing is kept. cut: whether anything was left out.
export function lastBytes(bytes: Buffer, midLine = false): { bytes: Buffer; cut: boolean } {
  const over = bytes.length > MAX_EVIDENCE_BYTES;
  const tail = over ? bytes.subarray(bytes.length - MAX_EVIDENCE_BYTES) : bytes;
  if (!(over ? bytes[bytes.length - MAX_EVIDENCE_BYTES - 1] !== 0x0a : midLine)) {
    return { bytes: tail, cut: over };
  }
  return { bytes: tail.subarray(tail.indexOf(0x0a) + 1 || tail.length), cut: true };
}

// The log of an output as kept: its tail cut first (OutputTail.bytes: lastBytes, and the rest of a
// private key the cut began in left out), cleaned (cleanOutput), then redacted with each line that
// shows or names a home file replaced (redactor.maskedLog), and bounded again, since a redaction may
// lengthen it; withheld whole (undefined) when maskedLog withholds the cut text (an environment dump
// among others). cut: whether anything of the output was left out; withheld, only when any: how
// many of the kept lines are replaced ones.
export function logText(output: OutputTail, redactor: Pick<Redactor, 'maskedLog'>): { text: string; cut: boolean; withheld?: number } | undefined {
  const tail = output.bytes();
  const clean = cleanOutput(tail.bytes.toString('utf8'));
  const masked = redactor.maskedLog(clean);
  if (masked === undefined) {
    return undefined;
  }
  const whole = Buffer.from(masked.text, 'utf8');
  const bounded = lastBytes(whole);
  // A bound that left lines out may have left replaced ones out too: only those that start within
  // the bytes kept count, found by where maskedLog put them (masked.at), never by their text, which
  // a line of the output may have too.
  const from = whole.length - bounded.bytes.length;
  let withheld = masked.withheld;
  if (bounded.cut) {
    // masked.at in order, each one's byte offset added up from the one before.
    let bytes = 0;
    let previous = 0;
    withheld = masked.at.filter((at) => {
      bytes += Buffer.byteLength(masked.text.slice(previous, at), 'utf8');
      previous = at;
      return bytes >= from;
    }).length;
  }
  return { text: bounded.bytes.toString('utf8'), cut: tail.cut || bounded.cut, ...(withheld > 0 ? { withheld } : {}) };
}

// Claims a fresh attempt id (from startedAt) for step in the job's directory: its folder
// evidence/<step>/<attempt>/, made with an exclusive mkdir (a taken one tries a fresh id) under
// folders that are each a directory of their own. Returns the id and the folder.
async function claim(jobDir: string, step: CommandStep, startedAt: string): Promise<{ attempt: string; folder: string }> {
  await ownDir(jobDir);
  const stepDir = await ownDir(join(await ownDir(join(jobDir, 'evidence')), step));
  for (let tries = 1; ; tries += 1) {
    const attempt = attemptId(startedAt);
    const folder = join(stepDir, attempt);
    try {
      await mkdir(folder, { mode: 0o700 });
      return { attempt, folder };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= CLAIM_TRIES) {
        throw error;
      }
    }
  }
}

// Writes one evidence file into its claimed folder: a complete temp file (0600, never an existing
// one), then renamed to name; the temp file goes however it ends.
async function writeEvidence(folder: string, name: string, data: string | Buffer): Promise<void> {
  const temp = join(folder, `.${name}.${randomUUID()}.tmp`);
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, join(folder, name));
  } finally {
    await rm(temp, { force: true });
  }
}

// The note of an e2e attempt's summary.
export const SUMMARY_NOTE = 'e2e run summary';

// Keeps an e2e attempt's runner report in its claimed folder (folder, attempt): sanitized with the
// redactor (undefined: none could be built), the summary as SUMMARY_EVIDENCE, each screenshot as
// screenshotEvidence(its position), each listed in files.evidence; the exclusions on files; every
// file not kept, or not written, in files.omissions.
async function keepArtifacts(artifacts: E2eArtifacts, redactor: Redactor | undefined, step: CommandStep, own: { attempt: string; folder: string }, files: CommandFiles): Promise<void> {
  const sanitized = sanitizeArtifacts(artifacts, redactor);
  files.omissions.push(...sanitized.omissions);
  const keep = async (kind: 'summary' | 'screenshot', name: string, data: string | Buffer, note: string): Promise<void> => {
    try {
      await writeEvidence(own.folder, name, data);
      files.evidence.push({ kind, path: `${evidenceFolder(step, own.attempt)}${name}`, note, producer: step, created_at: new Date().toISOString() });
    } catch { // not kept (its temp file is gone): the result says so
      files.omissions.push({ kind, reason: 'write failed' });
    }
  };
  if (sanitized.summary !== undefined) {
    await keep('summary', SUMMARY_EVIDENCE, sanitized.summary, SUMMARY_NOTE);
  }
  for (const shot of sanitized.screenshots) {
    await keep('screenshot', screenshotEvidence(shot.index), shot.png, shot.label);
  }
  if (sanitized.exclusions !== undefined) {
    files.exclusions = sanitized.exclusions;
  }
}

// The note of an e2e attempt's comparison.
export const COMPARISON_NOTE = 'comparison with the frozen delivery target';

// Keeps an e2e attempt's comparison (comparisonText: every label redacted, an ordinal for one
// withheld, all of them without a redactor) in its claimed folder as COMPARISON_EVIDENCE, listed in
// files.evidence; a text past MAX_EVIDENCE_BYTES, or one that cannot be written, is not kept (the
// comparison has no omission: its absence leaves the comparison unproved, which defers any Fix).
async function keepComparison(comparison: E2eBaselineComparison, redactor: Redactor | undefined, own: { attempt: string; folder: string }, files: CommandFiles): Promise<void> {
  const text = comparisonText(comparison, redactor);
  if (Buffer.byteLength(text, 'utf8') > MAX_EVIDENCE_BYTES) {
    return;
  }
  try {
    await writeEvidence(own.folder, COMPARISON_EVIDENCE, text);
    files.evidence.push({ kind: 'comparison', path: `${evidenceFolder('e2e', own.attempt)}${COMPARISON_EVIDENCE}`, note: COMPARISON_NOTE, producer: 'e2e', created_at: new Date().toISOString() });
  } catch { // not kept (its temp file is gone): the comparison stays unproved
    return;
  }
}

// What a log note says it holds, and how many of its lines were withheld (logText's withheld).
const noteOf = (cut: boolean, withheld = 0): string => `${cut
  ? `the last ${MAX_EVIDENCE_BYTES / 1024} KiB of the command's combined stdout and stderr, from its first whole line, redacted`
  : "the command's combined stdout and stderr, redacted"}${withheld === 0 ? '' : `; ${withheld} ${withheld === 1 ? 'line' : 'lines'} withheld: ${withheld === 1 ? 'it names' : 'they name'} a file of the home`}`;

// One attempt of a command step, as its hook knows it once the classic outcome is settled.
export interface CommandAttempt {
  step: CommandStep;
  // The job's directory, and the iteration whose <stem>-<N>.json the result goes beside.
  jobDir: string;
  iteration: number;
  startedAt: string;
  // The command's output as it came; undefined when no command ran (no log, and none is missing).
  output: OutputTail | undefined;
  // An e2e run's report as collected after its sandbox exited (src/e2e-artifacts.ts); undefined when
  // none was collected (another step, a run that never reached its sandbox).
  artifacts?: E2eArtifacts | undefined;
  // An e2e run's comparison with the job's frozen delivery target (src/e2e-baseline-report.ts),
  // kept as COMPARISON_EVIDENCE; undefined for every other run.
  comparison?: E2eBaselineComparison | undefined;
}

// The files of an attempt as kept or why not, and an e2e attempt's exclusions.
export interface CommandFiles {
  evidence: ResultEvidence[];
  omissions: ResultOmission[];
  exclusions?: string[];
}

// What a command step's mapping is given: the redaction (undefined when it could not be built), the
// attempt's id, and its files as kept or why not.
export type CommandMapping = (scrub: Scrub | undefined, attempt: string, files: CommandFiles) => ReviewResult;

// The redaction of a site, as recordResult builds it: the worktree the command ran in, the factory's
// tokens as literal secrets.
const siteRedactor = async (site: ResultSite): Promise<Redactor> => new Redactor({ cwd: site.cwd, secrets: await factoryTokens({ stateDir: site.stateDir }) });

// Records one attempt of a command step: the redaction of its site (site.cwd: where the command
// ran; redactor builds it), the attempt's folder claimed, its log (when the command printed
// anything: kept, or an omission with its reason; a test command that printed nothing: an empty
// log), an e2e run's report (keepArtifacts), then its
// result under the claimed id only.
// Never throws: a failure anywhere (a claim that cannot be made too) is logged as resultGapLine only
// (log), and a result that could not be written takes its claimed folder with it. Returns the
// attempt's id once its result is written; undefined after a logged gap.
export async function recordCommandResult(site: ResultSite, attempt: CommandAttempt, make: CommandMapping, options: { log?: (line: string) => void; redactor?: (site: ResultSite) => Promise<Redactor> } = {}): Promise<string | undefined> {
  const { step, jobDir, iteration, startedAt, output } = attempt;
  const classic = commandClassic(jobDir, step, iteration);
  const log = options.log ?? ((line: string) => console.error(line));
  let claimed: { attempt: string; folder: string } | undefined;
  try {
    let redactor: Redactor | undefined;
    try {
      redactor = await (options.redactor ?? siteRedactor)(site);
    } catch { // no redaction: no reason and no log is kept, the omission says why
      redactor = undefined;
    }
    // The attempt's id first, claimed by its folder, whatever the attempt keeps in it; a claim that
    // cannot be made (a linked or unwritable evidence folder, every try taken) records nothing.
    const own = await claim(jobDir, step, startedAt);
    claimed = own;
    const files: CommandFiles = { evidence: [], omissions: [] };
    // A test command that ran and printed nothing keeps an empty log: its run's only evidence, which
    // the workflow's quality floor cites (an e2e run has its runner's summary; the others keep none).
    const silent = output !== undefined && output.received === 0;
    const kept = redactor === undefined || output === undefined ? undefined
      : silent ? (step === 'tests' ? { text: '', cut: false } : undefined) : logText(output, redactor);
    if (redactor === undefined) {
      files.omissions.push({ kind: 'log', reason: 'redaction unavailable' });
    } else if (output !== undefined && output.received > 0 && kept === undefined) {
      files.omissions.push({ kind: 'log', reason: 'output withheld' });
    } else if (kept !== undefined) {
      try {
        await writeEvidence(own.folder, EVIDENCE_LOG, kept.text);
        files.evidence.push({ kind: 'log', path: `${evidenceFolder(step, own.attempt)}${EVIDENCE_LOG}`, note: noteOf(kept.cut, kept.withheld), producer: step, created_at: new Date().toISOString() });
      } catch { // the log could not be kept (its temp file is gone): the result says so, under the claimed id
        files.omissions.push({ kind: 'log', reason: 'write failed' });
      }
    }
    if (attempt.comparison !== undefined && step === 'e2e') {
      await keepComparison(attempt.comparison, redactor, own, files);
    }
    if (attempt.artifacts !== undefined) {
      await keepArtifacts(attempt.artifacts, redactor, step, own, files);
    }
    await writeResultAt(classic, make(redactor, own.attempt, files));
    return own.attempt;
  } catch { // the shadow record only: its folder goes, the gap is logged, the classic outcome is untouched
    if (claimed !== undefined) {
      await rm(claimed.folder, { recursive: true, force: true }).catch(() => undefined);
    }
    log(resultGapLine(site, step));
    return undefined;
  }
}

// The most bytes one attempt of the dashboard's capture keeps (each screenshot: MAX_SCREENSHOT_BYTES).
export const MAX_DASHBOARD_ATTEMPT_BYTES = 8 * 1024 * 1024;

// One screenshot of the dashboard's capture: its label (DASHBOARD_NOTE: "#board [light]") and its PNG.
export interface DashboardShot {
  label: string;
  png: Buffer;
}

// Why a set of screenshots cannot be kept as the capture of expected (the labels in their order),
// or undefined: every expected label once, a page and a theme each (DASHBOARD_NOTE), in pairs of
// one page light then dark (pairedDashboardLabels), exactly one screenshot of each and none else,
// each a PNG (PNG_SIGNATURE) of at most MAX_SCREENSHOT_BYTES, all of them together at most
// MAX_DASHBOARD_ATTEMPT_BYTES.
function unkeptShots(expected: readonly string[], shots: readonly DashboardShot[]): string | undefined {
  if (!pairedDashboardLabels(expected)) {
    return 'the expected pages and themes are not a set of page and theme labels';
  }
  const labels = shots.map((shot) => shot.label);
  if (new Set(labels).size !== labels.length || labels.length !== expected.length || expected.some((label) => !labels.includes(label))) {
    return `the screenshots are not exactly one of each expected page and theme (${expected.length} expected, ${labels.length} taken)`;
  }
  const bad = shots.find((shot) => shot.png.length <= PNG_SIGNATURE.length || !shot.png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE));
  if (bad !== undefined) {
    return `the screenshot of ${bad.label} is not a PNG`;
  }
  const large = shots.find((shot) => shot.png.length > MAX_SCREENSHOT_BYTES);
  if (large !== undefined) {
    return `the screenshot of ${large.label} is over ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MiB`;
  }
  if (shots.reduce((sum, shot) => sum + shot.png.length, 0) > MAX_DASHBOARD_ATTEMPT_BYTES) {
    return `the screenshots are over ${MAX_DASHBOARD_ATTEMPT_BYTES / 1024 / 1024} MiB together`;
  }
  return undefined;
}

// Keeps the dashboard's capture of the job's iteration (jobDir: the job's directory) as one attempt
// that started at startedAt, and returns its result: the shots checked against expected first
// (unkeptShots), the attempt's folder claimed (claim), each shot written as dashboard-<N>.png in the
// order of expected (writeEvidence, the note its label), every file read back through evidenceBytes
// and compared byte for byte with the folder holding exactly those files, and only then the result
// published with expected as its dashboard_expected_labels, in the same file (writeResultAt, linked
// into place once: nothing replaces it). Throws
// dashboard_screenshots_missing with the reason when the shots cannot be kept, and whatever the
// claim, a write or the publication threw otherwise; after the claim, the folder goes with it.
export async function saveDashboardScreenshots(jobDir: string, iteration: number, startedAt: string, expected: readonly string[], shots: readonly DashboardShot[]): Promise<ReviewResult> {
  const reason = unkeptShots(expected, shots);
  if (reason !== undefined) {
    throw new FactoryError('dashboard_screenshots_missing', `The dashboard screenshots cannot be kept: ${reason}.`);
  }
  const own = await claim(jobDir, DASHBOARD_STEP, startedAt);
  try {
    const byLabel = new Map(shots.map((shot) => [shot.label, shot.png]));
    const evidence: ResultEvidence[] = [];
    for (const [index, label] of expected.entries()) {
      const name = dashboardEvidence(index + 1);
      await writeEvidence(own.folder, name, byLabel.get(label)!);
      evidence.push({ kind: 'screenshot', path: `${evidenceFolder(DASHBOARD_STEP, own.attempt)}${name}`, note: label, producer: DASHBOARD_STEP, created_at: new Date().toISOString() });
    }
    const result = dashboardScreenshotsResult(iteration, evidence, { startedAt, endedAt: new Date().toISOString() }, own.attempt, expected);
    const names = (await readdir(own.folder)).sort();
    const listed = evidence.map((entry) => entry.path.slice(entry.path.lastIndexOf('/') + 1)).sort();
    if (names.join('\n') !== listed.join('\n')) {
      throw new FactoryError('dashboard_screenshots_missing', 'The dashboard screenshots cannot be kept: their folder holds other files than the screenshots.');
    }
    for (const entry of evidence) {
      const read = await evidenceBytes(jobDir, result, entry.path);
      if (read === undefined || !read.equals(byLabel.get(entry.note)!)) {
        throw new FactoryError('dashboard_screenshots_missing', `The dashboard screenshots cannot be kept: the screenshot of ${entry.note} does not read back as written.`);
      }
    }
    await writeResultAt(commandClassic(jobDir, DASHBOARD_STEP, iteration), result);
    return result;
  } catch (error) {
    await rm(own.folder, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

// Publishes the paired screenshots of the job's iteration as the checkpoint's own attempt (attempt,
// begun at startedAt; src/visual-result.ts): with PNGs to keep, its folder evidence/visual/<attempt>/
// claimed exclusively (one mkdir, never another id; every folder on the way one of its own), each
// PNG written as <role>-<index>.png noted by its role; then the result (pass for a complete
// collection, else needs_human with its reason, VISUAL_REASONS.incomplete when it gives none),
// published once under that attempt (writeResultAt), read back through readCommandAttempt as exactly
// the bytes written, each PNG through evidenceBytes as written, the folder holding those files alone.
// Returns the result and the SHA-256 of its bytes. Throws whatever failed; after the claim, the
// folder and a result file this call linked go with it (nothing it does not own is removed).
export async function recordVisualResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, attempt: string, startedAt: string, compared: { target_commit: string | null; change_tree: string | null }, collection: Pick<VisualCollection, 'complete' | 'profile_sha256' | 'cases' | 'reason' | 'omissions'>): Promise<{ result: ReviewResult; sha256: string }> {
  if (!ATTEMPT_ID.test(attempt)) {
    throw new FactoryError('invalid_input', 'A visual result needs its attempt id.');
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const pngs = (collection.cases ?? []).flatMap((entry) => VISUAL_ROLES.filter((role) => entry.pngs[role] !== undefined).map((role) => ({ name: visualEvidence(role, entry.index), role, png: entry.pngs[role]! })));
  let folder: string | undefined;
  let linked: string | undefined;
  try {
    if (pngs.length > 0) {
      const stepDir = await ownDir(join(await ownDir(join(await ownDir(jobDir), 'evidence')), VISUAL_STEP));
      await mkdir(join(stepDir, attempt), { mode: 0o700 });
      folder = join(stepDir, attempt);
    }
    const evidence: ResultEvidence[] = [];
    for (const { name, role, png } of pngs) {
      await writeEvidence(folder!, name, png);
      evidence.push({ kind: 'screenshot', path: `${visualFolder(attempt)}${name}`, note: role, producer: VISUAL_STEP, created_at: new Date().toISOString() });
    }
    const cases = collection.cases === null ? null : collection.cases.map((entry): VisualCase => ({
      index: entry.index, id: entry.id, label: entry.label, status: entry.status, side: entry.side, reason: entry.reason,
      files: Object.fromEntries(VISUAL_ROLES.filter((role) => entry.pngs[role] !== undefined).map((role) => [role, `${visualFolder(attempt)}${visualEvidence(role, entry.index)}`])),
    }));
    const visual = { target_commit: compared.target_commit, change_tree: compared.change_tree, profile_sha256: collection.profile_sha256, cases };
    const result = collection.complete ? visualResult(job.iteration, 'pass', null, visual, { evidence, omissions: collection.omissions }, { startedAt, endedAt: new Date().toISOString() }, attempt)
      : visualResult(job.iteration, 'needs_human', collection.reason ?? VISUAL_REASONS.incomplete, visual, { evidence, omissions: collection.omissions }, { startedAt, endedAt: new Date().toISOString() }, attempt);
    const classic = commandClassic(jobDir, VISUAL_STEP, job.iteration);
    await writeResultAt(classic, result);
    linked = resultPath(classic, attempt);
    const read = await readCommandAttempt(jobs, job, VISUAL_STEP, job.iteration, attempt, { evidence: true });
    if (read === undefined || !read.bytes.equals(Buffer.from(`${JSON.stringify(result, null, 2)}\n`))) {
      throw new FactoryError('visual_unsaved', 'The visual result does not read back as written.');
    }
    if (folder !== undefined) {
      const names = (await readdir(folder)).sort();
      if (names.join('\n') !== pngs.map((each) => each.name).sort().join('\n')) {
        throw new FactoryError('visual_unsaved', 'The visual evidence folder holds other files than its screenshots.');
      }
    }
    for (const { name, png } of pngs) {
      const back = await evidenceBytes(jobDir, read.result, `${visualFolder(attempt)}${name}`);
      if (back === undefined || !back.equals(png)) {
        throw new FactoryError('visual_unsaved', 'A visual screenshot does not read back as written.');
      }
    }
    return { result: read.result, sha256: read.sha256 };
  } catch (error) {
    if (linked !== undefined) {
      await rm(linked, { force: true }).catch(() => undefined);
    }
    if (folder !== undefined) {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

// Whether path is a directory of its own: not a symbolic link, a directory.
async function isOwnDirectory(path: string): Promise<boolean> {
  const found = await lstat(path).catch(() => undefined);
  return found !== undefined && !found.isSymbolicLink() && found.isDirectory();
}

// The largest evidence file of a kind the dashboard serves, in bytes: a screenshot's
// MAX_SCREENSHOT_BYTES, every other's MAX_EVIDENCE_BYTES.
export const evidenceLimit = (kind: ResultEvidence['kind']): number => (kind === 'screenshot' ? MAX_SCREENSHOT_BYTES : MAX_EVIDENCE_BYTES);

// The bytes of an evidence file the result lists at path (relative to the job's directory jobDir):
// the job's directory, evidence, the step's and the attempt's folders each a directory of its own,
// the file itself a regular file of a single link directly in the attempt's folder, of at most the limit of the kind
// of the result's first entry at path (evidenceLimit), opened without following a link and measured
// again once open. Undefined otherwise, or when it cannot be read.
export async function evidenceBytes(jobDir: string, result: ReviewResult, path: string): Promise<Buffer | undefined> {
  const folder = evidenceFolder(result.step, result.attempt);
  const name = path.slice(folder.length);
  const entry = result.evidence.find((each) => each.path === path);
  if (entry === undefined || !path.startsWith(folder) || name === '' || name.includes('/') || name.startsWith('.')) {
    return undefined;
  }
  const limit = evidenceLimit(entry.kind);
  const dirs = [jobDir, join(jobDir, 'evidence'), join(jobDir, 'evidence', result.step), join(jobDir, 'evidence', result.step, result.attempt)];
  for (const dir of dirs) {
    if (!(await isOwnDirectory(dir))) {
      return undefined;
    }
  }
  const file = join(dirs.at(-1)!, name);
  const found = await lstat(file).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.size > limit) {
    return undefined;
  }
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch { // gone, or a link since the lstat: nothing to serve
    return undefined;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== found.ino || opened.dev !== found.dev || opened.size > limit) {
      return undefined;
    }
    const buffer = Buffer.alloc(limit + 1);
    let read = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0 || read + bytesRead >= buffer.length) {
        read += bytesRead;
        break;
      }
      read += bytesRead;
    }
    return read > limit ? undefined : buffer.subarray(0, read);
  } catch { // a read that failed: nothing to serve
    return undefined;
  } finally {
    await handle.close();
  }
}
