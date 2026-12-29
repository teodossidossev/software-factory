// End-to-end tests of sf retry (SF-087), the Retry of a transient MR preparation failure after the
// deciding clean verdict, with the real sf serve, the fake Claude (its --json-schema runs are the
// Claude reviews), the fake Codex and a real repository with a bare origin: a fetch that fails
// after the clean verdict and its Retry with no new turn, review or gate; the refusals; a Retry that
// is accepted and ends at the workflow's cost limit; a restart of
// sf serve during the MR text turn and during the last review, which run again without a Retry; the
// push again on mr_push_failed, by a new approval and never by sf retry; and no Retry after the turn
// of a Fix Conflict whose resolution could not be published.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { callSocket } from '../src/ipc.js';
import { type Job, JobStore } from '../src/jobs.js';
import { mrPrompt } from '../src/prompts.js';
import { saveRegistry } from '../src/registry.js';
import { loadHandbook } from '../src/server.js';
import { writeTask } from '../src/task-file.js';
import {
  call, codexLog, codexScript, type Env, fakeCodex, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, STUCK, STUCK_SKIP, task, temp, turnsStarted, unstick, waitFor, wholeFlow,
} from './support/harness.js';
import { approving, PASSED_TESTS, seconds } from './support/handoff.js';

wholeFlow();

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

const retry = (env: Env, ticket: string): ReturnType<typeof runCli> => runCli(env, ['retry', 'app', ticket]);
const lockOf = (env: Env, ticket: string): string => join(env.state, 'jobs', 'app', ticket, 'runner.pid');

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Whether the process has ended: no such pid (also when it is reaped while its proc entry is read),
// or a zombie its new parent has not reaped yet.
function ended(pid: number): boolean {
  let stat: string;
  try {
    process.kill(pid, 0);
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return true;
    }
    throw error;
  }
  return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
}

