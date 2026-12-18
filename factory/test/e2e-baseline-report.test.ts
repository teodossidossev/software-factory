// The E2E comparison's report contract (src/e2e-baseline-report.ts) and its file read
// (src/e2e-artifacts.ts's specReport): the exact selection a target run must report, malformed and
// partial reports each refused with its reason, links and files of more than one link, the bounds
// (rows, characters, bytes), the target command's ending (a signal, or none that matches its exit
// status, proves nothing) and the order of the checks before the report, the agreement of the
// target's exit code with its report, and the
// comparison's evidence text with its labels redacted (an ordinal for a withheld one), read back.
// Classic runs read no spec report and gain no field.
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { collectArtifacts, MAX_SPEC_REPORT_BYTES, SPEC_RESULTS_FILE, type SpecReportRead } from '../src/e2e-artifacts.js';
import {
  compareTarget, comparisonText, type E2eBaselineComparison, e2eBaselineFixContent, inconclusive, MAX_REPORT_SPECS, MAX_SPEC_ID_CHARS, parseSpecReport, primaryFailures, readComparison,
} from '../src/e2e-baseline-report.js';
import type { E2eRecord, TargetEnding } from '../src/e2e-command.js';
import { Redactor } from '../src/redact.js';

const root = await mkdtemp(join(tmpdir(), 'sf-baseline-report-'));
after(() => rm(root, { recursive: true, force: true }));

const TARGET = 'a'.repeat(40);
const SECRET = 'fake-secret-value-0123456789';
const HOME = '/home/someone';
const redactor = new Redactor({ cwd: '/wt/T-1', env: { ANTHROPIC_FAKE_SECRET: SECRET }, home: HOME });

