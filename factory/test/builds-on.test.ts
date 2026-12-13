// A part of a split ticket that builds on the part before it (`builds_on: <ticket>` in the Task
// file), end to end through `sf serve` and the CLI with a bare origin: the write-time refusals; the
// job starts from the other ticket's prepared commit in the checkout, and its Patch holds its own
// change alone; MR preparation replays its one commit onto that ticket's new prepared commit; it
// stops with builds_on_not_ready while that ticket is being changed, and Retry goes on once it is
// ready again; Approve is refused while that ticket is not merged; a start by hand is refused
// while it has no prepared commit; once it is merged the job starts from origin/<base>; and once it
// is merged, Merged — archive moves a part waiting for review onto origin/<base> (its test command
// run again), a conflict of the move taking the conflict turn; a handed-over part is taken back
// from the checkout, moved and handed over again, unless the checkout changed since the hand-over.
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { callSocket } from '../src/ipc.js';
import { type Job, type JobState, JobStore, now } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { call, codexScript, type Env, fakeCodex, git, newEnv, newRepo, refused, reviewScript, runCli, script, serve, type Served, stop, temp, waitFor } from './support/harness.js';
import { mrText, remoteTip, rev } from './support/handoff.js';

const PART_ONE = 'T-1-part-one';
const PART_TWO = 'T-2-part-two';
const TIMEOUT = { timeout: 120_000 };

function partTask(ticket: string, title: string, extra: string): string {
  return `---\nticket: ${ticket}\ntitle: ${title}\nbase: main\n${extra}---\n\n# ${ticket}: ${title}\n\nChange the README.\n`;
}

// The job record of T-1 as its job left it: its branch in the checkout, never pushed.
function partOneJob(state: JobState, prepared: string | null, extra: Partial<Job> = {}): Job {
  const at = now();
  return {
    workspace: 'app', ticket: 'T-1', branch: PART_ONE, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, state, worktree: null, prepared_commit: prepared,
    iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at, ...extra,
  };
}

interface Parts {
  env: Env;
  repo: string;
  origin: string;
  jobs: JobStore;
  // T-1's prepared commit: one commit on main that adds part1.txt.
  first: string;
  // T-1 prepared again: its branch made anew from main, part1.txt with text; returns its commit.
  prepare: (text: string) => Promise<string>;
}

// A checkout with an origin, T-1's branch with its one prepared commit (local only) and T-1's job
// in ready_for_human_review; the Task file of T-2 builds on T-1.
async function parts(name: string, extra: Record<string, string> = {}): Promise<Parts> {
  const env = await newEnv(name, extra);
  const repo = await newRepo(env, `${name}-repo`, true);
  const prepare = async (text: string): Promise<string> => {
    git(repo, 'checkout', '-q', '-B', PART_ONE, 'main');
    await writeFile(join(repo, 'part1.txt'), text);
    git(repo, 'add', 'part1.txt');
    git(repo, 'commit', '-q', '-m', 'feat(T-1): Part one');
    const commit = rev(repo, 'HEAD');
    git(repo, 'checkout', '-q', 'main');
    return commit;
  };
  const first = await prepare('part one\n');
  const jobs = new JobStore(env.state);
  await jobs.write(partOneJob('ready_for_human_review', first, { base_commit: rev(repo, 'main'), target_commit: rev(repo, 'main') }));
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'T-2', partTask('T-2', 'Part two', 'builds_on: T-1\n'), jobs);
  return { env, repo, origin: join(temp, `${name}-repo-origin.git`), jobs, first, prepare };
}

const setPartOne = async (p: Parts, state: JobState, prepared: string | null, extra: Partial<Job> = {}): Promise<void> => {
  await p.jobs.write({ ...(await p.jobs.read('app', 'T-1'))!, state, prepared_commit: prepared, ...extra });
};

// A command refused by sf serve through its socket: its code and message.
async function refusedSocket(env: Env, command: string, args: string[]): Promise<{ code: string; message: string }> {
  const response = await callSocket(env.state, { command, args });
  assert.equal(response.ok, false, JSON.stringify(response));
  return (response as { error: { code: string; message: string } }).error;
}

