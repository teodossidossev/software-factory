// SF-309-3: the last review's comments while a job waits for the user, and the user's Send and
// Dismiss of the chosen ones (src/last-review-choices.ts), on a JobStore in a temporary state
// directory with records written by writeLastReview.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';
import {
  CHOICES_FILE, checkLastReviewSend, dismissShownComments, lastReviewCount, lastReviewMessage, pendingReviewComments, sendShownComments, SENDING_FILE, shownLastReview,
} from '../src/last-review-choices.js';
import type { LastReviewComment, LastReviewRecord } from '../src/last-review.js';
import { noteSha256 } from '../src/planner.js';
import { newEnv } from './support/harness.js';

const T0 = '2026-11-14T10:00:00.000Z';
const SKILL = { path: '/skills/review', sha256: 'b'.repeat(64), files: 1 };

function jobOf(ticket: string, state: JobState, extra: Partial<Job> = {}): Job {
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 0, session_id: null, mr: null, created_at: T0, updated_at: T0, ...extra,
  };
}

const C1: LastReviewComment = { id: 'C1', path: 'src/app.ts', line: 12, text: 'Use formatDate of\n  src/date.ts instead of a new helper.', kind: 'change' };
const C2: LastReviewComment = { id: 'C2', path: 'src/app.ts', line: 30, text: 'Why a second cache?', kind: 'question' };
const C3: LastReviewComment = { id: 'C3', path: 'README.md', line: 1, text: 'The install steps are out of date.', kind: 'follow_up' };
const COMMENTS = [C1, C2, C3];

const success = (comments: LastReviewComment[] = COMMENTS): LastReviewRecord => ({
  reviewer: 'last_review', summary: 'Two things to raise.', comments, dropped: 0, skill: SKILL, cost_usd: 0.1, model: 'm', started_at: T0, ended_at: '2026-11-14T10:05:00.000Z',
});

async function refusedWith(work: Promise<unknown>, code: string): Promise<string> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    assert.equal(error.code, code, error.message);
    return error.message;
  }
  assert.fail(`expected ${code}`);
}

async function world(name: string, ticket: string, state: JobState = 'needs_human', iteration = 3) {
  const env = await newEnv(name);
  const jobs = new JobStore(env.state);
  await jobs.write(jobOf(ticket, state, { iteration }));
  // The iterations' directories, as a published iteration has one.
  for (const number of [1, 2, 3, 4]) {
    await mkdir(jobs.iterationDir('app', ticket, number), { recursive: true });
  }
  const read = async (): Promise<Job> => (await jobs.read('app', ticket))!;
  return { jobs, read };
}

test('LR3-1: the comments are shown only while the job waits for the user at the record\'s iteration; sent and dismissed ones are left out and counted; a failed run shows its error', async () => {
  const { jobs, read } = await world('lr-shown', 'L-1');
  // No record: no view.
  assert.equal(await shownLastReview(jobs, await read()), null);
  assert.equal(lastReviewCount(null), null);
  await jobs.writeLastReview('app', 'L-1', 3, success());
  const view = await shownLastReview(jobs, await read());
  assert.deepEqual(view, {
    iteration: 3, summary: 'Two things to raise.', comments: COMMENTS, sent: 0, dismissed: 0, error: null, timed_out: false, ended_at: '2026-11-14T10:05:00.000Z',
  });
  assert.deepEqual(lastReviewCount(view), { comments: 3 });
  for (const state of ['ready_for_human_review', 'handed_over'] as const) {
    assert.notEqual(await shownLastReview(jobs, { ...(await read()), state }), null, state);
  }
  // A job that does not wait for the user, or is at another iteration, shows none; the record stays.
  for (const job of [{ ...(await read()), state: 'working' as const }, { ...(await read()), state: 'awaiting_review' as const }, { ...(await read()), iteration: 4 }]) {
    assert.equal(await shownLastReview(jobs, job), null, `${job.state} ${job.iteration}`);
  }
  assert.notEqual(await jobs.readLastReview('app', 'L-1', 3), undefined);
  // Sent and dismissed comments are left out and counted; a choices file not of its shape is no choice.
  const choices = join(jobs.iterationDir('app', 'L-1', 3), CHOICES_FILE);
  await writeFile(choices, JSON.stringify({ sent: [{ id: 'C2', at: T0 }], dismissed: [{ id: 'C1', at: T0 }] }));
  assert.deepEqual(await shownLastReview(jobs, await read()), { ...view, comments: [C3], sent: 1, dismissed: 1 });
  for (const bad of ['not json', JSON.stringify({ sent: [{ id: 'C2' }], dismissed: [] }), JSON.stringify([])]) {
    await writeFile(choices, bad);
    assert.deepEqual(await shownLastReview(jobs, await read()), view, bad);
  }
  // One that cannot be read (a directory in its place) is no choice either, logged.
  await rm(choices);
  await mkdir(choices);
  const unreadable = mock.method(console, 'error', () => undefined);
  try {
    assert.deepEqual(await shownLastReview(jobs, await read()), view);
    assert.equal(unreadable.mock.callCount(), 1);
  } finally {
    unreadable.mock.restore();
  }
  // A failed run: its error and timed_out, nothing to send or dismiss.
  await jobs.writeLastReview('app', 'L-1', 3, { reviewer: 'last_review', error: 'The session timed out.', timed_out: true, skill: SKILL, started_at: T0, ended_at: T0 });
  assert.deepEqual(await shownLastReview(jobs, await read()), {
    iteration: 3, summary: null, comments: [], sent: 0, dismissed: 0, error: 'The session timed out.', timed_out: true, ended_at: T0,
  });
  // A last-review.json that cannot be parsed is no view, logged.
  const errors = mock.method(console, 'error', () => undefined);
  try {
    await writeFile(join(jobs.iterationDir('app', 'L-1', 3), 'last-review.json'), '{ not json');
    assert.equal(await shownLastReview(jobs, await read()), null);
    assert.equal(errors.mock.callCount(), 1);
  } finally {
    errors.mock.restore();
  }
});

