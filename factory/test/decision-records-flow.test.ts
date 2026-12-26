// End-to-end tests of the decision records with the real sf serve, its runners, the CLI and the fake
// Claude, as test/retry.test.ts and test/e2e-flow.test.ts drive them: a new job's rows follow its
// state events in order, from the new record on, with the same-state stop of a failed Retry and the
// user's sf say; an e2e stop names its result file with the sha256 it had; a review round's Fix,
// iteration-limit stop, verdict stop, park and direct MR preparation name its capture and the
// attempts it read; the dashboard reads the job as before; and a job whose records cannot be
// written goes the same way, with the gap logged.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { DECISIONS_FILE, type DecisionRow, gapLine } from '../src/decision-records.js';
import { SETTINGS_DIR, type Snapshot } from '../src/decision-settings.js';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import type { ReviewRoundInputV1 } from '../src/workflow-review-input.js';
import { fetchRaw } from './support/dashboard-client.js';
import { call, type Env, git, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, temp, waitFor, wholeFlow } from './support/harness.js';
import { exists, until } from './support/pause.js';

wholeFlow();

const CLEAN = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };

const jobDir = (env: Env, ticket: string): string => join(env.state, 'jobs', 'app', ticket);

async function lines(path: string): Promise<Array<Record<string, any>>> {
  return (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

// The ticket's rows once the one of the job's present state is there: job.json shows a state before its event and its row are written.
async function rowsOf(env: Env, ticket: string): Promise<DecisionRow[]> {
  let rows: DecisionRow[] = [];
  await until(`the row of ${ticket}'s present state`, async () => {
    const job = await new JobStore(env.state).read('app', ticket);
    rows = (await lines(join(jobDir(env, ticket), DECISIONS_FILE))) as DecisionRow[];
    return rows.at(-1)?.to === job?.state;
  });
  return rows;
}
// The review round captures of the ticket's iteration n, oldest first, each with its job-relative path.
async function roundsOf(env: Env, ticket: string, n: number): Promise<Array<{ path: string; capture: ReviewRoundInputV1 }>> {
  const dir = `iterations/${String(n).padStart(3, '0')}`;
  const names = (await readdir(join(jobDir(env, ticket), dir))).filter((name) => /^review-round-.+\.json$/.test(name)).sort();
  return Promise.all(names.map(async (name) => ({ path: `${dir}/${name}`, capture: JSON.parse(await readFile(join(jobDir(env, ticket), dir, name), 'utf8')) as ReviewRoundInputV1 })));
}

const reviewOf = async (env: Env, ticket: string, n: number): Promise<{ result_attempt?: { path: string } }> => (await new JobStore(env.state).readReview('app', ticket, n)) ?? {};

const statePairs = async (env: Env, ticket: string): Promise<Array<[string | null, string]>> =>
  (await lines(join(jobDir(env, ticket), 'events.jsonl'))).filter((event) => event.state !== undefined).map((event) => [event.state.from, event.state.to]);

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

// Workspace app with an origin, unguarded, and a second workspace product-frontend with a Task file
// ABC-1.md whose name and ticket key the guard looks for; registry(guard) writes workspaces.json.
async function guardWorld(env: Env, name: string): Promise<{ repo: string; registry: (guard: boolean) => Promise<void> }> {
  const repo = await newRepo(env, `${name}-repo`, true);
  const pf = join(temp, `${name}-pf`);
  await mkdir(join(pf, '.software-factory'), { recursive: true });
  git(pf, 'init', '-q', '-b', 'main');
  git(pf, 'config', 'user.email', 'me@users.noreply.github.com');
  await writeFile(join(pf, '.software-factory', 'ABC-1.md'), '# ABC-1\n');
  git(pf, 'add', '.');
  git(pf, 'commit', '-q', '-m', 'task');
  const registry = async (guard: boolean): Promise<void> => {
    await writeFile(join(env.config, 'workspaces.json'), `${JSON.stringify({ workspaces: { app: { read_checkout: repo, test_command: 'exit 0', ...(guard ? { guard: true } : {}) }, 'product-frontend': { read_checkout: pf } } }, null, 2)}\n`);
  };
  await registry(false);
  return { repo, registry };
}

const snapshotWorkspace = async (env: Env, ticket: string, id: string): Promise<Snapshot['settings']['workspace']> =>
  (JSON.parse(await readFile(join(jobDir(env, ticket), SETTINGS_DIR, `${id}.json`), 'utf8')) as Snapshot).settings.workspace;

test('decision rows follow the state events from the new record on: a failed Retry\'s same-state stop and the user\'s sf say with its actor; one snapshot; the dashboard reads the job', async () => {
  const env = await newEnv('decisions-flow', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'decisions-flow-repo', true);
  await putTask(env, repo, 'F-1', 'Fetch fails');
  // The turn points origin at a missing path: MR preparation's fetch fails after the clean verdict.
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, run: [['git', 'remote', 'set-url', 'origin', join(temp, 'decisions-no-origin.git')]], text: 'iteration 1' },
    { write: { 'README.md': 'hello again\n' }, text: 'iteration 2' },
  ]);
  await reviewScript(env, [CLEAN, CLEAN]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'F-1' });
    assert.equal((await waitFor(served, 'F-1', 'needs_human', 1)).error.code, 'fetch_failed');
    const retried = await runCli(env, ['retry', 'app', 'F-1']);
    assert.equal(retried.code, 1, retried.stdout + retried.stderr);
    assert.equal((await waitFor(served, 'F-1', 'needs_human', 1)).error.code, 'fetch_failed');
    const said = await runCli(env, ['say', 'app', 'F-1', 'try', 'once', 'more']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    assert.equal((await waitFor(served, 'F-1', 'needs_human', 2)).error.code, 'fetch_failed');

    const rows = await rowsOf(env, 'F-1');
    // One row per state event, in the same order, from null → starting on.
    assert.deepEqual(rows.map((row) => [row.from, row.to]), await statePairs(env, 'F-1'));
    assert.deepEqual([rows[0]!.from, rows[0]!.to, rows[0]!.action, rows[0]!.decided_by, rows[0]!.command, rows[0]!.actor], [null, 'starting', 'create', 'command', 'start', 'unknown']);
    assert.deepEqual([rows[1]!.action, rows[1]!.decided_by], ['launch', 'rule']);
    const retry = rows.filter((row) => row.action === 'mr_retry');
    assert.deepEqual(retry.map((row) => [row.from, row.to, row.decided_by, row.command, row.actor, row.iteration]), [['needs_human', 'needs_human', 'command', 'retry', 'unknown', 1]]);
    const say = rows.filter((row) => row.action === 'say');
    assert.deepEqual(say.map((row) => [row.from, row.to, row.decided_by, row.command, row.actor]), [['needs_human', 'working', 'command', 'say', 'user']]);
    assert.ok(rows.indexOf(retry[0]!) < rows.indexOf(say[0]!));
    // The fetch fails before MR preparation's state change: the verdict's step stops the job.
    assert.deepEqual(rows.map((row) => [row.action, row.decided_by]), [
      ['create', 'command'], ['launch', 'rule'], ['publish', 'rule'], ['verdict', 'rule'], ['mr_retry', 'command'], ['say', 'command'], ['publish', 'rule'], ['verdict', 'rule'],
    ]);
    for (const [index, row] of rows.entries()) {
      assert.equal(row.v, 1);
      assert.equal(row.settings, 's1', JSON.stringify(row));
      assert.ok(index === 0 || rows[index - 1]!.ts <= row.ts);
    }
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
    // sf serve and the runner observed the same settings: one snapshot, with the start's choices.
    assert.deepEqual(await readdir(join(jobDir(env, 'F-1'), SETTINGS_DIR)), ['s1.json']);
    const snapshot = JSON.parse(await readFile(join(jobDir(env, 'F-1'), SETTINGS_DIR, 's1.json'), 'utf8')) as Snapshot;
    assert.deepEqual([snapshot.v, snapshot.id, snapshot.settings.job, snapshot.settings.ticket], [1, 's1', { claude_review: true, fix_session: 'resume', important: false }, { review: null, fix_session: null, important: false }]);
    assert.equal(snapshot.settings.config.review, true);
    assert.deepEqual(await readdir(join(jobDir(env, 'F-1'), 'decision-pending')), []);
    assert.doesNotMatch(await readFile(join(jobDir(env, 'F-1'), 'runner.log'), 'utf8').catch(() => ''), /coverage gap/);

    // The dashboard reads the job as before.
    const detail = await fetchRaw(new URL('api/jobs/app/F-1', served.dashboard!));
    assert.equal(detail.status, 200, detail.body);
    assert.deepEqual([JSON.parse(detail.body).job.state, JSON.parse(detail.body).job.stop_code], ['needs_human', 'fetch_failed']);
    const list = await fetchRaw(new URL('api/jobs', served.dashboard!));
    assert.equal(JSON.parse(list.body).jobs.find((job: { ticket: string }) => job.ticket === 'F-1').state, 'needs_human');
  } finally {
    await stop(served);
  }
});

