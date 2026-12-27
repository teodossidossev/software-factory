// A part of a split ticket that builds on the part before it (`builds_on: <ticket>` in the Task
// file), end to end through `sf serve` and the CLI with a bare origin: the write-time refusals; the
// job starts from the other ticket's prepared commit in the checkout, and its Patch holds its own
// change alone; MR preparation replays its one commit onto that ticket's new prepared commit; it
// stops with builds_on_not_ready while that ticket is being changed, and Retry goes on once it is
// ready again; Approve is refused while that ticket is not merged; a start by hand is refused
// while it has no prepared commit, with the way out once it completed without a change; once it is
// merged the job starts from origin/<base>, whatever completed after the landing; and once it
// is merged, Merged — archive moves a part waiting for review onto origin/<base>, a conflict of the
// move being the Fix `Conflict`; a handed-over part is taken back from the checkout, moved and handed
// over again, unless the checkout changed since the hand-over.
// The move is one more MR preparation of the job's own workflow: a new MR text turn, the tests asked
// again (a pass on the same files taken over); its refusals leave the part as it was.
// With test_merged, where a part's tests run: on the change merged into the target once that ticket is
// merged, and on the job's worktree otherwise.
// Some tests give the review's verdict by hand (wholeFlow); the others script the review or the gate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { callSocket } from '../src/ipc.js';
import { type Job, type JobState, JobStore, now } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { jobReviewResults } from '../src/review-result-store.js';
import { Runners } from '../src/runner.js';
import { runnerLauncher } from '../src/runner-process.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { checkpointIn, preload } from './support/design-proof.js';
import { call, codexLog, codexScript, type Env, fakeBwrapBin, fakeCodex, git, newEnv, newRepo, processEnv, refused, reviewScript, runCli, script, serve, type Served, stop, temp, waitFor, wholeFlow } from './support/harness.js';
import { mrText, remoteTip, rev } from './support/handoff.js';
import { count, eventsOf, exists, until } from './support/pause.js';

const PART_ONE = 'T-1-part-one';
const PART_TWO = 'T-2-part-two';
const TIMEOUT = { timeout: 120_000 };

wholeFlow();

function partTask(ticket: string, title: string, extra: string): string {
  return `---\nticket: ${ticket}\ntitle: ${title}\nbase: main\n${extra}---\n\n# ${ticket}: ${title}\n\nChange the README.\n`;
}

