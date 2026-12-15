// The paired screenshots' report as the factory takes it (ADR 0006, "Paired screenshots"):
// collectVisualArtifacts reads the wrapper's artifact folder (SF_VISUAL_ARTIFACT_DIR) once its
// sandbox has ended and its processes are gone. The wrapper guarantees what was captured and under
// which conditions (its profile_sha256 stands for the browser build, viewport, theme, fixtures and
// display normalization); the factory checks only structure, limits and files. Its report is
// visual.json, a strict VisualReportV1: schema_version 1, a lowercase SHA-256 profile_sha256 and 1
// to MAX_VISUAL_CASES ordered cases, each a unique ASCII slug id (VISUAL_ID), a string label and a
// status: equal names its base and change PNGs, different adds its diff, failed its side, one of the
// wrapper's reasons (VISUAL_WRAPPER_FAILURES) and an optional failure PNG; no other field. The exit
// code says how it ended: 0 every case equal, 1 complete with differences, 2 at least one failure.
//
// Every file is read once, through its descriptor (opened without following a link, non-blocking,
// the same file again once open, a regular file of a single link), named by a flat basename of the
// folder, within its bound (the report MAX_VISUAL_MANIFEST_BYTES, a PNG MAX_SCREENSHOT_BYTES) and
// what is left of the attempt's input budget (MAX_VISUAL_INPUT_BYTES, every byte read); a PNG is
// kept only with the PNG signature and a first IHDR chunk of positive width and height, and while the
// separate retention budget (MAX_VISUAL_KEPT_BYTES, the PNGs kept) holds it. A pair or diff that is
// not kept turns its case into a failed one (artifact_invalid, on the side it belongs to; a diff's on
// both), sides or a diff of other dimensions too (dimension_mismatch, both), and such a case keeps no
// PNG; a failed case keeps its failure PNG when it is valid; every valid pair of a partial capture is
// kept. Each file not kept is one omission. Ids and labels are redacted (redactNames) before anything
// is stored. Nothing else of the folder (the wrapper's logs and HTML among them) is ever read.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_SCREENSHOT_BYTES, PNG_SIGNATURE } from './e2e-artifacts.js';
import type { Redactor } from './redact.js';
import type { OmissionReason, ResultOmission } from './review-results.js';
import {
  VISUAL_CASE_STATUSES, VISUAL_ID, VISUAL_REASONS, VISUAL_SIDES, VISUAL_WRAPPER_FAILURES, type VisualCaseStatus, type VisualFailure, type VisualReason, type VisualRole, type VisualSide,
} from './visual-result.js';

// The report's name in the artifact folder.
export const VISUAL_REPORT = 'visual.json';
// The bounds: the report, the cases of one report, and the bytes read of one attempt and kept of it.
export const MAX_VISUAL_MANIFEST_BYTES = 256 * 1024;
export const MAX_VISUAL_CASES = 50;
export const MAX_VISUAL_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_VISUAL_KEPT_BYTES = 64 * 1024 * 1024;

// One case as collected: its 1-based index, its id and label as redactNames leaves them, how it
// ended (after the factory's own checks), a failed case's side and reason (null otherwise) and the
// PNGs kept by role.
export interface CollectedCase {
  index: number;
  id: string;
  label: string;
  status: VisualCaseStatus;
  side: VisualSide | null;
  reason: VisualFailure | null;
  pngs: Partial<Record<VisualRole, Buffer>>;
}

// What a capture left: complete (a valid report, the exit code consistent with it, no case failed
// after the checks), the profile and the cases (null without a valid report), the reason of an
// incomplete one (VISUAL_REASONS.incomplete; null when complete) and the files not kept.
export interface VisualCollection {
  complete: boolean;
  profile_sha256: string | null;
  cases: CollectedCase[] | null;
  reason: VisualReason | null;
  omissions: ResultOmission[];
}