test('an e2e stop\'s row names e2e-1.json with the sha256 it had at the stop', async () => {
  const env = await newEnv('decisions-e2e', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'decisions-e2e-repo', true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: 'exit 0', e2e_command: 'exit 127' } } }, env.config);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText('feat(T-1): Change the README') }, text: 'prepared' }]);
  await reviewScript(env, [CLEAN]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'command_unavailable');
    const bytes = await readFile(join(jobDir(env, 'T-1'), 'e2e-1.json'));
    const last = (await rowsOf(env, 'T-1')).at(-1)!;
    assert.deepEqual([last.from, last.to, last.action, last.decided_by], ['preparing_mr', 'needs_human', 'tests', 'rule']);
    assert.deepEqual(last.results, [{ path: 'e2e-1.json', sha256: createHash('sha256').update(bytes).digest('hex') }]);
    assert.deepEqual((await rowsOf(env, 'T-1')).map((row) => [row.from, row.to]), await statePairs(env, 'T-1'));
  } finally {
    await stop(served);
  }
});

test('result files on the rows that acted on them: a clean round\'s MR preparation names the round\'s capture, the Claude attempt and review.json, each E2E Fix and the e2e stop its e2e-<n>.json', async () => {
  const env = await newEnv('decisions-e2e-fix', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'decisions-e2e-fix-repo', true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: 'exit 0', e2e_command: 'echo "E2E-FAILED: a.cy.ts › fails"; exit 1' } } }, env.config);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [1, 2, 3].map((n) => ({ write: { 'README.md': `${n}\n` }, text: `iteration ${n}` })));
  await reviewScript(env, [CLEAN, CLEAN, CLEAN]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 3)).error.code, 'e2e_failed');
  } finally {
    await stop(served);
  }
  const dir = jobDir(env, 'T-1');
  const sha = async (path: string): Promise<string> => createHash('sha256').update(await readFile(join(dir, path))).digest('hex');
  const ref = async (path: string): Promise<{ path: string; sha256: string }> => ({ path, sha256: await sha(path) });
  const rows = await rowsOf(env, 'T-1');
  assert.deepEqual(rows.map((row) => [row.from, row.to]), await statePairs(env, 'T-1'));
  // MR preparation started directly from the clean round (no simplification pass): the round's
  // capture and the Claude attempt it read, then review.json.
  const prepared = rows.filter((row) => row.action === 'prepare_mr');
  assert.deepEqual(prepared.map((row) => [row.decided_by, row.iteration, row.results]), await Promise.all([1, 2, 3].map(async (n) => {
    const [round] = await roundsOf(env, 'T-1', n);
    const attempt = round!.capture.children.claude_review.result_attempt!.path;
    assert.equal(attempt, (await reviewOf(env, 'T-1', n)).result_attempt?.path);
    assert.equal(round!.capture.classic.kind, 'clean');
    return ['rule', n, [await ref(round!.path), await ref(attempt), await ref(`iterations/00${n}/review.json`)]];
  })));
  const tests = rows.filter((row) => row.action === 'tests');
  assert.deepEqual(tests.map((row) => [row.from, row.to, row.decided_by, row.results]), await Promise.all([1, 2, 3].map(async (n) => {
    const path = `e2e-${n}.json`;
    return ['preparing_mr', n < 3 ? 'working' : 'needs_human', 'rule', [{ path, sha256: await sha(path) }]];
  })));
});