// The job record of T-1 as its job left it: its branch in the checkout, never pushed.
function partOneJob(state: JobState, prepared: string | null, extra: Partial<Job> = {}): Job {
  const at = now();
  return {
    workspace: 'app', ticket: 'T-1', branch: PART_ONE, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, state, worktree: null, prepared_commit: prepared,
    iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at, engine: 'workflow', ...extra,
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

    // Approve and sf mr create are refused while part one is not merged, with the very commit they would send; nothing is pushed.
    const push = ['app', 'T-2', '--commit', job.prepared_commit!];
    const message = 'T-2 builds on T-1, which is not merged yet: submit T-1 first.';
    assert.deepEqual(await refusedSocket(p.env, 'approve', push), { code: 'builds_on_not_merged', message });
    const approved = await runCli(p.env, ['approve', ...push]);
    assert.equal(approved.code, 1, approved.stdout + approved.stderr);
    assert.ok(approved.stderr.includes(message), approved.stderr);
    const created = await runCli(p.env, ['mr', 'create', ...push]);
    assert.equal(created.code, 1, created.stdout + created.stderr);
    assert.ok(created.stderr.includes(message), created.stderr);
    assert.equal((await p.jobs.read('app', 'T-2'))!.state, 'ready_for_human_review');
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);
    assert.equal(remoteTip(p.origin, PART_ONE), undefined);

    // Part one is pushed and merged: Approve is refused until part two is moved.
    await setPartOne(p, 'pushed', second, { mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged' } });
    const notMoved = 'T-2 is still built on T-1, which is merged: the factory moves T-2 onto main first and tells you when it is ready to submit.';
    assert.deepEqual(await refusedSocket(p.env, 'approve', push), { code: 'builds_on_not_moved', message: notMoved });
    const createdOnPart = await runCli(p.env, ['mr', 'create', ...push]);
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

test('a start on a part that completed without a change is refused with the way out; after a pushed run that is not merged it keeps the words of a part that is not ready; after a run that landed the job starts from origin/<base>', TIMEOUT, async () => {
  const p = await parts('builds-on-completed');
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }]);
  const tip = await squashOnOrigin(p, { 'part1.txt': 'part one\n' });
  const served = await serve(p.env);
  const start = { workspace: 'app', ticket: 'T-2' };
  // T-1's record put away as Archive does, a day after the one before it.
  let day = 0;
  const putAway = (): Promise<void> => rename(p.jobs.dir('app', 'T-1'), join(p.jobs.root, 'app', `T-1.2026110${day += 1}T100000Z`));
  // A pushed run of T-1 with its merge request in state, put away, then one that completed without a change.
  const completedAfter = async (state: 'open' | 'merged'): Promise<void> => {
    await p.jobs.write(partOneJob('pushed', p.first, { mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state } }));
    await putAway();
    await p.jobs.write(partOneJob('completed', null));
  };
  try {
    await p.jobs.write(partOneJob('completed', null));
    const completed = { code: 'builds_on_not_ready', message: 'T-2 builds on T-1, which completed without a change: change `builds_on`, or run T-1 again with a workflow that makes a change.' };
    assert.deepEqual(await refused(served, 'start', start), completed);
    // Its record put away: the archive says the same.
    await putAway();
    assert.deepEqual(await refused(served, 'start', start), completed);

    // A pushed run whose merge request is open decides, but the latest run has no branch to build on.
    await completedAfter('open');
    assert.deepEqual(await refused(served, 'start', start), {
      code: 'builds_on_not_ready', message: 'T-2 builds on T-1, which has no prepared commit yet: start it once T-1 is ready, or queue it.',
    });
    assert.equal(await p.jobs.read('app', 'T-2'), undefined);

    // A run landed: the later completed one takes nothing back.
    await putAway();
    await completedAfter('merged');
    await call(served, 'start', start);
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    const job = (await p.jobs.read('app', 'T-2'))!;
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
  const lines = (await readFile(p.jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string; state?: { from?: string; to: string } });
  // An event of another kind may name a state alone.
  return lines.flatMap((event) => (event.state?.from === undefined ? [] : [`${event.state.from} → ${event.state.to}`]));
}

test('once the part it builds on is merged, and not before, Merged — archive moves a part waiting for review onto origin/<base>, takes over the pass of its tests on the same files and gives it back, and Approve pushes the moved commit', TIMEOUT, async () => {
  const p = await parts('builds-on-move');
  await saveRegistry({ workspaces: { app: { read_checkout: p.repo, work_checkout: p.repo, test_command: 'test -f part1.txt' } } }, p.env.config);
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, TEXT_TURN, TEXT_TURN]);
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
    await sayMerged(p);
    assert.equal((await movedOnto(p, merged)).state, 'ready_for_human_review');

    // Its one commit on origin/main, its own file alone changed; nothing pushed.
    assert.equal(rev(p.repo, `${PART_TWO}~1`), merged);
    assert.equal(git(p.repo, 'diff', '--name-only', 'origin/main', PART_TWO).trim(), 'README.md');
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.base_commit, job.target_commit, job.builds_on_commit, job.prepared_commit], [merged, merged, null, rev(p.repo, PART_TWO)]);
    const events = (await readFile(p.jobs.eventsPath('app', 'T-2'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string });
    // Asked again before the move's commit, on the tree the iteration passed on: that pass is taken over, and the record names both.
    assert.deepEqual(['tests_started', 'tests_reused'].map((type) => events.filter((event) => event.type === type).length), [1, 1]);
    const record = (await p.jobs.readTests('app', 'T-2', 1))!;
    assert.deepEqual([record.outcome, record.tree, record.reused?.iteration], ['passed', (await p.jobs.readMeta('app', 'T-2', 1)).commit_tree, 1]);
    assert.deepEqual((await stateChanges(p, 'T-2')).slice(-2), ['ready_for_human_review → preparing_mr', 'preparing_mr → ready_for_human_review']);
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);

    // Moved onto its base: Approve pushes the moved tip.
    const approved = await runCli(p.env, ['approve', 'app', 'T-2', '--commit', job.prepared_commit!]);
    assert.equal(approved.code, 0, approved.stdout + approved.stderr);
    assert.equal(remoteTip(p.origin, PART_TWO), rev(p.repo, PART_TWO));
  } finally {
    await stop(served);
  }
});