const bytes = (value: unknown): SpecReportRead => ({ bytes: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8') });
const report = (specs: Array<[string, string]>): SpecReportRead => bytes({ schema_version: 1, specs: specs.map(([id, outcome]) => ({ id, outcome })) });

// A target run's record: exited with code (null: no exit), not timed out, failed unless 0.
function record(code: number | null, extra: Partial<E2eRecord> = {}): E2eRecord {
  return {
    command: 'npm run e2e', started_at: '2026-12-15T10:00:00.000Z', ended_at: '2026-12-15T10:01:00.000Z', duration_ms: 60_000, exit_code: code, timed_out: false,
    outcome: code === 0 ? 'passed' : 'failed', output: '', output_truncated: false, ports: [], failed_tests: [], ...extra,
  };
}

// The comparison with the ending that matches the record's exit (none without an exit): its command exited normally.
const compare = (failed: readonly string[], run: E2eRecord, read: SpecReportRead | undefined, target: string): E2eBaselineComparison =>
  compareTarget(failed, run, read, target, run.exit_code === null ? undefined : { kind: 'exit', code: run.exit_code });

test('report: a valid report reads back; absent, unreadable, not UTF-8, not JSON, another version and an empty list are each refused with a reason', () => {
  assert.deepEqual(parseSpecReport(report([['a.cy.ts', 'failed'], ['b.cy.ts', 'passed']])), { report: { schema_version: 1, specs: [{ id: 'a.cy.ts', outcome: 'failed' }, { id: 'b.cy.ts', outcome: 'passed' }] } });
  // Fields beside the contract's are ignored, not refused.
  assert.ok('report' in parseSpecReport(bytes({ schema_version: 1, runner: 'cypress', specs: [{ id: 'a', outcome: 'skipped', duration: 3 }] })));
  const refused = (read: SpecReportRead | undefined): string => {
    const parsed = parseSpecReport(read);
    assert.ok('invalid' in parsed, JSON.stringify(parsed));
    return parsed.invalid;
  };
  assert.equal(refused(undefined), 'the run left no spec report');
  assert.equal(refused({ absent: true }), 'the run left no spec report');
  assert.equal(refused({ reason: 'unsafe path' }), 'the spec report is not a regular file of a single link');
  assert.equal(refused({ reason: 'too large' }), 'the spec report is larger than 256 KiB');
  assert.equal(refused({ reason: 'invalid' }), 'the spec report could not be read');
  assert.equal(refused({ bytes: Buffer.from([0xff, 0xfe, 0x7b]) }), 'the spec report is not UTF-8');
  assert.equal(refused(bytes('{"schema_version": 1, "specs": [')), 'the spec report is not JSON');
  assert.equal(refused(bytes({ schema_version: 2, specs: [{ id: 'a', outcome: 'failed' }] })), 'the spec report is not of schema version 1');
  assert.equal(refused(bytes({ schema_version: '1', specs: [{ id: 'a', outcome: 'failed' }] })), 'the spec report is not of schema version 1');
  assert.equal(refused(bytes([{ id: 'a', outcome: 'failed' }])), 'the spec report is not of schema version 1');
  assert.equal(refused(bytes({ schema_version: 1, specs: [] })), 'the spec report lists no spec');
  assert.equal(refused(bytes({ schema_version: 1 })), 'the spec report lists no spec');
});

test('report: rows need a unique nonempty id of at most 500 characters and a known outcome; at most 50 rows', () => {
  const refused = (specs: unknown[]): string => {
    const parsed = parseSpecReport(bytes({ schema_version: 1, specs }));
    assert.ok('invalid' in parsed);
    return parsed.invalid;
  };
  assert.equal(refused([{ id: 'a', outcome: 'failed' }, { id: '', outcome: 'failed' }]), 'row 2 of the spec report has no valid id');
  assert.equal(refused([{ id: 7, outcome: 'failed' }]), 'row 1 of the spec report has no valid id');
  assert.equal(refused([{ outcome: 'failed' }]), 'row 1 of the spec report has no valid id');
  assert.equal(refused(['a']), 'row 1 of the spec report has no valid id');
  assert.equal(refused([{ id: 'a', outcome: 'flaky' }]), 'row 1 of the spec report has no valid outcome');
  assert.equal(refused([{ id: 'a' }]), 'row 1 of the spec report has no valid outcome');
  assert.equal(refused([{ id: 'a', outcome: 'failed' }, { id: 'b', outcome: 'passed' }, { id: 'a', outcome: 'passed' }]), 'row 3 of the spec report repeats an id');
  // 500 characters, counted as characters (a four-byte one each), and 50 rows: the bounds themselves read back.
  const widest = '😀'.repeat(MAX_SPEC_ID_CHARS);
  const rows = Array.from({ length: MAX_REPORT_SPECS }, (_, index) => ({ id: index === 0 ? widest : `spec ${index} with spaces\nand a newline`, outcome: 'failed' }));
  const parsed = parseSpecReport(bytes({ schema_version: 1, specs: rows }));
  assert.ok('report' in parsed);
  assert.equal(parsed.report.specs.length, MAX_REPORT_SPECS);
  assert.equal(parsed.report.specs[0]!.id, widest);
  assert.equal(refused([{ id: `${widest}x`, outcome: 'failed' }]), 'row 1 of the spec report has no valid id');
  assert.equal(refused([...rows, { id: 'one more', outcome: 'failed' }]), 'the spec report lists more than 50 specs');
});

test('primary: the job run lists every failed spec as failed; a report with none failed, or invalid, proves nothing', () => {
  assert.deepEqual(primaryFailures(report([['a', 'passed'], ['b', 'failed'], ['c', 'skipped'], ['d', 'failed']])), { failed: ['b', 'd'] });
  assert.deepEqual(primaryFailures(report([['a', 'passed']])), { invalid: "the job's run failed but its spec report lists no failed spec" });
  assert.deepEqual(primaryFailures({ absent: true }), { invalid: "the job's run: the run left no spec report" });
});

test('selection: the target must report exactly the selected specs, each passed, failed, missing or skipped', () => {
  const selected = ['a', 'b'];
  const extra = compare(selected, record(1), report([['a', 'failed'], ['b', 'failed'], ['c', 'failed']]), TARGET);
  assert.equal(extra.disposition, 'inconclusive');
  assert.equal(extra.reason, 'the run at the target reported a spec that was not selected');
  assert.deepEqual(extra.pairs, [{ id: 'a', target: 'not run' }, { id: 'b', target: 'not run' }]);
  const partial = compare(selected, record(1), report([['a', 'failed']]), TARGET);
  assert.equal(partial.disposition, 'inconclusive');
  assert.equal(partial.reason, 'the run at the target did not report every selected spec');
  const missing = compare(selected, record(1), report([['a', 'failed'], ['b', 'missing']]), TARGET);
  assert.equal(missing.disposition, 'inconclusive');
  assert.equal(missing.reason, '1 of the 2 selected specs was missing or skipped at the target');
  assert.deepEqual(missing.pairs, [{ id: 'a', target: 'failed' }, { id: 'b', target: 'missing' }]);
  const skipped = compare(selected, record(1), report([['a', 'skipped'], ['b', 'skipped']]), TARGET);
  assert.equal(skipped.reason, '2 of the 2 selected specs were missing or skipped at the target');
  // A pass beside a missing spec is still inconclusive: no Fix is due on a partial comparison.
  assert.equal(compare(selected, record(1), report([['a', 'passed'], ['b', 'missing']]), TARGET).disposition, 'inconclusive');
});

test('verdict: every spec failed again is reproduced, any that passed is fixable; the times and target are kept', () => {
  const reproduced = compare(['a', 'b'], record(1), report([['b', 'failed'], ['a', 'failed']]), TARGET);
  assert.deepEqual(reproduced, {
    disposition: 'reproduced', target_commit: TARGET, started_at: '2026-12-15T10:00:00.000Z', ended_at: '2026-12-15T10:01:00.000Z', reason: 'every failed spec also failed at the target',
    pairs: [{ id: 'a', target: 'failed' }, { id: 'b', target: 'failed' }],
  });
  const fixable = compare(['a', 'b'], record(1), report([['a', 'passed'], ['b', 'failed']]), TARGET);
  assert.equal(fixable.disposition, 'fixable');
  assert.equal(fixable.reason, '1 of the 2 failed specs passed at the target');
  const all = compare(['a', 'b'], record(0), report([['a', 'passed'], ['b', 'passed']]), TARGET);
  assert.equal(all.disposition, 'fixable');
});

test('exit agreement: a normal exit, 0 exactly when every spec passed; a timeout, a run that could not happen or no exit is inconclusive', () => {
  const passed = report([['a', 'passed']]);
  const failed = report([['a', 'failed']]);
  assert.equal(compare(['a'], record(1), passed, TARGET).reason, 'the run at the target exited with 1, which disagrees with its spec report');
  assert.equal(compare(['a'], record(0), failed, TARGET).reason, 'the run at the target exited with 0, which disagrees with its spec report');
  assert.equal(compare(['a'], record(1), failed, TARGET).disposition, 'reproduced');
  assert.equal(compare(['a'], record(null, { timed_out: true }), failed, TARGET).reason, 'the run at the target timed out');
  assert.equal(compare(['a'], record(null, { outcome: 'unavailable', reason: 'nothing answers on 127.0.0.1:4200' }), failed, TARGET).reason,
    'the run at the target could not happen (nothing answers on 127.0.0.1:4200)');
  assert.equal(compare(['a'], record(null), failed, TARGET).reason, 'the run at the target did not exit normally');
  assert.equal(compare(['a'], record(1), { absent: true }, TARGET).reason, 'the run at the target: the run left no spec report');
});

test('ending: a complete mixed report proves nothing after a verified SIGTERM, without an ending or with one that disagrees with the exit status; an exit of 143 by the command itself is compared', () => {
  const mixed = report([['a', 'passed'], ['b', 'failed']]);
  const at = (ending: TargetEnding | undefined, code = 143): E2eBaselineComparison => compareTarget(['a', 'b'], record(code), mixed, TARGET, ending);
  const notRun = [{ id: 'a', target: 'not run' }, { id: 'b', target: 'not run' }];
  const term = at({ kind: 'signal', signal: 'SIGTERM' });
  assert.deepEqual(term, {
    disposition: 'inconclusive', target_commit: TARGET, started_at: '2026-12-15T10:00:00.000Z', ended_at: '2026-12-15T10:01:00.000Z', reason: 'the run at the target ended on SIGTERM', pairs: notRun,
  });
  assert.equal(at({ kind: 'signal', signal: 'SIGKILL' }, 137).reason, 'the run at the target ended on SIGKILL');
  const proofless = 'the run at the target gave no proof that it exited normally';
  for (const [name, ending, code] of [
    ['absent', undefined, 143], ['exit mismatch', { kind: 'exit', code: 1 }, 143], ['exit mismatch by 128', { kind: 'exit', code: 15 }, 143],
    ['signal mismatch', { kind: 'signal', signal: 'SIGKILL' }, 143], ['signal against its own number', { kind: 'signal', signal: 'SIGTERM' }, 15],
    ['absent on exit 0', undefined, 0],
  ] as Array<[string, TargetEnding | undefined, number]>) {
    const comparison = at(ending, code);
    assert.deepEqual([comparison.disposition, comparison.reason, comparison.pairs], ['inconclusive', proofless, notRun], name);
  }
  // A normal exit of 143 goes on to the report and its agreement rules.
  assert.deepEqual([at({ kind: 'exit', code: 143 }).disposition, at({ kind: 'exit', code: 143 }).reason], ['fixable', '1 of the 2 failed specs passed at the target']);
  assert.equal(compareTarget(['a', 'b'], record(143), report([['a', 'failed'], ['b', 'failed']]), TARGET, { kind: 'exit', code: 143 }).disposition, 'reproduced');
  assert.equal(compareTarget(['a'], record(143), report([['a', 'passed']]), TARGET, { kind: 'exit', code: 143 }).reason, 'the run at the target exited with 143, which disagrees with its spec report');
});

test('order: a timeout before a run that could not happen, that before no exit status, and that before the ending', () => {
  const mixed = report([['a', 'passed'], ['b', 'failed']]);
  const term: TargetEnding = { kind: 'signal', signal: 'SIGTERM' };
  const reason = (run: E2eRecord, ending?: TargetEnding): string => compareTarget(['a', 'b'], run, mixed, TARGET, ending).reason;
  assert.equal(reason(record(143, { timed_out: true, outcome: 'unavailable', reason: 'x' }), term), 'the run at the target timed out');
  assert.equal(reason(record(null, { timed_out: true, outcome: 'unavailable' })), 'the run at the target timed out');
  assert.equal(reason(record(127, { outcome: 'unavailable', reason: 'the command was not found (exit 127)' }), term), 'the run at the target could not happen (the command was not found (exit 127))');
  assert.equal(reason(record(null, { outcome: 'unavailable' })), 'the run at the target could not happen');
  assert.equal(reason(record(null), term), 'the run at the target did not exit normally');
  assert.equal(reason(record(null), { kind: 'exit', code: 1 }), 'the run at the target did not exit normally');
  assert.equal(reason(record(null)), 'the run at the target did not exit normally');
  // The ending before the report: an absent report is not reached.
  assert.equal(compareTarget(['a'], record(1), { absent: true }, TARGET, term).reason, 'the run at the target gave no proof that it exited normally');
  assert.equal(compareTarget(['a'], record(143), { absent: true }, TARGET, term).reason, 'the run at the target ended on SIGTERM');
});

test('file: read only when asked, as a regular file of a single link within 256 KiB; a link, a hard link, a folder or a larger file is refused; classic reads none', async () => {
  let count = 0;
  const folder = async (): Promise<string> => {
    count += 1;
    const dir = join(root, `artifacts-${count}`);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const valid = JSON.stringify({ schema_version: 1, specs: [{ id: 'a', outcome: 'failed' }] });
  const plain = await folder();
  await writeFile(join(plain, SPEC_RESULTS_FILE), valid);
  const asked = await collectArtifacts(plain, { specReport: true });
  assert.ok(asked.specReport !== undefined && 'bytes' in asked.specReport);
  assert.equal(asked.specReport.bytes.toString('utf8'), valid);
  assert.deepEqual(asked.omissions, []);
  // A classic run: no field, no omission, whatever the folder holds.
  const classic = await collectArtifacts(plain);
  assert.equal('specReport' in classic, false);
  assert.deepEqual(classic.omissions, []);
  assert.deepEqual(await collectArtifacts(await folder(), { specReport: true }), { screenshots: [], omissions: [], specReport: { absent: true } });
  const linked = await folder();
  await writeFile(join(linked, 'elsewhere.json'), valid);
  await symlink(join(linked, 'elsewhere.json'), join(linked, SPEC_RESULTS_FILE));
  assert.deepEqual((await collectArtifacts(linked, { specReport: true })).specReport, { reason: 'unsafe path' });
  const hard = await folder();
  await writeFile(join(root, `outside-${count}.json`), valid);
  await link(join(root, `outside-${count}.json`), join(hard, SPEC_RESULTS_FILE));
  assert.deepEqual((await collectArtifacts(hard, { specReport: true })).specReport, { reason: 'unsafe path' });
  const dir = await folder();
  await mkdir(join(dir, SPEC_RESULTS_FILE));
  assert.deepEqual((await collectArtifacts(dir, { specReport: true })).specReport, { reason: 'unsafe path' });
  const atBound = await folder();
  const padded = (size: number): string => {
    const head = '{"schema_version":1,"specs":[{"id":"a","outcome":"failed"}],"pad":"';
    return `${head}${'x'.repeat(size - head.length - 2)}"}`;
  };
  await writeFile(join(atBound, SPEC_RESULTS_FILE), padded(MAX_SPEC_REPORT_BYTES));
  const kept = (await collectArtifacts(atBound, { specReport: true })).specReport;
  assert.ok(kept !== undefined && 'bytes' in kept && kept.bytes.length === MAX_SPEC_REPORT_BYTES);
  assert.ok('report' in parseSpecReport(kept));
  const over = await folder();
  await writeFile(join(over, SPEC_RESULTS_FILE), padded(MAX_SPEC_REPORT_BYTES + 1));
  assert.deepEqual((await collectArtifacts(over, { specReport: true })).specReport, { reason: 'too large' });
  // The whole artifact folder a link: the report is unsafe too.
  const outer = await folder();
  await symlink(plain, join(outer, 'artifacts'));
  assert.deepEqual((await collectArtifacts(join(outer, 'artifacts'), { specReport: true })).specReport, { reason: 'unsafe path' });
});

test('evidence text: labels redacted, a withheld one by its ordinal, every one without a redactor; read back with the target and the passing labels', () => {
  const comparison: E2eBaselineComparison = {
    disposition: 'fixable', target_commit: TARGET, started_at: '2026-12-15T10:00:00.000Z', ended_at: '2026-12-15T10:01:00.000Z', reason: '2 of the 3 failed specs passed at the target',
    pairs: [{ id: `login uses ${SECRET}`, target: 'passed' }, { id: `${HOME}/.ssh/id_rsa reader`, target: 'failed' }, { id: 'two\nlines\u001b[31m red', target: 'passed' }],
  };
  const text = comparisonText(comparison, redactor);
  assert.ok(!text.includes(SECRET));
  assert.ok(!text.includes('.ssh'));
  assert.match(text, /^E2E comparison with the frozen delivery target\nTarget commit: a{40}\nStarted at: 2026-12-15T10:00:00\.000Z\nEnded at: 2026-12-15T10:01:00\.000Z\nDisposition: fixable\n/u);
  assert.match(text, /- failed, then failed: spec 2\n/u);
  assert.match(text, /- failed, then passed: two lines red\n/u);
  const read = readComparison(text);
  assert.deepEqual(read?.target_commit, TARGET);
  assert.equal(read?.disposition, 'fixable');
  assert.equal(read?.passing.length, 2);
  assert.ok(read?.passing[0]?.startsWith('login uses ') && !read.passing[0].includes(SECRET));
  assert.equal(read?.passing[1], 'two lines red');
  // No redaction: every label is its ordinal, the reason withheld.
  const bare = comparisonText(comparison, undefined);
  assert.match(bare, /- failed, then passed: spec 1\n- failed, then failed: spec 2\n- failed, then passed: spec 3\n/u);
  assert.match(bare, /Reason: withheld: no redaction was available/u);
  // A comparison that never ran has no times; a text of another form reads as nothing.
  assert.doesNotMatch(comparisonText(inconclusive(TARGET, 'the job has no frozen delivery target'), redactor), /Started at|Ended at/u);
  assert.equal(readComparison('Target commit: x'), undefined);
  assert.equal(readComparison(text.replace(TARGET, 'not-a-sha')), undefined);
  assert.equal(readComparison(text.replace('Disposition: fixable', 'Disposition: maybe')), undefined);
});

test('fix: the compared Fix names the specs that pass at the target and the command, never the output tail', () => {
  const content = e2eBaselineFixContent(record(1, { output: 'TAIL-OF-THE-OUTPUT' }), TARGET, ['login works', 'cart ```fenced``` spec']);
  assert.match(content, /`npm run e2e`/u);
  assert.match(content, new RegExp(`at the delivery target ${TARGET}`, 'u'));
  assert.match(content, /login works\ncart ```fenced``` spec/u);
  assert.match(content, /````text/u);
  assert.doesNotMatch(content, /TAIL-OF-THE-OUTPUT/u);
});
