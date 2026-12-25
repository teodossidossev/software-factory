// SF-067 end to end, split from test/pause.test.ts (SF-152: one file ran near run-tests' per-file
// limit): the usage limit (SF-072) in a turn, the Claude review, the gate and the simplification
// pass, a parked job across an sf serve restart, and the images a Resume finds (SF-065). A review
// round's park is captured with its resolved limit (parsed, or the fallback) and its fresh attempt,
// with no classic record; the Resume's round reuses the sibling's stored attempt. A classic MR
// preparation's MR text turn and conflict turns (its rebase's and the move's) park and replay, an
// Abort that comes first wins. On the workflow engine the MR text turn parks too and runs again on
// Resume and at the reset. The shared helpers are test/support/pause.ts's.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { addAttachment, removeAttachment } from '../src/attachments.js';
import { type Job, JobStore, now } from '../src/jobs.js';
import { firstPrompt, imagesChangedNote } from '../src/execution.js';
import { tryLock } from '../src/pid-lock.js';
import { conflictPrompt } from '../src/prompts.js';
import { saveRegistry } from '../src/registry.js';
import { writeTask } from '../src/task-file.js';
import type { ReviewRoundInputV1 } from '../src/workflow-review-input.js';
import { call, codexLog, codexScript, type Env, fakeCodex, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, task, temp, turnsStarted, waitFor, jobPrompt } from './support/harness.js';
import { CLEAN, count, eventsOf, FIX, GATE_CLEAN, jobDir, LONG, mrText, nothingRuns, until, worktreeOf } from './support/pause.js';

// SF-072: the usage limit. The known messages as the sessions end with them.
const CLAUDE_LIMIT = "You've hit your 5-hour limit · resets 3am (Europe/Sofia)";
const LIMIT_ERROR = { subtype: 'error_during_execution', errors: [CLAUDE_LIMIT] };

// The review round captures of the ticket's iteration, oldest first.
async function roundsIn(jobs: JobStore, ticket: string, iteration: number): Promise<ReviewRoundInputV1[]> {
  const dir = jobs.iterationDir('app', ticket, iteration);
  const names = (await readdir(dir)).filter((name) => /^review-round-.+\.json$/.test(name)).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as ReviewRoundInputV1));
}

async function waitParked(env: Env, ticket: string, other?: string): Promise<import('../src/jobs.js').Job> {
  const jobs = new JobStore(env.state);
  await until(`${ticket} to park`, async () => {
    const job = await jobs.read('app', ticket);
    return job?.state === 'waiting_limit' && job.paused?.at !== other;
  });
  return (await jobs.read('app', ticket))!;
}

