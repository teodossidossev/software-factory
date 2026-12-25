// The e2e runner's reporter contract (src/e2e-command.ts): each run of the e2e command gets a
// fresh private folder of its own, E2E_ARTIFACT_DIR, the only writable place of the run directory,
// into which the runner may write, before it exits, three optional UTF-8 files: summary.txt (the
// run's summary as plain text), screenshots.json (an array of at most MAX_ARTIFACT_ENTRIES objects
// { spec, file }: a failed spec and the basename of its PNG in the same folder) and exclusions.json
// (an array of at most MAX_ARTIFACT_ENTRIES spec identifiers, the known failures the run skipped).
// Once the sandbox has exited, collectArtifacts reads only those three files and the PNGs declared,
// each a regular file directly in the folder (no link, opened without following one, measured again
// on its descriptor), within its own bound and the attempt's MAX_ARTIFACT_TOTAL_BYTES; a file that
// is not kept is one omission with a fixed reason, and the files that are valid on their own are
// kept. sanitizeArtifacts then applies the output withholding and redaction of the logs
// (src/result-evidence.ts) to the summary, the spec labels and the exclusions, before anything is
// stored; a PNG's bytes are kept exactly as read. Nothing else of the folder (videos among them) is
// ever read, but the state: a file the command may leave for the job's next e2e run (STATE_FILE), any
// bytes, seeded before the command starts (seedState) and read apart from the report (readState)
// after a run that may leave one (mayLeaveState). It is no part of the report: nothing of it is
// evidence.
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import type { Redactor } from './redact.js';
import type { ResultOmission } from './review-results.js';
import { cleanOutput, type TestsRecord } from './test-command.js';

// The variable that names the folder in the sandbox.
export const E2E_ARTIFACT_ENV = 'E2E_ARTIFACT_DIR';
// The folder's name in the run directory.
export const ARTIFACT_FOLDER = 'artifacts';
// The three files the runner may write.
export const SUMMARY_FILE = 'summary.txt';
export const SCREENSHOTS_FILE = 'screenshots.json';
export const EXCLUSIONS_FILE = 'exclusions.json';
// The bounds: a text file (before and after redaction), a PNG, and everything read of one attempt
// (the manifests included) and kept of it.
export const MAX_ARTIFACT_TEXT_BYTES = 256 * 1024;
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_ARTIFACT_TOTAL_BYTES = 8 * 1024 * 1024;
// The entries of each array at most, and the characters of a spec identifier at most.
export const MAX_ARTIFACT_ENTRIES = 50;
export const MAX_SPEC_CHARS = 500;
// A screenshot's file: 1 to 64 ASCII letters, digits, underscores or hyphens, the first a letter or
// digit, then .png.
export const SCREENSHOT_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.png$/u;
// The first eight bytes of every PNG.
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The spec report a run of a workflow claim whose e2e command opts into the E2E comparison may
// leave beside the three files (src/e2e-baseline-report.ts parses it), and its bound in bytes.
export const SPEC_RESULTS_FILE = 'spec-results.json';
export const MAX_SPEC_REPORT_BYTES = 256 * 1024;

// The state's name in the folder, and its bound in bytes, which counts apart from
// MAX_ARTIFACT_TOTAL_BYTES.
export const STATE_FILE = 'state';
export const MAX_STATE_BYTES = 256 * 1024;

// The spec report as read: its bytes, why it could not be read (a link, a file of more than one
// link or not regular: unsafe path; past its bound: too large; unreadable: invalid), or absent.
export type SpecReportRead = { bytes: Buffer } | { reason: ResultOmission['reason'] } | { absent: true };

// What collectArtifacts read of a run, before any redaction: the summary's text, each declared
// screenshot that is valid on its own (index: its 1-based position in screenshots.json; spec: its
// label as written), the exclusions, and an omission for each file not kept. specReport: only when
// the caller asked for the spec report (collectArtifacts' specReport); it never adds an omission.
export interface E2eArtifacts {
  summary?: string;
  screenshots: Array<{ index: number; spec: string; png: Buffer }>;
  exclusions?: string[];
  omissions: ResultOmission[];
  specReport?: SpecReportRead;
}

// What sanitizeArtifacts leaves to store: the summary and each label redacted, the exclusions
// redacted, the PNG bytes as read, and every omission (collectArtifacts' first).
export interface SanitizedArtifacts {
  summary?: string;
  screenshots: Array<{ index: number; label: string; png: Buffer }>;
  exclusions?: string[];
  omissions: ResultOmission[];
}