async function until(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function eventsOf(env: Env, ticket: string): Promise<Array<Record<string, any>>> {
  return (await readFile(join(env.state, 'jobs', 'app', ticket, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

// The refusal of sf retry through the socket of sf serve: its code and message.
async function refusal(env: Env, ticket: string): Promise<{ code: string; message: string }> {
  const response = await callSocket(env.state, { command: 'retry', args: ['app', ticket] });
  assert.equal(response.ok, false, JSON.stringify(response));
  return (response as { error: { code: string; message: string } }).error;
}

test('fetch_failed after the clean verdict: sf retry prepares the MR with only the MR text turn, no review, no gate and no Fix section, with the paths both reviewers accepted', async () => {
  const env = await newEnv('retry-fetch', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'retry-fetch-repo', true);
  const origin = join(temp, 'retry-fetch-repo-origin.git');
  await putTask(env, repo, 'F-1', 'Fetch fails');
  // The Implementer's turn changes a sensitive path and points origin at a missing path, so the
  // fetch of MR preparation fails after the clean verdict.
  await script(env, [
    { write: { 'README.md': 'hello reader\n', 'package.json': '{"name":"x"}\n' }, run: [['git', 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git')]], text: 'iteration 1' },
    { write: { '.software-factory/F-1.mr.md': mrText('feat(F-1): Fetch fails') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'package.json is needed.', items: [], accepted_sensitive: ['package.json'] } }]);
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: ['package.json'] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'F-1' });
    const stopped = await waitFor(served, 'F-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'fetch_failed');
    const jobs = new JobStore(env.state);
    assert.deepEqual([(await jobs.read('app', 'F-1'))!.mr_attempts, (await jobs.read('app', 'F-1'))!.mr_conflict_turn], [0, false]);

    // While origin is still missing: the retry fails again and the job stops again with the code.
    const again = await retry(env, 'F-1');
    assert.equal(again.code, 1, again.stdout + again.stderr);
    assert.match(again.stderr, /^sf: git fetch origin/m);
    assert.equal((await waitFor(served, 'F-1', 'needs_human', 1)).error.code, 'fetch_failed');
    assert.equal((await eventsOf(env, 'F-1')).filter((event) => event.state?.to === 'needs_human').length, 2);

    git(repo, 'remote', 'set-url', 'origin', origin);
    const retried = await retry(env, 'F-1');
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    assert.equal(retried.stdout, 'state: preparing_mr\niteration: 1\nbranch: F-1-fetch-fails\n');
    await waitFor(served, 'F-1', 'ready_for_human_review', 1);
    assert.equal(git(repo, 'show', '--name-only', '--format=', 'F-1-fetch-fails').trim(), 'README.md\npackage.json');

    // Only the MR text turn ran again, with no previous error (no MR text turn had run); one
    // review, one gate run, no Fix section.
    const log = await fakeLog(env);
    const handbook = (await loadHandbook()).text;
    const target = git(repo, 'rev-parse', 'origin/main').trim();
    assert.deepEqual(log.map((entry) => entry.prompt.split('\n')[0]), [
      '/implement .software-factory/F-1.md',
      'MR preparation for F-1 on branch F-1-fetch-fails. The user approved the reviewed change.',
    ]);
    assert.equal(seconds(log[1]!.prompt), mrPrompt({ ticket: 'F-1', branch: 'F-1-fetch-fails', targetRef: 'origin/main', targetCommit: target, attempt: 1, handbook, checks: [PASSED_TESTS] }));
    assert.equal((await reviewLog(env)).length, 1);
    assert.equal((await codexLog(env)).length, 1);
    assert.doesNotMatch(await readFile(join(env.state, 'worktrees', 'app', 'F-1', '.software-factory', 'F-1.md'), 'utf8'), /^## Fix/m);
    // The joint round's reviewers run at the same time: their events come in the order they end.
    assert.deepEqual((await eventsOf(env, 'F-1')).filter((event) => event.type === 'review').map((event) => event.reviewer).sort(), ['claude', 'codex']);
    const job = (await jobs.read('app', 'F-1'))!;
    assert.deepEqual([job.iteration, job.fixes, job.mr_attempts], [1, 0, 1]);
  } finally {
    await stop(served);
  }
});

test('sf retry is refused with invalid_state on review_failed, on mr_conflict, on working and with a prepared commit; refused, it changes nothing', async () => {
  const env = await newEnv('retry-refused');
  await newRepo(env, 'retry-refused-repo', false);
  const served = await serve(env);
  try {
    const jobs = new JobStore(env.state);
    const at = new Date().toISOString();
    const record = (ticket: string, extra: Partial<Job>): Job => ({
      workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: join(temp, 'retry-refused-wt'), prepared_commit: null,
      mr_attempts: 1, mr_conflict_turn: false, state: 'needs_human', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, created_at: at, updated_at: at, engine: 'workflow', ...extra,
    });
    const cases: Array<[string, Partial<Job>, RegExp]> = [
      ['R-1', { error: { code: 'review_failed', message: 'overloaded' } }, /the job is needs_human \(review_failed\)\.$/],
      ['R-2', { error: { code: 'mr_conflict', message: 'conflicts' } }, /the job is needs_human \(mr_conflict\)\.$/],
      ['R-3', { state: 'working' }, /the job is working\.$/],
      ['R-4', { error: { code: 'mr_failed', message: 'boom' }, prepared_commit: 'a'.repeat(40) }, /with a prepared commit\.$/],
    ];
    for (const [ticket, extra, message] of cases) {
      await jobs.write(record(ticket, extra));
      const refused = await refusal(env, ticket);
      assert.equal(refused.code, 'invalid_state', ticket);
      assert.match(refused.message, message, ticket);
      assert.deepEqual(await jobs.read('app', ticket), record(ticket, extra), ticket);
    }
    const cli = await retry(env, 'R-1');
    assert.equal(cli.code, 1);
    assert.match(cli.stderr, /^sf: sf retry needs needs_human after a transient MR preparation failure \(fetch_failed, mr_serve_restarted, mr_interrupted, mr_commit_failed, mr_rebase_failed, mr_failed, guard_hit, guard_terms_invalid, guard_failed, tests_unavailable, builds_on_not_ready, last_review_failed, dashboard_screenshots_missing, e2e_unavailable\) or the workflow's quality floor \(workflow_floor_unmet\); the job is needs_human \(review_failed\)\.$/m);
  } finally {
    await stop(served);
  }
});

test('an accepted Retry that ends at the workflow\'s cost limit: sf retry names the state and the decision, says nothing of a push and exits with 0', { skip: STUCK_SKIP }, async () => {
  const env = await newEnv('retry-decision', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'retry-decision-repo', true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: STUCK, test_merged: true } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nlimits: {calibrated_budget: true}\n');
  // Five landed jobs of 1 USD each: the limit of the job is three times their median, 3 USD.
  const jobs = new JobStore(env.state);
  const at = new Date(Date.now() - 24 * 3_600_000).toISOString();
  for (const ticket of ['H-1', 'H-2', 'H-3', 'H-4', 'H-5']) {
    await jobs.write({
      workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
      mr_attempts: 0, mr_conflict_turn: false, state: 'pushed', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, created_at: at, updated_at: at, engine: 'workflow', points: 3,
    });
    await jobs.writeIteration('app', ticket, {
      report: 'Report.', patch: Buffer.from(''),
      meta: { iteration: 1, started_at: at, ended_at: at, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: 1, cost_usd_total: null, duration_ms: null },
    });
    await jobs.appendEvent('app', ticket, { ts: at, iteration: 1, type: 'merged_on_target', commit: null, target: 'main' });
  }
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'D-1', task('D-1', 'Costs too much').replace('base: main\n', 'base: main\npoints: 3\n'), jobs);
  // The target moves during the turn, so the tests run on the merge with it, where STUCK leaves them unavailable.
  const moved = 'git push -q origin "$(git -c user.name=t -c user.email=t@example.invalid commit-tree -p origin/main -m moved "origin/main^{tree}"):refs/heads/main"';
  await script(env, [{ write: { 'README.md': 'hello reader\n' }, run: [['sh', '-c', moved]], text: 'iteration 1' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'D-1' });
    assert.equal((await waitFor(served, 'D-1', 'needs_human', 1)).error.code, 'tests_unavailable');
    // The limit is reached only at the stop, so the Retry is what meets it.
    const path = join(env.state, 'jobs', 'app', 'D-1', 'workflow.checkpoint.json');
    const checkpoint = JSON.parse(await readFile(path, 'utf8'));
    checkpoint.usage.claude_usd.total = 3;
    await writeFile(path, JSON.stringify(checkpoint));

    const retried = await retry(env, 'D-1');
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    const { last } = JSON.parse(await readFile(path, 'utf8')).decisions;
    assert.equal(last.decision.reason.code, 'cost_cap');
    assert.equal(retried.stdout, `state: needs_human\ndecision: ${last.id}\n`);
    assert.equal((await eventsOf(env, 'D-1')).filter((event) => event.type === 'tests_started').length, 1, 'the check did not run again');
  } finally {
    unstick(env);
    await stop(served);
  }
});

test('sf serve and the runner ending during the MR text turn: the turn runs again by itself, without a stop or a new review; then mr_push_failed: sf retry is refused, and a new approval pushes once origin is back', async () => {
  const env = await newEnv('retry-restart', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'retry-restart-repo', true);
  const origin = join(temp, 'retry-restart-repo-origin.git');
  await putTask(env, repo, 'S-1', 'Serve restarts');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'iteration 1' },
    // The MR text turn of the first preparation outlives its runner.
    { delayMs: 60_000, text: 'never' },
    { write: { '.software-factory/S-1.mr.md': mrText('feat(S-1): Serve restarts') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'S-1' });
    await waitFor(served, 'S-1', 'preparing_mr', 1);
    // The MR text turn has taken its (delayed) script entry before its runner is killed.
    await turnsStarted(env, 2);
  } finally {
    await stop(served);
  }
  const runner = Number((await readFile(lockOf(env, 'S-1'), 'utf8')).trim().split(' ')[0]);
  process.kill(runner, 'SIGKILL');
  await until('the runner to end', async () => !alive(runner));
  served = await serve(env);
  try {
    // The job goes on by itself, with no stop that waits for a Retry.
    await waitFor(served, 'S-1', 'ready_for_human_review', 1);
    assert.deepEqual((await eventsOf(env, 'S-1')).flatMap((event) => event.state?.to ?? []), ['starting', 'working', 'awaiting_review', 'preparing_mr', 'ready_for_human_review']);
    assert.equal((await reviewLog(env)).length, 1);
    // No new Implementer turn but the MR text turn (the killed one is not logged): a new attempt
    // without a failure of the cut one, so its prompt names no previous error.
    const log = await fakeLog(env);
    assert.equal(log.length, 2);
    assert.match(log[0]!.prompt, /^\/implement /);
    assert.match(log[1]!.prompt, /^MR preparation for S-1 on branch S-1-serve-restarts\./);
    assert.doesNotMatch(log[1]!.prompt, /This is attempt|The previous attempt failed/);
    assert.equal((await jobs.read('app', 'S-1'))!.mr_attempts, 1);

    // A failed push goes again with a new approval of its commit, once origin is back, and never by sf retry.
    git(repo, 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git'));
    const approve = async (): ReturnType<typeof runCli> => runCli(env, ['approve', 'app', 'S-1', ...await approving(env, 'S-1')]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await approve();
      assert.equal(failed.code, 1);
      assert.match(failed.stdout, /^state: needs_human$/m);
      assert.match(failed.stdout, /^The push failed; fix it and run sf approve again\.$/m);
      assert.equal((await waitFor(served, 'S-1', 'needs_human', 1)).error.code, 'mr_push_failed');
    }
    git(repo, 'remote', 'set-url', 'origin', origin);
    const stopped = (await jobs.read('app', 'S-1'))!;
    assert.deepEqual(await refusal(env, 'S-1'), {
      code: 'push_approval_required',
      message: `The failed push of app/S-1 goes again only with your approval of its commit: use Push again on the Merge request screen, or sf approve --commit ${stopped.prepared_commit}.`,
    });
    assert.deepEqual(await jobs.read('app', 'S-1'), stopped);
    const pushed = await approve();
    assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
    assert.match(pushed.stdout, /^state: pushed$/m);
    assert.equal(execFileSync('git', ['--git-dir', origin, 'rev-parse', 'refs/heads/S-1-serve-restarts'], { encoding: 'utf8' }).trim(), (await jobs.read('app', 'S-1'))!.prepared_commit);
    assert.equal((await reviewLog(env)).length, 1);
  } finally {
    await stop(served);
  }
});

test('sf serve and the runner ending while the last review runs: it runs again by itself, before the commit', async () => {
  const env = await newEnv('retry-last-review', { SF_REVIEW: 'on', SF_SIMPLIFY: 'off' });
  const repo = await newRepo(env, 'retry-last-review-repo', true);
  const skill = join(env.home, 'team-review');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every line.\n');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', last_review_skill: skill } } }, env.config);
  await putTask(env, repo, 'S-2', 'Last review restarts');
  const prepared = { write: { '.software-factory/S-2.mr.md': mrText('feat(S-2): Last review restarts') }, text: 'prepared' };
  await script(env, [{ write: { 'README.md': 'hello reader\n' }, text: 'iteration 1' }, prepared, prepared]);
  const answer = { summary: 'One question.', comments: [{ path: 'README.md', line: 1, text: 'Which reader?', kind: 'question' }] };
  await reviewScript(env, [
    { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } },
    // The first run is left without its runner; the second one waits until the test has seen the commit held.
    { output: answer, startFile: 'lr-1-started', waitFile: 'lr-never' },
    { output: answer, startFile: 'lr-2-started', waitFile: 'lr-2' },
  ]);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'S-2' });
    await until('the last review to start', async () => (await readFile(join(env.home, 'lr-1-started'), 'utf8').catch(() => '')) !== '');
    await turnsStarted(env, 2);
  } finally {
    await stop(served);
  }
  const runner = Number((await readFile(lockOf(env, 'S-2'), 'utf8')).trim().split(' ')[0]);
  process.kill(runner, 'SIGKILL');
  await until('the runner to end', async () => !alive(runner));
  // The first run's session, left without its runner, ends on its own (SF-364).
  const session = Number(await readFile(join(env.home, 'lr-1-started'), 'utf8'));
  await until("the first run's session to end", async () => ended(session));
  served = await serve(env);
  try {
    // The cut run is not counted: the last review starts again with no Retry, and holds the commit.
    await until('the last review to start again', async () => (await readFile(join(env.home, 'lr-2-started'), 'utf8').catch(() => '')) !== '');
    assert.equal(await jobs.readLastReview('app', 'S-2', 1), undefined);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const held = (await jobs.read('app', 'S-2'))!;
    assert.deepEqual([held.state, held.prepared_commit], ['preparing_mr', null]);
    await writeFile(join(env.home, 'lr-2'), '');
    await waitFor(served, 'S-2', 'ready_for_human_review', 1);
    const record = await jobs.readLastReview('app', 'S-2', 1);
    assert.ok(record !== undefined && 'comments' in record, JSON.stringify(record));
    // The fake logs a session as it answers: the one that ended without its runner is not logged.
    const log = await reviewLog(env);
    assert.equal(log.length, 2);
    assert.match(log[1]!.prompt, /^Last review of ticket S-2, iteration 1: /);
    assert.notEqual((await jobs.read('app', 'S-2'))!.prepared_commit, null);
    assert.deepEqual((await eventsOf(env, 'S-2')).flatMap((event) => event.state?.to ?? []), ['starting', 'working', 'awaiting_review', 'preparing_mr', 'ready_for_human_review']);
    assert.equal((await fakeLog(env)).length, 2);
  } finally {
    await stop(served);
  }
});

