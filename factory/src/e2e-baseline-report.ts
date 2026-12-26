// Compares a job's failed specs with the same IDs at its frozen delivery target.
// For frozen_target, write E2eSpecReportV1 JSON in UTF-8 to E2E_ARTIFACT_DIR/spec-results.json.
// The job's report must list every spec that failed.
// At the target, run exactly the IDs in E2E_SPEC_SELECTION and report an outcome for each.
// Exit normally with 0 exactly when all selected specs pass. E2E-FAILED lines are display only.
// Evidence, when saved, goes in baseline-comparison.txt with redacted or numbered labels.
import { constants as osConstants } from 'node:os';
import { MAX_SPEC_REPORT_BYTES, type SpecReportRead } from './e2e-artifacts.js';
import type { E2eRecord, TargetEnding } from './e2e-command.js';
import type { Redactor } from './redact.js';
import { cleanOutput, fence, fixEnding, inlineCommand } from './test-command.js';

export { MAX_SPEC_REPORT_BYTES };
export const MAX_REPORT_SPECS = 50;
export const MAX_SPEC_ID_CHARS = 500;
export const SPEC_OUTCOMES = ['passed', 'failed', 'missing', 'skipped'] as const;
export type SpecOutcome = (typeof SPEC_OUTCOMES)[number];

export interface E2eSpecReportV1 {
  schema_version: 1;
  specs: Array<{ id: string; outcome: SpecOutcome }>;
}

export const BASELINE_DISPOSITIONS = ['reproduced', 'fixable', 'inconclusive'] as const;
export type E2eBaselineDisposition = (typeof BASELINE_DISPOSITIONS)[number];

// Every selected spec failed on the job worktree.
export interface SpecPair {
  id: string;
  // 'not run' means the comparison could use no outcome for this spec.
  target: SpecOutcome | 'not run';
}

// Pairs follow the job report order. Times may be absent when the target command did not run.
export interface E2eBaselineComparison {
  disposition: E2eBaselineDisposition;
  target_commit: string;
  started_at?: string;
  ended_at?: string;
  reason: string;
  pairs: SpecPair[];
}