test('a job record written without builds_on and builds_on_commit reads both as null, and is written back with them', async () => {
  const env = await newEnv('builds-on-legacy');
  const jobs = new JobStore(env.state);
  const { builds_on: _buildsOn, builds_on_commit: _buildsOnCommit, ...legacy } = partOneJob('pushed', 'a'.repeat(40));
  await mkdir(jobs.dir('app', 'T-1'), { recursive: true });
  await writeFile(join(jobs.dir('app', 'T-1'), 'job.json'), JSON.stringify(legacy));
  const read = (await jobs.read('app', 'T-1'))!;
  assert.deepEqual([read.builds_on, read.builds_on_commit], [null, null]);
  await jobs.write(read);
  const written = JSON.parse(await readFile(join(jobs.dir('app', 'T-1'), 'job.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual([written.builds_on, written.builds_on_commit], [null, null]);
});

test('builds_on is refused at write time when it names the ticket itself, is not a ticket key, or comes with continues', async () => {
  const env = await newEnv('builds-on-write');
  const repo = await newRepo(env, 'builds-on-write-repo', false);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = new JobStore(env.state);
  const cases: Array<[string, string]> = [
    ['builds_on: T-5\n', 'builds_on must name another ticket.'],
    ['builds_on: app/T-1\n', 'builds_on must be a ticket key: 1-64 characters of A-Z, a-z, 0-9, ".", "_" and "-", starting with a letter or digit.'],
    ['builds_on: T-1\ncontinues: feature-x\n', 'builds_on and continues cannot be used together.'],
  ];
  for (const [extra, message] of cases) {
    await assert.rejects(writeTask(workspace, 'T-5', partTask('T-5', 'Refused', extra), jobs), { code: 'invalid_content', message }, extra);
  }
  // Another ticket, with lands_after too: accepted.
  await writeTask(workspace, 'T-5', partTask('T-5', 'Accepted', 'builds_on: T-1\nlands_after: T-1\n'), jobs);
});

test('a part starts from the prepared commit of the part it builds on with its Patch its own change alone, MR preparation replays it onto that part\'s new prepared commit, and Approve is refused until that part is merged', TIMEOUT, async () => {
  const p = await parts('builds-on-flow');
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } }]);
  const fetchHead = join(p.repo, '.git', 'FETCH_HEAD');
  const fetchedBefore = await readFile(fetchHead, 'utf8').catch(() => '');
  const served = await serve(p.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    let job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.branch, job.base, job.builds_on, job.builds_on_commit, job.base_commit], [PART_TWO, 'main', 'T-1', p.first, p.first]);
    // Nothing was fetched for the start.
    assert.equal(await readFile(fetchHead, 'utf8').catch(() => ''), fetchedBefore);
    // The worktree has part one's file; the Patch the README alone.
    assert.equal(await readFile(join(job.worktree!, 'part1.txt'), 'utf8'), 'part one\n');
    const patch = (await p.jobs.readIteration('app', 'T-2', 1)).patch.toString('utf8');
    assert.match(patch, /^diff --git a\/README\.md b\/README\.md$/m);
    assert.doesNotMatch(patch, /part1\.txt/);

    // The user asked for changes on part one, and it was prepared again: a new commit, not a
    // descendant of the first.
    const second = await p.prepare('part one, changed\n');
    await setPartOne(p, 'ready_for_human_review', second);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.target_commit, job.base_commit, job.builds_on_commit], [second, second, second]);
    assert.equal(rev(p.repo, `${PART_TWO}~1`), second);
    // Part one's change once (its new version) and part two's once.
    assert.equal(git(p.repo, 'rev-list', '--count', `main..${PART_TWO}`).trim(), '2');
    assert.equal(git(p.repo, 'diff', '--name-only', second, PART_TWO).trim(), 'README.md');
    assert.equal(git(p.repo, 'show', `${PART_TWO}:part1.txt`), 'part one, changed\n');

    // Approve and sf mr create are refused while part one is not merged; nothing is pushed.
    const message = 'T-2 builds on T-1, which is not merged yet: submit T-1 first.';
    assert.deepEqual(await refusedSocket(p.env, 'approve', ['app', 'T-2']), { code: 'builds_on_not_merged', message });
    const approved = await runCli(p.env, ['approve', 'app', 'T-2']);
    assert.equal(approved.code, 1, approved.stdout + approved.stderr);
    assert.ok(approved.stderr.includes(message), approved.stderr);
    const created = await runCli(p.env, ['mr', 'create', 'app', 'T-2']);
    assert.equal(created.code, 1, created.stdout + created.stderr);
    assert.ok(created.stderr.includes(message), created.stderr);
    assert.equal((await p.jobs.read('app', 'T-2'))!.state, 'ready_for_human_review');
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);
    assert.equal(remoteTip(p.origin, PART_ONE), undefined);

    // Part one is pushed and merged: Approve is refused until part two is moved.
    await setPartOne(p, 'pushed', second, { mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged' } });
    const notMoved = 'T-2 is still built on T-1, which is merged: the factory moves T-2 onto main first and tells you when it is ready to submit.';
    assert.deepEqual(await refusedSocket(p.env, 'approve', ['app', 'T-2']), { code: 'builds_on_not_moved', message: notMoved });
    const createdOnPart = await runCli(p.env, ['mr', 'create', 'app', 'T-2']);
    assert.equal(createdOnPart.code, 1, createdOnPart.stdout + createdOnPart.stderr);
    assert.ok(createdOnPart.stderr.includes(notMoved), createdOnPart.stderr);
    assert.equal((await p.jobs.read('app', 'T-2'))!.state, 'ready_for_human_review');
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);
  } finally {
    await stop(served);
  }
});

