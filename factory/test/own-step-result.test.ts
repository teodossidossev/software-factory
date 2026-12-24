// A workspace's own step (src/own-step-result.ts): its unified result with and without a Fix, a
// failed and a cancelled session's, the redaction of its comments; its own_step event (counts, the
// cut and the redaction of its summary and error) and its stop's message; its file as recordOwnStep
// writes it, read back by the iteration's scan and by a bound reference; and the results a reader
// refuses: a skill result without a valid step_id, another kind's with one.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type ClaudeSettings, recordOwnStep } from '../src/execution/review-result-hooks.js';
import { type Job, JobStore } from '../src/jobs.js';
import { type LastReviewOutput, lastReviewComments, MAX_COMMENT_CHARS, MAX_COMMENTS, MAX_SUMMARY_CHARS } from '../src/last-review.js';
import { ownStepEvent, ownStepFailed, type OwnStepOutcome, ownStepResult } from '../src/own-step-result.js';
import { Redactor } from '../src/redact.js';
import { canonicalResultPath, iterationResults, readBoundResult, resultGapLine } from '../src/review-result-store.js';
import { lastReviewResult, metricsOf, parseResult, type ResultMetrics, type ReviewResult, verdictResult } from '../src/review-results.js';

const SECRET = 'fake-secret-value-0123456789';
const scrub = new Redactor({ cwd: '/wt/T-1', env: { ANTHROPIC_FAKE_SECRET: SECRET }, home: '/home/someone' });
const ATTEMPT = '20261224T101500123Z-0a1b2c3d';
const START = '2026-12-24T10:15:00.123Z';
const END = '2026-12-24T10:16:30.623Z';
const metrics: ResultMetrics = metricsOf({ startedAt: START, endedAt: END, role: 'advisory' }, scrub);

const comment = (kind: 'change' | 'question' | 'follow_up', text: string, path = 'src/a.ts', line = 3): LastReviewOutput['comments'][number] => ({ path, line, text, kind });
const THREE: LastReviewOutput = { summary: 'Fine.', comments: [comment('change', 'Rename it.'), comment('question', 'Why here?', 'README.md', 1), comment('follow_up', 'Later.', 'src/b.ts', 40)] };
const ended = { usage: null, model: null, startedAt: START, endedAt: END };
const answered = (output: LastReviewOutput): OwnStepOutcome => ({ ok: true, output, costUsd: null, ...ended });