const RUN = `echo "HEAD $(git rev-list --parents -n 1 HEAD)" && echo "TREE $(git rev-parse 'HEAD^{tree}')" && cat part1.txt README.md && ls`;
const CLEAN_REVIEW = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const HELD_TURN = { write: { 'README.md': 'hello part two\n' }, startFile: 'started', waitFile: 'go' };
const TEXT_TURN = { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Part two') } };

interface Tested {
  p: Parts;
  served: Served;
  // What meanwhile returned: the commit the part's preparation is to target.
  target: string;
  // sf serve stopped and started again: served is the new one.
  restart: () => Promise<void>;
}

// T-2 on the workflow engine with command, by default RUN, whose output says where it ran, and e2e as its e2e command, by
// default none. Its first turn is held while meanwhile changes part one; then the test's work; sf serve stopped after it.
async function testedOnWorkflow(name: string, { turns = [HELD_TURN, TEXT_TURN], command = RUN, e2e, testMerged = true, extra = {}, beforeStart, meanwhile }: { turns?: unknown[]; command?: string; e2e?: string; testMerged?: boolean; extra?: Record<string, string>; beforeStart?: (env: Env) => Promise<void>; meanwhile: (p: Parts) => Promise<string> }, work: (tested: Tested) => Promise<void>): Promise<void> {
  const p = await parts(name, { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket', ...extra });
  await saveRegistry({ workspaces: { app: { read_checkout: p.repo, work_checkout: p.repo, test_command: command, ...(e2e === undefined ? {} : { e2e_command: e2e }), ...(testMerged ? { test_merged: true } : {}) } } }, p.env.config);
  await script(p.env, turns);
  await codexScript(p.env, turns.map(() => CLEAN_REVIEW));
  await beforeStart?.(p.env);
  const served = await serve(p.env);
  const tested: Tested = {
    p, served, target: '',
    restart: async () => {
      await stop(tested.served);
      tested.served = await serve(p.env);
    },
  };
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await until('the first turn', () => exists(join(p.env.home, 'started')));
    tested.target = await meanwhile(p);
    await writeFile(join(p.env.home, 'go'), '');
    await work(tested);
  } finally {
    await stop(tested.served);
  }
}

// Part one squash-merged on origin with files, its merge request merged; returns origin/main.
const landed = (files: Record<string, string>) => async (p: Parts): Promise<string> => {
  const merged = await squashOnOrigin(p, files);
  await setPartOne(p, 'pushed', p.first, { mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged' } });
  return merged;
};
// Part one's line as it was changed at the landing, and a file that only the target has.
const LANDED = { 'part1.txt': 'part one, as landed\n', 'landed.txt': 'landed\n' };

// What the job's tests_merge events say, once no worktree of a merge is left.
async function mergesOf({ env, repo }: Parts): Promise<Array<Record<string, any>>> {
  assert.deepEqual((await readdir(join(env.state, 'worktrees', 'app'))).filter((entry) => entry.startsWith('.tests-merge-')), []);
  assert.doesNotMatch(git(repo, 'worktree', 'list'), /\.tests-merge-/u);
  return (await eventsOf(env, 'T-2')).filter((event) => event.type === 'tests_merge').map(({ ref, commit, outcome, reason, files }) => ({ ref, commit, outcome, ...(reason === undefined ? {} : { reason }), ...(files === undefined ? {} : { files }) }));
}

// The part is ready, and its test run was on the job's worktree, whose base has part one as p.first left it.
async function testedOnWorktree({ p, served, target }: Tested): Promise<void> {
  await waitFor(served, 'T-2', 'ready_for_human_review', 1);
  const [record, meta] = [(await p.jobs.readTests('app', 'T-2', 1))!, await p.jobs.readMeta('app', 'T-2', 1)];
  assert.deepEqual([record.outcome, record.merged_into, record.tree], ['passed', undefined, meta.commit_tree]);
  assert.match(record.output, new RegExp(`^HEAD ${p.first} .*\npart one\nhello part two\n`, 'su'));
  const job = (await p.jobs.read('app', 'T-2'))!;
  assert.deepEqual([job.target_commit, job.workflow_superseded], [target, undefined]);
}

test('a part on the workflow engine, with test_merged and part one squash-merged before its MR preparation: its tests run on the change merged into the pinned target, the tree that is then committed', TIMEOUT, async () => {
  await testedOnWorkflow('builds-on-tested', { meanwhile: landed(LANDED) }, async ({ p, served, target }) => {
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.builds_on_commit, job.target_commit, job.workflow_superseded], [null, target, undefined]);
    assert.deepEqual(await mergesOf(p), [{ ref: 'origin/main', commit: target, outcome: 'merged' }]);
    assert.equal(await testsStarted(p), 1);
    const tree = rev(p.repo, `${PART_TWO}^{tree}`);
    const record = (await p.jobs.readTests('app', 'T-2', 1))!;
    assert.deepEqual([record.outcome, record.merged_into, record.tree], ['passed', { ref: 'origin/main', commit: target, base: p.first }, tree]);
    assert.notEqual(tree, (await p.jobs.readMeta('app', 'T-2', 1)).commit_tree);
    // A commit of that tree with the target as its one parent, and every file as it lands.
    assert.match(record.output, new RegExp(`^HEAD [0-9a-f]{40} ${target}\nTREE ${tree}\npart one, as landed\nhello part two\nREADME\\.md\nlanded\\.txt\npart1\\.txt\n`, 'u'));
    const proofs = (await jobReviewResults(p.jobs, job)).filter(({ step }) => step === 'tests').map((result) => [result.command_proof?.outcome, result.command_proof?.tree]);
    assert.deepEqual(proofs, [['passed', tree]]);
    assert.equal(git(p.repo, 'diff', '--name-only', target, PART_TWO).trim(), 'README.md');
  });
});

test('a part on the workflow engine that still sits on part one, prepared again: its tests run on its worktree, without a tests_merge event', TIMEOUT, async () => {
  const again = async (p: Parts): Promise<string> => {
    const second = await p.prepare('part one, changed\n');
    await setPartOne(p, 'ready_for_human_review', second);
    return second;
  };
  await testedOnWorkflow('builds-on-tested-below', { meanwhile: again }, async (tested) => {
    await testedOnWorktree(tested);
    assert.deepEqual(await mergesOf(tested.p), []);
    assert.equal((await tested.p.jobs.read('app', 'T-2'))!.builds_on_commit, tested.target);
  });
});

test('a part on the workflow engine whose part one was merged, in a workspace without test_merged: its tests run on its worktree, without a tests_merge event', TIMEOUT, async () => {
  await testedOnWorkflow('builds-on-tested-unmerged', { testMerged: false, meanwhile: landed(LANDED) }, async (tested) => {
    await testedOnWorktree(tested);
    assert.deepEqual(await mergesOf(tested.p), []);
  });
});

test('a part on the workflow engine that conflicts with the target after part one was merged: no test runs, and the Fix Conflict, on the target, names only the part\'s own file', TIMEOUT, async () => {
  const resolved = { write: { 'README.md': 'hello main and part two\n' }, startFile: 'fix-started', waitFile: 'fix-go' };
  await testedOnWorkflow('builds-on-tested-conflict', { turns: [HELD_TURN, resolved, TEXT_TURN], meanwhile: landed({ ...LANDED, 'README.md': 'hello main\n' }) }, async ({ p, served, target }) => {
    await until('the turn of the Fix', () => exists(join(p.env.home, 'fix-started')), 60_000);
    assert.deepEqual(await mergesOf(p), [{ ref: 'origin/main', commit: target, outcome: 'conflict', files: ['README.md'] }]);
    assert.equal(await p.jobs.readTests('app', 'T-2', 1), undefined);
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.state, job.base_commit, rev(job.worktree!, 'HEAD'), git(job.worktree!, 'status', '--porcelain')], ['working', target, target, ' M README.md\n']);
    assert.match(await readFile(join(job.worktree!, 'README.md'), 'utf8'), new RegExp(`^<<<<<<< ${target}\nhello main\n=======\nhello part two\n>>>>>>> `, 'u'));
    const fix = (await readFile(join(p.repo, '.software-factory', 'T-2.md'), 'utf8')).split('## Fix 1: Conflict\n')[1]!;
    assert.ok(fix.includes(`Your worktree now stands on origin/main (${target.slice(0, 12)}) with your change merged in, uncommitted. Git says:\n\n- CONFLICT (content): Merge conflict in README.md\n\n`), fix);
    assert.doesNotMatch(fix, /part1\.txt/u);
    await writeFile(join(p.env.home, 'fix-go'), '');
    await waitFor(served, 'T-2', 'ready_for_human_review', 2);
    assert.equal((await p.jobs.readTests('app', 'T-2', 2))?.outcome, 'passed');
    assert.equal(rev(p.repo, `${PART_TWO}~1`), target);
    assert.equal(git(p.repo, 'diff', '--name-only', target, PART_TWO).trim(), 'README.md');
    assert.equal(git(p.repo, 'show', `${PART_TWO}:README.md`), 'hello main and part two\n');
  });
});