test('LR3-2: the message names the iteration, then one line per comment with its place and kind, each text on one line', () => {
  assert.equal(
    lastReviewMessage(3, [C1, C3]),
    'From the last review of iteration 3:\n- `src/app.ts:12` (change): Use formatDate of src/date.ts instead of a new helper.\n- `README.md:1` (follow-up): The install steps are out of date.',
  );
  assert.equal(lastReviewMessage(1, [C2]), 'From the last review of iteration 1:\n- `src/app.ts:30` (question): Why a second cache?');
});

test('LR3-3: a Send gives the stored texts of the chosen ids, in the record\'s order, to send, then in one write records them sent and the other shown ones dismissed; refused Sends send and record nothing', async () => {
  const { jobs, read } = await world('lr-send', 'L-2');
  await jobs.writeLastReview('app', 'L-2', 3, success());
  const sending = join(jobs.dir('app', 'L-2'), SENDING_FILE);
  const choices = join(jobs.iterationDir('app', 'L-2', 3), CHOICES_FILE);
  const said: Array<[string, unknown]> = [];
  const say = async (message: string): Promise<string> => {
    said.push([message, JSON.parse(await readFile(sending, 'utf8'))]);
    // Not recorded yet while say runs.
    assert.equal((await shownLastReview(jobs, await read()))?.comments.length, 3);
    return 'said';
  };
  const shown = ['C1', 'C2', 'C3'];
  const send = (ids: string[], shownIds = shown, iteration = 3, give = say): Promise<string> => sendShownComments(jobs, 'app', 'L-2', iteration, { ids, shownIds }, read, give);
  // No ids, an id given twice: invalid_content.
  assert.equal(await refusedWith(send([]), 'invalid_content'), 'Choose at least one comment.');
  await refusedWith(send(['C2', 'C2']), 'invalid_content');
  // The page's shown ids: fewer, more, one given twice, or without a chosen id: review_changed.
  for (const [ids, shownIds] of [[['C1'], ['C1', 'C2']], [['C1'], ['C1', 'C2', 'C3', 'C4']], [['C1'], ['C1', 'C2', 'C3', 'C3']], [['C1'], ['C2', 'C3', 'C9']], [['C9'], shown]]) {
    assert.equal(await refusedWith(send(ids!, shownIds!), 'review_changed'), 'The last review of app/L-2 at iteration 3 shows other comments than the page did: reload the page.');
  }
  // Another iteration, a job that stopped waiting: review_changed.
  assert.equal(await refusedWith(send(['C2'], shown, 2), 'review_changed'), 'The job for app/L-2 shows no comments of a last review at iteration 2: reload the page.');
  await jobs.write({ ...(await read()), state: 'working' });
  await refusedWith(send(['C2']), 'review_changed');
  await jobs.write({ ...(await read()), state: 'needs_human' });
  // A send that throws records nothing and leaves no sending file.
  await refusedWith(send(['C2'], shown, 3, async () => {
    throw new FactoryError('invalid_state', 'refused in the runner');
  }), 'invalid_state');
  assert.deepEqual(said, []);
  await assert.rejects(readFile(sending), { code: 'ENOENT' });
  await assert.rejects(readFile(choices), { code: 'ENOENT' });
  assert.deepEqual((await shownLastReview(jobs, await read()))?.comments, COMMENTS);

  assert.equal(await send(['C3', 'C1'], ['C3', 'C2', 'C1']), 'said');
  const message = lastReviewMessage(3, [C1, C3]);
  assert.deepEqual(said, [[message, { sha256: noteSha256(message), iteration: 3 }]]);
  await assert.rejects(readFile(sending), { code: 'ENOENT' });
  const recorded = JSON.parse(await readFile(choices, 'utf8')) as { sent: Array<{ id: string; at: string }>; dismissed: Array<{ id: string; at: string }> };
  assert.deepEqual([recorded.sent.map((item) => item.id), recorded.dismissed.map((item) => item.id)], [['C1', 'C3'], ['C2']]);
  assert.equal(new Set([...recorded.sent, ...recorded.dismissed].map((item) => item.at)).size, 1);
  const view = await shownLastReview(jobs, await read());
  assert.deepEqual([view?.comments, view?.sent, view?.dismissed], [[], 2, 1]);
  // A second Send: the page's comments are no longer shown.
  await refusedWith(send(['C2']), 'review_changed');
  // A message over 4000 characters is refused.
  const long = (id: string): LastReviewComment => ({ id, path: 'a.ts', line: 1, text: 'x'.repeat(1000), kind: 'change' });
  const four = ['C1', 'C2', 'C3', 'C4'];
  await jobs.writeLastReview('app', 'L-2', 4, success(four.map(long)));
  await jobs.write({ ...(await read()), iteration: 4 });
  said.length = 0;
  assert.match(await refusedWith(send(four, four, 4), 'invalid_content'), /^The chosen comments make a message of \d+ characters, at most 4000: send fewer at once\.$/);
  assert.deepEqual(said, []);
  // Three of them fit; the fourth is dismissed with them.
  assert.equal(await send(['C1', 'C2', 'C3'], four, 4, async () => 'said'), 'said');
  assert.deepEqual((await shownLastReview(jobs, await read()))?.dismissed, 1);
});

