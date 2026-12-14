// The unified results of the review steps (src/review-results.ts) and their sidecar files
// (src/review-result-store.ts): the mapping of the Claude review, the gate, the last review, the
// simplification pass and the Task check (its supplemental Codex part too) to a status, findings and
// metrics; errors and timeouts; exact, split and withheld locations at their boundaries; unknown
// measurements; the redaction of secrets, host paths withheld from locations, quoted code kept; the
// classic last review's comment limits; the schema check of
// a result read back (an e2e attempt's summary, screenshots, omissions and exclusions too); and the files: one per attempt, refused in a linked directory, a failure only
// logged.
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { lastReviewComments, MAX_COMMENT_CHARS, MAX_COMMENTS } from '../src/last-review.js';
import { Redactor } from '../src/redact.js';
import { createHash } from 'node:crypto';
import { PNG_SIGNATURE } from '../src/e2e-artifacts.js';
import { saveDashboardScreenshots } from '../src/result-evidence.js';
import { canonicalResultPath, jobCommandResult, jobReviewResults, readBoundResult, readCommandAttempt, recordCheckResult, recordResult, resultGapLine, resultPath, writeResult } from '../src/review-result-store.js';
import {
  ATTEMPT_ID, attemptId, commandResult, dashboardScreenshotsResult, lastReviewResult, location, metricsOf, parseResult, type ResultMetrics, type ReviewResult, safePath, safeText, simplifyResult, taskCheckResult, verdictResult,
} from '../src/review-results.js';
import { type CheckFinding, type CheckRecord, recordVerdict } from '../src/task-check.js';

const SECRET = 'fake-secret-value-0123456789';
const TOKEN = 'dashboard-token-abcdef0123';
const scrub = new Redactor({ cwd: '/wt/T-1', env: { ANTHROPIC_FAKE_SECRET: SECRET }, home: '/home/someone', secrets: [TOKEN] });
const ATTEMPT = '20261211T101500123Z-0a1b2c3d';
const START = '2026-12-11T10:15:00.123Z';
const END = '2026-12-11T10:16:30.623Z';

const metrics = (extra: Partial<Parameters<typeof metricsOf>[0]> = {}): ResultMetrics => metricsOf({ startedAt: START, endedAt: END, role: 'only', ...extra }, scrub);
const item = (severity: string | undefined, path = 'src/a.ts', problem = 'It breaks.') => ({ path, problem, expected: 'Fix it.', ...(severity === undefined ? {} : { severity }) }) as never;

test('Claude review and gate: a blocker or major item is findings, nits only or no items pass, a missing severity is major', () => {
  const blocker = verdictResult('claude_review', 2, { items: [item('nit'), item('blocker')] }, 'claude', metrics(), scrub, ATTEMPT);
  assert.equal(blocker.status, 'findings');
  assert.deepEqual(blocker.findings.map((finding) => [finding.severity, finding.source]), [['nit', 'claude'], ['blocker', 'claude']]);
  assert.deepEqual({ ...blocker, findings: [] }, {
    schema_version: 1, step: 'claude_review', attempt: ATTEMPT, iteration: 2, status: 'findings', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [], metrics: metrics(),
  });
  assert.equal(verdictResult('codex_gate', 1, { items: [item('major')] }, 'codex', metrics(), scrub, ATTEMPT).status, 'findings');
  const nits = verdictResult('codex_gate', 1, { items: [item('nit'), item('nit')] }, 'codex', metrics(), scrub, ATTEMPT);
  assert.equal(nits.status, 'pass');
  assert.equal(nits.findings.length, 2);
  assert.equal(verdictResult('claude_review', 1, { items: [] }, 'claude', metrics(), scrub, ATTEMPT).status, 'pass');
  const legacy = verdictResult('claude_review', 1, { items: [item(undefined)] }, 'claude', metrics(), scrub, ATTEMPT);
  assert.equal(legacy.status, 'findings');
  assert.equal(legacy.findings[0]!.severity, 'major');
  assert.equal(legacy.findings[0]!.text, 'It breaks. Expected: Fix it.');
});

test('an execution error, a timeout or a usage limit is fail, with no findings and no error text; the measurements stay', () => {
  const gate = verdictResult('codex_gate', 3, undefined, 'codex', metrics({ tokens: { input: 1200, cached_input: 800, output: 90 }, model: 'gpt-x', effort: 'high' }), scrub, ATTEMPT);
  assert.equal(gate.status, 'fail');
  assert.deepEqual(gate.findings, []);
  assert.deepEqual(gate.metrics.tokens, { input: 1200, cached_input: 800, output: 90 });
  assert.equal(gate.metrics.seconds, 90.5);
  assert.equal(JSON.stringify(gate).includes('error'), false);
  assert.equal(lastReviewResult(1, undefined, 'last_review', metrics({ role: 'advisory' }), scrub, ATTEMPT).status, 'fail');
  assert.equal(simplifyResult(1, undefined, 'simplify', metrics({ role: 'advisory' }), scrub, ATTEMPT).status, 'fail');
});

test('the last review passes with every comment, of every kind, as advice at its line', () => {
  const output = { summary: 'Fine.', comments: [
    { path: 'src/a.ts', line: 3, text: 'Rename it.', kind: 'change' as const },
    { path: 'README.md', line: 1, text: 'Why here?', kind: 'question' as const },
    { path: 'src/b.ts', line: 40, text: 'Later.', kind: 'follow_up' as const },
  ] };
  const result = lastReviewResult(4, output, 'last_review', metrics({ role: 'advisory' }), scrub, ATTEMPT);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.findings, [
    { severity: 'advice', path: 'src/a.ts', line: 3, text: '[change] Rename it.', source: 'last_review' },
    { severity: 'advice', path: 'README.md', line: 1, text: '[question] Why here?', source: 'last_review' },
    { severity: 'advice', path: 'src/b.ts', line: 40, text: '[follow_up] Later.', source: 'last_review' },
  ]);
  assert.deepEqual(lastReviewResult(4, { summary: '', comments: [] }, 'last_review', metrics({ role: 'advisory' }), scrub, ATTEMPT).findings, []);
});