async function withJobs(work: (jobs: JobStore, job: Job, iterationDir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'sf-own-step-'));
  try {
    const jobs = new JobStore(dir);
    const iterationDir = jobs.iterationDir('app', 'T-1', 1);
    await mkdir(iterationDir, { recursive: true });
    await work(jobs, { workspace: 'app', ticket: 'T-1', iteration: 1, worktree: '/wt/T-1' } as Job, iterationDir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('ownStepResult: with a Fix each change is a major finding and the rest advice; without one every comment is advice and the step passes', () => {
  const fixed = ownStepResult(2, 'human_review', THREE, true, metrics, scrub, ATTEMPT);
  assert.deepEqual(fixed, {
    schema_version: 1, step: 'skill', step_id: 'human_review', attempt: ATTEMPT, iteration: 2, status: 'findings', reason: null, classic_reason: null, reused_from: null,
    findings: [
      { severity: 'major', path: 'src/a.ts', line: 3, text: '[change] Rename it.', source: 'human_review' },
      { severity: 'advice', path: 'README.md', line: 1, text: '[question] Why here?', source: 'human_review' },
      { severity: 'advice', path: 'src/b.ts', line: 40, text: '[follow_up] Later.', source: 'human_review' },
    ],
    omissions: [], evidence: [], metrics,
  });
  const advisory = ownStepResult(2, 'human_review', THREE, false, metrics, scrub, ATTEMPT);
  assert.deepEqual([advisory.status, advisory.findings], ['pass', fixed.findings.map((finding) => ({ ...finding, severity: 'advice' }))]);
  // No change among the comments, and no comments at all: pass, with a Fix too.
  const asked = ownStepResult(2, 'human_review', { ...THREE, comments: THREE.comments.slice(1) }, true, metrics, scrub, ATTEMPT);
  assert.deepEqual([asked.status, asked.findings.map((finding) => finding.severity)], ['pass', ['advice', 'advice']]);
  for (const fix of [true, false]) {
    const none = ownStepResult(2, 'human_review', { summary: '', comments: [] }, fix, metrics, scrub, ATTEMPT);
    assert.deepEqual([none.status, none.findings], ['pass', []]);
  }
  for (const each of [fixed, advisory, asked]) {
    assert.deepEqual(parseResult(JSON.parse(JSON.stringify(each))), each);
  }
});

test('ownStepResult: no answer is fail without findings; a session cancelled once launched is fail with the reason cancelled, whatever its answer', () => {
  const failed = ownStepResult(1, 'human_review', undefined, true, metrics, scrub, ATTEMPT);
  assert.deepEqual([failed.status, failed.reason, failed.findings, failed.step_id], ['fail', null, [], 'human_review']);
  for (const output of [undefined, THREE]) {
    const cancelled = ownStepResult(1, 'human_review', output, true, metrics, scrub, ATTEMPT, 'cancelled');
    assert.deepEqual([cancelled.status, cancelled.reason, cancelled.findings], ['fail', 'cancelled', []]);
    assert.deepEqual(parseResult(JSON.parse(JSON.stringify(cancelled))), cancelled);
  }
});

test('ownStepResult keeps, cuts and withholds as lastReviewResult: a secret redacted, a path outside the repository without its line, a long text and the comments past the limit cut', () => {
  const output: LastReviewOutput = { summary: 'S.', comments: [
    comment('change', `It logs ${SECRET}.`), comment('change', 'Not here.', '/home/someone/c.ts', 7), comment('question', 'Nor here.', '../x.ts', 7), comment('change', `${'x'.repeat(MAX_COMMENT_CHARS + 50)} tail`, './src/b.ts'),
    ...Array.from({ length: MAX_COMMENTS }, () => comment('question', 'Short.')),
  ] };
  const own = ownStepResult(1, 'human_review', output, true, metrics, scrub, ATTEMPT);
  const last = lastReviewResult(1, output, 'human_review', metrics, scrub, ATTEMPT);
  assert.deepEqual(own.findings.map((finding) => ({ ...finding, severity: 'advice' })), last.findings);
  assert.equal(own.findings.length, MAX_COMMENTS);
  assert.ok(!JSON.stringify(own).includes(SECRET));
  assert.deepEqual(own.findings.slice(0, 4).map((finding) => [finding.severity, finding.path, finding.line]), [['major', 'src/a.ts', 3], ['major', null, null], ['advice', null, null], ['major', './src/b.ts', 3]]);
});

test('a secret the cut of a comment would fall into is redacted first, so no part of it stays, in the result and in the file recordOwnStep writes; the comment keeps its limit', async () => {
  // A literal secret of the environment, and a key recognised by its form alone.
  const key = `sk-${'A'.repeat(24)}`;
  const across = (secret: string): string => `${'x'.repeat(MAX_COMMENT_CHARS - 12)} ${secret} tail`;
  const limit = '[change] '.length + MAX_COMMENT_CHARS;
  for (const [secret, start] of [[SECRET, SECRET.slice(0, 6)], [key, 'sk-']] as const) {
    const output: LastReviewOutput = { summary: 'S.', comments: [comment('change', across(secret))] };
    for (const result of [ownStepResult(1, 'human_review', output, true, metrics, scrub, ATTEMPT), lastReviewResult(1, output, 'last_review', metrics, scrub, ATTEMPT)]) {
      const [found] = result.findings;
      assert.ok(found!.text.startsWith('[change] xxx') && !found!.text.includes(start), found!.text.slice(-30));
      assert.ok(found!.text.length <= limit);
    }
  }
  await withJobs(async (jobs, job, dir) => {
    const ref = await recordOwnStep(jobs, job, 1, 'human_review', answered({ summary: 'S.', comments: [comment('change', across(key))] }), true, {} as ClaudeSettings);
    const stored = await readFile(join(dir, `skill.result-${ref!.id}.json`), 'utf8');
    assert.ok(stored.includes('[change] xxx') && !stored.includes('sk-'));
  });
});

test('ownStepEvent: the result\'s attempt or null after a gap, the counts of the comments kept and of those that go to a Fix, the summary cut as the last review\'s', () => {
  const ref = { id: ATTEMPT, path: `iterations/001/skill.result-${ATTEMPT}.json` };
  assert.deepEqual(ownStepEvent('human_review', answered(THREE), true, ref, scrub), { type: 'own_step', step: 'human_review', attempt: ATTEMPT, summary: 'Fine.', comments: 3, to_fix: 1 });
  assert.deepEqual(ownStepEvent('human_review', answered(THREE), false, undefined, scrub), { type: 'own_step', step: 'human_review', attempt: null, summary: 'Fine.', comments: 3, to_fix: 0 });
  const many: LastReviewOutput = { summary: 's'.repeat(MAX_SUMMARY_CHARS + 100), comments: Array.from({ length: MAX_COMMENTS + 5 }, () => comment('change', 'x')) };
  const event = ownStepEvent('human_review', answered(many), true, ref, scrub);
  assert.deepEqual([event.summary, event.comments, event.to_fix], [lastReviewComments(many).summary, MAX_COMMENTS, MAX_COMMENTS]);
  assert.ok(event.summary.length <= MAX_SUMMARY_CHARS);
});

test('ownStepEvent redacts a secret in the summary, at its cut too, and in the error; a time limit is timed_out', () => {
  const told = ownStepEvent('human_review', answered({ summary: `It logs ${SECRET}.`, comments: [] }), true, undefined, scrub);
  assert.deepEqual([told.summary, told.comments], [scrub.freeText(`It logs ${SECRET}.`), 0]);
  assert.ok(!told.summary.includes(SECRET));
  // A secret the cut would fall into: no part of it stays.
  const cut = ownStepEvent('human_review', answered({ summary: `${'s'.repeat(MAX_SUMMARY_CHARS - 12)} ${SECRET}`, comments: [] }), true, undefined, scrub);
  assert.ok(!cut.summary.includes(SECRET.slice(0, 6)), cut.summary.slice(-30));
  const failure = { ok: false as const, message: `Refused: ${SECRET}`, ...ended };
  const failed = ownStepEvent('human_review', failure, true, { id: ATTEMPT, path: 'p' }, scrub);
  assert.deepEqual(failed, { type: 'own_step', step: 'human_review', attempt: ATTEMPT, summary: '', comments: 0, to_fix: 0, error: scrub.freeText(`Refused: ${SECRET}`) });
  assert.ok(!failed.error!.includes(SECRET));
  assert.equal(ownStepEvent('human_review', { ...failure, timedOut: true }, true, undefined, scrub).timed_out, true);
});

test('ownStepFailed: the step and its error on the first line, what to do on the second', () => {
  assert.equal(ownStepFailed('human_review', 'The session ended:\n  no answer.\n'),
    'The step human_review failed: The session ended: no answer.\nRetry review runs it again. A message goes to the Implementer, and the reviews follow without the step.');
});

test('recordOwnStep: each attempt a skill.result file of its own with the step\'s id and the session\'s measurements, read back by the iteration\'s scan and by a bound reference; no skill.json', async () => {
  await withJobs(async (jobs, job, dir) => {
    const settings = { reviewModel: 'opus', reviewEffort: 'high' } as unknown as ClaudeSettings;
    const outcome: OwnStepOutcome = { ok: true, output: THREE, costUsd: 0.05, usage: { costUsd: 0.05, tokens: { input: 10, cached_input: 4, output: 2 } } as never, model: 'claude-opus-x', startedAt: START, endedAt: END };
    const refs = [
      await recordOwnStep(jobs, job, 1, 'human_review', outcome, true, settings),
      await recordOwnStep(jobs, job, 1, 'human_review', { ok: false, message: 'No answer.', ...ended }, true, settings),
      await recordOwnStep(jobs, job, 1, 'copy_check', outcome, false, settings, true),
    ];
    assert.deepEqual((await readdir(dir)).sort(), refs.map((ref) => `skill.result-${ref!.id}.json`).sort());
    const found = await iterationResults(jobs, 'app', 'T-1', 1);
    const byId = new Map(found.results.map(({ stem, result }) => [result.attempt, { stem, result }]));
    assert.deepEqual(refs.map((ref) => [byId.get(ref!.id)!.stem, byId.get(ref!.id)!.result.step_id, byId.get(ref!.id)!.result.status, byId.get(ref!.id)!.result.reason]), [
      ['skill', 'human_review', 'findings', null], ['skill', 'human_review', 'fail', null], ['skill', 'copy_check', 'fail', 'cancelled'],
    ]);
    const { result } = byId.get(refs[0]!.id)!;
    assert.deepEqual(result.metrics, { seconds: 90.5, cost_usd: 0.05, tokens: { input: 10, cached_input: 4, output: 2 }, model: 'opus', model_version: 'claude-opus-x', effort: 'high', role: 'advisory' });
    // The bound read: the canonical path and the bytes' SHA-256.
    const path = `iterations/001/skill.result-${refs[0]!.id}.json`;
    assert.deepEqual([refs[0]!.path, canonicalResultPath('skill', 1, refs[0]!.id)], [path, path]);
    const jobDir = jobs.dir('app', 'T-1');
    const bound = { attempt: refs[0]!.id, path, step: 'skill' as const, iteration: 1, sha256: createHash('sha256').update(await readFile(join(jobDir, path))).digest('hex') };
    assert.deepEqual(await readBoundResult(jobDir, bound), result);
    assert.equal(await readBoundResult(jobDir, { ...bound, step: 'last_review' }), undefined);
  });
});

test('recordOwnStep: a result that cannot be written is a gap, logged and never thrown', async (t) => {
  await withJobs(async (jobs, job, dir) => {
    await rm(dir, { recursive: true });
    await writeFile(dir, 'a file in the folder\'s place');
    const lines: unknown[] = [];
    t.mock.method(console, 'error', (line: unknown) => lines.push(line));
    assert.equal(await recordOwnStep(jobs, job, 1, 'human_review', answered(THREE), true, {} as ClaudeSettings), undefined);
    assert.deepEqual(lines, [resultGapLine(job, 'skill')]);
  });
});

test('parseResult and the iteration\'s scan: a skill result needs a valid step_id and no other kind may hold one; the valid files beside a refused one stay', async () => {
  const skill = ownStepResult(1, 'human_review', THREE, true, metrics, scrub, ATTEMPT);
  const review = verdictResult('claude_review', 1, { items: [] }, 'claude', metrics, scrub, ATTEMPT);
  const { step_id: _id, ...without } = skill;
  const refused: Array<[string, unknown]> = [
    ['none', without], ...['', 'Human review', '1st', '../x', null, 7, ['human_review']].map((id): [string, unknown] => [JSON.stringify(id), { ...skill, step_id: id }]),
    ['another kind', { ...review, step_id: 'human_review' }], ['another kind, null', { ...review, step_id: null }],
    ['last review', { ...lastReviewResult(1, THREE, 'last_review', metrics, scrub, ATTEMPT), step_id: 'human_review' }],
  ];
  for (const [name, value] of refused) {
    assert.equal(parseResult(JSON.parse(JSON.stringify(value))), undefined, name);
  }
  await withJobs(async (jobs, _job, dir) => {
    const id = (n: number): string => `20261224T101500123Z-0000000${n}`;
    const write = (stem: string, n: number, value: object): Promise<void> => writeFile(join(dir, `${stem}.result-${id(n)}.json`), JSON.stringify({ ...value, attempt: id(n) }));
    await write('skill', 1, without);
    await write('skill', 2, { ...skill, step_id: 'Human review' });
    await write('review', 3, { ...review, step_id: 'human_review' });
    await write('skill', 4, skill);
    await write('review', 5, review);
    // A result under another step's file name is not that step's.
    await write('skill', 6, review);
    const { results } = await iterationResults(jobs, 'app', 'T-1', 1);
    assert.deepEqual(results.map(({ stem, result }: { stem: string; result: ReviewResult }) => [stem, result.step, result.attempt]).sort(), [['review', 'claude_review', id(5)], ['skill', 'skill', id(4)]]);
  });
});