test('MR preparation stops with builds_on_not_ready while the part it builds on is being changed, and Retry prepares it on that part\'s new prepared commit once it is ready again', TIMEOUT, async () => {
  const p = await parts('builds-on-retry', { SF_REVIEW: 'on' });
  await script(p.env, [
    { waitFile: 'release-turn', write: { 'README.md': 'hello part two\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') }, text: 'prepared' },
  ]);
  await reviewScript(p.env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(p.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    // The user asked for changes on part one: it works again.
    await setPartOne(p, 'working', p.first);
    await writeFile(join(p.env.home, 'release-turn'), '');
    const stopped = await waitFor(served, 'T-2', 'needs_human', 1);
    const message = 'T-2 builds on T-1, which is being changed: Retry once T-1 is ready again.';
    assert.equal(stopped.error.code, 'builds_on_not_ready');
    assert.ok(stopped.error.message.includes(message), stopped.error.message);

    // Still working: the Retry stops it again with the code.
    assert.deepEqual(await refusedSocket(p.env, 'retry', ['app', 'T-2']), { code: 'builds_on_not_ready', message });
    assert.equal((await waitFor(served, 'T-2', 'needs_human', 1)).error.code, 'builds_on_not_ready');

    const second = await p.prepare('part one, changed\n');
    await setPartOne(p, 'ready_for_human_review', second);
    const retried = await runCli(p.env, ['retry', 'app', 'T-2']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    assert.equal(rev(p.repo, `${PART_TWO}~1`), second);
    assert.equal(git(p.repo, 'diff', '--name-only', second, PART_TWO).trim(), 'README.md');
  } finally {
    await stop(served);
  }
});

test('a start by hand is refused while the part it builds on has no prepared commit; once that part is merged the job starts from origin/<base>', TIMEOUT, async () => {
  const p = await parts('builds-on-start');
  const workspace = { name: 'app', readCheckout: p.repo, workCheckout: p.repo };
  await writeTask(workspace, 'T-3', partTask('T-3', 'Part three', 'builds_on: T-9\n'), p.jobs);
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }]);
  // origin/main is one commit ahead of the local main.
  git(p.repo, 'commit', '-q', '--allow-empty', '-m', 'chore: later');
  git(p.repo, 'push', '-q', 'origin', 'main');
  git(p.repo, 'reset', '-q', '--hard', 'HEAD~1');
  const served = await serve(p.env);
  try {
    // T-9 has no job at all; T-1 works again.
    assert.deepEqual(await refused(served, 'start', { workspace: 'app', ticket: 'T-3' }), {
      code: 'builds_on_not_ready', message: 'T-3 builds on T-9, which has no prepared commit yet: start it once T-9 is ready, or queue it.',
    });
    await setPartOne(p, 'working', p.first);
    assert.deepEqual(await refused(served, 'start', { workspace: 'app', ticket: 'T-2' }), {
      code: 'builds_on_not_ready', message: 'T-2 builds on T-1, which has no prepared commit yet: start it once T-1 is ready, or queue it.',
    });
    // In handed_over without a prepared commit: refused too.
    await setPartOne(p, 'handed_over', null);
    assert.equal((await refused(served, 'start', { workspace: 'app', ticket: 'T-2' })).code, 'builds_on_not_ready');
    assert.equal(await p.jobs.read('app', 'T-2'), undefined);

    // T-1 is pushed and its merge request merged: T-2 starts from origin/main, fetched.
    await setPartOne(p, 'pushed', p.first, { mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged' } });
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    const job = (await p.jobs.read('app', 'T-2'))!;
    const tip = git(p.repo, 'rev-parse', 'origin/main').trim();
    assert.notEqual(tip, rev(p.repo, 'main'));
    assert.deepEqual([job.builds_on, job.builds_on_commit, job.base_commit], ['T-1', null, tip]);
  } finally {
    await stop(served);
  }
});