// The snapshot of a run whose folder could not be set up: the run went on without the variable.
export const SETUP_FAILED: E2eArtifacts = { screenshots: [], omissions: [{ kind: 'artifacts', reason: 'write failed' }] };

// Makes the run's artifact folder: a private (0700) child of the run directory dir, never one that
// exists already. Its path, or undefined when it cannot be made.
export async function makeArtifactFolder(dir: string): Promise<string | undefined> {
  const folder = join(dir, ARTIFACT_FOLDER);
  try {
    await mkdir(folder, { mode: 0o700 });
    await chmod(folder, 0o700);
    return folder;
  } catch { // no folder, whatever the reason: the run goes on without it, and the result says so
    return undefined;
  }
}

// Removes the artifact folder and all the run left in it, however it left it: each directory (never
// a link) made searchable and writable for its owner first, so a folder the runner made unreadable
// goes too. A folder that cannot be opened up or listed throws at once; otherwise every entry in it
// is tried, and the first entry's failure is thrown before the folder itself is removed.
export async function removeArtifactFolder(path: string): Promise<void> {
  const found = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (found === undefined) {
    return;
  }
  if (!found.isDirectory()) {
    await unlink(path);
    return;
  }
  await chmod(path, 0o700);
  let failure: unknown;
  for (const name of await readdir(path)) {
    await removeArtifactFolder(join(path, name)).catch((error: unknown) => (failure ??= error));
  }
  if (failure !== undefined) {
    throw failure;
  }
  await rmdir(path);
}

type Reason = ResultOmission['reason'];
// A file read: its bytes, or why it is not kept; absent: no such file.
type Read = { bytes: Buffer } | { reason: Reason } | { absent: true };

// The bytes read so far of an attempt, against MAX_ARTIFACT_TOTAL_BYTES.
interface Budget {
  used: number;
}

// Reads the file name directly in folder: a regular file, not a link (by lstat, then opened without
// following one and non-blocking, and the same file again on its descriptor), of at most limit bytes
// and at most what is left of the budget, measured on the descriptor and while reading. A link or
// anything but a regular file is an unsafe path; past either bound too large; an unreadable one
// invalid. What is kept counts toward the budget. singleLink: a file of more than one link (a hard
// link to a file elsewhere) is an unsafe path too.
async function readBounded(folder: string, name: string, limit: number, budget: Budget, singleLink = false): Promise<Read> {
  const path = join(folder, name);
  let found;
  try {
    found = await lstat(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { absent: true } : { reason: 'invalid' };
  }
  if (!found.isFile()) {
    return { reason: 'unsafe path' };
  }
  const left = MAX_ARTIFACT_TOTAL_BYTES - budget.used;
  const bound = Math.min(limit, left);
  if (found.size > bound) {
    return { reason: 'too large' };
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ELOOP' ? { reason: 'unsafe path' } : { reason: 'invalid' };
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== found.ino || opened.dev !== found.dev || (singleLink && opened.nlink !== 1)) {
      return { reason: 'unsafe path' };
    }
    if (opened.size > bound) {
      return { reason: 'too large' };
    }
    const buffer = Buffer.alloc(bound + 1);
    let read = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      read += bytesRead;
      if (bytesRead === 0 || read >= buffer.length) {
        break;
      }
    }
    if (read > bound) {
      return { reason: 'too large' };
    }
    budget.used += read;
    return { bytes: buffer.subarray(0, read) };
  } catch { // a file that cannot be read is not a valid one, whoever left it
    return { reason: 'invalid' };
  } finally {
    await handle.close();
  }
}

// A state as read: its bytes, why it is refused, or absent.
export type StateRead = Read;

// Reads the state name directly in folder (the artifact folder's, or the job's own copy in its
// directory): any bytes of a regular file of a single link within MAX_STATE_BYTES (readBounded, with
// a budget of its own). A folder that is not a directory of its own is an unsafe path. Never throws: a
// file whose descriptor cannot be closed is invalid, as an unreadable one is.
export async function readState(folder: string, name = STATE_FILE): Promise<StateRead> {
  const own = await lstat(folder).catch(() => undefined);
  if (own?.isDirectory() !== true) {
    return { reason: 'unsafe path' };
  }
  try {
    return await readBounded(folder, name, MAX_STATE_BYTES, { used: 0 }, true);
  } catch { // readBounded's only failure, its descriptor's close: a refused state, never a failed run
    return { reason: 'invalid' };
  }
}

// Puts the job's state into a run's fresh artifact folder, whole or (when it throws) not at all.
export const seedState = (folder: string, bytes: Buffer): Promise<void> => writeFileAtomic(join(folder, STATE_FILE), bytes);

