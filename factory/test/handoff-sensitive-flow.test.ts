// End-to-end tests of the check before the automatic hand-over: a change to a file the user's IDE
// or tools run (here .vscode/tasks.json) waits in ready_for_human_review with handoff_sensitive and
// the checkout untouched, until the user hands it over; a change without one is handed over at
// once. A part on a part counts the parts below it. On real repositories with SF_HANDOFF=checkout,
// as test/handoff.test.ts.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeTask } from '../src/task-file.js';
import { call, git, putTask, runCli, script, stop, waitFor, wholeFlow } from './support/harness.js';
import { exists, head, job, mrTurn, type Setup, setup, status, toClean, worktreeOf } from './support/handoff.js';

wholeFlow();

test('a change to .vscode/tasks.json: ready_for_human_review with handoff_sensitive naming it, the checkout unchanged; sf handover then hands it over', async () => {
  const s = await setup('handsens');
  await script(s.env, [
    { write: { 'README.md': 'job\n', '.vscode/tasks.json': '{"version":"2.0.0","tasks":[]}\n' }, text: 'iteration 1' },
    mrTurn('V-1'),
  ]);
  await putTask(s.env, s.repo, 'V-1', 'Hand it over');
  await call(s.served, 'start', { workspace: 'app', ticket: 'V-1' });
  await waitFor(s.served, 'V-1', 'awaiting_review');
  // The reviewer accepts the undeclared sensitive path; the hand-over still waits for a person.
  await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'V-1', sensitive: ['.vscode/tasks.json'] });
  await waitFor(s.served, 'V-1', 'ready_for_human_review');
  const ready = await job(s, 'V-1');
  assert.deepEqual(ready.handoff_skipped, {
    code: 'handoff_sensitive',
    message: 'it changes files your IDE or tools may run: .vscode/tasks.json; read them, then hand it over',
  });
  assert.deepEqual([ready.worktree, ready.handover], [worktreeOf(s.env, 'V-1'), undefined]);
  // The checkout is as it was: on main, no change, no saved ref, no file of the job.
  assert.equal(head(s.repo), 'refs/heads/main');
  assert.equal(status(s.repo), '');
  assert.equal(git(s.repo, 'for-each-ref', 'refs/factory/'), '');
  assert.equal(await exists(join(s.repo, '.vscode', 'tasks.json')), false);
  assert.match((await runCli(s.env, ['status', 'app', 'V-1'])).stdout, /not handed over to your checkout: it changes files your IDE or tools may run: \.vscode\/tasks\.json; read them, then hand it over \(handoff_sensitive\)/);

  // The person's hand-over runs no check.
  const handed = await runCli(s.env, ['handover', 'app', 'V-1']);
  assert.equal(handed.code, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^state: handed_over$/m);
  const after = await job(s, 'V-1');
  assert.deepEqual([after.state, after.handoff_skipped, after.worktree], ['handed_over', undefined, null]);
  assert.equal(head(s.repo), 'refs/heads/V-1-hand-it-over');
  assert.equal(await readFile(join(s.repo, '.vscode', 'tasks.json'), 'utf8'), '{"version":"2.0.0","tasks":[]}\n');
  await stop(s.served);
});

// The Task file of a part that builds on ticket.
const putPart = (s: Setup, ticket: string, buildsOn: string): Promise<unknown> =>
  writeTask({ name: 'app', readCheckout: s.repo, workCheckout: s.repo }, ticket, `---\nticket: ${ticket}\ntitle: Hand it over\nbase: main\nbuilds_on: ${buildsOn}\n---\n\n# ${ticket}: Hand it over\n\nAdd a file.\n`, s.jobs);

test('a part on a part held for its .vscode/tasks.json counts that part too: it waits in ready_for_human_review naming the file, the checkout untouched; a protected base it cannot find fails closed', async () => {
  const s = await setup('handpart');
  await script(s.env, [
    { write: { '.vscode/tasks.json': '{"version":"2.0.0","tasks":[]}\n' }, text: 'part A' }, mrTurn('A-1'),
    { write: { 'src/b.ts': 'export const b = 1;\n' }, text: 'part B' }, mrTurn('B-1'),
    { write: { 'src/c.ts': 'export const c = 1;\n' }, text: 'part C' }, mrTurn('C-1'),
  ]);
  try {
    await putTask(s.env, s.repo, 'A-1', 'Hand it over');
    await call(s.served, 'start', { workspace: 'app', ticket: 'A-1' });
    await waitFor(s.served, 'A-1', 'awaiting_review');
    await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'A-1', sensitive: ['.vscode/tasks.json'] });
    await waitFor(s.served, 'A-1', 'ready_for_human_review');
    assert.equal((await job(s, 'A-1')).handoff_skipped?.code, 'handoff_sensitive');

    // B builds on A's prepared commit and changes src/b.ts alone; A's file is in its branch, unread.
    await putPart(s, 'B-1', 'A-1');
    await call(s.served, 'start', { workspace: 'app', ticket: 'B-1' });
    await waitFor(s.served, 'B-1', 'awaiting_review');
    await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'B-1' });
    await waitFor(s.served, 'B-1', 'ready_for_human_review');
    const b = await job(s, 'B-1');
    assert.deepEqual([b.builds_on, b.builds_on_commit], ['A-1', (await job(s, 'A-1')).prepared_commit]);
    assert.deepEqual(b.handoff_skipped, { code: 'handoff_sensitive', message: 'it changes files your IDE or tools may run: .vscode/tasks.json; read them, then hand it over' });
    assert.deepEqual([b.worktree, b.handover], [worktreeOf(s.env, 'B-1'), undefined]);
    assert.equal(head(s.repo), 'refs/heads/main');
    assert.equal(status(s.repo), '');
    assert.equal(await exists(join(s.repo, '.vscode', 'tasks.json')), false);
    assert.equal(await exists(join(s.repo, 'src', 'b.ts')), false);

    // C on A, with the target branch's ref gone when it is ready: no merge-base, so no hand-over.
    await putPart(s, 'C-1', 'A-1');
    await call(s.served, 'start', { workspace: 'app', ticket: 'C-1' });
    await waitFor(s.served, 'C-1', 'awaiting_review');
    git(s.repo, 'update-ref', '-d', 'refs/remotes/origin/main');
    await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'C-1' });
    await waitFor(s.served, 'C-1', 'ready_for_human_review');
    const c = await job(s, 'C-1');
    assert.equal(c.handoff_skipped?.code, 'handoff_sensitive');
    assert.match(c.handoff_skipped!.message, /^could not find where the change leaves refs\/remotes\/origin\/main, so the parts below it cannot be checked: .+; read the change, then hand it over$/);
    assert.deepEqual([head(s.repo), status(s.repo), await exists(join(s.repo, 'src', 'c.ts'))], ['refs/heads/main', '', false]);
  } finally {
    await stop(s.served);
  }
});

test('a change to src/ only is handed over at ready, as without the check', async () => {
  const s = await setup('handplain');
  await script(s.env, [{ write: { 'src/a.ts': 'export const a = 1;\n' }, text: 'iteration 1' }, mrTurn('P-1')]);
  await toClean(s, 'P-1');
  await waitFor(s.served, 'P-1', 'handed_over');
  const handed = await job(s, 'P-1');
  assert.deepEqual([handed.handoff_skipped, handed.worktree], [undefined, null]);
  assert.equal(head(s.repo), 'refs/heads/P-1-hand-it-over');
  assert.equal(status(s.repo), 'A  src/a.ts\n');
  await stop(s.served);
});