test('the simplification pass: offered suggestions need the user, each advice on its whole file; none offered passes', () => {
  const offered = [{ path: 'src/a.ts', what: 'Drop the cache.', why: 'Nothing reads it.', saves_lines: 12, ledger_ids: ['R1'] }];
  const result = simplifyResult(2, offered, 'simplify', metrics({ role: 'advisory' }), scrub, ATTEMPT);
  assert.equal(result.status, 'needs_human');
  assert.deepEqual(result.findings, [{ severity: 'advice', path: 'src/a.ts', line: null, text: 'Drop the cache. Why: Nothing reads it.', source: 'simplify' }]);
  assert.equal(simplifyResult(2, [], 'simplify', metrics({ role: 'advisory' }), scrub, ATTEMPT).status, 'pass');
});

test('a simplification suggestion at an unambiguous path:line keeps its file and line; a whole file has no line', () => {
  const offered = [
    { path: 'src/a.ts:42', what: 'Inline it.', why: 'One caller.', saves_lines: 3, ledger_ids: [] },
    { path: 'src/b.ts', what: 'Drop it.', why: 'Unused.', saves_lines: 5, ledger_ids: [] },
    { path: 'src/c.ts:4:2', what: 'Merge.', why: 'Twins.', saves_lines: 1, ledger_ids: [] },
    { path: '/home/someone/src/d.ts:7', what: 'Cut.', why: 'Dead.', saves_lines: 1, ledger_ids: [] },
  ];
  const at = simplifyResult(2, offered, 'simplify', metrics({ role: 'advisory' }), scrub, ATTEMPT).findings.map((item) => [item.path, item.line]);
  assert.deepEqual(at, [['src/a.ts', 42], ['src/b.ts', null], ['src/c.ts:4:2', null], [null, null]]);
});

test('a last-review comment is kept as the classic last-review.json keeps it: its text cut at the same limit, the same comments', () => {
  const long = `${'x'.repeat(MAX_COMMENT_CHARS + 200)} tail`;
  const comments = Array.from({ length: MAX_COMMENTS + 2 }, (_, index) => ({
    path: index === 1 ? './src/b.ts' : index === 2 ? '/home/someone/c.ts' : 'src/a.ts', line: 2, text: index === 0 ? long : 'Short.', kind: 'change' as const,
  }));
  const output = { summary: 'S.', comments };
  const classic = lastReviewComments(output).comments;
  const findings = lastReviewResult(1, output, 'last_review', metrics({ role: 'advisory' }), scrub, ATTEMPT).findings;
  assert.equal(findings.length, MAX_COMMENTS);
  assert.equal(findings[0]!.text, `[change] ${classic[0]!.text}`);
  assert.equal(findings[0]!.text.length, '[change] '.length + MAX_COMMENT_CHARS);
  assert.ok(!findings[0]!.text.includes('tail'));
  assert.deepEqual(findings.slice(0, 3).map((item) => [item.path, item.line]), [['src/a.ts', 2], ['./src/b.ts', 2], [null, null]]);
});

test('a last-review path is kept exactly as the reviewer gave it: "./src/b.ts" stays "./src/b.ts"', () => {
  const output = { summary: 'S.', comments: [{ path: './src/b.ts', line: 7, text: 'Rename.', kind: 'change' as const }] };
  const [kept] = lastReviewResult(1, output, 'last_review', metrics({ role: 'advisory' }), scrub, ATTEMPT).findings;
  assert.equal(kept!.path, './src/b.ts');
  assert.equal(kept!.line, 7);
});

const finding = (severity: CheckFinding['severity'], where: string, kind: CheckFinding['kind'] = 'missing'): CheckFinding => ({ kind, severity, where, problem: 'A gap.', expected: 'Name it.' });

function check(extra: Partial<CheckRecord> = {}): CheckRecord {
  return {
    workspace: 'app', ticket: 'T-1', sha256: 'a'.repeat(64), commit: 'c'.repeat(40), status: 'checked', error: null, model: 'claude-x-20260101', cost_usd: 0.42,
    started_at: START, ended_at: END, output: { paraphrase: 'P.', findings: [finding('nit', 'Goal')], files: [], verdict: 'ready' }, ...extra,
  };
}

const codexPart = (verdict: 'ready' | 'not_ready' | null, findings: CheckFinding[] = []) => ({
  reason: 'claude', status: verdict === null ? 'failed' as const : 'checked' as const, output: verdict === null ? null : { paraphrase: 'Q.', findings, files: [], verdict }, error: verdict === null ? 'boom' : null,
  model: 'gpt-x', reasoning_effort: 'high', tokens: { input: 10, cached_input: 4, output: 2 }, started_at: START, ended_at: END,
});

const checkResult = (record: CheckRecord): ReviewResult => taskCheckResult(record, recordVerdict(record), metrics({ role: 'primary' }), scrub, ATTEMPT);

test('Task check by the effective verdict: ready pass, not ready findings, a failed primary fail; a supplemental not ready blocks, a supplemental failure leaves the primary verdict', () => {
  assert.equal(checkResult(check()).status, 'pass');
  assert.equal(checkResult(check({ output: { paraphrase: 'P.', findings: [finding('major', 'Files')], files: [], verdict: 'not_ready' } })).status, 'findings');
  assert.equal(checkResult(check({ status: 'failed', output: null, error: 'session failed' })).status, 'fail');
  const blocked = checkResult(check({ codex: codexPart('not_ready', [finding('blocker', 'src/a.ts:12', 'contradiction')]) }));
  assert.equal(blocked.status, 'findings');
  assert.deepEqual(blocked.findings.map((item) => [item.source, item.severity, item.path, item.line]), [['claude', 'nit', null, null], ['codex', 'blocker', 'src/a.ts', 12]]);
  assert.equal(checkResult(check({ codex: codexPart(null) })).status, 'pass');
  const section = checkResult(check()).findings[0]!;
  assert.equal(section.text, '[missing] Goal: A gap. Expected: Name it.');
  assert.equal(checkResult(check()).iteration, null);
});