test('a part on the workflow engine whose tests fail on the merge after part one was merged: the Tests Fix starts on the target with only the part\'s own change in the worktree', TIMEOUT, async () => {
  const mended = { write: { 'mended.txt': 'mended\n' }, startFile: 'fix-started', waitFile: 'fix-go' };
  // It fails on what the target brought, until the Fix.
  const command = 'if [ -e landed.txt ] && [ ! -e mended.txt ]; then echo broken; exit 1; fi; echo passed';
  await testedOnWorkflow('builds-on-tested-failed', { turns: [HELD_TURN, mended, TEXT_TURN], command, meanwhile: landed(LANDED) }, async ({ p, served, target }) => {
    await until('the turn of the Fix', () => exists(join(p.env.home, 'fix-started')), 60_000);
    assert.deepEqual(await mergesOf(p), [{ ref: 'origin/main', commit: target, outcome: 'merged' }]);
    const failed = (await p.jobs.readTests('app', 'T-2', 1))!;
    assert.deepEqual([failed.outcome, failed.merged_into], ['failed', { ref: 'origin/main', commit: target, base: p.first }]);
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.state, job.base_commit, rev(job.worktree!, 'HEAD'), git(job.worktree!, 'status', '--porcelain')], ['working', target, target, ' M README.md\n']);
    assert.equal(await readFile(join(job.worktree!, 'part1.txt'), 'utf8'), LANDED['part1.txt']);
    assert.match(await readFile(join(p.repo, '.software-factory', 'T-2.md'), 'utf8'), /^## Fix 1: Tests$/mu);
    await writeFile(join(p.env.home, 'fix-go'), '');
    await waitFor(served, 'T-2', 'ready_for_human_review', 2);
    assert.equal(rev(p.repo, `${PART_TWO}~1`), target);
    assert.equal(git(p.repo, 'diff', '--name-only', target, PART_TWO).trim(), 'README.md\nmended.txt');
  });
});

test('a part on the workflow engine with a Git that does not know the merge base option: tests_merge says failed with the version it needs, and the tests run on its worktree', TIMEOUT, async () => {
  // A git in front on the PATH of the sf processes that refuses only a merge-tree with the option, as a Git before 2.40.
  const oldGit = async (env: Env): Promise<void> => {
    const bin = join(env.home, 'bin');
    await mkdir(bin);
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const refusal = 'printf "error: unknown option \\`merge-base\'\\nusage: git merge-tree\\n" >&2; exit 129';
    await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *' merge-tree '*' --merge-base='*) ${refusal};; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    env.extra = { ...env.extra, PATH: `${bin}:${processEnv(env).PATH!}` };
  };
  await testedOnWorkflow('builds-on-tested-old-git', { beforeStart: oldGit, meanwhile: landed(LANDED) }, async (tested) => {
    await testedOnWorktree(tested);
    assert.deepEqual(await mergesOf(tested.p), [{
      ref: 'origin/main', commit: tested.target, outcome: 'failed', reason: 'git merge-tree --merge-base needs Git 2.40 or later: error: unknown option `merge-base\'',
    }]);
  });
});