test('LR3-4: a Dismiss records the ids dismissed, which are no longer shown; it removes a sending file an interrupted Send left and takes the Send\'s refusals', async () => {
  const { jobs, read } = await world('lr-dismiss', 'L-3', 'handed_over', 2);
  await jobs.writeLastReview('app', 'L-3', 2, success());
  const sending = join(jobs.dir('app', 'L-3'), SENDING_FILE);
  await writeFile(sending, JSON.stringify({ sha256: 'a'.repeat(64), iteration: 2 }));
  assert.deepEqual(await dismissShownComments(jobs, 'app', 'L-3', 2, ['C2', 'C3'], read), { dismissed: 2 });
  await assert.rejects(readFile(sending), { code: 'ENOENT' });
  const view = await shownLastReview(jobs, await read());
  assert.deepEqual([view?.comments, view?.dismissed, view?.sent], [[C1], 2, 0]);
  await refusedWith(dismissShownComments(jobs, 'app', 'L-3', 2, ['C2'], read), 'invalid_content');
  await refusedWith(dismissShownComments(jobs, 'app', 'L-3', 2, [], read), 'invalid_content');
  await refusedWith(dismissShownComments(jobs, 'app', 'L-3', 1, ['C1'], read), 'review_changed');
  // A failed run shows no comment: a Dismiss names an id it does not show.
  await jobs.writeLastReview('app', 'L-3', 2, { reviewer: 'last_review', error: 'failed', timed_out: false, skill: null, started_at: T0, ended_at: T0 });
  await refusedWith(dismissShownComments(jobs, 'app', 'L-3', 2, ['C1'], read), 'invalid_content');
});

