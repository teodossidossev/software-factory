// The E2E comparison's report contract and its verdict (src/execution/e2e-baseline.ts runs it): a run
// of a workflow claim whose e2e command opts into the comparison (baseline: frozen_target) leaves
// E2E_ARTIFACT_DIR/spec-results.json, an E2eSpecReportV1: UTF-8 JSON, schema_version 1 and a
// nonempty specs list of { id, outcome } rows, each id a nonempty string of at most
// MAX_SPEC_ID_CHARS characters and unique in the list, at most MAX_REPORT_SPECS rows, the file at
// most MAX_SPEC_REPORT_BYTES (src/e2e-artifacts.ts reads it as a regular file of a single link). The
// job's run lists every spec that failed as failed. The run at the job's frozen delivery target
// (target_commit) is given exactly those IDs (E2E_SPEC_SELECTION) and reports each of them, and
// nothing else, as passed, failed, missing or skipped; it exits normally, with 0 exactly when every
// one passed. The verdict: every selected spec failed on the target too (reproduced: no Fix, the
// e2e_failed stop), at least one passed there and none is missing or skipped (fixable: an E2E Fix
// that names the specs that pass on the target), or anything else (inconclusive: the
// e2e_unavailable stop, its reason). The E2E-FAILED lines of the output stay display-only.
// The comparison is kept as baseline-comparison.txt beside the job's e2e attempt (src/result-evidence.ts):
// the target commit, the times known, the verdict, its reason and each selected spec's two
// outcomes, every label redacted (comparisonText) and an ordinal in place of a withheld one.
import { constants as osConstants } from 'node:os';
import { MAX_SPEC_REPORT_BYTES, type SpecReportRead } from './e2e-artifacts.js';
import type { E2eRecord, TargetEnding } from './e2e-command.js';
import type { Redactor } from './redact.js';
import { cleanOutput, fence, fixEnding, inlineCommand } from './test-command.js';

export { MAX_SPEC_REPORT_BYTES };
// The rows a report holds at most, and the characters of an ID.
export const MAX_REPORT_SPECS = 50;
export const MAX_SPEC_ID_CHARS = 500;
// The outcomes a row may have.
export const SPEC_OUTCOMES = ['passed', 'failed', 'missing', 'skipped'] as const;
export type SpecOutcome = (typeof SPEC_OUTCOMES)[number];

export interface E2eSpecReportV1 {
  schema_version: 1;
  specs: Array<{ id: string; outcome: SpecOutcome }>;
}

// The verdict of a comparison.
export const BASELINE_DISPOSITIONS = ['reproduced', 'fixable', 'inconclusive'] as const;
export type E2eBaselineDisposition = (typeof BASELINE_DISPOSITIONS)[number];

// One selected spec: its ID and how it ended on the job's worktree (always failed) and on the
// target (not run: the target run gave no valid outcome for it).
export interface SpecPair {
  id: string;
  target: SpecOutcome | 'not run';
}

// A comparison: the verdict, the target commit, when the target run started and ended (absent when
// it never ran), why (a sentence of the factory's own words) and the selected specs in the order of
// the job's report.
export interface E2eBaselineComparison {
  disposition: E2eBaselineDisposition;
  target_commit: string;
  started_at?: string;
  ended_at?: string;
  reason: string;
  pairs: SpecPair[];
}

// Bytes as UTF-8 text, or undefined when they are not valid UTF-8.
function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { // the decoder's only failure: bytes that are not UTF-8
    return undefined;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// A spec report as read (collectArtifacts' specReport): the report, or why it is not one (a sentence
// for the comparison's reason). Absent, unreadable, a link, a file of more than one link, too
// large, not UTF-8 or not JSON, another schema version, an empty or over-long specs list, a row
// without a nonempty string id of at most MAX_SPEC_ID_CHARS characters or without a known outcome,
// and an id given twice are each refused.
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
  } catch { // the parser's only failure: text that is not JSON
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

// The specs the job's failed run failed, by its report: every row of outcome failed, in order; why
// there are none to compare otherwise (an invalid report, or one that names no failed spec).
export function primaryFailures(read: SpecReportRead | undefined): { failed: string[] } | { invalid: string } {
  const parsed = parseSpecReport(read);
  if ('invalid' in parsed) {
    return { invalid: `the job's run: ${parsed.invalid}` };
  }
  const failed = parsed.report.specs.filter((row) => row.outcome === 'failed').map((row) => row.id);
  return failed.length === 0 ? { invalid: "the job's run failed but its spec report lists no failed spec" } : { failed };
}

// Whether the command's ending (its forwarder's record on fd 3) agrees with the sandbox's exit
// status: an exit by that status itself, a signal by 128 plus its number.
const endingAgrees = (ending: TargetEnding, status: number): boolean => (ending.kind === 'exit' ? ending.code === status : 128 + osConstants.signals[ending.signal] === status);

// The comparison of the job's failed specs (failed, in order) with the target run: its record, its
// report and how its command ended (ending: the forwarder's record, absent when its fd 3 gave none
// that is valid). Inconclusive when the run did not end normally (a timeout, a run that could not
// happen, no exit code, then an ending that is absent or disagrees with the exit status, or a signal
// that killed the command), its report is invalid, names another set of specs than those selected or
// disagrees with the exit code (0 exactly when every spec passed), or a spec was missing or skipped;
// otherwise reproduced when every spec failed again, else fixable. An exit of 143 by the command's
// own exit is an exit like any other.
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

// A comparison that never reached the target run's report: inconclusive with its reason, each
// selected spec not run (none when the job's report gave none).
export function inconclusive(target: string, reason: string, failed: readonly string[] = []): E2eBaselineComparison {
  return { disposition: 'inconclusive', target_commit: target, reason, pairs: failed.map((id) => ({ id, target: 'not run' })) };
}

// The Fix section of a compared failure (titled E2E): the command and how it ended, then the specs
// that failed on the worktree and passed at the target (labels: as the verified comparison names
// them), without the output's tail: the specs that failed at the target too are not the change's.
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

// The start of a spec line of the comparison's text: the job's outcome, then the target's.
const PAIR_PREFIX = '- failed, then ';
const HEADER = 'E2E comparison with the frozen delivery target';

// A label as one line: every control character a space.
// eslint-disable-next-line no-control-regex
const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ');

// The comparison as its evidence file holds it: the target commit, the times known, the verdict and
// its reason, then one line per selected spec, its two outcomes first and its label last. Each label
// and the reason cleaned as a log is (cleanOutput), on one line, and redacted (freeText); a label the
// redactor would withhold, or every label without a redactor, is "spec <N>" (its 1-based place).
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

// What a comparison's evidence file says, read back from its text (comparisonText's form): the
// target commit, the verdict and the labels of the specs that passed at the target, in order;
// undefined when the text is not of that form.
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