test('a review Fix and the iteration-limit stop it ends in both name the round, the attempt and the review.json they came from, by rule', async () => {
  const env = await newEnv('decisions-limit', { SF_REVIEW: 'on', SF_MAX_ITERATIONS: '1' });
  const repo = await newRepo(env, 'decisions-limit-repo', false);
  await putTask(env, repo, 'L-1', 'Limit');
  const major = { path: 'a.txt', problem: 'Problem 1.', expected: 'Solved 1.', severity: 'major' };
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' }]);
  // The second round reopens R1: no progress, so the Fix round limit (1) stops the job.
  await reviewScript(env, [
    { output: { verdict: 'fix', summary: 'Problems.', items: [major], accepted_sensitive: [] } },
    { output: { verdict: 'fix', summary: 'Problems.', items: [{ ...major, reopens: 'R1' }], accepted_sensitive: [] } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    assert.equal((await waitFor(served, 'L-1', 'needs_human', 2)).error.code, 'iteration_limit');
  } finally {
    await stop(served);
  }
  const dir = jobDir(env, 'L-1');
  const sha = async (path: string): Promise<string> => createHash('sha256').update(await readFile(join(dir, path))).digest('hex');
  const ref = async (path: string): Promise<{ path: string; sha256: string }> => ({ path, sha256: await sha(path) });
  const originOf = async (n: number): Promise<Array<{ path: string; sha256: string }>> => {
    const rounds = await roundsOf(env, 'L-1', n);
    assert.equal(rounds.length, 1);
    assert.deepEqual(rounds[0]!.capture.classic, { kind: 'fix', code: null, step: null });
    return [await ref(rounds[0]!.path), await ref(rounds[0]!.capture.children.claude_review.result_attempt!.path), await ref(`iterations/00${n}/review.json`)];
  };
  // The refused Fix is a stop of the review round: its verdict.
  const rounds = (await rowsOf(env, 'L-1')).filter((row) => row.from === 'awaiting_review');
  assert.deepEqual(rounds.map((row) => [row.action, row.to, row.decided_by, row.results]), [
    ['fix', 'working', 'rule', await originOf(1)],
    ['verdict', 'needs_human', 'rule', await originOf(2)],
  ]);
  assert.deepEqual((await rowsOf(env, 'L-1')).map((row) => [row.from, row.to]), await statePairs(env, 'L-1'));
});

test('a park and a verdict stop name the round and the attempt they came from: the park\'s capture holds its resolved limit, the stop\'s review.json too', async () => {
  const env = await newEnv('decisions-park', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'decisions-park-repo', false);
  await putTask(env, repo, 'P-1', 'Park');
  await script(env, [{ write: { 'a.txt': '1\n' } }]);
  // The first review hits the limit with no reset (the 30-minute fallback); the next one fails.
  await reviewScript(env, [{ subtype: 'error_during_execution', errors: ["You've hit your limit"] }, { noOutput: true }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
    await until('the job to park', async () => (await new JobStore(env.state).read('app', 'P-1'))?.state === 'waiting_limit');
    const resumed = await runCli(env, ['resume', 'app', 'P-1']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal((await waitFor(served, 'P-1', 'needs_human', 1)).error.code, 'review_failed');
  } finally {
    await stop(served);
  }
  const dir = jobDir(env, 'P-1');
  const ref = async (path: string): Promise<{ path: string; sha256: string }> => ({ path, sha256: createHash('sha256').update(await readFile(join(dir, path))).digest('hex') });
  const rows = await rowsOf(env, 'P-1');
  assert.deepEqual(rows.map((row) => [row.from, row.to]), await statePairs(env, 'P-1'));
  const [parked, stopped] = await roundsOf(env, 'P-1', 1);
  // The park: no review.json, the attempt's failed result and the limit as the park resolved it.
  const park = rows.find((row) => row.action === 'park')!;
  const parkAttempt = parked!.capture.children.claude_review.result_attempt!.path;
  assert.deepEqual(park.results, [await ref(parked!.path), await ref(parkAttempt)]);
  assert.deepEqual([parked!.capture.classic, parked!.capture.children.claude_review.origin, parked!.capture.children.claude_review.status], [{ kind: 'park', code: null, step: 'review' }, 'fresh', 'fail']);
  // The interrupted event carries the park's time (paused.at).
  const events = (await lines(join(dir, 'events.jsonl'))).filter((event) => event.type === 'interrupted');
  const limit = parked!.capture.policy.provider_limit!;
  assert.equal(limit.provider, 'claude');
  assert.equal(Date.parse(limit.resets_at) - Date.parse(events[0]!.ts), 30 * 60_000);
  // The verdict stop: the second attempt, then review.json.
  const verdict = rows.filter((row) => row.action === 'verdict').at(-1)!;
  const stopAttempt = stopped!.capture.children.claude_review.result_attempt!.path;
  assert.notEqual(stopAttempt, parkAttempt);
  assert.deepEqual(verdict.results, [await ref(stopped!.path), await ref(stopAttempt), await ref('iterations/001/review.json')]);
  assert.deepEqual([stopped!.capture.classic, stopped!.capture.policy.provider_limit], [{ kind: 'stop', code: 'review_failed', step: null }, null]);
  assert.doesNotMatch(await readFile(join(dir, 'runner.log'), 'utf8').catch(() => ''), /coverage gap/);
});

test('the registry changed during a session: the turn\'s row names the workspace the session decided with, a later decision without a session the new entry', async () => {
  const env = await newEnv('decisions-registry', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'decisions-registry-repo', false);
  await putTask(env, repo, 'W-1', 'Registry');
  // The turn is held once its prompt arrived (its session is live) until the registry changed; only
  // then does it start and stop the job (a permission mode mismatch).
  await script(env, [{ permissionMode: 'default', startFile: 'w-started', waitFile: 'w-release' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'W-1' });
    await until('the turn to start', () => exists(join(env.home, 'w-started')));
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, handoff: 'off', guard: true } } }, env.config);
    assert.equal((await readFile(join(jobDir(env, 'W-1'), 'job.json'), 'utf8')).includes('"state": "working"'), true);
    await writeFile(join(env.home, 'w-release'), '');
    assert.equal((await waitFor(served, 'W-1', 'needs_human')).error.code, 'permission_mode_mismatch');
    const aborted = await runCli(env, ['abort', 'app', 'W-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    await waitFor(served, 'W-1', 'aborted');
  } finally {
    await stop(served);
  }
  const rows = await rowsOf(env, 'W-1');
  assert.deepEqual(rows.map((row) => [row.from, row.to, row.settings]), [
    [null, 'starting', 's1'], ['starting', 'working', 's1'], ['working', 'needs_human', 's1'], ['needs_human', 'aborted', 's2'],
  ]);
  const workspaceOf = async (id: string): Promise<Snapshot['settings']['workspace']> =>
    (JSON.parse(await readFile(join(jobDir(env, 'W-1'), SETTINGS_DIR, `${id}.json`), 'utf8')) as Snapshot).settings.workspace;
  assert.deepEqual([(await workspaceOf('s1'))?.handoff, (await workspaceOf('s1'))?.guard], [null, false]);
  assert.deepEqual([(await workspaceOf('s2'))?.handoff, (await workspaceOf('s2'))?.guard], ['off', true]);
});

test('the guard turned on in the registry during a session: the Guard Fix row names guard as the check read it, not as the session holds it', async () => {
  const env = await newEnv('decisions-guard', { SF_REVIEW: 'on' });
  const { repo, registry } = await guardWorld(env, 'decisions-guard');
  await putTask(env, repo, 'G-1', 'Change README');
  // The first turn is held until the guard is on: its session (and the workspace it froze, unguarded)
  // stays live in the runner through the clean review and the guard's check at Clean. The Guard Fix's
  // turn is held for good, so the job stays there.
  await script(env, [
    { write: { 'src/a.txt': 'one\nsee ABC-123 here\n' }, text: 'iteration 1', startFile: 'g-started', waitFile: 'g-release' },
    { write: { 'src/a.txt': 'one\nsee the other ticket here\n' }, text: 'iteration 2', waitFile: 'never' },
  ]);
  await reviewScript(env, [CLEAN]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-1' });
    await until('the turn to start', () => exists(join(env.home, 'g-started')));
    await registry(true);
    await writeFile(join(env.home, 'g-release'), '');
    await waitFor(served, 'G-1', 'working', 1);
  } finally {
    await stop(served);
  }
  const rows = await rowsOf(env, 'G-1');
  const fix = rows.find((row) => row.action === 'fix')!;
  assert.deepEqual([fix.from, fix.to, fix.decided_by], ['awaiting_review', 'working', 'rule']);
  const workspaceOf = async (id: string): Promise<Snapshot['settings']['workspace']> =>
    (JSON.parse(await readFile(join(jobDir(env, 'G-1'), SETTINGS_DIR, `${id}.json`), 'utf8')) as Snapshot).settings.workspace;
  assert.equal((await workspaceOf(rows[0]!.settings))?.guard, false);
  assert.equal((await workspaceOf(fix.settings))?.guard, true);
});

test('the guard turned on in the registry during an MR text turn: the guard_hit stop row names guard as the MR text check read it', async () => {
  const env = await newEnv('decisions-mr-guard');
  const { repo, registry } = await guardWorld(env, 'decisions-mr-guard');
  await putTask(env, repo, 'H-1', 'Change README');
  const named = { write: { '.software-factory/H-1.mr.md': mrText('feat(H-1): Change the README').replace('- None.', '- Shared with product-frontend.') }, text: 'prepared' };
  // The first MR text turn is held once its session is live (with the workspace unguarded) until the
  // guard is on; every MR text names the other workspace, so the third turn's end stops the job.
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { ...named, startFile: 'm-started', waitFile: 'm-release' }, named, named]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'H-1' });
    await waitFor(served, 'H-1', 'awaiting_review', 1);
    assert.equal((await call(served, 'mark_clean', { workspace: 'app', ticket: 'H-1' })).state, 'preparing_mr');
    await until('the MR text turn to start', () => exists(join(env.home, 'm-started')));
    await registry(true);
    await writeFile(join(env.home, 'm-release'), '');
    assert.equal((await waitFor(served, 'H-1', 'needs_human', 1)).error.code, 'guard_hit');
  } finally {
    await stop(served);
  }
  const rows = await rowsOf(env, 'H-1');
  const stopped = rows.at(-1)!;
  assert.deepEqual([stopped.from, stopped.to, stopped.action], ['preparing_mr', 'needs_human', 'mr_turn_end']);
  const prepared = rows.find((row) => row.action === 'prepare_mr')!;
  assert.equal((await snapshotWorkspace(env, 'H-1', prepared.settings))?.guard, false);
  assert.equal((await snapshotWorkspace(env, 'H-1', stopped.settings))?.guard, true);
});