// Whether a run may leave a state: it passed, or its command failed with an exit code from 1 to 127
// of its own: no timeout, no recorded reason (a changed watched path, Node's heap limit) and no typed
// stop.
export function mayLeaveState(record: Pick<TestsRecord, 'outcome' | 'exit_code' | 'timed_out' | 'reason' | 'stop_code'>): boolean {
  const { outcome, exit_code: code } = record;
  return outcome === 'passed'
    || (outcome === 'failed' && code !== null && code >= 1 && code <= 127 && !record.timed_out && record.reason === undefined && record.stop_code === undefined);
}

// Bytes as UTF-8 text, or undefined when they are not valid UTF-8.
function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { // the decoder's only failure: bytes that are not UTF-8
    return undefined;
  }
}

// A JSON file's value, or undefined when it is not valid UTF-8 or not JSON.
function json(bytes: Buffer): { value: unknown } | undefined {
  const text = utf8(bytes);
  if (text === undefined) {
    return undefined;
  }
  try {
    return { value: JSON.parse(text) as unknown };
  } catch { // the parser's only failure: text that is not JSON
    return undefined;
  }
}

// A spec identifier as the contract takes it: a string of at most MAX_SPEC_CHARS characters.
const isSpec = (value: unknown): value is string => typeof value === 'string' && [...value].length <= MAX_SPEC_CHARS;

// A declared file that names a place rather than a basename: absolute, climbing, or in a folder.
const leadsAway = (file: string): boolean => file.includes('/') || file === '.' || file === '..';

// Collects the report a runner left in folder, once its sandbox has exited: the summary, the
// exclusions, the screenshots' manifest and then each PNG it declares, in its order, each read
// within its bounds (readBounded) and validated; one omission per file not kept (a screenshot's
// carries no label), every file valid on its own kept. A folder that is not a directory of its own
// any more is one artifacts omission. With specReport (a workflow claim that opts into the E2E
// comparison), the spec report is read first, as a file of a single link within
// MAX_SPEC_REPORT_BYTES and the attempt's budget, into specReport (unsafe path when the folder is
// not a directory of its own); without it nothing of that file is read and specReport stays absent.
// Never throws.
export async function collectArtifacts(folder: string, options: { specReport?: boolean } = {}): Promise<E2eArtifacts> {
  const collected: E2eArtifacts = { screenshots: [], omissions: [] };
  const omit = (kind: ResultOmission['kind'], reason: Reason): void => {
    collected.omissions.push({ kind, reason });
  };
  try {
    const own = await lstat(folder).catch(() => undefined);
    if (own === undefined || !own.isDirectory()) {
      omit('artifacts', 'unsafe path');
      if (options.specReport === true) {
        collected.specReport = { reason: 'unsafe path' };
      }
      return collected;
    }
    const budget: Budget = { used: 0 };
    if (options.specReport === true) {
      collected.specReport = await readBounded(folder, SPEC_RESULTS_FILE, MAX_SPEC_REPORT_BYTES, budget, true);
    }
    const summary = await readBounded(folder, SUMMARY_FILE, MAX_ARTIFACT_TEXT_BYTES, budget);
    if ('reason' in summary) {
      omit('summary', summary.reason);
    } else if ('bytes' in summary) {
      const text = utf8(summary.bytes);
      if (text === undefined) {
        omit('summary', 'invalid');
      } else {
        collected.summary = text;
      }
    }
    const exclusions = await readBounded(folder, EXCLUSIONS_FILE, MAX_ARTIFACT_TEXT_BYTES, budget);
    if ('reason' in exclusions) {
      omit('exclusions', exclusions.reason);
    } else if ('bytes' in exclusions) {
      const parsed = json(exclusions.bytes);
      if (parsed === undefined || !Array.isArray(parsed.value) || parsed.value.length > MAX_ARTIFACT_ENTRIES || !parsed.value.every(isSpec)) {
        omit('exclusions', 'invalid');
      } else {
        collected.exclusions = parsed.value as string[];
      }
    }
    const manifest = await readBounded(folder, SCREENSHOTS_FILE, MAX_ARTIFACT_TEXT_BYTES, budget);
    if ('reason' in manifest) {
      omit('screenshot', manifest.reason);
    } else if ('bytes' in manifest) {
      const parsed = json(manifest.bytes);
      if (parsed === undefined || !Array.isArray(parsed.value) || parsed.value.length > MAX_ARTIFACT_ENTRIES) {
        omit('screenshot', 'invalid');
      } else {
        await collectScreenshots(folder, parsed.value, budget, collected, omit);
      }
    }
  } catch { // nothing here throws on purpose; a folder that went wrong otherwise is one omission
    omit('artifacts', 'invalid');
  }
  return collected;
}