function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { // Non-UTF-8 bytes have no text value.
    return undefined;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseSpecReport(read: SpecReportRead | undefined): { report: E2eSpecReportV1 } | { invalid: string } {
  if (read === undefined || 'absent' in read) {
    return { invalid: 'the run left no spec report' };
  }
  if ('reason' in read) {
    return { invalid: read.reason === 'too large' ? `the spec report is larger than ${MAX_SPEC_REPORT_BYTES / 1024} KiB` : read.reason === 'unsafe path' ? 'the spec report is not a regular file of a single link' : 'the spec report could not be read' };
  }
  if (read.bytes.length > MAX_SPEC_REPORT_BYTES) {
    return { invalid: `the spec report is larger than ${MAX_SPEC_REPORT_BYTES / 1024} KiB` };
  }
  const text = utf8(read.bytes);
  if (text === undefined) {
    return { invalid: 'the spec report is not UTF-8' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch { // Invalid JSON cannot support a comparison.
    return { invalid: 'the spec report is not JSON' };
  }
  if (!isObject(value) || value.schema_version !== 1) {
    return { invalid: 'the spec report is not of schema version 1' };
  }
  const specs = value.specs;
  if (!Array.isArray(specs) || specs.length === 0) {
    return { invalid: 'the spec report lists no spec' };
  }
  if (specs.length > MAX_REPORT_SPECS) {
    return { invalid: `the spec report lists more than ${MAX_REPORT_SPECS} specs` };
  }
  const seen = new Set<string>();
  const rows: E2eSpecReportV1['specs'] = [];
  for (const [index, row] of specs.entries()) {
    const id = isObject(row) ? row.id : undefined;
    const outcome = isObject(row) ? row.outcome : undefined;
    if (typeof id !== 'string' || id === '' || [...id].length > MAX_SPEC_ID_CHARS) {
      return { invalid: `row ${index + 1} of the spec report has no valid id` };
    }
    if (typeof outcome !== 'string' || !(SPEC_OUTCOMES as readonly string[]).includes(outcome)) {
      return { invalid: `row ${index + 1} of the spec report has no valid outcome` };
    }
    if (seen.has(id)) {
      return { invalid: `row ${index + 1} of the spec report repeats an id` };
    }
    seen.add(id);
    rows.push({ id, outcome: outcome as SpecOutcome });
  }
  return { report: { schema_version: 1, specs: rows } };
}

export function primaryFailures(read: SpecReportRead | undefined): { failed: string[] } | { invalid: string } {
  const parsed = parseSpecReport(read);
  if ('invalid' in parsed) {
    return { invalid: `the job's run: ${parsed.invalid}` };
  }
  const failed = parsed.report.specs.filter((row) => row.outcome === 'failed').map((row) => row.id);
  return failed.length === 0 ? { invalid: "the job's run failed but its spec report lists no failed spec" } : { failed };
}

const endingAgrees = (ending: TargetEnding, status: number): boolean => (ending.kind === 'exit' ? ending.code === status : 128 + osConstants.signals[ending.signal] === status);

// A reproduced or fixable verdict requires proof of a normal exit and a complete spec report.
// Exit 143 can also mean SIGTERM, so check the forwarder's ending against the sandbox status.
export function compareTarget(failed: readonly string[], record: E2eRecord, read: SpecReportRead | undefined, target: string, ending?: TargetEnding): E2eBaselineComparison {
  const times = { started_at: record.started_at, ended_at: record.ended_at };
  const notRun = (reason: string): E2eBaselineComparison => ({ disposition: 'inconclusive', target_commit: target, ...times, reason, pairs: failed.map((id) => ({ id, target: 'not run' })) });
  if (record.timed_out) {
    return notRun('the run at the target timed out');
  }
  if (record.outcome === 'unavailable') {
    return notRun(`the run at the target could not happen${record.reason !== undefined ? ` (${record.reason})` : ''}`);
  }
  if (record.exit_code === null) {
    return notRun('the run at the target did not exit normally');
  }
  if (ending === undefined || !endingAgrees(ending, record.exit_code)) {
    return notRun('the run at the target gave no proof that it exited normally');
  }
  if (ending.kind === 'signal') {
    return notRun(`the run at the target ended on ${ending.signal}`);
  }
  const parsed = parseSpecReport(read);
  if ('invalid' in parsed) {
    return notRun(`the run at the target: ${parsed.invalid}`);
  }
  const outcomes = new Map(parsed.report.specs.map((row) => [row.id, row.outcome]));
  const selected = new Set(failed);
  if (parsed.report.specs.some((row) => !selected.has(row.id))) {
    return notRun('the run at the target reported a spec that was not selected');
  }
  if (failed.some((id) => !outcomes.has(id))) {
    return notRun('the run at the target did not report every selected spec');
  }
  const pairs = failed.map((id) => ({ id, target: outcomes.get(id)! }));
  const allPassed = pairs.every((pair) => pair.target === 'passed');
  const compared = (disposition: E2eBaselineDisposition, reason: string): E2eBaselineComparison => ({ disposition, target_commit: target, ...times, reason, pairs });
  if ((record.exit_code === 0) !== allPassed) {
    return compared('inconclusive', `the run at the target exited with ${record.exit_code}, which disagrees with its spec report`);
  }
  const absent = pairs.filter((pair) => pair.target === 'missing' || pair.target === 'skipped').length;
  if (absent > 0) {
    return compared('inconclusive', `${absent} of the ${pairs.length} selected specs ${absent === 1 ? 'was' : 'were'} missing or skipped at the target`);
  }
  if (pairs.every((pair) => pair.target === 'failed')) {
    return compared('reproduced', 'every failed spec also failed at the target');
  }
  const passed = pairs.filter((pair) => pair.target === 'passed').length;
  return compared('fixable', `${passed} of the ${pairs.length} failed specs passed at the target`);
}

export function inconclusive(target: string, reason: string, failed: readonly string[] = []): E2eBaselineComparison {
  return { disposition: 'inconclusive', target_commit: target, reason, pairs: failed.map((id) => ({ id, target: 'not run' })) };
}

export function e2eBaselineFixContent(record: E2eRecord, target: string, labels: readonly string[]): string {
  const listed = labels.join('\n');
  const marks = fence(listed);
  return [
    `The factory ran the workspace's e2e command on your worktree and it failed: ${inlineCommand(record.command)}. ${fixEnding(record)} It then ran the failed specs at the delivery target ${target}; these failed on your worktree and passed there:`,
    '',
    `${marks}text`, listed, marks,
    '',
    'Make them pass; do not weaken, skip or delete a spec to get there. A failed spec not listed here failed at the target too.',
  ].join('\n');
}

const PAIR_PREFIX = '- failed, then ';
const HEADER = 'E2E comparison with the frozen delivery target';

// eslint-disable-next-line no-control-regex
const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ');

// readComparison depends on this text format. Labels that cannot be shown use their 1-based
// position so they can be referenced without exposing their text.
export function comparisonText(comparison: E2eBaselineComparison, redactor: Pick<Redactor, 'freeText' | 'withholds'> | undefined): string {
  const label = (id: string, index: number): string => {
    const clean = oneLine(cleanOutput(id));
    return redactor === undefined || redactor.withholds(clean) ? `spec ${index + 1}` : oneLine(redactor.freeText(clean));
  };
  const reason = redactor === undefined ? 'withheld: no redaction was available' : oneLine(redactor.freeText(cleanOutput(comparison.reason)));
  return [
    HEADER,
    `Target commit: ${comparison.target_commit}`,
    ...(comparison.started_at !== undefined ? [`Started at: ${comparison.started_at}`] : []),
    ...(comparison.ended_at !== undefined ? [`Ended at: ${comparison.ended_at}`] : []),
    `Disposition: ${comparison.disposition}`,
    `Reason: ${reason}`,
    '',
    'Each failed spec on the job\'s worktree, then at the target:',
    ...comparison.pairs.map((pair, index) => `${PAIR_PREFIX}${pair.target}: ${label(pair.id, index)}`),
    '',
  ].join('\n');
}

// The Fix uses passing labels from saved evidence so withheld labels stay numbered.
export function readComparison(text: string): { target_commit: string; disposition: E2eBaselineDisposition; passing: string[] } | undefined {
  const lines = text.split('\n');
  if (lines[0] !== HEADER) {
    return undefined;
  }
  const field = (name: string): string | undefined => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
  const target = field('Target commit');
  const disposition = field('Disposition');
  if (target === undefined || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(target) || !(BASELINE_DISPOSITIONS as readonly (string | undefined)[]).includes(disposition)) {
    return undefined;
  }
  const passed = `${PAIR_PREFIX}passed: `;
  return { target_commit: target, disposition: disposition as E2eBaselineDisposition, passing: lines.filter((line) => line.startsWith(passed)).map((line) => line.slice(passed.length)) };
}