// The bounds collectVisualArtifacts holds to (a test may give smaller ones).
export interface VisualLimits {
  manifestBytes: number;
  cases: number;
  pngBytes: number;
  inputBytes: number;
  keptBytes: number;
}
export const VISUAL_LIMITS: VisualLimits = {
  manifestBytes: MAX_VISUAL_MANIFEST_BYTES, cases: MAX_VISUAL_CASES, pngBytes: MAX_SCREENSHOT_BYTES, inputBytes: MAX_VISUAL_INPUT_BYTES, keptBytes: MAX_VISUAL_KEPT_BYTES,
};

// A case of the report as the wrapper wrote it: its files by role (basenames of the folder).
interface ReportedCase {
  id: string;
  label: string;
  status: VisualCaseStatus;
  side: VisualSide | null;
  reason: VisualFailure | null;
  files: Partial<Record<VisualRole, string>>;
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// The fields of each reported status, in the report's own words.
const REPORTED_FIELDS: Readonly<Record<VisualCaseStatus, readonly string[]>> = {
  equal: ['id', 'label', 'status', 'base', 'change'],
  different: ['id', 'label', 'status', 'base', 'change', 'diff'],
  failed: ['id', 'label', 'status', 'side', 'reason'],
};

// One reported case, or undefined when it breaks the contract. A file name is taken as a string
// here; whether it is a flat basename is the file's own check (a case with one that is not fails).
function reportedCase(value: unknown): ReportedCase | undefined {
  if (!isObject(value) || typeof value.id !== 'string' || !VISUAL_ID.test(value.id) || typeof value.label !== 'string' || !(VISUAL_CASE_STATUSES as readonly unknown[]).includes(value.status)) {
    return undefined;
  }
  const status = value.status as VisualCaseStatus;
  const fields = REPORTED_FIELDS[status];
  const keys = status === 'failed' && Object.hasOwn(value, 'failure') ? [...fields, 'failure'] : fields;
  if (!exactKeys(value, keys)) {
    return undefined;
  }
  const roles = keys.filter((key): key is VisualRole => ['base', 'change', 'diff', 'failure'].includes(key));
  if (roles.some((role) => typeof value[role] !== 'string')) {
    return undefined;
  }
  if (status === 'failed' && (!(VISUAL_SIDES as readonly unknown[]).includes(value.side) || !(VISUAL_WRAPPER_FAILURES as readonly unknown[]).includes(value.reason))) {
    return undefined;
  }
  const files = Object.fromEntries(roles.map((role) => [role, value[role] as string])) as Partial<Record<VisualRole, string>>;
  return {
    id: value.id, label: value.label, status, side: status === 'failed' ? (value.side as VisualSide) : null, reason: status === 'failed' ? (value.reason as VisualFailure) : null, files,
  };
}

// The report as the contract takes it (the file's header), or undefined.
function readReport(value: unknown, limits: VisualLimits): { profile: string; cases: ReportedCase[] } | undefined {
  if (!isObject(value) || !exactKeys(value, ['schema_version', 'profile_sha256', 'cases']) || value.schema_version !== 1 || typeof value.profile_sha256 !== 'string'
    || !SHA256_HEX.test(value.profile_sha256) || !Array.isArray(value.cases) || value.cases.length < 1 || value.cases.length > limits.cases) {
    return undefined;
  }
  const cases = value.cases.map(reportedCase);
  if (cases.some((entry) => entry === undefined) || new Set(cases.map((entry) => entry!.id)).size !== cases.length) {
    return undefined;
  }
  return { profile: value.profile_sha256, cases: cases as ReportedCase[] };
}

// Whether the exit code agrees with the reported statuses: 0 every case equal, 1 a difference and no
// failure, 2 a failure; any other code (none: killed) never does.
function exitConsistent(exitCode: number | null, cases: readonly ReportedCase[]): boolean {
  const failed = cases.some((entry) => entry.status === 'failed');
  const different = cases.some((entry) => entry.status === 'different');
  return exitCode === 0 ? !failed && !different : exitCode === 1 ? different && !failed : exitCode === 2 && failed;
}

// A file name the folder holds directly: not empty, no folder, not . or .., no dot first.
const flatName = (name: string): boolean => name !== '' && !name.includes('/') && !name.includes('\0') && !name.startsWith('.');

// A file read: its bytes, or why it is not kept; absent: no such file.
type Read = { bytes: Buffer } | { reason: OmissionReason } | { absent: true };

// Reads name directly in dir (the file's header): a regular file of a single link, not a link, the
// same file once open, of at most limit bytes and at most what the budget has left; what is read
// counts toward the budget.
async function readBounded(dir: string, name: string, limit: number, budget: { left: number }): Promise<Read> {
  if (!flatName(name)) {
    return { reason: 'unsafe path' };
  }
  const path = join(dir, name);
  let found;
  try {
    found = await lstat(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { absent: true } : { reason: 'invalid' };
  }
  if (!found.isFile() || found.nlink !== 1) {
    return { reason: 'unsafe path' };
  }
  const bound = Math.min(limit, budget.left);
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
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== found.ino || opened.dev !== found.dev) {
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
    budget.left -= read;
    return { bytes: buffer.subarray(0, read) };
  } catch { // a file the wrapper left that cannot be read is not a valid one
    return { reason: 'invalid' };
  } finally {
    await handle.close();
  }
}

// A PNG's width and height from its first chunk (IHDR, 13 bytes, after the signature), or undefined
// when the bytes are not a PNG or either is zero.
export function pngSize(bytes: Buffer): { width: number; height: number } | undefined {
  const at = PNG_SIGNATURE.length;
  if (bytes.length < at + 8 + 13 + 4 || !bytes.subarray(0, at).equals(PNG_SIGNATURE) || bytes.readUInt32BE(at) !== 13 || bytes.toString('latin1', at + 4, at + 8) !== 'IHDR') {
    return undefined;
  }
  const width = bytes.readUInt32BE(at + 8);
  const height = bytes.readUInt32BE(at + 12);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

// One reported PNG read and checked: its bytes and size, or why it is not kept (an absent one is invalid).
async function readPng(dir: string, name: string, limits: VisualLimits, input: { left: number }): Promise<{ png: Buffer; size: { width: number; height: number } } | { reason: OmissionReason }> {
  const read = await readBounded(dir, name, limits.pngBytes, input);
  if ('reason' in read || 'absent' in read) {
    return { reason: 'reason' in read ? read.reason : 'invalid' };
  }
  const size = pngSize(read.bytes);
  return size === undefined ? { reason: 'invalid' } : { png: read.bytes, size };
}

// A reported case's PNGs read and checked (the file's header): the case as collected, before its id
// and label are redacted, and an omission for each file not kept.
async function collectCase(dir: string, reported: ReportedCase, index: number, limits: VisualLimits, input: { left: number }, kept: { left: number }, omissions: ResultOmission[]): Promise<CollectedCase> {
  const base = { index, id: reported.id, label: reported.label };
  const omit = (reason: OmissionReason): void => void omissions.push({ kind: 'screenshot', reason });
  if (reported.status === 'failed') {
    const failed: CollectedCase = { ...base, status: 'failed', side: reported.side, reason: reported.reason, pngs: {} };
    if (reported.files.failure === undefined) {
      return failed;
    }
    const read = await readPng(dir, reported.files.failure, limits, input);
    if ('reason' in read || read.png.length > kept.left) {
      omit('reason' in read ? read.reason : 'too large');
      return failed;
    }
    kept.left -= read.png.length;
    return { ...failed, pngs: { failure: read.png } };
  }
  const roles = Object.keys(reported.files) as VisualRole[];
  const reads = new Map<VisualRole, Awaited<ReturnType<typeof readPng>>>();
  for (const role of roles) {
    reads.set(role, await readPng(dir, reported.files[role]!, limits, input));
  }
  const bad = roles.filter((role) => 'reason' in reads.get(role)!);
  for (const role of bad) {
    omit((reads.get(role) as { reason: OmissionReason }).reason);
  }
  const fail = (side: VisualSide, reason: VisualFailure): CollectedCase => ({ ...base, status: 'failed', side, reason, pngs: {} });
  if (bad.length > 0) {
    // A diff's error, or both sides', affects both; else the side it belongs to.
    return fail(bad.includes('diff') || bad.length > 1 ? 'both' : (bad[0] as VisualSide), 'artifact_invalid');
  }
  const pngs = new Map(roles.map((role) => [role, reads.get(role) as { png: Buffer; size: { width: number; height: number } }]));
  const first = pngs.get('base')!.size;
  if ([...pngs.values()].some(({ size }) => size.width !== first.width || size.height !== first.height)) {
    return fail('both', 'dimension_mismatch');
  }
  const total = [...pngs.values()].reduce((sum, { png }) => sum + png.length, 0);
  if (total > kept.left) {
    roles.forEach(() => omit('too large'));
    return fail('both', 'artifact_invalid');
  }
  kept.left -= total;
  return { ...base, status: reported.status, side: null, reason: null, pngs: Object.fromEntries(roles.map((role) => [role, pngs.get(role)!.png])) };
}

// Each case's id and label as stored: an id that is not an ASCII slug, that the redaction would
// withhold or that it changes becomes withheld-<index>, with -x appended until it is unique among
// every id kept; a label the redaction would withhold becomes "Case <index>", any other its redacted
// text. Without a redactor every id is withheld and every label "Case <index>".
export function redactNames<T extends { index: number; id: string; label: string }>(cases: readonly T[], redactor: Pick<Redactor, 'withholds' | 'freeText'> | undefined): T[] {
  const safe = (id: string): boolean => redactor !== undefined && VISUAL_ID.test(id) && !redactor.withholds(id) && redactor.freeText(id) === id;
  const taken = new Set(cases.filter((entry) => safe(entry.id)).map((entry) => entry.id));
  return cases.map((entry) => {
    let id = entry.id;
    if (!safe(id)) {
      id = `withheld-${entry.index}`;
      while (taken.has(id)) {
        id = `${id}-x`;
      }
      taken.add(id);
    }
    const label = redactor === undefined || redactor.withholds(entry.label) ? `Case ${entry.index}` : redactor.freeText(entry.label);
    return { ...entry, id, label };
  });
}

// Collects the capture the wrapper left in dir, with its exit code (null: none), as the file's
// header says. Never throws for anything the folder holds.
export async function collectVisualArtifacts(input: { dir: string; exitCode: number | null; redactor: Pick<Redactor, 'withholds' | 'freeText'> | undefined }, limits: VisualLimits = VISUAL_LIMITS): Promise<VisualCollection> {
  const omissions: ResultOmission[] = [];
  const incomplete = (): VisualCollection => ({ complete: false, profile_sha256: null, cases: null, reason: VISUAL_REASONS.incomplete, omissions });
  const budget = { left: limits.inputBytes };
  const read = await readBounded(input.dir, VISUAL_REPORT, limits.manifestBytes, budget);
  if ('absent' in read) {
    return incomplete();
  }
  if ('reason' in read) {
    omissions.push({ kind: 'artifacts', reason: read.reason });
    return incomplete();
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read.bytes));
  } catch { // not UTF-8, or not JSON: no report
    omissions.push({ kind: 'artifacts', reason: 'invalid' });
    return incomplete();
  }
  const report = readReport(value, limits);
  if (report === undefined) {
    omissions.push({ kind: 'artifacts', reason: 'invalid' });
    return incomplete();
  }
  const kept = { left: limits.keptBytes };
  const collected: CollectedCase[] = [];
  for (const [position, reported] of report.cases.entries()) {
    collected.push(await collectCase(input.dir, reported, position + 1, limits, budget, kept, omissions));
  }
  const cases = redactNames(collected, input.redactor);
  const complete = exitConsistent(input.exitCode, report.cases) && cases.every((entry) => entry.status !== 'failed');
  return { complete, profile_sha256: report.profile, cases, reason: complete ? null : VISUAL_REASONS.incomplete, omissions };
}