// Each entry of the screenshots' manifest in its order: a { spec, file } of strings, the spec an
// identifier, the file a basename (SCREENSHOT_FILE) not declared before, naming a PNG that exists
// in the folder, within its bounds, with the PNG signature first.
async function collectScreenshots(folder: string, entries: unknown[], budget: Budget, collected: E2eArtifacts, omit: (kind: ResultOmission['kind'], reason: Reason) => void): Promise<void> {
  const declared = new Set<string>();
  for (const [position, entry] of entries.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      omit('screenshot', 'invalid');
      continue;
    }
    const { spec, file } = entry as Record<string, unknown>;
    if (!isSpec(spec) || typeof file !== 'string') {
      omit('screenshot', 'invalid');
      continue;
    }
    if (leadsAway(file)) {
      omit('screenshot', 'unsafe path');
      continue;
    }
    if (!SCREENSHOT_FILE.test(file) || declared.has(file)) {
      omit('screenshot', 'invalid');
      continue;
    }
    declared.add(file);
    const png = await readBounded(folder, file, MAX_SCREENSHOT_BYTES, budget);
    if ('absent' in png) {
      omit('screenshot', 'invalid');
    } else if ('reason' in png) {
      omit('screenshot', png.reason);
    } else if (png.bytes.length < PNG_SIGNATURE.length || !png.bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      omit('screenshot', 'invalid');
    } else {
      collected.screenshots.push({ index: position + 1, spec, png: png.bytes });
    }
  }
}

// The report as stored: without a redaction (redactor undefined) nothing of the summary, the
// screenshots or the exclusions is kept, each with that omission. Otherwise the summary and each
// spec label and exclusion cleaned as a log is (cleanOutput), then withheld whole where the redactor
// would withhold it (a withheld label drops its screenshot, a withheld exclusion the whole list),
// else redacted (freeText); a summary past MAX_ARTIFACT_TEXT_BYTES after its redaction is too large,
// never cut; and what is kept (the summary first, then each PNG in order) stays within
// MAX_ARTIFACT_TOTAL_BYTES, a PNG past it too large.
export function sanitizeArtifacts(artifacts: E2eArtifacts, redactor: Pick<Redactor, 'freeText' | 'withholds'> | undefined): SanitizedArtifacts {
  const omissions = [...artifacts.omissions];
  const kept: SanitizedArtifacts = { screenshots: [], omissions };
  if (redactor === undefined) {
    if (artifacts.summary !== undefined) {
      omissions.push({ kind: 'summary', reason: 'redaction unavailable' });
    }
    omissions.push(...artifacts.screenshots.map((): ResultOmission => ({ kind: 'screenshot', reason: 'redaction unavailable' })));
    if (artifacts.exclusions !== undefined) {
      omissions.push({ kind: 'exclusions', reason: 'redaction unavailable' });
    }
    return kept;
  }
  let retained = 0;
  if (artifacts.summary !== undefined) {
    const clean = cleanOutput(artifacts.summary);
    if (redactor.withholds(clean)) {
      omissions.push({ kind: 'summary', reason: 'output withheld' });
    } else {
      const text = redactor.freeText(clean);
      const bytes = Buffer.byteLength(text);
      if (bytes > MAX_ARTIFACT_TEXT_BYTES) {
        omissions.push({ kind: 'summary', reason: 'too large' });
      } else {
        kept.summary = text;
        retained += bytes;
      }
    }
  }
  for (const shot of artifacts.screenshots) {
    const clean = cleanOutput(shot.spec);
    if (redactor.withholds(clean)) {
      omissions.push({ kind: 'screenshot', reason: 'output withheld' });
    } else if (retained + shot.png.length > MAX_ARTIFACT_TOTAL_BYTES) {
      omissions.push({ kind: 'screenshot', reason: 'too large' });
    } else {
      kept.screenshots.push({ index: shot.index, label: redactor.freeText(clean), png: shot.png });
      retained += shot.png.length;
    }
  }
  if (artifacts.exclusions !== undefined) {
    const clean = artifacts.exclusions.map(cleanOutput);
    if (clean.some((spec) => redactor.withholds(spec))) {
      omissions.push({ kind: 'exclusions', reason: 'output withheld' });
    } else {
      kept.exclusions = clean.map((spec) => redactor.freeText(spec));
    }
  }
  return kept;
}