test('a part on the workflow engine whose change names a remote for a submodule: no worktree of the merge is made, so nothing is fetched from that remote and the shared Git config stays, and the tests run on its worktree', TIMEOUT, async () => {
  const turn = { ...HELD_TURN, write: { ...HELD_TURN.write, '.gitmodules': '[submodule "theirs"]\n\tpath = lib\n\turl = ssh://git@remote.invalid/theirs.git\n' } };
  // The review accepts the sensitive path. An ssh in front on the PATH of the sf processes notes that it was
  // asked, and reaches nothing.
  const acceptedWithFakeSsh = async (env: Env): Promise<void> => {
    await codexScript(env, [{ output: { ...CLEAN_REVIEW.output, accepted_sensitive: ['.gitmodules'] } }]);
    const bin = join(env.home, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'ssh'), '#!/bin/sh\necho "$*" >> "$HOME/ssh-asked"\nexit 255\n', { mode: 0o755 });
    env.extra = { ...env.extra, PATH: `${bin}:${processEnv(env).PATH!}` };
  };
  // The target has the submodule's commit, without a .gitmodules: only the part's change says where it is from.
  const withModule = async (p: Parts): Promise<string> => {
    git(p.repo, 'update-index', '--add', '--cacheinfo', `160000,${p.first},lib`);
    return landed(LANDED)(p);
  };
  await testedOnWorkflow('builds-on-tested-module', { turns: [turn, TEXT_TURN], beforeStart: acceptedWithFakeSsh, meanwhile: withModule }, async (tested) => {
    const { p, target } = tested;
    await testedOnWorktree(tested);
    assert.deepEqual([await exists(join(p.env.home, 'ssh-asked')), git(p.repo, 'config', '--local', '--list').match(/^submodule\..*/gmu)], [false, null]);
    assert.deepEqual(await mergesOf(p), [{ ref: 'origin/main', commit: target, outcome: 'failed', reason: 'the change has other submodules than origin/main (.gitmodules)' }]);
    assert.equal(git(p.repo, 'ls-tree', target, 'lib').split(' ')[0], '160000');
  });
});

// The user says that the ticket is merged: its job is archived, and every part on it is asked to move.
async function sayMerged(p: Parts, ticket = 'T-1'): Promise<void> {
  const done = await runCli(p.env, ['handed-done', 'app', ticket, '--merged']);
  assert.equal(done.code, 0, done.stdout + done.stderr);
}

// T-2 prepared on part one's commit in state and iteration, then part one landed on origin/main with files by land, and
// the user's word that it is merged. Returns origin/main.
async function preparedThenMerged({ p, served }: Tested, files: Record<string, string>, { state = 'ready_for_human_review', iteration = 1, land = async (at, given) => landed(given)(at) }: { state?: JobState; iteration?: number; land?: (p: Parts, files: Record<string, string>) => Promise<string> } = {}): Promise<string> {
  await waitFor(served, 'T-2', state, iteration);
  const target = await land(p, files);
  await sayMerged(p);
  return target;
}

// The part stands on target in iteration, its one commit with its own file alone, still on its workflow.
async function movedOnto(p: Parts, target: string, iteration = 1): Promise<Job> {
  const over = async (): Promise<boolean> => {
    const { state, builds_on_commit: on } = (await p.jobs.read('app', 'T-2'))!;
    return ['ready_for_human_review', 'handed_over', 'needs_human'].includes(state) && on === null;
  };
  await until('the end of the move', over, 60_000);
  const job = (await p.jobs.read('app', 'T-2'))!;
  assert.deepEqual([job.iteration, job.base_commit, job.target_commit, job.workflow_superseded], [iteration, target, target, undefined], JSON.stringify(job.error));
  assert.equal((JSON.parse(await readFile(join(p.jobs.dir('app', 'T-2'), CHECKPOINT_FILE), 'utf8')) as { superseded?: string }).superseded, undefined);
  assert.equal(job.prepared_commit, rev(p.repo, PART_TWO));
  assert.equal(rev(p.repo, `${PART_TWO}~1`), target);
  assert.equal(git(p.repo, 'diff', '--name-only', target, PART_TWO).trim(), 'README.md');
  return job;
}

const testsStarted = async ({ env }: Parts): Promise<number> => (await eventsOf(env, 'T-2')).filter((event) => event.type === 'tests_started').length;
const stays = async (p: Parts): Promise<string> => p.first;

test('a part on the workflow engine moves on its own workflow, never pinned: a second MR text turn, one commit on the target, and without test_merged the pass on the same files is taken over', TIMEOUT, async () => {
  await testedOnWorkflow('builds-on-move-workflow', { turns: [HELD_TURN, TEXT_TURN, TEXT_TURN], testMerged: false, meanwhile: stays }, async (tested) => {
    const { p } = tested;
    const target = await preparedThenMerged(tested, LANDED);
    const job = await movedOnto(p, target);
    assert.equal(job.state, 'ready_for_human_review');
    assert.deepEqual((await stateChanges(p, 'T-2')).slice(-3), ['preparing_mr → ready_for_human_review', 'ready_for_human_review → preparing_mr', 'preparing_mr → ready_for_human_review']);
    // The Implementer's turn and an MR text turn of each preparation.
    assert.equal(await count(p.env, 'fake-claude'), 3);
    const record = (await p.jobs.readTests('app', 'T-2', 1))!;
    assert.deepEqual([record.outcome, record.reused?.iteration, record.merged_into, await testsStarted(p)], ['passed', 1, undefined, 1]);
    assert.equal((await eventsOf(p.env, 'T-2')).filter((event) => event.type === 'tests_reused').length, 1);
    assert.equal(remoteTip(p.origin, PART_TWO), undefined);
  });
});