test('LR3-5: the runner\'s check refuses the message being sent once the job no longer waits at its iteration, and lets any other message through', async () => {
  const { jobs, read } = await world('lr-check', 'L-4');
  await jobs.writeLastReview('app', 'L-4', 3, success());
  const other = 'Something of my own';
  // No Send under way: every message passes.
  await checkLastReviewSend(jobs, { ...(await read()), state: 'working' }, lastReviewMessage(3, [C1]));
  await sendShownComments(jobs, 'app', 'L-4', 3, { ids: ['C1'], shownIds: ['C1', 'C2', 'C3'] }, read, async (message) => {
    // As sayInRunner makes it: the message passes while the job waits at iteration 3 ...
    await checkLastReviewSend(jobs, await read(), message);
    // ... and not once another message moved the job on, nor at another iteration; another message passes.
    for (const job of [{ ...(await read()), state: 'working' as const }, { ...(await read()), iteration: 4 }]) {
      assert.equal(await refusedWith(checkLastReviewSend(jobs, job, message), 'invalid_state'),
        `The job for app/L-4 is ${job.state} at iteration ${job.iteration}: it no longer waits for you at the iteration of the last review; the comments were not sent.`);
      await checkLastReviewSend(jobs, job, other);
    }
    return 'said';
  });
  // A sending file that is not JSON of its shape: no Send under way.
  await writeFile(join(jobs.dir('app', 'L-4'), SENDING_FILE), 'not json');
  await checkLastReviewSend(jobs, { ...(await read()), state: 'working' }, other);
});

test('LR3-6: the pending count is the current iteration\'s comments neither sent nor dismissed, in any state; 0 without a record, before the first iteration and for a failed run', async () => {
  const { jobs, read } = await world('lr-pending', 'L-5', 'pushed', 3);
  assert.equal(await pendingReviewComments(jobs, await read()), 0);
  assert.equal(await pendingReviewComments(jobs, { ...(await read()), iteration: 0 }), 0);
  // An older iteration's record and choices do not count.
  await jobs.writeLastReview('app', 'L-5', 2, success());
  assert.equal(await pendingReviewComments(jobs, await read()), 0);
  await jobs.writeLastReview('app', 'L-5', 3, success());
  await writeFile(join(jobs.iterationDir('app', 'L-5', 2), CHOICES_FILE), JSON.stringify({ sent: [{ id: 'C2', at: T0 }], dismissed: [] }));
  // A pushed job shows no last review, and its comments still count.
  assert.equal(await shownLastReview(jobs, await read()), null);
  assert.equal(await pendingReviewComments(jobs, await read()), 3);
  await writeFile(join(jobs.iterationDir('app', 'L-5', 3), CHOICES_FILE), JSON.stringify({ sent: [{ id: 'C1', at: T0 }], dismissed: [{ id: 'C3', at: T0 }] }));
  assert.equal(await pendingReviewComments(jobs, await read()), 1);
  assert.equal(await pendingReviewComments(jobs, { ...(await read()), state: 'needs_human' }), 1);
  await jobs.writeLastReview('app', 'L-5', 3, { reviewer: 'last_review', error: 'failed', timed_out: false, skill: null, started_at: T0, ended_at: T0 });
  assert.equal(await pendingReviewComments(jobs, await read()), 0);
});

