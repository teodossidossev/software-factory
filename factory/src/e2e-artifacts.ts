// E2E_ARTIFACT_DIR names the run directory's only writable child when setup succeeds.
// The command can leave UTF-8 reports there. summary.txt is plain text. screenshots.json lists
// { spec, file } rows with PNG basenames. exclusions.json lists skipped known failures by ID.
// Collect after the sandbox exits. Redact text before storage. PNG bytes are kept verbatim.
// The optional state file carries bytes between runs of the same job, outside the report.
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import type { Redactor } from './redact.js';
import type { ResultOmission } from './review-results.js';
import { cleanOutput, type TestsRecord } from './test-command.js';

export const E2E_ARTIFACT_ENV = 'E2E_ARTIFACT_DIR';
export const ARTIFACT_FOLDER = 'artifacts';
export const SUMMARY_FILE = 'summary.txt';
export const SCREENSHOTS_FILE = 'screenshots.json';
export const EXCLUSIONS_FILE = 'exclusions.json';
export const MAX_ARTIFACT_TEXT_BYTES = 256 * 1024;
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_ARTIFACT_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACT_ENTRIES = 50;
export const MAX_SPEC_CHARS = 500;
export const SCREENSHOT_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.png$/u;
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Commands that opt into the frozen-target comparison can supply this additional report.
export const SPEC_RESULTS_FILE = 'spec-results.json';
export const MAX_SPEC_REPORT_BYTES = 256 * 1024;

// State has its own byte limit outside the report budget.
export const STATE_FILE = 'state';
export const MAX_STATE_BYTES = 256 * 1024;

export type SpecReportRead = { bytes: Buffer } | { reason: ResultOmission['reason'] } | { absent: true };

export interface E2eArtifacts {
  summary?: string;
  screenshots: Array<{ index: number; spec: string; png: Buffer }>;
  exclusions?: string[];
  omissions: ResultOmission[];
  // A rejected spec report carries its own reason here for the comparison.
  specReport?: SpecReportRead;
}

export interface SanitizedArtifacts {
  summary?: string;
  screenshots: Array<{ index: number; label: string; png: Buffer }>;
  exclusions?: string[];
  omissions: ResultOmission[];
}

export const SETUP_FAILED: E2eArtifacts = { screenshots: [], omissions: [{ kind: 'artifacts', reason: 'write failed' }] };

export async function makeArtifactFolder(dir: string): Promise<string | undefined> {
  const folder = join(dir, ARTIFACT_FOLDER);
  try {
    await mkdir(folder, { mode: 0o700 });
    await chmod(folder, 0o700);
    return folder;
  } catch { // If creation or chmod fails, omit E2E_ARTIFACT_DIR and carry on.
    return undefined;
  }
}

// Restore access to each directory before listing it, so unreadable artifacts can be removed.
// Try every entry before reporting the first failure.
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
type Read = { bytes: Buffer } | { reason: Reason } | { absent: true };

interface Budget {
  used: number;
}

// Pass a basename. A path can change between lstat and open, so verify the opened inode
// and device. Open without following links or blocking on a substituted FIFO. Count every
// successful read against the budget, even if the caller later rejects the bytes.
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
    // State and spec reports reject hard links because the file could also live outside the folder.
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
  } catch { // A stat or read failure makes the artifact invalid.
    return { reason: 'invalid' };
  } finally {
    await handle.close();
  }
}

export type StateRead = Read;

// Pass a basename. State accepts any bytes from a regular file with one link.
// Never throws. A failed descriptor close makes the state invalid.
export async function readState(folder: string, name = STATE_FILE): Promise<StateRead> {
  const own = await lstat(folder).catch(() => undefined);
  if (own?.isDirectory() !== true) {
    return { reason: 'unsafe path' };
  }
  try {
    return await readBounded(folder, name, MAX_STATE_BYTES, { used: 0 }, true);
  } catch { // A descriptor close failure makes the state invalid.
    return { reason: 'invalid' };
  }
}

// Seed the state by atomic replacement so the command cannot see a partial file.
export const seedState = (folder: string, bytes: Buffer): Promise<void> => writeFileAtomic(join(folder, STATE_FILE), bytes);

// State can carry over after success or an exit from 1 to 127 with no timeout, reason or stop.
export function mayLeaveState(record: Pick<TestsRecord, 'outcome' | 'exit_code' | 'timed_out' | 'reason' | 'stop_code'>): boolean {
  const { outcome, exit_code: code } = record;
  return outcome === 'passed'
    || (outcome === 'failed' && code !== null && code >= 1 && code <= 127 && !record.timed_out && record.reason === undefined && record.stop_code === undefined);
}

function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { // Non-UTF-8 bytes have no text value.
    return undefined;
  }
}

function json(bytes: Buffer): { value: unknown } | undefined {
  const text = utf8(bytes);
  if (text === undefined) {
    return undefined;
  }
  try {
    return { value: JSON.parse(text) as unknown };
  } catch { // Invalid JSON supplies no value.
    return undefined;
  }
}

const isSpec = (value: unknown): value is string => typeof value === 'string' && [...value].length <= MAX_SPEC_CHARS;

const leadsAway = (file: string): boolean => file.includes('/') || file === '.' || file === '..';

// Collect after sandbox cleanup. The optional spec report must have one link and gets first
// use of the shared byte budget. Missing optional files need no omission.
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
  } catch { // A failed descriptor close makes artifact collection incomplete.
    omit('artifacts', 'invalid');
  }
  return collected;
}

// The stored index is the 1-based manifest position, even when earlier entries were refused.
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

// Withhold all artifacts if redaction is unavailable. A withheld label drops its PNG, and a
// withheld exclusion drops the whole list. The redacted summary and PNGs share a byte budget.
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