test('a part on the workflow engine that moves with test_merged onto a base with one more change: its tests run once more, on the merge, though the iteration has a pass', TIMEOUT, async () => {
  await testedOnWorkflow('builds-on-move-merged', { turns: [HELD_TURN, TEXT_TURN, TEXT_TURN], meanwhile: stays }, async (tested) => {
    const { p } = tested;
    await testedOnWorktree(tested);
    const target = await preparedThenMerged(tested, LANDED);
    assert.equal((await movedOnto(p, target)).state, 'ready_for_human_review');
    assert.equal(await testsStarted(p), 2);
    assert.deepEqual(await mergesOf(p), [{ ref: 'origin/main', commit: target, outcome: 'merged' }]);
    const record = (await p.jobs.readTests('app', 'T-2', 1))!;
    assert.deepEqual([record.outcome, record.merged_into, record.tree], ['passed', { ref: 'origin/main', commit: target, base: p.first }, rev(p.repo, `${PART_TWO}^{tree}`)]);
    assert.match(record.output, /\npart one, as landed\nhello part two\n/u);
  });
});

test('a part on the workflow engine whose last preparation put it onto a newer commit of part one: the move tests it on its worktree, and its next iteration has a review of its own', TIMEOUT, async () => {
  const again = async (p: Parts): Promise<string> => {
    const second = await p.prepare('part one, changed\n');
    await setPartOne(p, 'ready_for_human_review', second);
    return second;
  };
  await testedOnWorkflow('builds-on-move-newer', { turns: [HELD_TURN, TEXT_TURN, TEXT_TURN, TEXT_TURN], meanwhile: again }, async (tested) => {
    const { p } = tested;
    const land = async (at: Parts, files: Record<string, string>): Promise<string> => {
      const merged = await squashOnOrigin(at, files);
      await setPartOne(at, 'pushed', tested.target, { mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged' } });
      return merged;
    };
    const target = await preparedThenMerged(tested, { 'part1.txt': 'part one, changed\n', 'landed.txt': 'landed\n' }, { land });
    assert.equal((await movedOnto(p, target, 2)).state, 'ready_for_human_review');
    // A merge of the reviewed tree, made on part one's older commit, would take that ticket's change back: the
    // move's run was on the worktree, on the newer commit.
    const first = (await p.jobs.readTests('app', 'T-2', 1))!;
    assert.deepEqual([first.outcome, first.merged_into], ['passed', undefined]);
    assert.match(first.output, new RegExp(`^HEAD [0-9a-f]{40} ${tested.target}\nTREE [0-9a-f]{40}\npart one, changed\nhello part two\n`, 'u'));
    // The next iteration's change is made on that commit, so its own run is on the merge.
    assert.deepEqual(await mergesOf(p), [{ ref: 'origin/main', commit: target, outcome: 'merged' }]);
    assert.deepEqual((await p.jobs.readTests('app', 'T-2', 2))!.merged_into, { ref: 'origin/main', commit: target, base: tested.target });
    // The first preparation's, the move's and the next iteration's; a review of each iteration.
    assert.equal(await testsStarted(p), 3);
    assert.equal((await codexLog(p.env)).length, 2);
    assert.equal(git(p.repo, 'show', `${PART_TWO}:part1.txt`), 'part one, changed\n');
  });
});

test('a part on the workflow engine whose workspace has no test command any more: the move stops it with needs_human and the reason', TIMEOUT, async () => {
  await testedOnWorkflow('builds-on-move-untested', { turns: [HELD_TURN, TEXT_TURN, TEXT_TURN], meanwhile: stays }, async (tested) => {
    const { p, served } = tested;
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    await saveRegistry({ workspaces: { app: { read_checkout: p.repo, work_checkout: p.repo } } }, p.env.config);
    await preparedThenMerged(tested, LANDED);
    const stopped = await waitFor(served, 'T-2', 'needs_human', 1);
    assert.match(stopped.error.message, /^The workspace has no test command, /u);
    assert.equal((await stateChanges(p, 'T-2')).at(-1), 'ready_for_human_review → needs_human');
    assert.equal((await p.jobs.read('app', 'T-2'))!.workflow_superseded, undefined);
  });
});

// A preload of the sf processes that kills the runner of the open move once after each write of the checkpoint named, by its
// name, its step and its child, until the job is preparing_mr: a file $HOME/cut-<that> for each.
const cutMove = (writes: string[]): Promise<{ env: Record<string, string> }> => preload(`const cuts = ${JSON.stringify(writes)};
for (const name of cuts) {
  const write = WorkflowCheckpointStore.prototype[name];
  WorkflowCheckpointStore.prototype[name] = async function (...args) {
    const next = await write.apply(this, args);
    const job = JSON.parse(readFileSync(this.jobDir + '/job.json', 'utf8'));
    const detail = name === 'completeChild' ? args[1].stepId : name === 'recordContinuationEffect' ? args[1].kind : (await this.load()).position.stepId;
    const mark = process.env.HOME + '/cut-' + name + '-' + detail;
    if (job.ticket === 'T-2' && job.state === 'ready_for_human_review' && job.prepared_commit === null && !existsSync(mark)) {
      writeFileSync(mark, '');
      process.kill(process.pid, 'SIGKILL');
    }
    return next;
  };
}
`);
const cutsIn = async (p: Parts): Promise<string[]> => (await readdir(p.env.home)).filter((name) => name.startsWith('cut-')).map((name) => name.slice(4));

test('a part on the workflow engine whose tests failure the user accepted and whose e2e command passed: a move killed after any write of its preparation\'s group carries both checks, its join completes, and neither command runs again', { timeout: 300_000 }, async () => {
  const { env } = await cutMove(['completeAttempt', 'beginAttempt', 'beginJoin', 'completeChild', 'interruptAttempt', 'amend', 'stageDecision', 'applyDecision', 'recordContinuationEffect']);
  const turns = [HELD_TURN, ...['two', 'three'].map((text) => ({ write: { 'README.md': `hello part two, round ${text}\n` } })), TEXT_TURN, TEXT_TURN];
  await testedOnWorkflow('builds-on-move-carried', { turns, command: 'echo "tests: red"; exit 1', e2e: 'echo "e2e: green"', testMerged: false, extra: env, meanwhile: stays }, async (tested) => {
    const { p } = tested;
    await waitFor(tested.served, 'T-2', 'needs_human', 3);
    assert.equal((await p.jobs.read('app', 'T-2'))!.error?.code, 'tests_failed');
    const accepted = await runCli(p.env, ['accept', 'app', 'T-2']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    await waitFor(tested.served, 'T-2', 'ready_for_human_review', 3);
    const started = async (): Promise<string[]> => (await eventsOf(p.env, 'T-2')).map((event) => event.type as string).filter((type) => ['tests_started', 'e2e_started'].includes(type));
    const before = await started();
    assert.deepEqual(before, ['tests_started', 'tests_started', 'tests_started', 'e2e_started']);
    const target = await preparedThenMerged(tested, LANDED, { iteration: 3 });
    const over = async (): Promise<boolean> => {
      const job = (await p.jobs.read('app', 'T-2'))!;
      return job.builds_on_commit === null || job.state === 'needs_human';
    };
    for (let cuts = 0; !(await over());) {
      await until('the next cut, or the end of the move', async () => (await cutsIn(p)).length > cuts || (await over()), 60_000);
      cuts = (await cutsIn(p)).length;
      await tested.restart();
    }
    const job = await movedOnto(p, target, 3);
    assert.deepEqual([job.state, job.error], ['ready_for_human_review', undefined]);
    const cuts = await cutsIn(p);
    for (const cut of [/^beginJoin-/u, /^completeChild-tests$/u, /^completeChild-e2e$/u, /^interruptAttempt-/u, /^recordContinuationEffect-job_write$/u]) {
      assert.ok(cuts.some((name) => cut.test(name)), `${String(cut)} of ${cuts.join(', ')}`);
    }
    assert.deepEqual(await started(), before);
    const record = async (check: string): Promise<{ outcome: string }> => JSON.parse(await readFile(join(p.jobs.dir('app', 'T-2'), `${check}-3.json`), 'utf8')) as { outcome: string };
    assert.deepEqual([(await record('tests')).outcome, (await record('e2e')).outcome], ['accepted_failing', 'passed']);
    const checkpoint = await checkpointIn(p.jobs.dir('app', 'T-2'));
    const of = (step: string): string[] => Object.values(checkpoint.attempts).filter(({ stepId }) => stepId === step).map(({ disposition }) => disposition);
    assert.deepEqual([of('tests').at(-1), of('e2e').at(-1), Object.values(checkpoint.attempts).some(({ disposition }) => disposition === 'active')], ['completed', 'completed', false]);
    assert.deepEqual(Object.entries(checkpoint.continuations ?? {}).filter(([key]) => key.startsWith('command:clean:')).map(([, { continued_at: at }]) => at !== null), [true]);
  });
});

test('the move of a part on the workflow engine is refused with invalid_state when its workflow has no step that runs Clean, and the part stays as it was', TIMEOUT, async () => {
  await testedOnWorkflow('builds-on-move-no-clean', { meanwhile: stays }, async ({ p, served }) => {
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    const runners = new Runners(p.jobs, runnerLauncher(processEnv(p.env)));
    assert.equal(await runners.settled('app', 'T-2'), true);
    // The frozen workflow with another handler behind the action of its Clean step, its checkpoint bound to it.
    const dir = p.jobs.dir('app', 'T-2');
    const { payload } = JSON.parse(await readFile(join(dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
    (payload.workflow.bindings.actions as Record<string, { handler: string }>).clean!.handler = 'dashboard_screenshots';
    const digest = workflowSnapshotDigest(payload);
    const checkpoint = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as Record<string, unknown>;
    await writeFile(join(dir, SNAPSHOT_FILE), JSON.stringify({ digest, payload }));
    await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, snapshot_digest: digest }));
    await landed(LANDED)(p);
    const before = await p.jobs.read('app', 'T-2');
    await assert.rejects(runners.queue('app', 'T-2', { kind: 'move' }).then((id) => runners.reply('app', 'T-2', id)), {
      code: 'invalid_state', message: 'The move onto the base needs a finished MR preparation and a step that runs Clean in the job\'s workflow.',
    });
    assert.deepEqual(await p.jobs.read('app', 'T-2'), before);
  });
});

test('a handed-over part on the workflow engine: a move asked of it there is refused; the pass takes it back without a notification, waits when the fetch fails, and moves it and hands it over again at the next one', TIMEOUT, async () => {
  const bin = await mkdtemp(join(temp, 'notify-bin-'));
  await writeFile(join(bin, 'notify-send'), '#!/bin/sh\necho "$*" | tr "\\n" " " >> "$HOME/notified"\necho >> "$HOME/notified"\n', { mode: 0o755 });
  const extra = { SF_HANDOFF: 'checkout', SF_DESKTOP_NOTIFY: 'on', PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH}` };
  await testedOnWorkflow('builds-on-move-workflow-handed', { turns: [HELD_TURN, TEXT_TURN, TEXT_TURN], extra, meanwhile: stays }, async ({ p, served }) => {
    const notified = async (): Promise<string[]> => (await readFile(join(p.env.home, 'notified'), 'utf8').catch(() => '')).split('\n').filter((line) => line.includes('T-2'));
    await waitFor(served, 'T-2', 'handed_over', 1);
    await until('the notification of the first hand-over', async () => (await notified()).length === 1);
    const target = await squashInClone(p, LANDED);
    await setPartOne(p, 'pushed', p.first);

    const handed = await p.jobs.read('app', 'T-2');
    const runners = new Runners(p.jobs, runnerLauncher(processEnv(p.env)));
    await assert.rejects(runners.queue('app', 'T-2', { kind: 'move' }).then((id) => runners.reply('app', 'T-2', id)), { code: 'invalid_state' });
    assert.deepEqual(await p.jobs.read('app', 'T-2'), handed);

    // Origin is away: taken back, and then nothing more.
    await rename(p.origin, `${p.origin}.away`);
    await sayMerged(p);
    const waiting = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([waiting.state, waiting.builds_on_commit, waiting.prepared_commit], ['ready_for_human_review', p.first, rev(p.repo, PART_TWO)]);
    assert.equal(git(waiting.worktree!, 'branch', '--show-current').trim(), PART_TWO);
    assert.equal((await stateChanges(p, 'T-2')).at(-1), 'handed_over → ready_for_human_review');

    // The next pass, of another ticket's merge.
    await rename(`${p.origin}.away`, p.origin);
    await p.jobs.write(partOneJob('pushed', p.first, { ticket: 'T-9', branch: 'T-9-x' }));
    await sayMerged(p, 'T-9');
    await waitFor(served, 'T-2', 'handed_over', 1);
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.builds_on_commit, job.target_commit, job.handover?.base, job.workflow_superseded], [null, target, target, undefined]);
    assert.equal(rev(p.repo, 'HEAD'), target);
    assert.equal(git(p.repo, 'branch', '--show-current').trim(), PART_TWO);
    assert.deepEqual((await stateChanges(p, 'T-2')).slice(-3), ['handed_over → ready_for_human_review', 'ready_for_human_review → preparing_mr', 'preparing_mr → handed_over']);
    // The two hand-overs alone told the user.
    await until('the notification of the second hand-over', async () => (await notified()).length === 2);
    assert.deepEqual((await notified()).map((line) => /T-2: (in your checkout|ready to submit)/u.exec(line)?.[1]), ['in your checkout', 'ready to submit']);
  });
});

test('a part waiting for review is moved onto origin/<base> by the pass of Merged — archive although the part it builds on ran again after its landing and completed without a change', TIMEOUT, async () => {
  const p = await parts('builds-on-move-completed');
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, TEXT_TURN, TEXT_TURN]);
  const served = await serve(p.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'ready_for_human_review', 1);
    const target = await landed({ 'part1.txt': 'part one\n' })(p);
    await p.jobs.archive('app', 'T-1');
    await p.jobs.write(partOneJob('completed', null));
    // Any ticket's merge runs the pass, which looks at every waiting part.
    await p.jobs.write(partOneJob('pushed', p.first, { ticket: 'T-9', branch: 'T-9-x' }));
    await sayMerged(p, 'T-9');
    assert.equal((await movedOnto(p, target)).state, 'ready_for_human_review');
  } finally {
    await stop(served);
  }
});

test('a conflict while moving is the Fix Conflict, which names the file, and its resolution waits for a review of its own', TIMEOUT, async () => {
  const p = await parts('builds-on-move-conflict');
  await script(p.env, [
    { write: { 'README.md': 'hello part two\n' } }, TEXT_TURN, TEXT_TURN,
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

    const fix = (await readFile(join(p.repo, '.software-factory', 'T-2.md'), 'utf8')).split('## Fix 1: Conflict\n')[1]!;
    assert.ok(fix.includes(`Your worktree now stands on origin/main (${merged.slice(0, 12)}) with your change merged in, uncommitted. Git says:\n\n- CONFLICT (content): Merge conflict in README.md\n\n`), fix);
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
  await script(p.env, [{ write: { 'README.md': 'hello part two\n' } }, TEXT_TURN, TEXT_TURN]);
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
    await sayMerged(p);
    await until('the second hand-over', async () => (await stateChanges(p, 'T-2')).filter((change) => change === 'preparing_mr → handed_over').length === 2, 60_000);
    const job = (await p.jobs.read('app', 'T-2'))!;
    assert.deepEqual([job.state, job.builds_on_commit, job.handover?.base], ['handed_over', null, merged]);
    assert.equal(git(p.repo, 'rev-parse', 'origin/main').trim(), merged);
    assert.equal(rev(p.repo, 'HEAD'), merged);
    assert.equal(git(p.repo, 'branch', '--show-current').trim(), PART_TWO);
    assert.match(git(p.repo, 'status', '--porcelain'), /README\.md/);
    // Taken back first, then one more MR preparation of the job's own.
    assert.deepEqual((await stateChanges(p, 'T-2')).slice(-3), ['handed_over → ready_for_human_review', 'ready_for_human_review → preparing_mr', 'preparing_mr → handed_over']);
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