test('LR3-7: Send and Dismiss are refused (review_changed) and write nothing unless the job shows the review the page acted on; a Dismiss waiting on a Send that moved the job on is refused once its turn comes', async () => {
  const { jobs, read } = await world('lr-guard', 'L-6');
  await jobs.writeLastReview('app', 'L-6', 2, success());
  await jobs.writeLastReview('app', 'L-6', 3, success());
  const choicesOf = (iteration: number): string => join(jobs.iterationDir('app', 'L-6', iteration), CHOICES_FILE);
  let said = 0;
  const say = async (): Promise<string> => {
    said += 1;
    return 'said';
  };
  // A page showing the older review (iteration 2) while the job shows iteration 3's.
  const all = { ids: ['C1'], shownIds: ['C1', 'C2', 'C3'] };
  await refusedWith(sendShownComments(jobs, 'app', 'L-6', 2, all, read, say), 'review_changed');
  await refusedWith(dismissShownComments(jobs, 'app', 'L-6', 2, ['C1'], read), 'review_changed');
  // A job that shows no last review now (pushed): refused at its own iteration too.
  await jobs.write({ ...(await read()), state: 'pushed' });
  await refusedWith(sendShownComments(jobs, 'app', 'L-6', 3, all, read, say), 'review_changed');
  await refusedWith(dismissShownComments(jobs, 'app', 'L-6', 3, ['C1'], read), 'review_changed');
  assert.equal(said, 0);
  for (const iteration of [2, 3]) {
    await assert.rejects(readFile(choicesOf(iteration)), { code: 'ENOENT' });
  }

  // Interleaved: a Dismiss sent while a Send's say runs waits for the Send; the say moved the job on, so the Dismiss is refused and records nothing.
  await jobs.write({ ...(await read()), state: 'needs_human' });
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = (): void => undefined;
  const inSay = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const sending = sendShownComments(jobs, 'app', 'L-6', 3, all, read, async () => {
    entered();
    await gate;
    await jobs.write({ ...(await read()), state: 'working', iteration: 4 });
    return 'said';
  });
  await inSay;
  const dismissing = dismissShownComments(jobs, 'app', 'L-6', 3, ['C2'], read);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(readFile(choicesOf(3)), { code: 'ENOENT' });
  release();
  assert.equal(await sending, 'said');
  await refusedWith(dismissing, 'review_changed');
  const recorded = JSON.parse(await readFile(choicesOf(3), 'utf8'));
  // The Send closed every comment it was shown: C1 sent, the others dismissed.
  assert.deepEqual([recorded.sent, recorded.dismissed].map((list: Array<{ id: string }>) => list.map((item) => item.id)), [['C1'], ['C2', 'C3']]);

  // Two Dismisses of one comment at once: the first records it, the second finds it no longer shown.
  await jobs.write({ ...(await read()), state: 'needs_human', iteration: 2 });
  const both = await Promise.allSettled([dismissShownComments(jobs, 'app', 'L-6', 2, ['C2'], read), dismissShownComments(jobs, 'app', 'L-6', 2, ['C2'], read)]);
  assert.deepEqual(both[0], { status: 'fulfilled', value: { dismissed: 1 } });
  assert.ok(both[1].status === 'rejected' && both[1].reason instanceof FactoryError && both[1].reason.code === 'invalid_content');
  assert.deepEqual(JSON.parse(await readFile(choicesOf(2), 'utf8')).dismissed.map((item: { id: string }) => item.id), ['C2']);
});

test('LR3-8: while a workflow decision request holds the job (decision_requested, whatever its category) no last review is shown, so Send and Dismiss are refused; it shows again once answered, the classic Send keeping the record\'s order', async () => {
  const { jobs, read } = await world('lr-held', 'L-8');
  await jobs.writeLastReview('app', 'L-8', 3, success());
  await jobs.write({ ...(await read()), error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app L-8' } });
  assert.equal(await shownLastReview(jobs, await read()), null);
  assert.equal(lastReviewCount(await shownLastReview(jobs, await read())), null);
  const said: string[] = [];
  await refusedWith(sendShownComments(jobs, 'app', 'L-8', 3, { ids: ['C1'], shownIds: ['C1', 'C2', 'C3'] }, read, async (message) => said.push(message)), 'review_changed');
  await refusedWith(dismissShownComments(jobs, 'app', 'L-8', 3, ['C2'], read), 'review_changed');
  assert.equal(said.length, 0);
  // The pending count still names them (the board's), and the review shows again once the request is answered.
  assert.equal(await pendingReviewComments(jobs, await read()), 3);
  await jobs.write({ ...(await read()), error: { code: 'last_review_comments', message: 'Choose.' } });
  assert.deepEqual((await shownLastReview(jobs, await read()))?.comments.map((item) => item.id), ['C1', 'C2', 'C3']);
  await sendShownComments(jobs, 'app', 'L-8', 3, { ids: ['C3', 'C1'], shownIds: ['C1', 'C2', 'C3'] }, read, async (message) => said.push(message));
  assert.deepEqual(said, [lastReviewMessage(3, [C1, C3])]);
  // An id given twice or not shown: invalid_content, as before.
  await jobs.writeLastReview('app', 'L-8', 3, success());
  await rm(join(jobs.iterationDir('app', 'L-8', 3), CHOICES_FILE));
  await refusedWith(sendShownComments(jobs, 'app', 'L-8', 3, { ids: ['C1', 'C1'], shownIds: ['C1', 'C2', 'C3'] }, read, async () => undefined), 'invalid_content');
  await refusedWith(dismissShownComments(jobs, 'app', 'L-8', 3, ['C1', 'C1'], read), 'invalid_content');
  await refusedWith(dismissShownComments(jobs, 'app', 'L-8', 3, ['C9'], read), 'invalid_content');
});