test('Usage limit in a turn (SF-072): the job parks with the turn interrupted; sf say and sf pause are refused; sf resume with a message goes on; a second hit parks it again with the 30-minute retry', async () => {
  const env = await newEnv('limit-turn');
  const repo = await newRepo(env, 'limit-turn-repo', false);
  await putTask(env, repo, 'L-1', 'Limit');
  await script(env, [
    { write: { 'a.txt': 'a\n' }, ...LIMIT_ERROR },
    { subtype: 'error_during_execution', errors: ["You've hit your limit"] },
    { write: { 'b.txt': 'b\n' }, text: 'Went on.' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    const job = await waitParked(env, 'L-1');
    assert.deepEqual([job.iteration, job.paused?.from, job.paused?.step, job.limit?.provider, job.error], [0, 'working', 'turn', 'claude', undefined]);
    // 3am in Sofia, the next one after the park.
    const resets = Date.parse(job.limit!.resets_at);
    assert.equal(new Date(resets).toLocaleTimeString('en-GB', { timeZone: 'Europe/Sofia' }), '03:00:00');
    assert.ok(resets > Date.parse(job.paused!.at) && resets <= Date.parse(job.paused!.at) + 24 * 3600_000, job.limit!.resets_at);
    let events = await eventsOf(env, 'L-1');
    assert.deepEqual(events.filter((record) => record.type === 'interrupted').map((record) => [record.iteration, record.step]), [[1, 'turn']]);
    assert.deepEqual(events.filter((record) => record.state !== undefined).map((record) => record.state.to), ['starting', 'working', 'waiting_limit']);

    const said = await runCli(env, ['say', 'app', 'L-1', 'x']);
    assert.equal(said.code, 1);
    assert.match(said.stderr, /The job waits for the usage limit to reset\. Resume the job with sf resume app L-1\.$/m);
    assert.equal((await runCli(env, ['pause', 'app', 'L-1'])).code, 1);
    assert.match((await runCli(env, ['status', 'app', 'L-1'])).stdout, /waiting for the usage limit \(Claude\): resets at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/);
    assert.match((await runCli(env, ['queue', 'list'])).stdout, /^running: 1\nheld: no\nusage limit: 1 parked job holds the queue, resets at /m);

    const resumed = await runCli(env, ['resume', 'app', 'L-1', 'Go', 'on']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^state: working\niteration: 0\nstep: turn$/m);
    // The second hit has no reset time: the queue tries again 30 minutes after the park.
    const again = await waitParked(env, 'L-1', job.paused!.at);
    assert.equal(Date.parse(again.limit!.resets_at) - Date.parse(again.paused!.at), 30 * 60_000);
    assert.equal((await runCli(env, ['resume', 'app', 'L-1'])).code, 0);
    await waitFor(served, 'L-1', 'awaiting_review', 1);
    const log = await fakeLog(env);
    assert.equal(log.length, 3);
    assert.equal(log[1]!.sessionId, log[0]!.sessionId);
    assert.match(log[1]!.prompt, /^Go on\n/);
    assert.match(log[2]!.prompt, /^Continue where you stopped\.\n/);
    events = await eventsOf(env, 'L-1');
    assert.deepEqual(events.filter((record) => record.state !== undefined).map((record) => record.state.to), ['starting', 'working', 'waiting_limit', 'working', 'waiting_limit', 'working', 'awaiting_review']);
    const watched = (await runCli(env, ['watch', 'app', 'L-1', '--once'])).stdout;
    assert.match(watched, /\[0\] Parked: usage limit reached/);
    assert.match(watched, /\[0\] Resumed after the usage limit reset/);
    assert.equal((await new JobStore(env.state).read('app', 'L-1'))!.limit, undefined);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the Claude review (SF-072): parked with no review.json and no review_failed; resumed, the review runs again; one that ends after the job moved on is recorded as ignored', async () => {
  const env = await newEnv('limit-review', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'limit-review-repo', false);
  await putTask(env, repo, 'L-1', 'Review');
  await putTask(env, repo, 'L-2', 'Moved on');
  await script(env, [
    { write: { 'a.txt': 'a\n' } },
    { write: { '.software-factory/L-1.mr.md': mrText('feat(L-1): Review') }, text: 'prepared' },
    { write: { 'c.txt': 'c\n' } },
    // Runs once the review has ended (released by the test, SF-105): the review ends while the job
    // works, not cancelled by the next one.
    { waitFile: 'release-turn', write: { 'd.txt': 'd\n' }, text: 'Answered.' },
    { write: { '.software-factory/L-2.mr.md': mrText('feat(L-2): Moved on') }, text: 'prepared' },
  ]);
  await reviewScript(env, [LIMIT_ERROR, { output: CLEAN }, { waitFile: 'release-review', ...LIMIT_ERROR }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    const job = await waitParked(env, 'L-1');
    assert.deepEqual([job.iteration, job.paused?.from, job.paused?.step, job.limit?.provider], [1, 'awaiting_review', 'review', 'claude']);
    const jobs = new JobStore(env.state);
    assert.equal(await jobs.readReview('app', 'L-1', 1), undefined);
    // Parked without a classic record: the capture names the fresh failed attempt and the parsed reset.
    const [parked] = await roundsIn(jobs, 'L-1', 1);
    assert.deepEqual([parked!.classic, parked!.policy.provider_limit], [{ kind: 'park', code: null, step: 'review' }, { provider: 'claude', resets_at: job.limit!.resets_at }]);
    assert.deepEqual([parked!.children.claude_review.origin, parked!.children.claude_review.status, parked!.children.claude_review.gap], ['fresh', 'fail', null]);
    const events = await eventsOf(env, 'L-1');
    assert.deepEqual(events.filter((record) => record.type === 'interrupted').map((record) => [record.iteration, record.step, record.reviewer]), [[1, 'review', 'claude']]);
    assert.equal(events.filter((record) => record.type === 'review_failed').length, 0);
    // Resume takes no message after a review round.
    assert.equal((await runCli(env, ['resume', 'app', 'L-1', 'hello'])).code, 1);
    const resumed = await runCli(env, ['resume', 'app', 'L-1']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^state: awaiting_review\niteration: 1\nstep: review$/m);
    await waitFor(served, 'L-1', 'ready_for_human_review', 1);
    const review = await jobs.readReview('app', 'L-1', 1);
    assert.ok(review !== undefined && 'verdict' in review && review.verdict === 'clean');
    const resumedRound = (await roundsIn(jobs, 'L-1', 1))[1]!;
    assert.deepEqual([resumedRound.classic.kind, resumedRound.policy.provider_limit, resumedRound.children.claude_review.result_attempt], ['clean', null, review.result_attempt]);
    assert.notDeepEqual(resumedRound.children.claude_review.result_attempt, parked!.children.claude_review.result_attempt);

    // L-2: its review hits the limit after a message moved the job on: recorded, ignored, not parked.
    await call(served, 'start', { workspace: 'app', ticket: 'L-2' });
    await waitFor(served, 'L-2', 'awaiting_review', 1);
    await until('the review of L-2 to start', async () => (await count(env, 'fake-review')) >= 3);
    assert.equal((await runCli(env, ['say', 'app', 'L-2', 'One', 'more'])).code, 0);
    // The job has moved on (its next turn runs): only now does the review end at the limit.
    await until('L-2 to work again', async () => (await jobs.read('app', 'L-2'))?.state === 'working');
    await writeFile(join(env.home, 'release-review'), '');
    await until('the ignored review', async () => (await eventsOf(env, 'L-2')).some((record) => record.type === 'review_failed'));
    const ignored = (await eventsOf(env, 'L-2')).find((record) => record.type === 'review_failed')!;
    assert.deepEqual([ignored.iteration, ignored.ignored], [1, true]);
    const record = await jobs.readReview('app', 'L-2', 1);
    assert.ok(record !== undefined && 'error' in record && /hit your 5-hour limit/.test(record.error), JSON.stringify(record));
    assert.notEqual((await jobs.read('app', 'L-2'))!.state, 'waiting_limit');
    await writeFile(join(env.home, 'release-turn'), '');
    await waitFor(served, 'L-2', 'ready_for_human_review', 2);
  } finally {
    await runCli(env, ['abort', 'app', 'L-2']);
    await stop(served);
  }
});

test('Usage limit in the gate (SF-072): Codex\'s limit parks the job (provider codex, no gate.json); the run queue resumes it by itself at the reset and the gate runs again', async () => {
  const env = await newEnv('limit-gate', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'limit-gate-repo', false);
  await putTask(env, repo, 'L-1', 'Gate');
  await script(env, [{ write: { 'a.txt': 'a\n' } }, { write: { '.software-factory/L-1.mr.md': mrText('feat(L-1): Gate') }, text: 'prepared' }]);
  await reviewScript(env, [{ output: CLEAN }]);
  await codexScript(env, [{ error: "You've hit your usage limit. Try again in 3s." }, { output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    const job = await waitParked(env, 'L-1');
    assert.deepEqual([job.paused?.from, job.paused?.step, job.limit?.provider], ['awaiting_review', 'gate', 'codex']);
    // The limit-hit run reported 1100 tokens (the fake's default usage): none is charged to the job.
    assert.equal(job.gate_tokens, 0);
    const delay = Date.parse(job.limit!.resets_at) - Date.parse(job.paused!.at);
    assert.ok(delay > 2000 && delay < 4000, String(delay));
    const jobs = new JobStore(env.state);
    assert.equal(await jobs.readGate('app', 'L-1', 1), undefined);
    // The joint round's other verdict stays: Claude's review is kept, and does not run again.
    const kept = await jobs.readReview('app', 'L-1', 1);
    assert.ok(kept !== undefined && 'verdict' in kept && kept.verdict === 'clean');
    const events = await eventsOf(env, 'L-1');
    assert.deepEqual(events.filter((record) => record.type === 'interrupted').map((record) => [record.step, record.reviewer]), [['gate', 'codex']]);
    assert.equal(events.filter((record) => record.reviewer === 'codex' && record.type === 'review_failed').length, 0);
    // The park's capture: Codex's failed attempt with the parsed reset; Claude's verdict beside it.
    const [parked] = await roundsIn(jobs, 'L-1', 1);
    assert.deepEqual([parked!.classic.step, parked!.policy.provider_limit, parked!.children.codex_gate.status, parked!.children.claude_review.status], ['gate', { provider: 'codex', resets_at: job.limit!.resets_at }, 'fail', 'pass']);
    // Nothing by hand: the queue's timer resumes it.
    await waitFor(served, 'L-1', 'ready_for_human_review', 1);
    assert.equal((await codexLog(env)).length, 2);
    assert.equal((await reviewLog(env)).length, 1);
    const gate = await jobs.readGate('app', 'L-1', 1);
    assert.ok(gate !== undefined && 'verdict' in gate && gate.verdict === 'clean');
    // The sibling's verdict is reused with its exact attempt; the gate's is the new run's.
    const resumed = (await roundsIn(jobs, 'L-1', 1))[1]!;
    assert.deepEqual([resumed.children.claude_review.origin, resumed.children.claude_review.result_attempt, resumed.children.codex_gate.origin, resumed.children.codex_gate.result_attempt], [
      'stored', parked!.children.claude_review.result_attempt, 'fresh', gate.result_attempt,
    ]);
    // Only the run that gave the verdict counts.
    assert.equal((await jobs.read('app', 'L-1'))!.gate_tokens, 1100);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the joint round\'s Claude review: parked at review once the gate ended, its gate.json kept; Resume runs the Claude review alone, then the round applies', async () => {
  const env = await newEnv('limit-joint-review', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'limit-joint-review-repo', false);
  await putTask(env, repo, 'L-3', 'Joint');
  await script(env, [{ write: { 'a.txt': 'a\n' } }, { write: { '.software-factory/L-3.mr.md': mrText('feat(L-3): Joint') }, text: 'prepared' }]);
  // The review ends at the limit only once the gate has its verdict.
  await reviewScript(env, [{ waitFile: 'release-review', ...LIMIT_ERROR }, { output: CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-3' });
    const jobs = new JobStore(env.state);
    await until('the gate verdict', async () => (await jobs.readGate('app', 'L-3', 1)) !== undefined);
    // The gate ended first: the round waits for the review.
    assert.equal((await jobs.read('app', 'L-3'))!.state, 'awaiting_review');
    await writeFile(join(env.home, 'release-review'), '');
    const job = await waitParked(env, 'L-3');
    assert.deepEqual([job.paused?.step, job.limit?.provider], ['review', 'claude']);
    assert.equal(await jobs.readReview('app', 'L-3', 1), undefined);
    const gate = await jobs.readGate('app', 'L-3', 1);
    assert.ok(gate !== undefined && 'verdict' in gate && gate.verdict === 'clean');
    const resumed = await runCli(env, ['resume', 'app', 'L-3']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^step: review$/m);
    await waitFor(served, 'L-3', 'ready_for_human_review', 1);
    assert.deepEqual([(await codexLog(env)).length, await count(env, 'fake-review')], [1, 2]);
    // The park's capture and the Resume's: the gate's stored attempt reused exactly by the sibling round.
    const [parked, resumedRound] = await roundsIn(jobs, 'L-3', 1);
    assert.deepEqual([parked!.classic.step, parked!.children.claude_review.status, parked!.children.codex_gate.origin, parked!.children.codex_gate.result_attempt], ['review', 'fail', 'fresh', gate.result_attempt]);
    // The park's decision row names the capture, both attempts and the gate.json the round read.
    const rows = (await readFile(join(jobDir(env, 'L-3'), 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { action: string; results?: Array<{ path: string }> });
    assert.deepEqual(rows.find((row) => row.action === 'park')!.results!.map((ref) => ref.path), [
      `iterations/001/review-round-${parked!.group_attempt}.json`, parked!.children.claude_review.result_attempt!.path, gate.result_attempt!.path, 'iterations/001/gate.json',
    ]);
    assert.deepEqual([resumedRound!.children.codex_gate.origin, resumedRound!.children.codex_gate.result_attempt, resumedRound!.children.claude_review.origin], ['stored', gate.result_attempt, 'fresh']);
  } finally {
    await stop(served);
  }
});

test('Usage limit with no reset in the Claude review: the park\'s capture holds the 30-minute fallback it resolved, as job.json does', async () => {
  const env = await newEnv('limit-review-fallback', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'limit-review-fallback-repo', false);
  await putTask(env, repo, 'L-4', 'Fallback');
  await script(env, [{ write: { 'a.txt': 'a\n' } }]);
  await reviewScript(env, [{ subtype: 'error_during_execution', errors: ["You've hit your limit"] }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-4' });
    const job = await waitParked(env, 'L-4');
    assert.equal(Date.parse(job.limit!.resets_at) - Date.parse(job.paused!.at), 30 * 60_000);
    const [parked] = await roundsIn(new JobStore(env.state), 'L-4', 1);
    assert.deepEqual([parked!.classic.kind, parked!.policy.provider_limit], ['park', { provider: 'claude', resets_at: job.limit!.resets_at }]);
  } finally {
    await stop(served);
  }
});

// The images of the SF-065 tests.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const PNG2 = Buffer.concat([PNG, Buffer.from('-second')]);
const PNG3 = Buffer.concat([PNG, Buffer.from('-third')]);
const GIF = Buffer.from('GIF89a-gif-body');
const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

test('images (SF-065): a Resume finds an image changed while paused (the text unchanged), refuses an unusable one, copies the new one and names it; Restart and a Resume before the first turn give the blocks again', async () => {
  const env = await newEnv('pause-images');
  const repo = await newRepo(env, 'pause-images-repo', false);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = new JobStore(env.state);
  await putTask(env, repo, 'P-1', 'Images');
  await addAttachment(workspace, 'P-1', PNG, jobs);
  const text = `${task('P-1', 'Images')}\nSee ![the error](P-1/1.png).\n`;
  await writeFile(join(repo, '.software-factory', 'P-1.md'), text);
  await script(env, [
    { write: { 'a.txt': 'a\n' } },
    { delayMs: LONG, write: { 'never.txt': 'x\n' } },
    { write: { 'b.txt': 'b\n' }, text: 'Went on.' },
    // The restarted job's first turn; restarted again, a first turn that never reports a session,
    // then the Resume's.
    { write: { 'c.txt': 'c\n' } },
    { delayMs: LONG },
    { write: { 'd.txt': 'd\n' } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
    await waitFor(served, 'P-1', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['say', 'app', 'P-1', 'Go', 'on'])).code, 0);
    await turnsStarted(env, 2);
    assert.equal((await runCli(env, ['pause', 'app', 'P-1'])).code, 0);
    await nothingRuns(env, served);

    // An image that cannot be used refuses the Resume; the job stays paused, its copies as they were.
    await writeFile(join(repo, '.software-factory', 'P-1', '1.png'), GIF);
    const refusal = await runCli(env, ['resume', 'app', 'P-1']);
    assert.equal(refusal.code, 1);
    assert.match(refusal.stderr, /P-1\/1\.png: not the image its name says/);
    assert.equal((await jobs.read('app', 'P-1'))!.state, 'paused');
    assert.deepEqual(await readFile(join(jobDir(env, 'P-1'), 'attachments', '1.png')), PNG);

    // The image changes while paused, the Task text does not: Resume copies it and names it.
    await removeAttachment(workspace, 'P-1', '1.png', jobs);
    await addAttachment(workspace, 'P-1', PNG2, jobs, '1.png');
    const resumed = await runCli(env, ['resume', 'app', 'P-1']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^task_changed: false$/m);
    await waitFor(served, 'P-1', 'awaiting_review', 2);
    const record = { name: '1.png', type: 'image/png', bytes: PNG2.length, sha256: sha(PNG2) };
    assert.deepEqual((await jobs.read('app', 'P-1'))!.attachments, [record]);
    assert.deepEqual(await readFile(join(jobDir(env, 'P-1'), 'attachments', '1.png')), PNG2);
    assert.deepEqual(await readFile(join(worktreeOf(env, 'P-1'), '.software-factory', 'P-1', '1.png')), PNG2);
    const imagesLine = { dir: join(worktreeOf(env, 'P-1'), '.software-factory', 'P-1'), names: ['1.png'] };
    let log = await fakeLog(env);
    // The same session goes on: the line and the folder, no blocks.
    assert.equal(log.at(-1)!.prompt, await jobPrompt(env, `Continue where you stopped.\n\n${imagesChangedNote(['1.png'])}`, 'P-1', 2, imagesLine));
    assert.equal(log.at(-1)!.blocks, undefined);
    const attachments = (await eventsOf(env, 'P-1')).filter((event) => event.type === 'attachments').map((event) => event.images);
    assert.deepEqual(attachments, [[{ ...record, bytes: PNG.length, sha256: sha(PNG) }], [record]]);

    // Restart is refused while an image cannot be used, and nothing changes.
    assert.equal((await runCli(env, ['abort', 'app', 'P-1'])).code, 0);
    await rm(join(repo, '.software-factory', 'P-1', '1.png'));
    const early = await runCli(env, ['restart', 'app', 'P-1']);
    assert.equal(early.code, 1);
    assert.match(early.stderr, /P-1\/1\.png: missing/);
    assert.equal((await jobs.read('app', 'P-1'))!.state, 'aborted');
    await addAttachment(workspace, 'P-1', PNG3, jobs, '1.png');
    assert.equal((await runCli(env, ['restart', 'app', 'P-1'])).code, 0);
    await waitFor(served, 'P-1', 'awaiting_review', 1);
    const block = { type: 'image', media_type: 'image/png', bytes: PNG3.length, sha256: sha(PNG3) };
    const blocks = [
      { type: 'text', text: await jobPrompt(env, firstPrompt('P-1', []), 'P-1', 1, imagesLine) },
      { type: 'text', text: 'Image P-1/1.png ("the error"), referenced in the Task file:' },
      block,
    ];
    assert.deepEqual((await fakeLog(env)).at(-1)!.blocks, blocks);
    assert.deepEqual((await jobs.read('app', 'P-1'))!.attachments, [{ ...record, bytes: PNG3.length, sha256: sha(PNG3) }]);

    // Paused before its first turn reported a session: the Resume sends /implement with the blocks again.
    assert.equal((await runCli(env, ['abort', 'app', 'P-1'])).code, 0);
    assert.equal((await runCli(env, ['restart', 'app', 'P-1'])).code, 0);
    await turnsStarted(env, 5);
    assert.equal((await runCli(env, ['pause', 'app', 'P-1'])).code, 0);
    assert.equal((await runCli(env, ['resume', 'app', 'P-1'])).code, 0);
    await waitFor(served, 'P-1', 'awaiting_review', 1);
    log = await fakeLog(env);
    assert.deepEqual(log.at(-1)!.blocks, blocks);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the simplification pass (SF-072): parked with no simplify.json and no simplify event; resumed, the pass runs again, then MR preparation; an MR turn that hits the limit parks the classic job at mr_text', async () => {
  const env = await newEnv('limit-simplify', { SF_REVIEW: 'on', SF_SIMPLIFY: 'on' });
  const repo = await newRepo(env, 'limit-simplify-repo', false);
  await putTask(env, repo, 'L-1', 'Simplify');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { '.software-factory/L-1.mr.md': mrText('feat(L-1): Simplify') }, ...LIMIT_ERROR },
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }, LIMIT_ERROR, { output: { summary: 'Nothing to remove.', suggestions: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    const job = await waitParked(env, 'L-1');
    assert.deepEqual([job.iteration, job.paused?.from, job.paused?.step, job.simplify_iteration], [2, 'awaiting_review', 'simplify', undefined]);
    const jobs = new JobStore(env.state);
    assert.equal(await jobs.readSimplify('app', 'L-1', 2), undefined);
    let events = await eventsOf(env, 'L-1');
    assert.equal(events.filter((record) => record.type === 'simplify').length, 0);
    assert.deepEqual(events.filter((record) => record.type === 'interrupted').map((record) => [record.iteration, record.step, record.reviewer]), [[2, 'simplify', 'simplify']]);
    assert.equal((await runCli(env, ['resume', 'app', 'L-1'])).code, 0);
    // The pass runs again; then the MR turn hits the limit: a classic MR preparation parks too.
    const parked = await waitParked(env, 'L-1', job.paused!.at);
    assert.deepEqual([parked.iteration, parked.paused?.from, parked.paused?.step, parked.paused?.mr?.target_ref, parked.error], [2, 'preparing_mr', 'mr_text', 'main', undefined]);
    const record = await jobs.readSimplify('app', 'L-1', 2);
    assert.ok(record !== undefined && 'suggestions' in record, JSON.stringify(record));
    events = await eventsOf(env, 'L-1');
    assert.equal(events.filter((record) => record.type === 'simplify').length, 1);
  } finally {
    await stop(served);
  }
});

test('Usage limit (SF-072): a parked job survives an sf serve restart; the queue resumes it at a reset passed meanwhile, and a resume that fails (worktree gone) leaves it in needs_human; abort ends a parked job', async () => {
  const env = await newEnv('limit-restart');
  const repo = await newRepo(env, 'limit-restart-repo', false);
  await putTask(env, repo, 'L-1', 'Restart');
  await putTask(env, repo, 'L-2', 'Gone');
  await putTask(env, repo, 'L-3', 'Abort');
  await script(env, [LIMIT_ERROR, LIMIT_ERROR, LIMIT_ERROR, { write: { 'a.txt': 'a\n' }, text: 'After the reset.' }]);
  let served = await serve(env);
  const jobs = new JobStore(env.state);
  try {
    for (const ticket of ['L-1', 'L-2', 'L-3']) {
      await call(served, 'start', { workspace: 'app', ticket });
      await waitParked(env, ticket);
    }
    assert.equal((await runCli(env, ['abort', 'app', 'L-3'])).code, 0);
    assert.equal((await jobs.read('app', 'L-3'))!.state, 'aborted');
    await stop(served);
    // While sf serve is down the resets pass; L-2's worktree goes.
    for (const ticket of ['L-1', 'L-2']) {
      const job = (await jobs.read('app', ticket))!;
      await jobs.write({ ...job, limit: { ...job.limit!, resets_at: new Date(Date.now() - 1000).toISOString() } });
    }
    git(repo, 'worktree', 'remove', '--force', worktreeOf(env, 'L-2'));
    served = await serve(env);
    await waitFor(served, 'L-1', 'awaiting_review', 1);
    const failed = await waitFor(served, 'L-2', 'needs_human');
    assert.equal(failed.error.code, 'worktree_missing');
    assert.equal((await fakeLog(env)).at(-1)!.prompt.split('\n')[0], 'Continue where you stopped.');
  } finally {
    await runCli(env, ['abort', 'app', 'L-1']);
    await stop(served);
  }
});

test('images (SF-065): a job paused outside working gets the new set on Resume with no prompt; the reviewers get it', async () => {
  const env = await newEnv('pause-images-review', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'pause-images-review-repo', false);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = new JobStore(env.state);
  await putTask(env, repo, 'P-1', 'Review images');
  await addAttachment(workspace, 'P-1', PNG, jobs);
  await writeFile(join(repo, '.software-factory', 'P-1.md'), `${task('P-1', 'Review images')}\nSee ![shot](P-1/1.png).\n`);
  await script(env, [{ write: { 'a.txt': 'a\n' } }, { write: { '.software-factory/P-1.mr.md': mrText('feat(P-1): Review images') }, text: 'prepared' }]);
  await reviewScript(env, [{ delayMs: LONG, output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
    await waitFor(served, 'P-1', 'awaiting_review', 1);
    await until('the review to start', async () => (await count(env, 'fake-review')) >= 1);
    assert.equal((await runCli(env, ['pause', 'app', 'P-1'])).code, 0);
    await nothingRuns(env, served);
    await removeAttachment(workspace, 'P-1', '1.png', jobs);
    await addAttachment(workspace, 'P-1', PNG2, jobs, '1.png');
    assert.equal((await runCli(env, ['resume', 'app', 'P-1'])).code, 0);
    await waitFor(served, 'P-1', 'ready_for_human_review', 1);
    const reviews = await reviewLog(env);
    assert.equal(reviews.length, 1);
    assert.deepEqual(reviews[0]!.blocks?.slice(1), [
      { type: 'text', text: 'Image P-1/1.png ("shot"), referenced in the Task file:' },
      { type: 'image', media_type: 'image/png', bytes: PNG2.length, sha256: sha(PNG2) },
    ]);
    // No Implementer prompt on that Resume: the first turn and the MR text turn only.
    const log = await fakeLog(env);
    assert.equal(log.length, 2);
    assert.doesNotMatch(log[1]!.prompt, /images changed/);
  } finally {
    await stop(served);
  }
});

// A classic MR preparation parked on a usage limit (src/execution/mr-limit.ts).

// The job's MR text and commit attempts, oldest first, as "<step> <status> <reason>".
async function deliveries(env: Env, ticket: string): Promise<string[]> {
  const dir = jobDir(env, ticket);
  const names = (await readdir(dir)).filter((name) => /^mr\.result-.+\.json$/.test(name)).sort();
  const records = await Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as { step: string; status: string; reason: string | null }));
  return records.map((record) => `${record.step} ${record.status} ${record.reason}`);
}

// The Implementer turn record the job's last park names on its decision row. job.json is written before the row is
// appended, so the row and the result it names are waited for (until fails with its own message when they never come).
async function parkRecord(env: Env, ticket: string): Promise<{ kind: string; outcome: string; disposition: string; provider_limit: unknown }> {
  const parkRow = async (): Promise<{ results?: Array<{ path: string }> } | undefined> => {
    const text = await readFile(join(jobDir(env, ticket), 'decisions.jsonl'), 'utf8').catch(() => '');
    const rows = text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as { action: string; results?: Array<{ path: string }> });
    return rows.filter((row) => row.action === 'park').at(-1);
  };
  await until(`the park decision of ${ticket} naming its turn record`, async () => (await parkRow())?.results?.[0]?.path !== undefined);
  const path = join(jobDir(env, ticket), (await parkRow())!.results![0]!.path);
  return (JSON.parse(await readFile(path, 'utf8')) as { implementer: { kind: string; outcome: string; disposition: string; provider_limit: unknown } }).implementer;
}

const statesTo = async (env: Env, ticket: string): Promise<string[]> => (await eventsOf(env, ticket)).filter((record) => typeof record.state?.to === 'string').map((record) => String(record.state.to));

async function rebasing(worktree: string): Promise<boolean> {
  const dir = resolve(worktree, git(worktree, 'rev-parse', '--git-dir').trim());
  return (await stat(join(dir, 'rebase-merge')).then(() => true, () => false)) || (await stat(join(dir, 'rebase-apply')).then(() => true, () => false));
}

const NINE = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const lines = (edit: Record<number, string>): string => `${NINE.map((line, index) => edit[index + 1] ?? line).join('\n')}\n`;

// One commit of files on origin's main, made in a clone; its commit.
async function pushToOrigin(origin: string, files: Record<string, string>, message: string): Promise<string> {
  const clone = join(temp, `push-${message.replace(/\W/g, '')}-${Date.now()}`);
  git(temp, 'clone', '-q', origin, clone);
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(clone, path), text);
  }
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', message);
  git(clone, 'push', '-q', 'origin', 'main');
  return git(clone, 'rev-parse', 'HEAD').trim();
}

// A repository with origin whose main holds lines.txt with the lines 1 to 9.
async function linesRepo(env: Env, name: string): Promise<{ repo: string; origin: string }> {
  const repo = await newRepo(env, name, true);
  await writeFile(join(repo, 'lines.txt'), lines({}));
  git(repo, 'add', 'lines.txt');
  git(repo, 'commit', '-q', '-m', 'lines');
  git(repo, 'push', '-q', 'origin', 'main');
  return { repo, origin: join(temp, `${name}-origin.git`) };
}

// A guarded workspace app with an origin, beside a second workspace whose name the guard refuses in the MR text.
async function guardedEnv(name: string): Promise<{ env: Env; repo: string }> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, true);
  const pf = join(temp, `${name}-pf`);
  await mkdir(join(pf, '.software-factory'), { recursive: true });
  git(pf, 'init', '-q', '-b', 'main');
  git(pf, 'config', 'user.email', 'me@users.noreply.github.com');
  await writeFile(join(pf, '.software-factory', 'ABC-1.md'), '# ABC-1\n');
  git(pf, 'add', '.');
  git(pf, 'commit', '-q', '-m', 'task');
  await writeFile(join(env.config, 'workspaces.json'), `${JSON.stringify({ workspaces: { app: { read_checkout: repo, guard: true }, 'product-frontend': { read_checkout: pf } } }, null, 2)}\n`);
  return { env, repo };
}

test('Usage limit in a classic MR text turn after a guard rewrite: parked at mr_text (one human stop, the reset its turn record holds); Resume refuses a message, keeps the Task copies, sha256 and images of the cut launch, reports the change and replays the cut prompt with the guard\'s budget as it was', async () => {
  const { env, repo } = await guardedEnv('limit-mr-text');
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = new JobStore(env.state);
  await putTask(env, repo, 'L-5', 'Guarded');
  await addAttachment(workspace, 'L-5', PNG, jobs);
  await writeFile(join(repo, '.software-factory', 'L-5.md'), `${task('L-5', 'Guarded')}\nSee ![shot](L-5/1.png).\n`);
  const named = mrText('feat(L-5): Guarded').replace('- None.', '- Shared with product-frontend.');
  await script(env, [
    { write: { 'README.md': 'hello guarded\n' }, text: 'iteration 1' },
    { write: { '.software-factory/L-5.mr.md': named }, text: 'prepared' },
    LIMIT_ERROR,
    { write: { '.software-factory/L-5.mr.md': named }, text: 'replayed' },
    { write: { '.software-factory/L-5.mr.md': named }, text: 'again' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-5' });
    await waitFor(served, 'L-5', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-5' });
    const job = await waitParked(env, 'L-5');
    const previous = job.paused!.mr!.previous_error!;
    assert.match(previous, /^The guard found text that must not be published in this repository in your MR text: .+\. Write the MR text again without it\.$/);
    assert.deepEqual([job.iteration, job.mr_attempts, job.paused?.from, job.paused?.step, job.paused?.mr, job.mr_conflict_turn, job.error], [
      1, 2, 'preparing_mr', 'mr_text', { target_ref: 'origin/main', guard_turns: 1, previous_error: previous }, false, undefined,
    ]);
    // The parsed reset (3am in Sofia), as the cut turn's record holds it.
    assert.equal(new Date(job.limit!.resets_at).toLocaleTimeString('en-GB', { timeZone: 'Europe/Sofia' }), '03:00:00');
    const record = await parkRecord(env, 'L-5');
    assert.deepEqual([record.kind, record.outcome, record.disposition, record.provider_limit], ['mr_text', 'usage_limit', 'parked', { provider: 'claude', resets_at: job.limit!.resets_at }]);
    assert.deepEqual((await eventsOf(env, 'L-5')).filter((event) => event.type === 'interrupted').map((event) => [event.iteration, event.step, event.reviewer]), [[1, 'mr_text', undefined]]);
    // The rewrite's draft failed on the guard; the cut one ended once as a human stop.
    assert.deepEqual(await deliveries(env, 'L-5'), ['mr_text fail guard refused', 'mr_text needs_human human stop']);

    const said = await runCli(env, ['say', 'app', 'L-5', 'x']);
    assert.equal(said.code, 1);
    assert.match(said.stderr, /The job waits for the usage limit to reset\. Resume the job with sf resume app L-5\.$/m);
    const refused = await runCli(env, ['resume', 'app', 'L-5', 'Use', 'this']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /MR preparation resumes without a message\. Run sf resume without a message\./);
    assert.equal((await jobs.read('app', 'L-5'))!.state, 'waiting_limit');

    // While parked the Task text changes and its image is replaced by one that cannot be used: the Resume reads neither.
    const worktree = worktreeOf(env, 'L-5');
    const before = [job.task_sha256, job.attachments, await jobs.readTaskCopy('app', 'L-5'), await readFile(join(worktree, '.software-factory', 'L-5.md'), 'utf8')];
    await writeFile(join(repo, '.software-factory', 'L-5.md'), `${task('L-5', 'Guarded')}\nSee ![shot](L-5/1.png).\nAnd one more line.\n`);
    await writeFile(join(repo, '.software-factory', 'L-5', '1.png'), GIF);
    const resumed = await runCli(env, ['resume', 'app', 'L-5']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^state: preparing_mr\niteration: 1\nstep: mr_text$/m);
    assert.match(resumed.stdout, /^task_changed: true$/m);

    // The replay spent no rewrite: its draft is sent back once more, and the next one stops at the guard's limit.
    const stopped = await waitFor(served, 'L-5', 'needs_human', 1);
    assert.equal(stopped.error.code, 'guard_hit');
    assert.match(stopped.error.message, /after 3 MR text turns/);
    const log = await fakeLog(env);
    assert.equal(log.length, 5);
    assert.ok(log[2]!.prompt.includes(`This is attempt 2. The previous attempt failed: ${previous}`), log[2]!.prompt);
    assert.deepEqual([log[3]!.prompt, log[3]!.sessionId], [log[2]!.prompt, log[2]!.sessionId]);
    assert.ok(log[4]!.prompt.includes('This is attempt 3.'), log[4]!.prompt);
    const after = (await jobs.read('app', 'L-5'))!;
    assert.deepEqual([after.task_sha256, after.attachments, await jobs.readTaskCopy('app', 'L-5'), await readFile(join(worktree, '.software-factory', 'L-5.md'), 'utf8')], before);
    assert.deepEqual(await readFile(join(worktree, '.software-factory', 'L-5', '1.png')), PNG);
    assert.deepEqual((await eventsOf(env, 'L-5')).filter((event) => event.type === 'task_changed').map((event) => [event.iteration, event.from, event.applied]), [[1, job.task_sha256, false]]);
    assert.deepEqual(await deliveries(env, 'L-5'), ['mr_text fail guard refused', 'mr_text needs_human human stop', 'mr_text fail guard refused', 'mr_text needs_human guard refused']);
    assert.deepEqual((await statesTo(env, 'L-5')).slice(-4), ['preparing_mr', 'waiting_limit', 'preparing_mr', 'needs_human']);
    const watched = (await runCli(env, ['watch', 'app', 'L-5', '--once'])).stdout;
    assert.match(watched, /The Task file changed while the job was parked\. MR preparation uses the previous copy\./);
    assert.match(watched, /Resumed after the usage limit reset/);
  } finally {
    await stop(served);
  }
});

test('Usage limit in a quick fix\'s MR text turn after a guard rewrite: the replay sends the cut prompt again, the job\'s MR text in it, with the guard\'s budget as it was', async () => {
  const { env, repo } = await guardedEnv('limit-mr-quick');
  await putTask(env, repo, 'L-13', 'Quick');
  const named = mrText('feat(L-13): Quick').replace('- None.', '- Shared with product-frontend.');
  await script(env, [
    { write: { 'README.md': 'hello quick\n' }, text: 'iteration 1' },
    { write: { '.software-factory/L-13.mr.md': mrText('feat(L-13): Quick') }, text: 'prepared' },
    { write: { 'README.md': 'hello quick reader\n' }, text: 'quick fix' },
    { write: { '.software-factory/L-13.mr.md': named }, text: 'prepared again' },
    LIMIT_ERROR,
    { write: { '.software-factory/L-13.mr.md': named }, text: 'replayed' },
    { write: { '.software-factory/L-13.mr.md': named }, text: 'again' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-13' });
    await waitFor(served, 'L-13', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-13' });
    await waitFor(served, 'L-13', 'ready_for_human_review', 1);
    const asked = await runCli(env, ['quickfix', 'app', 'L-13', 'Greet', 'the', 'reader']);
    assert.equal(asked.code, 0, asked.stdout + asked.stderr);
    const job = await waitParked(env, 'L-13');
    assert.deepEqual([job.paused?.step, job.paused?.mr?.guard_turns, job.quick_fix !== undefined], ['mr_text', 1, true]);
    assert.equal((await runCli(env, ['resume', 'app', 'L-13'])).code, 0);
    const stopped = await waitFor(served, 'L-13', 'needs_human');
    assert.equal(stopped.error.code, 'guard_hit');
    assert.match(stopped.error.message, /after 3 MR text turns/);
    const log = await fakeLog(env);
    assert.equal(log.length, 7);
    // The cut rewrite, its replay and the next rewrite all carry the job's MR text, as its first MR text turn did.
    for (const index of [3, 4, 5, 6]) {
      assert.ok(log[index]!.prompt.includes('<mr_text>\nfeat(L-13): Quick\n'), `${index}: ${log[index]!.prompt}`);
    }
    assert.ok(log[4]!.prompt.includes('This is attempt 3. The previous attempt failed: The guard found text'), log[4]!.prompt);
    assert.deepEqual([log[5]!.prompt, log[5]!.sessionId], [log[4]!.prompt, log[4]!.sessionId]);
    assert.ok(log[6]!.prompt.includes('This is attempt 4.'), log[6]!.prompt);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the MR text turn, the worktree switched to another branch at the same commit while parked: Resume launches no writer, moves neither branch and stops in branch_in_checkout, never ready', async () => {
  const env = await newEnv('limit-mr-switched');
  const repo = await newRepo(env, 'limit-mr-switched-repo', true);
  await putTask(env, repo, 'L-15', 'Switched');
  await script(env, [
    { write: { 'README.md': 'hello switched\n' }, text: 'iteration 1' },
    { subtype: 'error_during_execution', errors: ["You've hit your limit"] },
    { write: { '.software-factory/L-15.mr.md': mrText('feat(L-15): Switched') }, text: 'never sent' },
  ]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-15' });
    await waitFor(served, 'L-15', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-15' });
    const job = await waitParked(env, 'L-15');
    assert.equal(job.paused?.step, 'mr_text');
    const worktree = worktreeOf(env, 'L-15');
    git(worktree, 'checkout', '-q', '-b', 'L-15-elsewhere');
    const tips = (): string[] => [git(repo, 'rev-parse', job.branch).trim(), git(repo, 'rev-parse', 'L-15-elsewhere').trim()];
    const before = tips();
    assert.equal(before[0], before[1]);
    const resumed = await runCli(env, ['resume', 'app', 'L-15']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^state: needs_human\niteration: 1\nstep: mr_text$/m);
    const stopped = (await jobs.read('app', 'L-15'))!;
    assert.equal(stopped.error?.code, 'branch_in_checkout');
    assert.match(stopped.error!.message, /the job's worktree is on L-15-elsewhere, not on L-15-switched/);
    assert.deepEqual([stopped.prepared_commit, stopped.mr_attempts, tips(), git(worktree, 'symbolic-ref', '--short', 'HEAD').trim()], [null, 1, before, 'L-15-elsewhere']);
    // No writer launched: the cut turn is the job's last Implementer run; no state reached ready.
    assert.equal((await fakeLog(env)).length, 2);
    assert.deepEqual((await statesTo(env, 'L-15')).slice(-3), ['waiting_limit', 'preparing_mr', 'needs_human']);
    assert.deepEqual(await deliveries(env, 'L-15'), ['mr_text needs_human human stop']);
  } finally {
    await stop(served);
  }
});

test('Usage limit, Git work done in the worktree while parked: Resume of an MR text turn over a rebase launches no writer (rebase_in_progress); a branch refusal of a conflict replay leaves that rebase in progress; a conflict replay over a conflicted merge starts no rebase and no turn; an MR text turn over a conflicted stash apply launches no writer (mr_conflict); nothing of theirs is touched', async () => {
  const env = await newEnv('limit-mr-foreign');
  const { repo, origin } = await linesRepo(env, 'limit-mr-foreign-repo');
  const limit = { subtype: 'error_during_execution', errors: ["You've hit your limit"] };
  for (const ticket of ['L-16', 'L-17', 'L-18', 'L-19']) {
    await putTask(env, repo, ticket, `Foreign ${ticket}`);
  }
  await script(env, [
    { write: { 'lines.txt': lines({ 9: '9 L-16' }) }, text: 'iteration 1' },
    { write: { 'lines.txt': lines({ 9: '9 L-17' }) }, text: 'iteration 1' },
    { write: { 'lines.txt': lines({ 9: '9 L-18' }) }, text: 'iteration 1' },
    { write: { 'lines.txt': lines({ 9: '9 L-19' }) }, text: 'iteration 1' },
    limit,
    { write: { '.software-factory/L-17.mr.md': mrText('feat(L-17): Foreign L-17') } }, limit,
    { write: { '.software-factory/L-18.mr.md': mrText('feat(L-18): Foreign L-18') } }, limit,
    limit,
  ]);
  const jobs = new JobStore(env.state);
  // Someone's own rebase in the worktree: its HEAD on a side branch rebased onto a commit that conflicts with it.
  const foreignRebase = async (ticket: string, base: string): Promise<string> => {
    const worktree = worktreeOf(env, ticket);
    git(worktree, 'checkout', '-q', '-b', `${ticket}-side`);
    git(worktree, 'commit', '-q', '-a', '--allow-empty', '-m', 'side work');
    git(worktree, 'checkout', '-q', '-b', `${ticket}-other`, base);
    await writeFile(join(worktree, 'lines.txt'), lines({ 9: '9 other' }));
    git(worktree, 'commit', '-q', '-a', '-m', 'other');
    git(worktree, 'checkout', '-q', `${ticket}-side`);
    assert.throws(() => git(worktree, 'rebase', `${ticket}-other`));
    assert.equal(await rebasing(worktree), true);
    return readFile(join(worktree, 'lines.txt'), 'utf8');
  };
  const served = await serve(env);
  try {
    for (const ticket of ['L-16', 'L-17', 'L-18', 'L-19']) {
      await call(served, 'start', { workspace: 'app', ticket });
      await waitFor(served, ticket, 'awaiting_review', 1);
    }
    await pushToOrigin(origin, { 'lines.txt': lines({ 9: '9 upstream' }) }, 'upstream line nine foreign');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-16' });
    const writer = await waitParked(env, 'L-16');
    assert.equal(writer.paused?.step, 'mr_text');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-17' });
    const conflict = await waitParked(env, 'L-17');
    assert.equal(conflict.paused?.step, 'mr_rebase');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-18' });
    const merged = await waitParked(env, 'L-18');
    assert.equal(merged.paused?.step, 'mr_rebase');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-19' });
    assert.equal((await waitParked(env, 'L-19')).paused?.step, 'mr_text');
    const runs = (await fakeLog(env)).length;

    // L-19: a parked MR text turn over a conflicted stash apply (its change stashed, another committed on its branch, the
    // stash applied back): no writer, whose commit would reset them; the unmerged index and the files stay as they were.
    const stashTree = worktreeOf(env, 'L-19');
    git(stashTree, 'stash', '-q');
    await writeFile(join(stashTree, 'lines.txt'), lines({ 9: '9 committed while parked' }));
    git(stashTree, 'commit', '-q', '-a', '-m', 'while parked');
    assert.throws(() => git(stashTree, 'stash', 'apply', '-q'));
    const stashUnmerged = git(stashTree, 'ls-files', '-u');
    const stashFiles = await readFile(join(stashTree, 'lines.txt'), 'utf8');
    assert.ok(stashUnmerged.includes('lines.txt'), stashUnmerged);
    const writerReply = await runCli(env, ['resume', 'app', 'L-19']);
    assert.equal(writerReply.code, 0, writerReply.stderr);
    assert.match(writerReply.stdout, /^state: needs_human\niteration: 1\nstep: mr_text$/m);
    const writerJob = (await jobs.read('app', 'L-19'))!;
    assert.deepEqual([writerJob.error?.code, writerJob.prepared_commit], ['mr_conflict', null]);
    assert.match(writerJob.error!.message, /has unmerged files the factory did not leave \(lines\.txt\): MR preparation did not go on, nothing was launched or rebased/);
    assert.deepEqual([git(stashTree, 'ls-files', '-u'), await readFile(join(stashTree, 'lines.txt'), 'utf8'), (await fakeLog(env)).length], [stashUnmerged, stashFiles, runs]);

    // L-18: a merge left conflicted in its worktree, on its branch at the parked commit, no rebase in progress: the
    // replay starts no rebase and no conflict turn; the unmerged index, the merge and the files stay as they were.
    const mergeTree = worktreeOf(env, 'L-18');
    git(mergeTree, 'checkout', '-q', '-b', 'L-18-other', merged.base_commit!);
    await writeFile(join(mergeTree, 'lines.txt'), lines({ 9: '9 other' }));
    git(mergeTree, 'commit', '-q', '-a', '-m', 'other');
    git(mergeTree, 'checkout', '-q', merged.branch);
    assert.throws(() => git(mergeTree, 'merge', '-q', 'L-18-other'));
    const unmerged = git(mergeTree, 'ls-files', '-u');
    const mergeFiles = await readFile(join(mergeTree, 'lines.txt'), 'utf8');
    assert.deepEqual([unmerged.includes('lines.txt'), await rebasing(mergeTree), git(mergeTree, 'rev-parse', 'HEAD').trim()], [true, false, merged.paused!.mr!.source_commit]);
    const mergedReply = await runCli(env, ['resume', 'app', 'L-18']);
    assert.equal(mergedReply.code, 0, mergedReply.stderr);
    assert.match(mergedReply.stdout, /^state: needs_human\niteration: 1\nstep: mr_rebase$/m);
    const mergedJob = (await jobs.read('app', 'L-18'))!;
    assert.deepEqual([mergedJob.error?.code, mergedJob.mr_conflict_turn], ['mr_conflict', false]);
    assert.match(mergedJob.error!.message, /has unmerged files the factory did not leave \(lines\.txt\): MR preparation did not go on, nothing was launched or rebased/);
    assert.deepEqual([git(mergeTree, 'ls-files', '-u'), await readFile(join(mergeTree, 'lines.txt'), 'utf8'), await rebasing(mergeTree), git(mergeTree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').trim().length > 0, (await fakeLog(env)).length], [unmerged, mergeFiles, false, true, runs]);

    // L-16: a parked MR text turn over a rebase in progress: no writer, the rebase and its files as they were.
    const writerFiles = await foreignRebase('L-16', writer.base_commit!);
    const refused = await runCli(env, ['resume', 'app', 'L-16']);
    assert.equal(refused.code, 0, refused.stderr);
    assert.match(refused.stdout, /^state: needs_human\niteration: 1\nstep: mr_text$/m);
    const stopped = (await jobs.read('app', 'L-16'))!;
    assert.equal(stopped.error?.code, 'rebase_in_progress');
    assert.deepEqual([await rebasing(worktreeOf(env, 'L-16')), await readFile(join(worktreeOf(env, 'L-16'), 'lines.txt'), 'utf8'), (await fakeLog(env)).length], [true, writerFiles, runs]);

    // L-17: its branch taken into your checkout while a rebase runs in its worktree: branch_in_checkout, the rebase untouched.
    const conflictFiles = await foreignRebase('L-17', conflict.base_commit!);
    git(repo, 'checkout', '-q', conflict.branch);
    try {
      const held = await runCli(env, ['resume', 'app', 'L-17']);
      assert.equal(held.code, 0, held.stderr);
      assert.match(held.stdout, /^state: needs_human\niteration: 1\nstep: mr_rebase$/m);
      assert.equal((await jobs.read('app', 'L-17'))!.error?.code, 'branch_in_checkout');
      assert.deepEqual([await rebasing(worktreeOf(env, 'L-17')), await readFile(join(worktreeOf(env, 'L-17'), 'lines.txt'), 'utf8'), (await fakeLog(env)).length], [true, conflictFiles, runs]);
    } finally {
      git(repo, 'checkout', '-q', 'main');
    }
  } finally {
    await stop(served);
  }
});

test('Usage limit at a conflict turn\'s edges: a Resume whose rebase fails replies needs_human; a branch edited while parked is never rebased nor made ready; a clean replay of the parked commit replies the ready state; a cut conflict turn whose rebase is gone takes its ordinary stop, never a writer\'s park', async () => {
  const env = await newEnv('limit-mr-edges');
  const { repo, origin } = await linesRepo(env, 'limit-mr-edges-repo');
  const limit = { subtype: 'error_during_execution', errors: ["You've hit your limit"] };
  const tickets = ['L-10', 'L-11', 'L-14', 'L-12'];
  for (const ticket of tickets) {
    await putTask(env, repo, ticket, `Edge ${ticket}`);
  }
  await script(env, [
    ...tickets.map((ticket) => ({ write: { 'lines.txt': lines({ 9: `9 ${ticket}` }) }, text: 'iteration 1' })),
    { write: { '.software-factory/L-10.mr.md': mrText('feat(L-10): Edge L-10') } }, limit,
    { write: { '.software-factory/L-11.mr.md': mrText('feat(L-11): Edge L-11') } }, limit,
    { write: { '.software-factory/L-14.mr.md': mrText('feat(L-14): Edge L-14') } }, limit,
    { write: { '.software-factory/L-12.mr.md': mrText('feat(L-12): Edge L-12') } }, { waitFile: 'release-gone', ...limit },
  ]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    for (const ticket of tickets) {
      await call(served, 'start', { workspace: 'app', ticket });
      await waitFor(served, ticket, 'awaiting_review', 1);
    }
    const upstream = await pushToOrigin(origin, { 'lines.txt': lines({ 9: '9 upstream' }) }, 'upstream line nine edges');
    for (const ticket of ['L-10', 'L-11', 'L-14']) {
      await call(served, 'mark_clean', { workspace: 'app', ticket });
      assert.equal((await waitParked(env, ticket)).paused?.step, 'mr_rebase');
    }
    // L-10: a change left in its worktree makes the replayed rebase fail: the reply says needs_human.
    await writeFile(join(worktreeOf(env, 'L-10'), 'lines.txt'), lines({ 9: '9 left behind' }));
    const failed = await runCli(env, ['resume', 'app', 'L-10']);
    assert.equal(failed.code, 0, failed.stderr);
    const stoppedJob = (await jobs.read('app', 'L-10'))!;
    assert.deepEqual([stoppedJob.state, stoppedJob.error?.code, stoppedJob.mr_conflict_turn], ['needs_human', 'mr_rebase_failed', false]);
    assert.match(failed.stdout, /^state: needs_human\niteration: 1\nstep: mr_rebase$/m);
    // L-11: its commit is replaced while parked by one no reviewer saw (it would rebase cleanly): nothing is rebased,
    // nothing prepared, and the job stops for the user (its iteration is reviewed again after a message).
    const edited = worktreeOf(env, 'L-11');
    const parkedAt = (await jobs.read('app', 'L-11'))!;
    await writeFile(join(edited, 'lines.txt'), lines({ 1: '1 L-11' }));
    git(edited, 'commit', '-q', '-a', '--amend', '--no-edit');
    const amended = git(edited, 'rev-parse', 'HEAD').trim();
    assert.notEqual(amended, parkedAt.paused!.mr!.source_commit);
    const refused = await runCli(env, ['resume', 'app', 'L-11']);
    assert.equal(refused.code, 0, refused.stderr);
    assert.match(refused.stdout, /^state: needs_human\niteration: 1\nstep: mr_rebase$/m);
    const changed = (await jobs.read('app', 'L-11'))!;
    assert.deepEqual([changed.error?.code, changed.prepared_commit, changed.mr_conflict_turn, changed.iteration, git(edited, 'rev-parse', 'HEAD').trim()], ['mr_conflict', null, false, 1, amended]);
    assert.match(changed.error!.message, new RegExp(`^The branch ${changed.branch} changed while the job was parked: its worktree is at ${amended.slice(0, 12)}, not at ${parkedAt.paused!.mr!.source_commit!.slice(0, 12)}, the commit the park left\\. Nothing was rebased\\.`));
    assert.equal(await rebasing(edited), false);
    // L-14: the parked commit itself, on a target it applies to cleanly (a side commit of the base standing in
    // for the pinned target in job.json): the replayed rebase is clean and the reply is the ready job.
    const parked14 = (await jobs.read('app', 'L-14'))!;
    const side = join(temp, `limit-mr-edges-side-${Date.now()}`);
    git(temp, 'clone', '-q', origin, side);
    git(side, 'checkout', '-q', '-b', 'side', parked14.base_commit!);
    await writeFile(join(side, 'other.txt'), 'other\n');
    git(side, 'add', 'other.txt');
    git(side, 'commit', '-q', '-m', 'side');
    git(side, 'push', '-q', 'origin', 'side');
    git(repo, 'fetch', '-q', 'origin', 'side');
    const sideCommit = git(side, 'rev-parse', 'HEAD').trim();
    await jobs.write({ ...parked14, target_commit: sideCommit });
    const clean = await runCli(env, ['resume', 'app', 'L-14']);
    assert.equal(clean.code, 0, clean.stderr);
    const ready = (await jobs.read('app', 'L-14'))!;
    assert.ok(['ready_for_human_review', 'handed_over'].includes(ready.state), ready.state);
    assert.match(clean.stdout, new RegExp(`^state: ${ready.state}\\niteration: 1\\nstep: mr_rebase$`, 'm'));
    assert.equal(git(repo, 'rev-parse', `${ready.branch}~1`).trim(), sideCommit);
    assert.equal(git(repo, 'show', `${ready.branch}:lines.txt`), lines({ 9: '9 L-14' }));
    assert.notEqual(upstream, sideCommit);
    // L-12: its conflict turn is cut after its rebase went away: no park as an MR text turn, its ordinary stop.
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-12' });
    await until('the conflict turn', async () => (await jobs.read('app', 'L-12'))?.mr_conflict_turn === true);
    git(worktreeOf(env, 'L-12'), 'rebase', '--abort');
    await writeFile(join(env.home, 'release-gone'), '');
    const stopped = await waitFor(served, 'L-12', 'needs_human', 1);
    assert.equal(stopped.error.code, 'turn_failed');
    const events = await eventsOf(env, 'L-12');
    assert.deepEqual([events.filter((event) => event.state?.to === 'waiting_limit').length, events.filter((event) => event.type === 'interrupted').length], [0, 0]);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the MR text turn after an Accept: parked with the 30-minute fallback its turn record holds; Resume prepares the MR on the same iteration and MR attempt, with no new review, test run or Accept', async () => {
  const env = await newEnv('limit-mr-accepted', { SF_REVIEW: 'on', SF_MAX_ITERATIONS: '1' });
  const repo = await newRepo(env, 'limit-mr-accepted-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'true' } } }, env.config);
  await putTask(env, repo, 'L-6', 'Accepted');
  const fix = (n: number): unknown => ({ verdict: 'fix', summary: `Problem ${n}.`, items: [{ path: 'a.txt', problem: `Problem ${n}.`, expected: `Solved ${n}.`, severity: 'major' }], accepted_sensitive: [] });
  await script(env, [
    { write: { 'a.txt': '1\n' } },
    { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' },
    { subtype: 'error_during_execution', errors: ["You've hit your limit"] },
    { write: { '.software-factory/L-6.mr.md': mrText('feat(L-6): Accepted') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: fix(1) }, { output: fix(2) }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-6' });
    const limited = await waitFor(served, 'L-6', 'needs_human', 2);
    assert.equal(limited.error.code, 'iteration_limit');
    const accepted = await runCli(env, ['accept', 'app', 'L-6']);
    assert.equal(accepted.code, 0, accepted.stderr);
    const job = await waitParked(env, 'L-6');
    assert.deepEqual([job.iteration, job.mr_attempts, job.paused?.from, job.paused?.step, job.paused?.mr?.guard_turns, job.paused?.mr?.previous_error], [2, 1, 'preparing_mr', 'mr_text', 0, undefined]);
    assert.equal(Date.parse(job.limit!.resets_at) - Date.parse(job.paused!.at), 30 * 60_000);
    assert.deepEqual((await parkRecord(env, 'L-6')).provider_limit, { provider: 'claude', resets_at: job.limit!.resets_at });
    // The evidence MR preparation stands on: the test run, the review rounds and the Accept.
    const evidence = async (): Promise<unknown[]> => [
      (await eventsOf(env, 'L-6')).filter((event) => event.type === 'tests_started').length, await count(env, 'fake-review'), (await jobs.readGateOverride('app', 'L-6', 2)) !== undefined,
    ];
    const counted = await evidence();
    assert.deepEqual(counted, [1, 2, true]);
    assert.equal((await runCli(env, ['resume', 'app', 'L-6'])).code, 0);
    await waitFor(served, 'L-6', 'ready_for_human_review', 2);
    const ready = (await jobs.read('app', 'L-6'))!;
    assert.deepEqual([ready.iteration, ready.mr_attempts, ready.paused, ready.limit], [2, 1, undefined, undefined]);
    assert.deepEqual(await evidence(), counted);
    assert.deepEqual(await deliveries(env, 'L-6'), ['mr_text needs_human human stop', 'mr_text pass null', 'commit pass null']);
    assert.match((await jobs.readMrText('app', 'L-6'))!, /^feat\(L-6\): Accepted\n/);
    assert.deepEqual((await statesTo(env, 'L-6')).slice(-4), ['preparing_mr', 'waiting_limit', 'preparing_mr', 'ready_for_human_review']);
  } finally {
    await stop(served);
  }
});

test('Usage limit in MR preparation\'s conflict turn: the rebase aborted (HEAD the prepared commit again, the commit fields and the MR text kept), parked at mr_rebase; at the reset the queue rebases onto the pinned target again, the conflict turn runs again and its resolution goes to review; the commit is settled once', async () => {
  const env = await newEnv('limit-mr-rebase');
  const { repo, origin } = await linesRepo(env, 'limit-mr-rebase-repo');
  await putTask(env, repo, 'L-7', 'Rebase');
  await script(env, [
    { write: { 'lines.txt': lines({ 9: '9 change' }) }, text: 'iteration 1' },
    { write: { '.software-factory/L-7.mr.md': mrText('feat(L-7): Rebase') }, text: 'MR text' },
    { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 8s"] },
    { write: { 'lines.txt': lines({ 9: '9 change and upstream' }) }, text: '# Report: L-7, conflict resolution\n\n## Done\nlines.txt: kept both changes.' },
  ]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-7' });
    await waitFor(served, 'L-7', 'awaiting_review', 1);
    const upstream = await pushToOrigin(origin, { 'lines.txt': lines({ 9: '9 upstream' }) }, 'upstream line nine');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-7' });
    await until('the conflict turn', async () => (await jobs.read('app', 'L-7'))?.mr_conflict_turn === true);
    const cut = (await jobs.read('app', 'L-7'))!;
    const draft = await jobs.readMrText('app', 'L-7');
    const job = await waitParked(env, 'L-7');
    const worktree = worktreeOf(env, 'L-7');
    // The park names the commit the aborted rebase left on the branch: the one its replay rebases.
    const source = git(worktree, 'rev-parse', 'HEAD').trim();
    assert.deepEqual([job.paused?.from, job.paused?.step, job.paused?.mr, job.mr_conflict_turn], ['preparing_mr', 'mr_rebase', { target_ref: 'origin/main', source_commit: source }, false]);
    const delay = Date.parse(job.limit!.resets_at) - Date.parse(job.paused!.at);
    assert.ok(delay > 7000 && delay < 9000, String(delay));
    // The rebase is aborted: HEAD is the prepared commit on the old base, the change alone.
    assert.equal(await rebasing(worktree), false);
    assert.equal(git(worktree, 'rev-parse', 'HEAD~1').trim(), cut.base_commit);
    assert.equal(git(worktree, 'show', 'HEAD:lines.txt'), lines({ 9: '9 change' }));
    const fields = (record: Job): unknown[] => [record.iteration, record.mr_attempts, record.base_commit, record.target_commit, record.prepared_commit, record.builds_on_commit];
    assert.deepEqual(fields(job), fields(cut));
    assert.deepEqual([fields(job)[3], await jobs.readMrText('app', 'L-7')], [upstream, draft]);
    assert.deepEqual(await deliveries(env, 'L-7'), ['mr_text pass null', 'commit needs_human rebase conflict']);
    assert.deepEqual((await eventsOf(env, 'L-7')).filter((event) => event.type === 'interrupted').map((event) => [event.iteration, event.step]), [[1, 'mr_rebase']]);

    // The target moves on while the job is parked: the replay keeps the pinned one.
    await pushToOrigin(origin, { 'later.txt': 'later\n' }, 'later upstream');
    await waitFor(served, 'L-7', 'awaiting_review', 2);
    const prompt = conflictPrompt({ ticket: 'L-7', targetRef: 'origin/main', targetCommit: upstream, files: ['lines.txt'] });
    const log = await fakeLog(env);
    assert.deepEqual([log.length, log[2]!.prompt, log[3]!.prompt], [4, prompt, prompt]);
    // The conflict flag renewed for the replayed turn, cleared with its resolution.
    assert.equal((await eventsOf(env, 'L-7')).filter((event) => event.mr_conflict === true).length, 2);
    const reviewed = (await jobs.read('app', 'L-7'))!;
    assert.deepEqual([reviewed.base_commit, reviewed.target_commit, reviewed.mr_conflict_turn], [upstream, upstream, false]);
    assert.doesNotMatch(git(worktree, 'ls-tree', '--name-only', 'HEAD'), /^later\.txt$/m, 'not on the advanced target');
    assert.deepEqual(await deliveries(env, 'L-7'), ['mr_text pass null', 'commit needs_human rebase conflict']);
    assert.deepEqual((await statesTo(env, 'L-7')).slice(-4), ['preparing_mr', 'waiting_limit', 'preparing_mr', 'awaiting_review']);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the move\'s conflict turn: parked at move_rebase, no commit attempt; a Resume by hand rebases the part onto the same target again, the conflict turn runs again and its resolution goes to review', async () => {
  const env = await newEnv('limit-move');
  const repo = await newRepo(env, 'limit-move-repo', true);
  const jobs = new JobStore(env.state);
  // T-1's prepared commit on its branch, its job ready; T-2 builds on it.
  git(repo, 'checkout', '-q', '-B', 'T-1-part-one', 'main');
  await writeFile(join(repo, 'part1.txt'), 'part one\n');
  git(repo, 'add', 'part1.txt');
  git(repo, 'commit', '-q', '-m', 'feat(T-1): Part one');
  const first = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'checkout', '-q', 'main');
  const main = git(repo, 'rev-parse', 'main').trim();
  const at = now();
  await jobs.write({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-part-one', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: main, state: 'ready_for_human_review', worktree: null, prepared_commit: first,
    iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: main, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at,
  });
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'T-2', '---\nticket: T-2\ntitle: Part two\nbase: main\nbuilds_on: T-1\n---\n\n# T-2: Part two\n\nChange the README.\n', jobs);
  await script(env, [
    { write: { 'README.md': 'hello part two\n' } },
    { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } },
    { subtype: 'error_during_execution', errors: ["You've hit your limit"] },
    { write: { 'README.md': 'hello main and part two\n' }, text: '# Report: T-2, conflict resolution\n\n## Done\nREADME.md: kept both changes.' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    const cleaned = await deliveries(env, 'T-2');
    // T-1 is squash-merged on origin with a README change that conflicts with T-2's.
    await writeFile(join(repo, 'part1.txt'), 'part one\n');
    await writeFile(join(repo, 'README.md'), 'hello main\n');
    git(repo, 'add', 'part1.txt', 'README.md');
    git(repo, 'commit', '-q', '-m', 'feat(T-1): Part one (#1)');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    const merged = git(repo, 'rev-parse', 'origin/main').trim();
    await jobs.write({ ...(await jobs.read('app', 'T-1'))!, state: 'pushed' });
    const done = await runCli(env, ['handed-done', 'app', 'T-1', '--merged']);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    const job = await waitParked(env, 'T-2');
    assert.deepEqual([job.paused?.from, job.paused?.step, job.paused?.mr, job.mr_conflict_turn, job.target_commit, job.prepared_commit, job.builds_on_commit], [
      'preparing_mr', 'move_rebase', { target_ref: 'origin/main', source_commit: git(worktreeOf(env, 'T-2'), 'rev-parse', 'HEAD').trim() }, false, merged, null, null,
    ]);
    assert.equal(await rebasing(worktreeOf(env, 'T-2')), false);
    assert.equal(Date.parse(job.limit!.resets_at) - Date.parse(job.paused!.at), 30 * 60_000);
    assert.deepEqual(await deliveries(env, 'T-2'), cleaned);

    // Half an hour to the reset: a Resume by hand.
    const resumed = await runCli(env, ['resume', 'app', 'T-2']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^step: move_rebase$/m);
    await waitFor(served, 'T-2', 'awaiting_review', 2);
    const prompt = conflictPrompt({ ticket: 'T-2', targetRef: 'origin/main', targetCommit: merged, files: ['README.md'] });
    const log = await fakeLog(env);
    assert.deepEqual([log.length, log[2]!.prompt, log[3]!.prompt], [4, prompt, prompt]);
    const reviewed = (await jobs.read('app', 'T-2'))!;
    assert.deepEqual([reviewed.base_commit, reviewed.builds_on_commit, reviewed.prepared_commit, reviewed.mr_conflict_turn], [merged, null, null, false]);
    assert.deepEqual(await deliveries(env, 'T-2'), cleaned);
    assert.deepEqual((await statesTo(env, 'T-2')).slice(-4), ['preparing_mr', 'waiting_limit', 'preparing_mr', 'awaiting_review']);
  } finally {
    await stop(served);
  }
});

test('Usage limit in a conflict turn raced by Abort: the park waits on the Git lock, the abort stops the runner first, and the job is aborted with no park and no interruption', async () => {
  const env = await newEnv('limit-mr-abort');
  const { repo, origin } = await linesRepo(env, 'limit-mr-abort-repo');
  await putTask(env, repo, 'L-8', 'Abort');
  await script(env, [
    { write: { 'lines.txt': lines({ 9: '9 change' }) }, text: 'iteration 1' },
    { write: { '.software-factory/L-8.mr.md': mrText('feat(L-8): Abort') }, text: 'MR text' },
    { waitFile: 'release-conflict', subtype: 'error_during_execution', errors: ["You've hit your limit"] },
  ]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-8' });
    await waitFor(served, 'L-8', 'awaiting_review', 1);
    await pushToOrigin(origin, { 'lines.txt': lines({ 9: '9 upstream' }) }, 'upstream line nine abort');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'L-8' });
    await until('the conflict turn', async () => (await jobs.read('app', 'L-8'))?.mr_conflict_turn === true);
    // The workspace's Git lock held: the park's rebase abort waits for it, before its admission.
    const taken = await tryLock(join(env.state, 'locks', 'git-app.lock'));
    assert.ok('held' in taken);
    let aborted: Awaited<ReturnType<typeof runCli>>;
    try {
      await writeFile(join(env.home, 'release-conflict'), '');
      await until('the cut turn\'s record', async () => {
        const names = (await readdir(jobDir(env, 'L-8'))).filter((name) => name.startsWith('implementer.result-'));
        const texts = await Promise.all(names.map((name) => readFile(join(jobDir(env, 'L-8'), name), 'utf8')));
        return texts.some((text) => text.includes('"usage_limit"'));
      });
      // Not parked: the rebase is still in progress, its abort waiting for the lock; the runner's request queue is there.
      const queue = join(jobDir(env, 'L-8'), 'queue');
      await until('the park to wait on the lock', async () => (await rebasing(worktreeOf(env, 'L-8'))) && (await stat(queue).then(() => true, () => false)));
      assert.equal((await jobs.read('app', 'L-8'))!.state, 'preparing_mr');
      const aborting = runCli(env, ['abort', 'app', 'L-8']);
      // sf serve removes the runner's queue right before it signals the runner to stop: the stop is under way.
      await until('the abort to stop the runner', async () => !(await stat(queue).then(() => true, () => false)));
      await new Promise((done) => setTimeout(done, 500));
      await taken.held.release();
      aborted = await aborting;
    } finally {
      await taken.held.release().catch(() => undefined);
    }
    assert.equal(aborted.code, 0, aborted.stderr);
    assert.equal((await jobs.read('app', 'L-8'))!.state, 'aborted');
    const events = await eventsOf(env, 'L-8');
    assert.deepEqual([events.filter((event) => event.state?.to === 'waiting_limit').length, events.filter((event) => event.type === 'interrupted').length], [0, 0]);
    assert.equal((await jobs.read('app', 'L-8'))!.paused, undefined);
  } finally {
    await stop(served);
  }
});

// An MR preparation on the workflow engine parked on a usage limit: its recovery runs the MR text turn again.

// A workspace whose test command writes a line to the file runs each time it runs; how often it ran.
async function countedTests(env: Env, repo: string, name: string): Promise<() => Promise<number>> {
  const runs = join(temp, `${name}-runs`);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: `echo run >> '${runs}'` } } }, env.config);
  return async () => (await readFile(runs, 'utf8').catch(() => '')).split('\n').length - 1;
}

async function startCanary(env: Env, ticket: string): Promise<void> {
  const started = await runCli(env, ['start', 'app', ticket, '--workflow-canary']);
  assert.equal(started.code, 0, started.stderr);
}

test('Usage limit in the MR text turn of a workflow canary: parked at mr_text without replay inputs, its draft settled once as a human stop; Resume by hand prepares the MR on the same iteration and MR attempt, the tests not run again and the run never pinned', async () => {
  const env = await newEnv('limit-mr-canary', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'limit-mr-canary-repo', false);
  const testRuns = await countedTests(env, repo, 'limit-mr-canary');
  await putTask(env, repo, 'L-9', 'Canary');
  await script(env, [
    { write: { 'README.md': 'hello canary\n' }, text: 'iteration 1' }, LIMIT_ERROR,
    { write: { '.software-factory/L-9.mr.md': mrText('feat(L-9): Canary') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await startCanary(env, 'L-9');
    const job = await waitParked(env, 'L-9');
    assert.deepEqual([job.engine, job.workflow_superseded, job.iteration, job.mr_attempts, job.error], ['workflow', undefined, 1, 1, undefined]);
    assert.deepEqual(job.paused, { from: 'preparing_mr', step: 'mr_text', at: job.paused!.at });
    const record = await parkRecord(env, 'L-9');
    assert.deepEqual([record.kind, record.outcome, record.disposition, record.provider_limit], ['mr_text', 'usage_limit', 'parked', { provider: 'claude', resets_at: job.limit!.resets_at }]);
    const interrupted = async (): Promise<unknown[]> => (await eventsOf(env, 'L-9')).filter((event) => event.type === 'interrupted').map((event) => [event.iteration, event.step]);
    assert.deepEqual(await interrupted(), [[1, 'mr_text']]);
    assert.deepEqual(await deliveries(env, 'L-9'), ['mr_text needs_human human stop']);

    const resumed = await runCli(env, ['resume', 'app', 'L-9']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^state: preparing_mr\niteration: 1\nstep: mr_text$/m);
    await waitFor(served, 'L-9', 'ready_for_human_review', 1);
    const ready = (await jobs.read('app', 'L-9'))!;
    assert.deepEqual([ready.iteration, ready.mr_attempts, ready.workflow_superseded, ready.paused, ready.limit, ready.error], [1, 1, undefined, undefined, undefined, undefined]);
    assert.deepEqual([await testRuns(), await count(env, 'fake-review'), await count(env, 'fake-claude')], [1, 1, 3]);
    assert.deepEqual(await interrupted(), [[1, 'mr_text']]);
    assert.deepEqual(await deliveries(env, 'L-9'), ['mr_text needs_human human stop', 'mr_text pass null', 'commit pass null']);
    assert.deepEqual((await statesTo(env, 'L-9')).slice(-4), ['preparing_mr', 'waiting_limit', 'preparing_mr', 'ready_for_human_review']);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the MR text turn of a workflow job after an Accept: the queue goes on by itself at the reset, with that one Accept, no new review and no second test run, on the same iteration and MR attempt', async () => {
  const env = await newEnv('limit-mr-flow-accepted', { SF_REVIEW: 'on', SF_MAX_ITERATIONS: '1' });
  const repo = await newRepo(env, 'limit-mr-flow-accepted-repo', false);
  const testRuns = await countedTests(env, repo, 'limit-mr-flow-accepted');
  await putTask(env, repo, 'L-20', 'Accepted');
  const fix = (n: number): unknown => ({ verdict: 'fix', summary: `Problem ${n}.`, items: [{ path: 'a.txt', problem: `Problem ${n}.`, expected: `Solved ${n}.`, severity: 'major' }], accepted_sensitive: [] });
  await script(env, [
    { write: { 'a.txt': '1\n' } },
    { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' },
    { subtype: 'error_during_execution', errors: ["You've hit your limit · Try again in 3s"] },
    { write: { '.software-factory/L-20.mr.md': mrText('feat(L-20): Accepted') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: fix(1) }, { output: fix(2) }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await startCanary(env, 'L-20');
    const limited = await waitFor(served, 'L-20', 'needs_human', 2);
    assert.equal(limited.error.code, 'iteration_limit');
    const accepted = await runCli(env, ['accept', 'app', 'L-20']);
    assert.equal(accepted.code, 0, accepted.stderr);
    // Nothing by hand: the queue's timer resumes it.
    await waitFor(served, 'L-20', 'ready_for_human_review', 2);
    const ready = (await jobs.read('app', 'L-20'))!;
    assert.deepEqual([ready.engine, ready.workflow_superseded, ready.iteration, ready.mr_attempts, ready.paused, ready.limit], ['workflow', undefined, 2, 1, undefined, undefined]);
    assert.deepEqual((await statesTo(env, 'L-20')).slice(-4), ['preparing_mr', 'waiting_limit', 'preparing_mr', 'ready_for_human_review']);
    const events = await eventsOf(env, 'L-20');
    assert.deepEqual([events.filter((event) => event.type === 'gate_overridden').length, (await jobs.readGateOverride('app', 'L-20', 2)) !== undefined], [1, true]);
    assert.deepEqual([await testRuns(), await count(env, 'fake-review'), await count(env, 'fake-claude')], [1, 2, 4]);
    assert.deepEqual(await deliveries(env, 'L-20'), ['mr_text needs_human human stop', 'mr_text pass null', 'commit pass null']);
  } finally {
    await stop(served);
  }
});

test('Usage limit in the MR text turn of a workflow job, its worktree on another branch at the reset: the job is handed to you with branch_in_checkout, no turn starts and neither branch moves', async () => {
  const env = await newEnv('limit-mr-flow-switched', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'limit-mr-flow-switched-repo', false);
  await putTask(env, repo, 'L-21', 'Switched');
  await countedTests(env, repo, 'limit-mr-flow-switched');
  await script(env, [
    { write: { 'README.md': 'hello switched\n' }, text: 'iteration 1' },
    { subtype: 'error_during_execution', errors: ["You've hit your limit · Try again in 8s"] },
    { write: { '.software-factory/L-21.mr.md': mrText('feat(L-21): Switched') }, text: 'never sent' },
  ]);
  await reviewScript(env, [{ output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await startCanary(env, 'L-21');
    const job = await waitParked(env, 'L-21');
    const worktree = worktreeOf(env, 'L-21');
    git(worktree, 'checkout', '-q', '-b', 'L-21-elsewhere');
    const at = (): string[] => [git(repo, 'rev-parse', job.branch).trim(), git(repo, 'rev-parse', 'L-21-elsewhere').trim(), git(worktree, 'symbolic-ref', '--short', 'HEAD').trim(), git(worktree, 'status', '--porcelain')];
    const before = at();
    const stopped = await waitFor(served, 'L-21', 'needs_human', 1);
    assert.equal(stopped.error.code, 'branch_in_checkout');
    assert.match(stopped.error.message, /the job's worktree is on L-21-elsewhere, not on L-21-switched/);
    assert.deepEqual([(await jobs.read('app', 'L-21'))!.mr_attempts, await count(env, 'fake-claude'), at()], [1, 2, before]);
    assert.deepEqual((await statesTo(env, 'L-21')).slice(-3), ['preparing_mr', 'waiting_limit', 'needs_human']);
    assert.deepEqual(await deliveries(env, 'L-21'), ['mr_text needs_human human stop']);
  } finally {
    await stop(served);
  }
});