// origin's main gets one commit with files, as a squash merge of T-1 would leave it; the local main
// stays where it was. Returns origin/main.
async function squashOnOrigin(p: Parts, files: Record<string, string>): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(p.repo, path), text);
  }
  git(p.repo, 'add', ...Object.keys(files));
  git(p.repo, 'commit', '-q', '-m', 'feat(T-1): Part one (#1)');
  git(p.repo, 'push', '-q', 'origin', 'main');
  git(p.repo, 'reset', '-q', '--hard', 'HEAD~1');
  return git(p.repo, 'rev-parse', 'origin/main').trim();
}

// origin's main gets one commit with files, as squashOnOrigin, made in a clone of the origin: the
// checkout holds a handed-over part and is not touched. Returns the commit.
async function squashInClone(p: Parts, files: Record<string, string>): Promise<string> {
  const clone = await mkdtemp(join(temp, 'squash-clone-'));
  git(temp, 'clone', '-q', p.origin, clone);
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(clone, path), text);
  }
  git(clone, 'add', ...Object.keys(files));
  git(clone, 'commit', '-q', '-m', 'feat(T-1): Part one (#1)');
  git(clone, 'push', '-q', 'origin', 'main');
  return rev(clone, 'HEAD');
}

// The state changes of the job's events.jsonl, in order, as "from → to".
async function stateChanges(p: Parts, ticket: string): Promise<string[]> {
  const lines = (await readFile(p.jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string; state?: { from: string; to: string } });
  return lines.flatMap((event) => (event.state === undefined ? [] : [`${event.state.from} → ${event.state.to}`]));
}

test('once the part it builds on is merged, Merged — archive moves a part waiting for review onto origin/<base>, runs the test command on it and gives it back', TIMEOUT, async () => {
  const p = await parts('builds-on-move');
  await saveRegistry({ workspaces: { app: { read_checkout: p.repo, work_checkout: p.repo, test_command: 'test -f part1.txt' } } }, p.env.config);
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } }]);
  const served = await serve(p.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    const prepared = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([prepared.builds_on_commit, prepared.base_commit], [p.first, p.first]);

    // MV-3: another ticket is merged; T-1 is not: T-2 is left as it was.
    await p.jobs.write(partOneJob('pushed', p.first, { ticket: 'T-9', branch: 'T-9-x' }));
    const other = await runCli(p.env, ['handed-done', 'app', 'T-9', '--merged']);
    assert.equal(other.code, 0, other.stdout + other.stderr);
    assert.deepEqual(await p.jobs.read('app', 'T-2'), prepared);

    // T-1 is squash-merged on origin and pushed by its job; the user says it is merged.
    const merged = await squashOnOrigin(p, { 'part1.txt': 'part one\n' });
    await setPartOne(p, 'pushed', p.first);
    const done = await runCli(p.env, ['handed-done', 'app', 'T-1', '--merged']);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);

    // Its one commit on origin/main, its own file alone changed; nothing pushed.
    assert.equal(rev(p.repo, `${PART_TWO}~1`), merged);
    assert.equal(git(p.repo, 'diff', '--name-only', 'origin/main', PART_TWO).trim(), 'README.md');
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.base_commit, job.target_commit, job.builds_on_commit, job.prepared_commit], [merged, merged, null, rev(p.repo, PART_TWO)]);
    const events = (await readFile(p.jobs.eventsPath('app', 'T-2'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string });
    assert.equal(events.filter((event) => event.type === 'tests_started').length, 2);
    // The moved worktree is not the iteration's commit_tree (against the old base): its tree is
    // not known, so the pass before the move is not taken over and the record names no tree.
    assert.deepEqual(events.filter((event) => event.type === 'tests_reused'), []);
    const record = JSON.parse(await readFile(join(p.jobs.dir('app', 'T-2'), 'tests-1.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([record.outcome, Object.hasOwn(record, 'tree'), Object.hasOwn(record, 'reused')], ['passed', false, false]);
    assert.deepEqual((await stateChanges(p, 'T-2')).slice(-2), ['ready_for_human_review → preparing_mr', 'preparing_mr → ready_for_human_review']);
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);

    // Moved onto its base: Approve pushes the moved tip.
    const approved = await runCli(p.env, ['approve', 'app', 'T-2']);
    assert.equal(approved.code, 0, approved.stdout + approved.stderr);
    assert.equal(remoteTip(p.origin, PART_TWO), rev(p.repo, PART_TWO));
  } finally {
    await stop(served);
  }
});

