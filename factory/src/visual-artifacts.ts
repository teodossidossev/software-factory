// Collect paired screenshots only after all sandbox processes exit (ADR 0006, Paired screenshots).
// The wrapper attests to matching capture settings via profile_sha256.
// Read only visual.json and files it names for PNG roles.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_SCREENSHOT_BYTES, PNG_SIGNATURE } from './e2e-artifacts.js';
import type { Redactor } from './redact.js';
import type { OmissionReason, ResultOmission } from './review-results.js';
import {
  VISUAL_CASE_STATUSES, VISUAL_ID, VISUAL_REASONS, VISUAL_SIDES, VISUAL_WRAPPER_FAILURES, type VisualCaseStatus, type VisualFailure, type VisualReason, type VisualRole, type VisualSide,
} from './visual-result.js';

export const VISUAL_REPORT = 'visual.json';
export const MAX_VISUAL_MANIFEST_BYTES = 256 * 1024;
export const MAX_VISUAL_CASES = 50;
export const MAX_VISUAL_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_VISUAL_KEPT_BYTES = 64 * 1024 * 1024;

// The index starts at one. Side and reason are null unless the case failed.
export interface CollectedCase {
  index: number;
  id: string;
  label: string;
  status: VisualCaseStatus;
  side: VisualSide | null;
  reason: VisualFailure | null;
  pngs: Partial<Record<VisualRole, Buffer>>;
}

// Only a valid report yields a profile and cases, even if the capture is incomplete.
export interface VisualCollection {
  complete: boolean;
  profile_sha256: string | null;
  cases: CollectedCase[] | null;
  reason: VisualReason | null;
  omissions: ResultOmission[];
}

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

const REPORTED_FIELDS: Readonly<Record<VisualCaseStatus, readonly string[]>> = {
  equal: ['id', 'label', 'status', 'base', 'change'],
  different: ['id', 'label', 'status', 'base', 'change', 'diff'],
  failed: ['id', 'label', 'status', 'side', 'reason'],
};

// Defer filename safety checks so an unsafe file fails its case without losing the report.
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

function exitConsistent(exitCode: number | null, cases: readonly ReportedCase[]): boolean {
  const failed = cases.some((entry) => entry.status === 'failed');
  const different = cases.some((entry) => entry.status === 'different');
  return exitCode === 0 ? !failed && !different : exitCode === 1 ? different && !failed : exitCode === 2 && failed;
}

const flatName = (name: string): boolean => name !== '' && !name.includes('/') && !name.includes('\0') && !name.startsWith('.');

// Absent means the initial stat found no file.
type Read = { bytes: Buffer } | { reason: OmissionReason } | { absent: true };

// Match the opened file to lstat to catch swaps. Reject links and open without blocking on pipes.
// Charge the input budget for returned buffers, even if later validation rejects them.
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

// Checks the PNG header only. The wrapper supplies the image data.
export function pngSize(bytes: Buffer): { width: number; height: number } | undefined {
  const at = PNG_SIGNATURE.length;
  if (bytes.length < at + 8 + 13 + 4 || !bytes.subarray(0, at).equals(PNG_SIGNATURE) || bytes.readUInt32BE(at) !== 13 || bytes.toString('latin1', at + 4, at + 8) !== 'IHDR') {
    return undefined;
  }
  const width = bytes.readUInt32BE(at + 8);
  const height = bytes.readUInt32BE(at + 12);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

async function readPng(dir: string, name: string, limits: VisualLimits, input: { left: number }): Promise<{ png: Buffer; size: { width: number; height: number } } | { reason: OmissionReason }> {
  const read = await readBounded(dir, name, limits.pngBytes, input);
  if ('reason' in read || 'absent' in read) {
    return { reason: 'reason' in read ? read.reason : 'invalid' };
  }
  const size = pngSize(read.bytes);
  return size === undefined ? { reason: 'invalid' } : { png: read.bytes, size };
}

// Keep a pair and its diff as a unit. Other valid cases survive a failed case.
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

// Redact names before storage. Use a unique generated ID if redaction alters or withholds it.
// Use a generated label when withheld. Without a redactor, generate both.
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

// A missing or invalid report gives an incomplete capture with null cases.
// File rejection can leave omissions. exitCode is null when no exit code is available.
// Malformed artifact contents never throw.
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