test('a job whose decision records cannot be written goes the same way: same states, the stop and the dashboard; each change logs the gap', async () => {
  const env = await newEnv('decisions-shadow-fails', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'decisions-shadow-fails-repo', false);
  await putTask(env, repo, 'M-1', 'Mismatch');
  await script(env, [{ permissionMode: 'default' }]);
  // No settings snapshot can be stored: decision-settings is a file.
  await mkdir(jobDir(env, 'M-1'), { recursive: true });
  await writeFile(join(jobDir(env, 'M-1'), SETTINGS_DIR), 'not a directory');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'M-1' });
    const stopped = await waitFor(served, 'M-1', 'needs_human');
    assert.deepEqual([stopped.error.code, stopped.iteration], ['permission_mode_mismatch', 0]);
    assert.deepEqual(await statePairs(env, 'M-1'), [[null, 'starting'], ['starting', 'working'], ['working', 'needs_human']]);
    assert.deepEqual((await readdir(jobDir(env, 'M-1'))).filter((name) => name.startsWith('decision')).sort(), ['decision-settings']);
    // The runner's change logged its gap in runner.log, with the job and the fixed diagnostic only.
    const log = await readFile(join(jobDir(env, 'M-1'), 'runner.log'), 'utf8');
    assert.ok(log.split('\n').includes(gapLine('app', 'M-1', 'prepare')), log);
    const detail = await fetchRaw(new URL('api/jobs/app/M-1', served.dashboard!));
    assert.equal(detail.status, 200, detail.body);
    assert.equal(JSON.parse(detail.body).job.state, 'needs_human');
  } finally {
    await stop(served);
  }
});