test('publish_failed after the turn of the Fix Conflict (the resolution is made, then its publication fails): sf retry is refused, as after no transient failure', async () => {
  const env = await newEnv('retry-conflict');
  const repo = await newRepo(env, 'retry-conflict-repo', true);
  const origin = join(temp, 'retry-conflict-repo-origin.git');
  await putTask(env, repo, 'C-1', 'Conflict');
  const meta = join(env.state, 'jobs', 'app', 'C-1', 'iterations', '001', 'meta.json');
  await script(env, [
    { write: { 'README.md': 'hello change\n' }, text: 'iteration 1' },
    { write: { '.software-factory/C-1.mr.md': mrText('feat(C-1): Conflict') }, text: 'MR text' },
    // The turn of the Fix Conflict resolves the file, and removes the last iteration's meta.json, so
    // the publication of the resolution fails.
    { write: { 'README.md': 'hello change and upstream\n' }, run: [['rm', meta]], text: 'resolved' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'C-1' });
    await waitFor(served, 'C-1', 'awaiting_review', 1);
    const other = join(temp, 'retry-conflict-other');
    execFileSync('git', ['clone', '-q', origin, other]);
    execFileSync('sh', ['-c', 'printf "hello upstream\\n" > README.md'], { cwd: other });
    git(other, 'commit', '-q', '-am', 'upstream');
    git(other, 'push', '-q', 'origin', 'main');

    await call(served, 'mark_clean', { workspace: 'app', ticket: 'C-1' });
    const stopped = await waitFor(served, 'C-1', 'needs_human', 1);
    assert.deepEqual(stopped.error, { code: 'publish_failed', message: 'The Report and Patch could not be published.' });
    const jobs = new JobStore(env.state);
    assert.match(await readFile(join(env.state, 'worktrees', 'app', 'C-1', '.software-factory', 'C-1.md'), 'utf8'), /^## Fix 1: Conflict$/m);
    assert.equal((await jobs.read('app', 'C-1'))!.mr_conflict_turn, false);
    const refused = await refusal(env, 'C-1');
    assert.equal(refused.code, 'invalid_state');
    assert.match(refused.message, /^sf retry needs needs_human after a transient MR preparation failure .+; the job is needs_human \(publish_failed\)\.$/);
    assert.equal((await fakeLog(env)).length, 3);
    assert.equal((await jobs.read('app', 'C-1'))!.state, 'needs_human');
  } finally {
    await stop(served);
    await rm(join(temp, 'retry-conflict-other'), { recursive: true, force: true });
  }
});

test('a conflict resolution reviewed clean, then fetch_failed: mr_conflict_turn is not set, and sf retry prepares the MR without another review, its MR text turn told of the failed fetch', async () => {
  const env = await newEnv('retry-resolved', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'retry-resolved-repo', true);
  const origin = join(temp, 'retry-resolved-repo-origin.git');
  const other = join(temp, 'retry-resolved-other');
  await putTask(env, repo, 'C-2', 'Resolved');
  const upstream = `git clone -q "${origin}" "${other}" && cd "${other}" && printf "hello upstream\\n" > README.md && git commit -q -am upstream && git push -q origin main`;
  await script(env, [
    // Iteration 1, and origin's main moves in the same line, so the rebase at the commit conflicts.
    { write: { 'README.md': 'hello change\n' }, run: [['sh', '-c', upstream]], text: 'iteration 1' },
    { write: { '.software-factory/C-2.mr.md': mrText('feat(C-2): Resolved') }, text: 'MR text' },
    // The turn of the Fix Conflict resolves it and points origin at a missing path: the fetch after
    // the clean review of the resolution fails.
    { write: { 'README.md': 'hello change and upstream\n' }, run: [['git', 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git')]], text: 'resolved' },
    // The MR text turn of the Retry: the MR text is still in the worktree.
    { text: 'MR text kept' },
  ]);
  const clean = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
  await reviewScript(env, [clean, clean]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'C-2' });
    const stopped = await waitFor(served, 'C-2', 'needs_human', 2);
    assert.equal(stopped.error.code, 'fetch_failed', JSON.stringify(stopped.error));
    assert.match(stopped.report, /^resolved\n\n## Changed files\n/);
    const jobs = new JobStore(env.state);
    assert.deepEqual([(await jobs.read('app', 'C-2'))!.mr_conflict_turn, (await jobs.read('app', 'C-2'))!.mr_attempts], [false, 1]);
    assert.equal((await reviewLog(env)).length, 2);

    git(repo, 'remote', 'set-url', 'origin', origin);
    const retried = await retry(env, 'C-2');
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    assert.equal(retried.stdout, 'state: preparing_mr\niteration: 2\nbranch: C-2-resolved\n');
    await waitFor(served, 'C-2', 'ready_for_human_review', 2);
    assert.equal(git(repo, 'show', 'C-2-resolved:README.md'), 'hello change and upstream\n');
    // No third review; the Implementer ran only the MR text turn after the conflict turn.
    assert.equal((await reviewLog(env)).length, 2);
    assert.deepEqual((await fakeLog(env)).map((entry) => entry.prompt.split('\n')[0]).slice(0, 1), ['/implement .software-factory/C-2.md']);
    assert.equal((await fakeLog(env)).length, 4);
    const last = (await fakeLog(env))[3]!.prompt;
    assert.match(last, /^MR preparation for C-2 on branch C-2-resolved\./);
    assert.match(last, /^This is attempt 2\. The previous attempt failed: The review's verdict could not be applied: git fetch origin failed\.$/m);
  } finally {
    await stop(served);
    await rm(other, { recursive: true, force: true });
  }
});