test('a part on the workflow engine (SF_TEST_ENGINE): prepared by the workflow, never pinned; the move after Merged — archive pins its run to classic (move) before the move changes it, and gives it back', TIMEOUT, async () => {
  const p = await parts('builds-on-move-workflow', { SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  // With output: its log is the evidence the workflow's quality floor cites.
  await saveRegistry({ workspaces: { app: { read_checkout: p.repo, work_checkout: p.repo, test_command: 'test -f part1.txt && echo part one present' } } }, p.env.config);
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } }]);
  await codexScript(p.env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const checkpoint = async (): Promise<{ superseded?: string }> => JSON.parse(await readFile(join(p.jobs.dir('app', 'T-2'), CHECKPOINT_FILE), 'utf8')) as { superseded?: string };
  const served = await serve(p.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    assert.equal((await p.jobs.read('app', 'T-2'))!.workflow_superseded, undefined);
    assert.equal((await checkpoint()).superseded, undefined);
    await squashOnOrigin(p, { 'part1.txt': 'part one\n' });
    await setPartOne(p, 'pushed', p.first);
    const done = await runCli(p.env, ['handed-done', 'app', 'T-1', '--merged']);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
  } finally {
    await stop(served);
  }
  assert.deepEqual((await stateChanges(p, 'T-2')).slice(-2), ['ready_for_human_review → preparing_mr', 'preparing_mr → ready_for_human_review']);
  const moved = (await p.jobs.read('app', 'T-2'))!;
  assert.deepEqual([moved.state, moved.builds_on_commit, moved.workflow_superseded], ['ready_for_human_review', null, 'move']);
  assert.equal((await checkpoint()).superseded, 'move');
});