test('locations: an unambiguous path:line is split, a whole file keeps its exact path, and an unsafe or absent location is null', () => {
  assert.deepEqual(location('src/a.ts:42', scrub), { path: 'src/a.ts', line: 42 });
  assert.deepEqual(location('src/a.ts', scrub), { path: 'src/a.ts', line: null });
  assert.deepEqual(location('docs/my notes.md:7', scrub), { path: 'docs/my notes.md', line: 7 });
  assert.deepEqual(location('src/a.ts:12-20', scrub), { path: 'src/a.ts:12-20', line: null });
  assert.deepEqual(location('src/a.ts:9007199254740991', scrub), { path: 'src/a.ts', line: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(location('src/a.ts:9007199254740992', scrub), { path: 'src/a.ts:9007199254740992', line: null });
  assert.deepEqual(location('src/a.ts:0', scrub), { path: 'src/a.ts:0', line: null });
  assert.deepEqual(location('.', scrub), { path: '.', line: null });
  // A path as the reviewer wrote it, a prompt tag in it too, as the classic file keeps it.
  assert.deepEqual(location('src/<patch>.ts:3', scrub), { path: 'src/<patch>.ts', line: 3 });
  for (const unsafe of ['', '  ', '/home/someone/.codex/auth.json', '~/.codex/config.toml', '../outside.ts', 'src/../../x', 'C:\\Users\\x', 'a\nb.ts', `src/${SECRET}.ts`]) {
    assert.equal(safePath(unsafe, scrub), null, JSON.stringify(unsafe));
  }
  const review = verdictResult('claude_review', 1, { items: [item('major', '/tmp/x/a.ts:3')] }, 'claude', metrics(), scrub, ATTEMPT);
  assert.deepEqual([review.findings[0]!.path, review.findings[0]!.line], [null, null]);
  const comment = lastReviewResult(1, { summary: '', comments: [{ path: '../x.ts', line: 0, text: 't', kind: 'change' }] }, 'last_review', metrics({ role: 'advisory' }), scrub, ATTEMPT);
  assert.deepEqual([comment.findings[0]!.path, comment.findings[0]!.line], [null, null]);
});

test('unknown or inapplicable measurements are null; the reported model is kept only when it differs from the setting', () => {
  const unknown = metricsOf({ startedAt: 'not a time', endedAt: END, costUsd: Number.NaN, tokens: { input: -1, cached_input: 0, output: 0 }, model: undefined, reported: null, effort: '', role: 'advisory' }, scrub);
  assert.deepEqual(unknown, { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'advisory' });
  assert.equal(metricsOf({ startedAt: END, endedAt: START, role: 'only' }, scrub).seconds, null);
  assert.equal(metricsOf({ startedAt: START, endedAt: START, role: 'only' }, scrub).seconds, 0);
  assert.deepEqual(metricsOf({ startedAt: START, endedAt: END, model: 'opus', reported: 'claude-opus-x', effort: 'high', costUsd: 0, role: 'joint' }, scrub),
    { seconds: 90.5, cost_usd: 0, tokens: null, model: 'opus', model_version: 'claude-opus-x', effort: 'high', role: 'joint' });
  assert.equal(metricsOf({ startedAt: START, endedAt: END, model: 'claude-opus-x', reported: 'claude-opus-x', role: 'only' }, scrub).model_version, null);
  assert.equal(metricsOf({ startedAt: START, endedAt: END, reported: 'claude-opus-x', role: 'only' }, scrub).model_version, 'claude-opus-x');
});

test('redaction: secrets and keys leave the finding text; the rest of the reviewer\'s text stays as written', () => {
  assert.equal(safeText(`Uses ${SECRET} and ${TOKEN}.`, scrub), 'Uses [redacted] and [redacted].');
  assert.equal(safeText(`The key sk-${'A'.repeat(24)} leaks.`, scrub), 'The key [redacted] leaks.');
  assert.equal(safeText('Keeps src/var/a.ts and https://example.com/home/x.', scrub), 'Keeps src/var/a.ts and https://example.com/home/x.');
  const result = verdictResult('claude_review', 1, { items: [{ path: 'src/a.ts', problem: `Leaks ${SECRET}`, expected: 'Read it from the environment.', severity: 'major' }] }, 'claude', metrics(), scrub, ATTEMPT);
  assert.equal(result.findings[0]!.text, 'Leaks [redacted] Expected: Read it from the environment.');
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('a finding quoting code keeps it, as the classic file does: a changed line, a short one, a diff hunk and a prompt tag stay in every mapping, its location too; a secret beside them is redacted', () => {
  const quoted = [
    'Line `+const value = computeTheValue(input, options);` drops the error.',
    'It says return legacyValue; only.',
    'The hunk diff --git a/x b/x\n@@ -1,2 +1,3 @@\n+x = 1 adds it.',
    'As the <task> block says, the reader is greeted.',
  ];
  for (const text of quoted) {
    assert.equal(safeText(text, scrub), text, text);
  }
  assert.deepEqual(location('src/a.ts:7', scrub), { path: 'src/a.ts', line: 7 });
  assert.equal(safeText(`It says return legacyValue; with ${SECRET}.`, scrub), 'It says return legacyValue; with [redacted].');
  const review = verdictResult('codex_gate', 2, { items: [item('nit', 'src/a.ts:1', quoted[0]), item('nit', 'src/a.ts:2', `Uses ${SECRET}.`)] }, 'codex', metrics(), scrub, ATTEMPT);
  assert.deepEqual(review.findings.map((found) => [found.text, found.path, found.line, found.source]), [
    [`${quoted[0]} Expected: Fix it.`, 'src/a.ts', 1, 'codex'], ['Uses [redacted]. Expected: Fix it.', 'src/a.ts', 2, 'codex'],
  ]);
  const last = lastReviewResult(1, { summary: 'S.', comments: [{ path: 'src/a.ts', line: 3, text: quoted[1]!, kind: 'question' }] }, 'last_review', metrics(), scrub, ATTEMPT);
  assert.equal(last.findings[0]!.text, `[question] ${quoted[1]}`);
  const simplify = simplifyResult(1, [{ path: 'src/a.ts', what: quoted[3]!, why: 'Shorter.' }] as never, 'simplify', metrics(), scrub, ATTEMPT);
  assert.equal(simplify.findings[0]!.text, `${quoted[3]} Why: Shorter.`);
  const checked = taskCheckResult(check({ output: { paraphrase: 'P.', findings: [{ ...finding('major', 'Goal'), problem: quoted[1]! }], files: [], verdict: 'not_ready' } }), 'not_ready', metrics({ role: 'primary' }), scrub, ATTEMPT);
  assert.equal(checked.findings[0]!.text, `[missing] Goal: ${quoted[1]} Expected: Name it.`);
});

test('a finding quoting a host path or a control character keeps it, with the same words as the classic output redaction stores', () => {
  const problem = 'Reads /tmp/x and /home/someone/notes.txt, then\u0000stops.\r';
  const expected = `Write to /var/run/app.pid without ${SECRET}.`;
  const classic = scrub.output({ items: [{ path: 'src/a.ts', problem, expected, severity: 'major' }] }).items[0]!;
  assert.equal(classic.problem, problem);
  assert.equal(classic.expected, 'Write to /var/run/app.pid without [redacted].');
  for (const text of [problem, '/tmp/x', 'Line\u0000one\r']) {
    assert.equal(safeText(text, scrub), text, JSON.stringify(text));
  }
  const review = verdictResult('claude_review', 1, { items: [item('major', 'src/a.ts:4', problem) as never] }, 'claude', metrics(), scrub, ATTEMPT);
  assert.equal(review.findings[0]!.text, `${classic.problem} Expected: Fix it.`);
  const gate = verdictResult('codex_gate', 1, { items: [{ path: 'src/a.ts', problem, expected, severity: 'major' }] as never }, 'codex', metrics(), scrub, ATTEMPT);
  assert.equal(gate.findings[0]!.text, `${classic.problem} Expected: ${classic.expected}`);
  assert.deepEqual([gate.findings[0]!.path, gate.findings[0]!.line], ['src/a.ts', null]);
});

test('a result read back keeps the fields of schema version 1 only; another version or a mistyped field is unsupported', () => {
  const result = checkResult(check({ codex: codexPart('ready') }));
  const withCodex = { ...result, metrics: { ...result.metrics, codex: metrics({ role: 'supplemental', tokens: { input: 1, cached_input: 0, output: 1 } }) } };
  assert.deepEqual(parseResult(JSON.parse(JSON.stringify(withCodex))), withCodex);
  assert.deepEqual(parseResult({ ...result, extra: 'x', metrics: { ...result.metrics, raw: 'body' } }), result);
  // A sidecar written before the command steps: no reason, classic_reason, reused_from or omissions; they read as null and [].
  const { reason: _reason, classic_reason: _classic, reused_from: _reused, omissions: _omissions, ...legacy } = result;
  assert.deepEqual(parseResult(JSON.parse(JSON.stringify(legacy))), result);
  for (const bad of [{ ...result, schema_version: 2 }, { ...result, step: 'deploy' }, { ...result, status: 'clean' }, { ...result, attempt: 'x' }, { ...result, iteration: 0 },
    { ...result, evidence: [{ path: 'x' }] }, { ...result, findings: [{ severity: 'minor', path: null, line: null, text: 't', source: 's' }] }, { ...result, metrics: { ...result.metrics, role: 'boss' } },
    { ...result, reason: 3 }, { ...result, classic_reason: [] }, { ...result, reused_from: 0 }, { ...result, omissions: [{ kind: 'log', reason: 'lost' }] }, { ...result, omissions: 'none' },
    { ...legacy, evidence: undefined },
    { ...result, evidence: [{ kind: 'log', path: `evidence/task_check/${result.attempt}/output.log`, note: 'n', producer: 'task_check', created_at: '2026-12-11T10:15:00.000Z' }] }, null, 'text']) {
    assert.equal(parseResult(bad), undefined, JSON.stringify(bad));
  }
});

test('an e2e result read back: its summary and screenshots, every omission kind and reason, and its exclusions; an older one without exclusions stays without; another step\'s exclusions are left out', () => {
  const folder = `evidence/e2e/${ATTEMPT}/`;
  const at = '2026-12-11T10:16:30.700Z';
  const files = {
    evidence: [
      { kind: 'log' as const, path: `${folder}output.log`, note: "the command's combined stdout and stderr, redacted", producer: 'e2e', created_at: at },
      { kind: 'summary' as const, path: `${folder}summary.txt`, note: 'e2e run summary', producer: 'e2e', created_at: at },
      { kind: 'screenshot' as const, path: `${folder}failed-1.png`, note: 'login.cy.ts › shows an error', producer: 'e2e', created_at: at },
      { kind: 'screenshot' as const, path: `${folder}failed-50.png`, note: '', producer: 'e2e', created_at: at },
    ],
    omissions: (['log', 'summary', 'screenshot', 'exclusions', 'artifacts'] as const).flatMap((kind) =>
      (['redaction unavailable', 'output withheld', 'write failed', 'unsafe path', 'too large', 'invalid'] as const).map((reason) => ({ kind, reason }))),
    exclusions: ['flaky.cy.ts', 'known › [redacted]'],
  };
  const passed = { status: 'pass' as const, reason: null, classicReason: null, reusedFrom: null };
  const e2e = commandResult('e2e', 1, passed, files, { startedAt: START, endedAt: END }, scrub, ATTEMPT);
  assert.deepEqual([e2e.status, e2e.exclusions, e2e.evidence.length, e2e.omissions.length], ['pass', files.exclusions, 4, 30]);
  assert.deepEqual(parseResult(JSON.parse(JSON.stringify(e2e))), e2e);
  // An empty list is a list; an older e2e result, or a run without the file, has none.
  const none = commandResult('e2e', 1, passed, { evidence: [], omissions: [], exclusions: [] }, { startedAt: START, endedAt: END }, scrub, ATTEMPT);
  assert.deepEqual(parseResult(JSON.parse(JSON.stringify(none)))?.exclusions, []);
  const { exclusions: _exclusions, ...older } = e2e;
  const read = parseResult(JSON.parse(JSON.stringify(older)));
  assert.equal(read !== undefined && 'exclusions' in read, false);
  assert.equal('exclusions' in commandResult('e2e', 1, passed, { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, ATTEMPT), false);
  // Another step keeps none: neither its mapping nor its reading keeps them.
  const tests = commandResult('tests', 1, passed, { evidence: [], omissions: [], exclusions: ['x'] }, { startedAt: START, endedAt: END }, scrub, ATTEMPT);
  assert.equal('exclusions' in tests, false);
  const readTests = parseResult({ ...JSON.parse(JSON.stringify(tests)), exclusions: ['x'] });
  assert.equal(readTests !== undefined && 'exclusions' in readTests, false);
  assert.deepEqual(readTests, tests);
  // A summary or screenshot on another step, under another name, or mistyped exclusions: unsupported.
  const summary = files.evidence[1]!;
  for (const bad of [
    { ...e2e, exclusions: 'flaky.cy.ts' }, { ...e2e, exclusions: [1] }, { ...e2e, exclusions: null },
    { ...e2e, evidence: [{ ...summary, path: `${folder}notes.txt` }] }, { ...e2e, evidence: [{ ...summary, kind: 'screenshot', path: `${folder}failed-0.png` }] },
    { ...e2e, evidence: [{ ...summary, kind: 'screenshot', path: `${folder}shot.png` }] }, { ...e2e, evidence: [{ ...summary, kind: 'video', path: `${folder}run.mp4` }] },
    { ...tests, evidence: [{ ...summary, path: `evidence/tests/${ATTEMPT}/summary.txt` }] },
    { ...e2e, omissions: [{ kind: 'video', reason: 'invalid' }] }, { ...e2e, omissions: [{ kind: 'screenshot', reason: 'huge' }] },
  ]) {
    assert.equal(parseResult(JSON.parse(JSON.stringify(bad))), undefined, JSON.stringify(bad).slice(0, 300));
  }
});

test('an e2e attempt\'s failed spec names: kept on a fresh failed proof, each redacted, blank names left out before and after; none without a redaction, on a pass, a reuse or an unavailable run; read back only on a failed e2e proof, a malformed value unsupported there', () => {
  const failed = { status: 'fail' as const, reason: 'failed', classicReason: null, reusedFrom: null };
  const proof = (outcome: 'failed' | 'passed' | 'unavailable', extra: object = {}) => ({ command_sha256: 'a'.repeat(64), started_at: START, ended_at: END, outcome, ...extra });
  const none = { evidence: [], omissions: [] };
  const times = { startedAt: START, endedAt: END };
  const names = ['forms.cy.ts › saves', '   ', '', `leak ${SECRET}`, '/home/someone/x.cy.ts', 'spec with spaces\nand a newline'];
  const e2e = commandResult('e2e', 1, failed, none, times, scrub, ATTEMPT, proof('failed'), names);
  assert.deepEqual(e2e.failed_tests, ['forms.cy.ts › saves', 'leak [redacted]', '[path withheld]', 'spec with spaces\nand a newline']);
  assert.deepEqual(parseResult(JSON.parse(JSON.stringify(e2e))), e2e);
  // A name that is blank only after the redaction is left out too.
  const blankAfter = { freeText: (text: string) => (text === 'gone' ? '  ' : text) };
  assert.deepEqual(commandResult('e2e', 1, failed, none, times, blankAfter, ATTEMPT, proof('failed'), ['gone', 'kept']).failed_tests, ['kept']);
  // Nothing left, no redaction, a reuse (by its iteration or its source), a pass, an unavailable run,
  // a proof that does not read back, no proof, or the tests step: no field.
  const absent = [
    commandResult('e2e', 1, failed, none, times, scrub, ATTEMPT, proof('failed'), [' ', '\n']),
    commandResult('e2e', 1, failed, none, times, scrub, ATTEMPT, proof('failed'), []),
    commandResult('e2e', 1, failed, none, times, undefined, ATTEMPT, proof('failed'), names),
    commandResult('e2e', 1, { ...failed, reusedFrom: 1 }, none, times, scrub, ATTEMPT, proof('failed'), names),
    commandResult('e2e', 1, failed, none, times, scrub, ATTEMPT, proof('failed', { source: { iteration: 1, attempt: ATTEMPT } }), names),
    commandResult('e2e', 1, { ...failed, status: 'pass' }, none, times, scrub, ATTEMPT, proof('passed'), names),
    commandResult('e2e', 1, { ...failed, status: 'needs_human' }, none, times, scrub, ATTEMPT, proof('unavailable'), names),
    commandResult('e2e', 1, failed, none, times, scrub, ATTEMPT, proof('failed', { started_at: END, ended_at: START }), names),
    commandResult('e2e', 1, failed, none, times, scrub, ATTEMPT, undefined, names),
    commandResult('tests', 1, failed, none, times, scrub, ATTEMPT, proof('failed'), names),
  ];
  for (const [index, result] of absent.entries()) {
    assert.equal('failed_tests' in result, false, String(index));
  }
  // Read back: a failed e2e proof's value must be an array of strings (an empty one stays); on a
  // passed or unavailable proof, without a proof and on another step it is left out.
  assert.deepEqual(parseResult({ ...JSON.parse(JSON.stringify(e2e)), failed_tests: [] })?.failed_tests, []);
  for (const bad of ['forms.cy.ts', [1], null, [['nested']], {}]) {
    assert.equal(parseResult({ ...JSON.parse(JSON.stringify(e2e)), failed_tests: bad }), undefined, JSON.stringify(bad));
  }
  const passed = commandResult('e2e', 1, { ...failed, status: 'pass' }, none, times, scrub, ATTEMPT, proof('passed'));
  const unavailable = commandResult('e2e', 1, { ...failed, status: 'needs_human' }, none, times, scrub, ATTEMPT, proof('unavailable'));
  const unproved = commandResult('e2e', 1, failed, none, times, scrub, ATTEMPT);
  const tests = commandResult('tests', 1, failed, none, times, scrub, ATTEMPT, proof('failed'));
  for (const other of [passed, unavailable, unproved, tests]) {
    for (const value of [['x'], 'x', null]) {
      assert.deepEqual(parseResult({ ...JSON.parse(JSON.stringify(other)), failed_tests: value }), other, `${other.step} ${other.command_proof?.outcome} ${JSON.stringify(value)}`);
    }
  }
});

test('attempt ids sort by start time, carry a unique suffix and fall back to now for an unreadable time', () => {
  const first = attemptId('2026-12-11T10:15:00.123Z');
  const second = attemptId('2026-12-11T10:15:00.124Z');
  assert.match(first, ATTEMPT_ID);
  assert.ok(first.startsWith('20261211T101500123Z-'));
  assert.ok(first < second);
  assert.notEqual(attemptId(START), attemptId(START));
  assert.match(attemptId('garbage'), ATTEMPT_ID);
  assert.match(attemptId('+275760-09-13T00:00:00.000Z'), ATTEMPT_ID);
});

async function stateDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'sf-review-results-'));
}

test('sidecar files: one per attempt beside the classic file, 0600, never over another; refused in a linked directory, the failure only logged', async () => {
  const dir = await stateDir();
  try {
    const iteration = join(dir, 'jobs', 'app', 'T-1', 'iterations', '001');
    await mkdir(iteration, { recursive: true });
    const classic = join(iteration, 'review.json');
    const make = (attempt: string): ReviewResult => verdictResult('claude_review', 1, { items: [] }, 'claude', metrics(), scrub, attempt);
    const one = await writeResult(classic, START, make);
    const two = await writeResult(classic, START, make);
    assert.notEqual(one, two);
    assert.match(one, /review\.result-20261211T101500123Z-[0-9a-f]{8}\.json$/);
    assert.equal(((await lstat(one)).mode & 0o777), 0o600);
    assert.deepEqual((await readdir(iteration)).filter((name) => name.endsWith('.tmp')), []);
    assert.equal(resultPath(classic, ATTEMPT), join(iteration, `review.result-${ATTEMPT}.json`));
    // A linked iteration directory: nothing written there, the gap logged with a fixed line, no throw.
    const real = join(dir, 'real');
    await mkdir(real);
    const linked = join(dir, 'jobs', 'app', 'T-1', 'iterations', '002');
    await symlink(real, linked);
    await assert.rejects(writeResult(join(linked, 'gate.json'), START, make), /not a directory of its own/);
    const lines: string[] = [];
    await recordResult({ workspace: 'app', ticket: 'T-1', stateDir: dir, cwd: '' }, 'codex_gate', join(linked, 'gate.json'), START, (_scrub, attempt) => make(attempt), (line) => lines.push(line));
    await recordResult({ workspace: 'app', ticket: 'T-1', stateDir: dir, cwd: '' }, 'simplify', join(dir, 'missing', 'simplify.json'), START, (_scrub, attempt) => make(attempt), (line) => lines.push(line));
    await recordResult({ workspace: 'app', ticket: 'T-1', stateDir: dir, cwd: '' }, 'last_review', join(iteration, 'last-review.json'), START, () => {
      throw new Error(`mapping failed at ${SECRET}`);
    }, (line) => lines.push(line));
    assert.deepEqual(lines, [resultGapLine({ workspace: 'app', ticket: 'T-1' }, 'codex_gate'), resultGapLine({ workspace: 'app', ticket: 'T-1' }, 'simplify'), resultGapLine({ workspace: 'app', ticket: 'T-1' }, 'last_review')]);
    assert.equal(lines[0], 'review results: app/T-1: codex_gate: an attempt\'s result could not be recorded; the classic outcome stands');
    assert.deepEqual(await readdir(real), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a stored result keeps a quoted code line as written and redacts a secret on disk, for a job\'s step and a Task check; it holds the result\'s fields only, no prompt or Patch', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const iteration = jobs.iterationDir('app', 'T-1', 1);
    const checks = join(dir, 'checks', 'app', 'T-1');
    await mkdir(iteration, { recursive: true });
    await mkdir(checks, { recursive: true });
    // The state's dashboard token: a literal secret of the store's redaction.
    const stateToken = '0a'.repeat(32);
    await writeFile(join(dir, 'dashboard-token'), `${stateToken}\n`);
    const items = [item('nit', 'src/a.ts:1', 'It still does return legacyValue; there.'), item('major', 'src/a.ts:2', `It logs ${stateToken}.`)];
    // The gate started after the check (START), so the results read back in this order.
    await recordResult({ workspace: 'app', ticket: 'T-1', stateDir: dir, cwd: '' }, 'codex_gate', join(iteration, 'gate.json'), END, (site, attempt) => verdictResult('codex_gate', 1, { items }, 'codex', metrics(), site, attempt));
    const record = check({ output: { paraphrase: 'P.', findings: [{ ...finding('major', 'Goal'), problem: 'The line +const greeting = welcomeTheReader(name); greets no one.' }], files: [], verdict: 'not_ready' } });
    await recordCheckResult(dir, join(checks, `${'b'.repeat(16)}.json`), record, recordVerdict(record));
    const results = await jobReviewResults(jobs, { workspace: 'app', ticket: 'T-1', iteration: 1 });
    assert.deepEqual(results.map((result) => [result.step, result.findings.map((found) => [found.text, found.path, found.line])]), [
      ['task_check', [['[missing] Goal: The line +const greeting = welcomeTheReader(name); greets no one. Expected: Name it.', null, null]]],
      ['codex_gate', [['It still does return legacyValue; there. Expected: Fix it.', 'src/a.ts', 1], ['It logs [redacted]. Expected: Fix it.', 'src/a.ts', 2]]],
    ]);
    const stored = await Promise.all([iteration, checks].map(async (folder) => (await readdir(folder)).filter((name) => name.includes('.result-')).map((name) => join(folder, name))));
    assert.equal(stored.flat().length, 2);
    for (const path of stored.flat()) {
      const text = await readFile(path, 'utf8');
      assert.equal(text.includes(stateToken), false);
      assert.deepEqual(Object.keys(JSON.parse(text) as object).sort(), ['attempt', 'classic_reason', 'evidence', 'findings', 'iteration', 'metrics', 'omissions', 'reason', 'reused_from', 'schema_version', 'status', 'step']);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a stored Task check withholds an unsafe file location from its path, line and text; a Task section and a safe path stay', async () => {
  const dir = await stateDir();
  try {
    const checks = join(dir, 'checks', 'app', 'T-1');
    await mkdir(checks, { recursive: true });
    const unsafe = ['/home/user/private.ts:42', '../private.ts:42', '~/.codex/auth.json:1', 'C:\\Users\\x\\private.ts:3', 'src/../../private.ts:5', '/home/user/private.ts:9007199254740992', '/home/user/private.ts', '../private.ts'];
    const findings = [...unsafe.map((where) => finding('major', where, 'contradiction')), finding('major', 'Goal'), finding('nit', 'src/a.ts:42'), finding('nit', 'src/a.ts:0')];
    const record = check({ output: { paraphrase: 'P.', findings, files: [], verdict: 'not_ready' } });
    await recordCheckResult(dir, join(checks, `${'c'.repeat(16)}.json`), record, recordVerdict(record));
    const [result] = await jobReviewResults(new JobStore(dir), { workspace: 'app', ticket: 'T-1', iteration: 1 });
    assert.deepEqual(result!.findings.map((found) => [found.text, found.path, found.line]), [
      ...unsafe.map(() => ['[contradiction] A gap. Expected: Name it.', null, null]),
      ['[missing] Goal: A gap. Expected: Name it.', null, null],
      ['[missing] A gap. Expected: Name it.', 'src/a.ts', 42],
      ['[missing] src/a.ts:0: A gap. Expected: Name it.', null, null],
    ]);
    const [name] = (await readdir(checks)).filter((entry) => entry.includes('.result-'));
    const text = await readFile(join(checks, name!), 'utf8');
    for (const hidden of ['private.ts', '/home/user', 'auth.json', 'Users']) {
      assert.equal(text.includes(hidden), false, hidden);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a job\'s results for its page: every iteration\'s and the ticket\'s Task checks in start order; a malformed, unsupported, misnamed or linked file is a gap', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const first = jobs.iterationDir('app', 'T-1', 1);
    const second = jobs.iterationDir('app', 'T-1', 2);
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    const checks = join(dir, 'checks', 'app', 'T-1');
    await mkdir(checks, { recursive: true });
    const record = check();
    await writeFile(join(checks, `${'a'.repeat(16)}.json`), JSON.stringify(record));
    await recordCheckResult(dir, join(checks, `${'a'.repeat(16)}.json`), record, recordVerdict(record), { model: 'opus', effort: 'high' });
    await writeResult(join(second, 'gate.json'), '2026-12-11T10:20:00.000Z', (attempt) => verdictResult('codex_gate', 2, { items: [] }, 'codex', metrics(), scrub, attempt));
    await writeResult(join(first, 'review.json'), '2026-12-11T10:10:00.000Z', (attempt) => verdictResult('claude_review', 1, { items: [item('major')] }, 'claude', metrics(), scrub, attempt));
    // Gaps: malformed JSON, another schema version, a result whose iteration is not its directory's,
    // a step that is not its stem's, a link to a valid result, and a stem of no step.
    const valid = JSON.parse(await readFile((await readdir(first)).map((name) => join(first, name)).find((path) => path.includes('.result-'))!, 'utf8')) as ReviewResult;
    await writeFile(join(first, 'review.result-20261211T101000000Z-ffffffff.json'), '{ not json');
    await writeFile(join(first, 'review.result-20261211T101000001Z-fffffffe.json'), JSON.stringify({ ...valid, schema_version: 2, attempt: '20261211T101000001Z-fffffffe' }));
    await writeFile(join(second, 'review.result-20261211T101000002Z-fffffffd.json'), JSON.stringify({ ...valid, attempt: '20261211T101000002Z-fffffffd' }));
    await writeFile(join(first, 'gate.result-20261211T101000003Z-fffffffc.json'), JSON.stringify({ ...valid, attempt: '20261211T101000003Z-fffffffc' }));
    await writeFile(join(dir, 'outside.json'), JSON.stringify({ ...valid, attempt: '20261211T101000004Z-fffffffb' }));
    await symlink(join(dir, 'outside.json'), join(first, 'review.result-20261211T101000004Z-fffffffb.json'));
    await writeFile(join(first, 'meta.result-20261211T101000005Z-fffffffa.json'), JSON.stringify({ ...valid, attempt: '20261211T101000005Z-fffffffa' }));
    const results = await jobReviewResults(jobs, { workspace: 'app', ticket: 'T-1', iteration: 2 });
    assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status]), [['claude_review', 1, 'findings'], ['task_check', null, 'pass'], ['codex_gate', 2, 'pass']]);
    const checked = results[1]!;
    assert.deepEqual([checked.metrics.model, checked.metrics.model_version, checked.metrics.effort, checked.metrics.cost_usd, checked.metrics.role], ['opus', 'claude-x-20260101', 'high', 0.42, 'primary']);
    // A job before its first iteration, or of a ticket with no folder: none, no throw.
    assert.deepEqual(await jobReviewResults(jobs, { workspace: 'app', ticket: 'T-9', iteration: 0 }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A dashboard capture's result of iteration 2 with its screenshots' entries.
const SHOTS_ATTEMPT = '20261213T101500123Z-0a1b2c3d';
const shot = (n: number, note: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'screenshot', path: `evidence/dashboard_screenshots/${SHOTS_ATTEMPT}/dashboard-${n}.png`, note, producer: 'dashboard_screenshots', created_at: START, ...extra,
});
const shotsResult = (evidence: unknown[], extra: Record<string, unknown> = {}): unknown => ({ ...dashboardScreenshotsResult(2, [], { startedAt: START, endedAt: END }, SHOTS_ATTEMPT), evidence, ...extra });

test('a dashboard capture\'s result reads back with its screenshots only: each named dashboard-<N>.png, made by the capture, a page and a theme as its note, each note and file once; anything else is unsupported, and the tests\' and e2e command proof stays theirs', () => {
  const kept = parseResult(shotsResult([shot(1, '#board [light]'), shot(2, '#board [dark]'), shot(3, '#fixture/SF-1/mr [dark]')]));
  assert.deepEqual(kept?.evidence.map((entry) => entry.note), ['#board [light]', '#board [dark]', '#fixture/SF-1/mr [dark]']);
  assert.deepEqual([kept?.step, kept?.status, kept?.findings, kept?.metrics.seconds], ['dashboard_screenshots', 'pass', [], 90.5]);
  const refused: Array<[string, unknown[]]> = [
    ['an e2e screenshot\'s name', [shot(1, '#board [light]', { path: `evidence/dashboard_screenshots/${SHOTS_ATTEMPT}/failed-1.png` })]],
    ['a log', [shot(1, '#board [light]', { kind: 'log', path: `evidence/dashboard_screenshots/${SHOTS_ATTEMPT}/output.log` })]],
    ['a summary', [shot(1, '#board [light]', { kind: 'summary', path: `evidence/dashboard_screenshots/${SHOTS_ATTEMPT}/summary.txt` })]],
    ['position zero', [shot(0, '#board [light]')]],
    ['another folder', [shot(1, '#board [light]', { path: `evidence/e2e/${SHOTS_ATTEMPT}/dashboard-1.png` })]],
    ['another producer', [shot(1, '#board [light]', { producer: 'e2e' })]],
    ['no hash', [shot(1, 'board [light]')]],
    ['another theme', [shot(1, '#board [sepia]')]],
    ['a space in the page', [shot(1, '#board x [light]')]],
    ['two lines', [shot(1, '#board [light]\n#goals [dark]')]],
    ['a note twice', [shot(1, '#board [light]'), shot(2, '#board [light]')]],
    ['a file twice', [shot(1, '#board [light]'), shot(1, '#board [dark]')]],
  ];
  for (const [what, evidence] of refused) {
    assert.equal(parseResult(shotsResult(evidence)), undefined, what);
  }
  // A command proof is the tests' and the e2e step's only: on a capture it is left out, not kept.
  const proof = { command_sha256: 'a'.repeat(64), started_at: START, ended_at: END, outcome: 'passed' };
  assert.equal(parseResult(shotsResult([shot(1, '#board [light]')], { command_proof: proof }))?.command_proof, undefined);
  const tests = commandResult('tests', 2, { status: 'pass', reason: null, classicReason: null, reusedFrom: null }, { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, ATTEMPT, proof as never);
  assert.deepEqual(parseResult(JSON.parse(JSON.stringify(tests)))?.command_proof, proof);
});

test('a dashboard capture\'s expected labels: absent on a legacy capture and when none are given; present, a nonempty list of unique page labels paired light then dark by page; empty, duplicate, malformed or mispaired labels make the result unsupported; on another step they are left out', () => {
  const evidence = [shot(1, '#board [light]'), shot(2, '#board [dark]')];
  // Without labels: none written, a legacy result reads back without them.
  const legacy = dashboardScreenshotsResult(2, [], { startedAt: START, endedAt: END }, SHOTS_ATTEMPT);
  assert.equal(Object.hasOwn(legacy, 'dashboard_expected_labels'), false);
  assert.equal(Object.hasOwn(parseResult(shotsResult(evidence))!, 'dashboard_expected_labels'), false);
  // Valid pairs, as given and as read back.
  const pairs = ['#board [light]', '#board [dark]', '#fixture/SF-1/mr [light]', '#fixture/SF-1/mr [dark]'];
  assert.deepEqual(dashboardScreenshotsResult(2, [], { startedAt: START, endedAt: END }, SHOTS_ATTEMPT, pairs).dashboard_expected_labels, pairs);
  assert.deepEqual(parseResult(shotsResult(evidence, { dashboard_expected_labels: pairs }))?.dashboard_expected_labels, pairs);
  assert.deepEqual(parseResult(shotsResult(evidence, { dashboard_expected_labels: ['#a [light]', '#a [dark]'] }))?.dashboard_expected_labels, ['#a [light]', '#a [dark]']);
  const refused: Array<[string, unknown]> = [
    ['empty', []], ['not a list', '#board [light]'], ['null', null], ['one label', ['#board [light]']], ['a duplicate', ['#board [light]', '#board [dark]', '#board [light]', '#board [dark]']],
    ['dark first', ['#board [dark]', '#board [light]']], ['two pages', ['#board [light]', '#goals [dark]']], ['two lights', ['#board [light]', '#goals [light]']],
    ['no hash', ['board [light]', 'board [dark]']], ['another theme', ['#board [light]', '#board [sepia]']], ['a space', ['#board x [light]', '#board x [dark]']], ['a number', [1, 2]],
    ['an odd count', ['#board [light]', '#board [dark]', '#goals [light]']],
  ];
  for (const [what, labels] of refused) {
    assert.equal(parseResult(shotsResult(evidence, { dashboard_expected_labels: labels })), undefined, what);
  }
  // On another step: left out.
  const tests = commandResult('tests', 2, { status: 'pass', reason: null, classicReason: null, reusedFrom: null }, { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, ATTEMPT);
  assert.equal(Object.hasOwn(parseResult({ ...JSON.parse(JSON.stringify(tests)) as object, dashboard_expected_labels: ['x'] })!, 'dashboard_expected_labels'), false);
});

test('a dashboard capture\'s result is found by the job\'s page (jobReviewResults), by its attempt (readCommandAttempt, jobCommandResult) and at its canonical path; another iteration\'s stem or a later iteration\'s is not', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const job = { workspace: 'software-factory', ticket: 'SF-9', iteration: 2 };
    const jobDir = jobs.dir(job.workspace, job.ticket);
    const labels = ['#board [light]', '#board [dark]'];
    const png = Buffer.concat([PNG_SIGNATURE, Buffer.from('fixture')]);
    const saved = await saveDashboardScreenshots(jobDir, 2, '2026-12-13T10:15:00.123Z', labels, labels.map((label) => ({ label, png })));
    assert.equal(canonicalResultPath('dashboard_screenshots', 2, saved.attempt), `dashboard-screenshots-2.result-${saved.attempt}.json`);
    assert.equal((await readdir(jobDir)).includes(`dashboard-screenshots-2.result-${saved.attempt}.json`), true);
    assert.deepEqual((await jobReviewResults(jobs, job)).map((result) => [result.step, result.attempt]), [['dashboard_screenshots', saved.attempt]]);
    assert.deepEqual(await readCommandAttempt(jobs, job, 'dashboard_screenshots', 2, saved.attempt), saved);
    // The labels the capture took, published in the same result.
    assert.deepEqual(saved.dashboard_expected_labels, labels);
    assert.deepEqual(await jobCommandResult(jobs, job, saved.attempt, saved.evidence[1]!.path), saved);
    assert.equal(await jobCommandResult(jobs, job, saved.attempt, `evidence/dashboard_screenshots/${saved.attempt}/dashboard-3.png`), undefined);
    // Not as another step, iteration or attempt; not past the job's iteration.
    assert.equal(await readCommandAttempt(jobs, job, 'e2e', 2, saved.attempt), undefined);
    assert.equal(await readCommandAttempt(jobs, job, 'dashboard_screenshots', 1, saved.attempt), undefined);
    assert.equal(await readCommandAttempt(jobs, { ...job, iteration: 1 }, 'dashboard_screenshots', 2, saved.attempt), undefined);
    assert.deepEqual(await jobReviewResults(jobs, { ...job, iteration: 1 }), []);
    // The bound read: its canonical path and its bytes' SHA-256.
    const bytes = await readFile(join(jobDir, `dashboard-screenshots-2.result-${saved.attempt}.json`));
    const ref = { attempt: saved.attempt, path: `dashboard-screenshots-2.result-${saved.attempt}.json`, step: 'dashboard_screenshots' as const, iteration: 2, sha256: createHash('sha256').update(bytes).digest('hex') };
    assert.deepEqual(await readBoundResult(jobDir, ref), saved);
    assert.equal(await readBoundResult(jobDir, { ...ref, path: `e2e-2.result-${saved.attempt}.json` }), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