test('MERGED-8: with test_merged, a part whose part one was merged before its MR preparation runs its tests on its worktree: no tests_merge event, a record without merged_into', TIMEOUT, async () => {
  const p = await parts('builds-on-merged');
  await saveRegistry({ workspaces: { app: { read_checkout: p.repo, work_checkout: p.repo, test_command: 'test -f part1.txt', test_merged: true } } }, p.env.config);
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } }]);
  const served = await serve(p.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    assert.equal((await p.jobs.read('app', 'T-2'))!.base_commit, p.first);
    // T-1 is squash-merged on origin, pushed by its job with its merge request merged.
    const merged = await squashOnOrigin(p, { 'part1.txt': 'part one\n' });
    await setPartOne(p, 'pushed', p.first, { mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged' } });
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.equal(job.builds_on_commit, null);
    assert.equal(job.target_commit, merged);
    // The base it had at the run (the rebase then moves base_commit to the target).
    assert.notEqual(job.target_commit, p.first);
    const events = (await readFile(p.jobs.eventsPath('app', 'T-2'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string });
    assert.deepEqual(events.filter((event) => event.type === 'tests_merge'), []);
    assert.equal(events.filter((event) => event.type === 'tests_started').length, 1);
    const record = JSON.parse(await readFile(join(p.jobs.dir('app', 'T-2'), 'tests-1.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(record.outcome, 'passed');
    assert.equal(Object.hasOwn(record, 'merged_into'), false);
  } finally {
    await stop(served);
  }
});

test('a conflict while moving takes the conflict turn', TIMEOUT, async () => {
  const p = await parts('builds-on-move-conflict');
  await script(p.env, [
    { write: { 'README.md': 'hello part two\n' } },
    { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } },
    { write: { 'README.md': 'hello main and part two\n' }, text: '# Report: T-2, conflict resolution\n\n## Done\nREADME.md: kept both changes.' },
  ]);
  const served = await serve(p.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);

    const merged = await squashOnOrigin(p, { 'part1.txt': 'part one\n', 'README.md': 'hello main\n' });
    await setPartOne(p, 'pushed', p.first);
    const done = await runCli(p.env, ['handed-done', 'app', 'T-1', '--merged']);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    await waitFor(served, 'T-2', 'awaiting_review', 2);

    const { report } = await p.jobs.readIteration('app', 'T-2', 2);
    assert.ok(report.includes(`The rebase onto origin/main (${merged}) had conflicts in README.md, resolved by the Implementer.`), report);
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.base_commit, job.builds_on_commit, job.prepared_commit], [merged, null, null]);
    assert.doesNotMatch(await readFile(join(job.worktree!, 'README.md'), 'utf8'), /^(<<<<<<< |=======$|>>>>>>> )/m);
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);
  } finally {
    await stop(served);
  }
});

// T-2 started and cleaned with hand-over on: handed over, the checkout on its branch; then T-1 is
// squash-merged on origin (in a clone: the checkout holds T-2) and pushed by its job. Returns the
// merge commit.
async function handedOverPart(p: Parts, served: Served): Promise<string> {
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } }]);
  await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
  await waitFor(served, 'T-2', 'awaiting_review', 1);
  await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
  await waitFor(served, 'T-2', 'handed_over', 1);
  assert.equal(git(p.repo, 'branch', '--show-current').trim(), PART_TWO);
  const merged = await squashInClone(p, { 'part1.txt': 'part one\n' });
  await setPartOne(p, 'pushed', p.first);
  return merged;
}

test('a handed-over part is taken back, moved onto origin/<base> and handed over again', TIMEOUT, async () => {
  const p = await parts('builds-on-move-handed', { SF_HANDOFF: 'checkout' });
  const served = await serve(p.env);
  try {
    const merged = await handedOverPart(p, served);
    assert.equal((await p.jobs.read('app', 'T-2'))!.builds_on_commit, p.first);

    const done = await runCli(p.env, ['handed-done', 'app', 'T-1', '--merged']);
    assert.equal(done.code, 0, done.stdout + done.stderr);

    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.state, job.builds_on_commit, job.handover?.base], ['handed_over', null, merged]);
    assert.equal(git(p.repo, 'rev-parse', 'origin/main').trim(), merged);
    assert.equal(rev(p.repo, 'HEAD'), merged);
    assert.equal(git(p.repo, 'branch', '--show-current').trim(), PART_TWO);
    assert.match(git(p.repo, 'status', '--porcelain'), /README\.md/);
    assert.deepEqual((await stateChanges(p, 'T-2')).slice(-2), ['handed_over → preparing_mr', 'preparing_mr → handed_over']);
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);
  } finally {
    await stop(served);
  }
});

test('a handed-over part whose checkout changed stays in it', TIMEOUT, async () => {
  const p = await parts('builds-on-move-handed-changed', { SF_HANDOFF: 'checkout' });
  const served = await serve(p.env);
  try {
    await handedOverPart(p, served);
    const before = (await p.jobs.read('app', 'T-2'))!;
    await appendFile(join(p.repo, 'README.md'), 'a line of the user\n');

    const done = await runCli(p.env, ['handed-done', 'app', 'T-1', '--merged']);
    assert.equal(done.code, 0, done.stdout + done.stderr);

    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.state, job.builds_on_commit], ['handed_over', p.first]);
    assert.deepEqual(job.handover, before.handover);
    assert.equal(git(p.repo, 'branch', '--show-current').trim(), PART_TWO);
    assert.match(await readFile(join(p.repo, 'README.md'), 'utf8'), /a line of the user\n$/);
  } finally {
    await stop(served);
  }
});
