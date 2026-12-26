// The merge request from the factory (SF-048) end to end through `sf serve`, the CLI and the
// dashboard's routes, against the fake GitHub and GitLab of test/support/fake-forge.ts: sf mr create
// from ready_for_human_review (approve, then open) and from pushed (new and reused), sf mr merge,
// sf mr status, not mergeable with the host's reason, a missing token, a wrong host, a 401, and
// the token in the Authorization header only, never in a job file or a log line.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { postRoute } from '../src/dashboard-routes.js';
import { DECISIONS_FILE, type DecisionRow } from '../src/decision-records.js';
import { FactoryError } from '../src/errors.js';
import { Execution, type MrInput } from '../src/execution.js';
import { type Job, JobStore } from '../src/jobs.js';
import { messageText, mrMessage, rebaseInProgress } from '../src/mr.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { commitMessagePath } from '../src/handoff.js';
import { DEFAULT_MR_FORM, titleRule } from '../src/mr-form.js';
import { COMMIT_TYPES, MANUAL_CLAIM, MR_READER_RULE, MR_REQUIRED_HEADINGS } from '../src/rules.js';
import type { TestsRecord } from '../src/test-command.js';
import { enqueue, lockPath, runJob, runnerLauncher } from '../src/runner.js';
import { jobNotification } from '../src/notify.js';
import { GUARD_MAX_MR_TURNS, type GuardTerm } from '../src/guard.js';
import { MrTextStep, type MrTextStepPorts } from '../src/execution/mr-text-step.js';
import type { Live } from '../src/execution/shared.js';
import type { Workspace } from '../src/registry.js';
import type { ImplementerSession } from '../src/session.js';
import type { DeliveryResult } from '../src/review-results.js';
import { Core } from '../src/execution/core.js';
import { checkpointStore } from '../src/execution/workflow-dispatch-recovery.js';
import type { IsolatedOutcome } from '../src/execution/workflow-agent-launch.js';
import { frozenRun } from '../src/execution/workflow-step-model.js';
import { currentVisualResult } from '../src/execution/visual-confirm.js';
import { liveOwner, tryLock } from '../src/pid-lock.js';
import { freezeApprovedAcceptance } from '../src/ready-to-test.js';
import { taskSha256, writeTask } from '../src/task-file.js';
import { positionOf } from '../src/workflow-checkpoint.js';
import { buildWorkflow } from '../src/workflow.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { loadHandbook } from '../src/server.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describeEvent } from '../src/watch.js';
import { jobActions, NO_FACTS } from '../src/stops.js';
import { act, fakeActions, fetchRaw, openStream } from './support/dashboard-client.js';
import { withDashboard } from './support/dashboard-state.js';
import { exists, preload, until } from './support/design-proof.js';
import { FAKE_MERGE_SHA, type FakeMr, startFakeForge } from './support/fake-forge.js';
import { call, type Env, FAKE, fakeLog, git, newEnv, newRepo, processEnv, putTask, reviewLog, reviewScript, runCli, script, serve, stop, temp, waitFor, wholeFlow } from './support/harness.js';
import { approving, seconds, withPassedTests } from './support/handoff.js';
import { asRunner } from './support/triage-world.js';

wholeFlow();

const TOKEN = 'github_pat_E2ESECRET0123456789abcdefgh';
const GL_TOKEN = 'glpat-E2ESECRET0123456789';
const TITLE = 'feat(T-1): Change the README';

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'npm test: passed', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
}

// The tokens go in the environment file, as the user keeps them.
async function envFile(env: Env, lines: string[]): Promise<void> {
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'secrets.env'), `${lines.join('\n')}\n`);
}

// Every file under dir, as text.
async function allText(dir: string): Promise<string> {
  let text = '';
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      text += await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => '');
    }
  }
  return text;
}

// The delivery results of the job's directory (SF-378), oldest attempt first, as [step, iteration,
// status, reason].
async function deliveryRows(jobs: JobStore, ticket = 'T-1'): Promise<Array<[string, number, string, string | null]>> {
  const dir = jobs.dir('app', ticket);
  const names = (await readdir(dir)).filter((name) => /^(mr|job)\.result-.+\.json$/.test(name));
  const results = await Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as DeliveryResult));
  return results.sort((a, b) => (a.attempt < b.attempt ? -1 : 1)).map((result) => [result.step, result.iteration, result.status, result.reason]);
}

// A pushed job written straight into the state directory, with its MR text, over a checkout whose
// origin is url. The workspace has no test command, so a merge runs no tests on the merged result,
// for which it would fetch from that address. Its workflow run stands at Commit.
async function pushedJob(env: Env, name: string, url: string, extra: Partial<Job> = {}): Promise<{ repo: string; jobs: JobStore }> {
  const repo = await newRepo(env, name, false, null);
  git(repo, 'remote', 'add', 'origin', url);
  const jobs = new JobStore(env.state);
  const now = '2026-11-04T10:00:00.000Z';
  const job: Job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-change-readme', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null,
    prepared_commit: 'a'.repeat(40), mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'pushed', iteration: 1, session_id: null,
    mr: null, created_at: now, updated_at: now, engine: 'workflow', ...extra,
  };
  await jobs.write(job);
  await runAtCommit({ stateDir: env.state } as Config, job);
  await jobs.writeMrText('app', 'T-1', mrText(TITLE));
  return { repo, jobs };
}

// The records of a workflow run of the job, whose step for the text states no form of its own: the
// frozen workflow, and its checkpoint at Commit.
async function runAtCommit(config: Config, job: Job): Promise<void> {
  const core = new Core(config, () => Promise.reject(new Error('no workspace is asked for')), () => undefined, '', {});
  const dir = core.jobs.dir(job.workspace, job.ticket);
  await freeze(dir, [{ id: 'words' }]);
  await asRunner(dir, async () => (await checkpointStore({ store: core, locks: core, settings: core }, job))
    .initialize({ stepId: 'commit', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} }));
}

// sf serve with its stdout and stderr collected after the listening line.
async function serveLogged(env: Env): Promise<{ served: Awaited<ReturnType<typeof serve>>; log: () => string }> {
  const served = await serve(env);
  let log = served.output;
  served.child.stdout!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  served.child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  return { served, log: () => log };
}

test('sf mr create from ready_for_human_review pushes, then opens the pull request; status; merge; the token only in Authorization', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const env = await newEnv('mr-e2e');
  await envFile(env, [`SF_GITHUB_TOKEN=${TOKEN}`, `SF_GITHUB_API=${fake.url}`]);
  const repo = await newRepo(env, 'mr-e2e-repo', true);
  const origin = join(temp, 'mr-e2e-repo-origin.git');
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'README.md': 'hello world\n' } },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) } },
  ]);
  const { served, log } = await serveLogged(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    // The draft and the commit each one passing result; nothing sent before the user's approval.
    const results = new JobStore(env.state);
    assert.deepEqual(await deliveryRows(results), [['mr_text', 1, 'pass', null], ['commit', 1, 'pass', null]]);
    assert.equal(execFileSync('git', ['--git-dir', origin, 'branch', '--list', 'T-1-change-readme'], { encoding: 'utf8' }), '');
    // The origin is on GitHub now; the push still goes to the bare repository. Without a test command
    // the merge below runs no tests on the merged result, for which it would fetch from GitHub.
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(repo, 'remote', 'set-url', '--push', 'origin', origin);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo } } }, env.config);

    const created = await runCli(env, ['mr', 'create', 'app', 'T-1', ...await approving(env, 'T-1')]);
    assert.equal(created.code, 0, created.stdout + created.stderr);
    assert.equal(created.stdout, [
      'state: pushed', 'branch: T-1-change-readme', `title: ${TITLE}`, 'merge request: #1 opened', 'url: https://github.com/acme/app/pull/1', '',
    ].join('\n'));
    assert.equal(execFileSync('git', ['--git-dir', origin, 'log', '-1', '--format=%s', 'T-1-change-readme'], { encoding: 'utf8' }).trim(), TITLE);
    assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`), ['GET /repos/acme/app/pulls', 'POST /repos/acme/app/pulls']);
    // Title and body: mrMessage of the MR text with the run of the tests, the same as the pushed commit's message.
    const sent = fake.requests[1]!.body as { title: string; body: string };
    assert.deepEqual({ ...sent, body: seconds(sent.body) }, { title: TITLE, head: 'T-1-change-readme', base: 'main', body: mrMessage(withPassedTests(mrText(TITLE))).body });
    const pushed = execFileSync('git', ['--git-dir', origin, 'cat-file', 'commit', 'refs/heads/T-1-change-readme'], { encoding: 'utf8' });
    assert.equal(pushed.slice(pushed.indexOf('\n\n') + 2), `${sent.title}\n\n${sent.body}\n`);
    const jobs = new JobStore(env.state);
    let job = (await jobs.read('app', 'T-1'))!;
    assert.deepEqual([job.state, job.mr], ['pushed', { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'open' }]);

    // Again: the open one is reused, no duplicate.
    const again = await runCli(env, ['mr', 'create', 'app', 'T-1']);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /^merge request: #1 already open, reused$/m);
    assert.equal(fake.mrs.length, 1);
    // The combined create sent once; the reuse on the host alone sent nothing.
    assert.deepEqual(await deliveryRows(results), [['mr_text', 1, 'pass', null], ['commit', 1, 'pass', null], ['push', 1, 'pass', null]]);

    fake.checkRuns.push({ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' });
    const status = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(status.stdout, [
      'state: pushed', 'branch: T-1-change-readme', 'merge request: #1 open', 'url: https://github.com/acme/app/pull/1', 'mergeable: yes', 'checks: 1 passed, 1 failed', '',
    ].join('\n'));

    const merged = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
    assert.equal(merged.code, 0, merged.stdout + merged.stderr);
    assert.equal(merged.stdout, [
      'state: pushed', 'branch: T-1-change-readme', 'merge request: #1 merged', `merge commit: ${FAKE_MERGE_SHA}`, 'url: https://github.com/acme/app/pull/1',
      'remote branch: T-1-change-readme deleted', '',
    ].join('\n'));
    assert.deepEqual(fake.requests.find((r) => r.method === 'PUT')?.body, { merge_method: 'merge' });
    // Then the merge time is read, and the merged branch is deleted on the host, after the merge.
    assert.deepEqual(fake.requests.slice(-3).map((r) => `${r.method} ${r.path}`), ['PUT /repos/acme/app/pulls/1/merge', 'GET /repos/acme/app/pulls/1', 'DELETE /repos/acme/app/git/refs/heads/T-1-change-readme']);
    assert.deepEqual(fake.deleted, ['T-1-change-readme']);
    job = (await jobs.read('app', 'T-1'))!;
    assert.deepEqual(job.mr, { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged', merge_commit: FAKE_MERGE_SHA, merged_at: fake.mrs[0]!.merged_at });
    // Merged: a second merge is refused before any request.
    const before = fake.requests.length;
    const twice = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
    assert.equal(twice.code, 1);
    assert.match(twice.stderr, /^sf: The merge request #1 is merged; only an open one is merged\.$/m);
    assert.equal(fake.requests.length, before);

    // The events: the push, then created, reused and merged.
    const events = (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const mrEvents = events.filter((event) => event.type === 'merge_request');
    assert.deepEqual(mrEvents.map((event) => [event.action, event.number, event.mr_state]), [['created', 1, 'open'], ['reused', 1, 'open'], ['merged', 1, 'merged']]);
    assert.match(describeEvent(JSON.stringify(mrEvents[2]))!.lines.join('\n'), /^\d\d:\d\d:\d\d \[1\] merge request #1 merged: https:\/\/github\.com\/acme\/app\/pull\/1$/);

    // The token: in every request's Authorization header, nowhere in the state, the logs or the CLI.
    assert.ok(fake.requests.every((r) => r.headers.authorization === `Bearer ${TOKEN}`));
    assert.doesNotMatch(await allText(env.state), /E2ESECRET/);
    assert.doesNotMatch(log() + created.stdout + created.stderr + merged.stdout + status.stdout, /E2ESECRET/);
    // sf info says whether it is set, not what it is.
    const info = await runCli(env, ['info']);
    assert.match(info.stdout, /^git hosts {5}SF_GITHUB_TOKEN set, SF_GITLAB_TOKEN not set$/m);
    assert.doesNotMatch(info.stdout, /E2ESECRET/);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('sf mr: a missing token and a wrong host turn the actions off and say why, with nothing sent; a 401, a host that cannot merge and a wrong state are refused', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const env = await newEnv('mr-refusals');
  const { repo, jobs } = await pushedJob(env, 'mr-refusals-repo', 'git@github.com:acme/app.git');
  let { served } = await serveLogged(env);
  try {
    const missing = await runCli(env, ['mr', 'create', 'app', 'T-1']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /^sf: Merge requests are off for this workspace: SF_GITHUB_TOKEN is not set in the environment file\.$/m);
    // A merge request needs one first; status too.
    assert.match((await runCli(env, ['mr', 'merge', 'app', 'T-1'])).stderr, /sf mr merge needs a pushed job with a merge request \(sf mr create opens one\); the job is pushed without one\./);
    // Status looks the pushed branch up (SF-200): the host first, so the missing token is said.
    assert.match((await runCli(env, ['mr', 'status', 'app', 'T-1'])).stderr, /^sf: Merge requests are off for this workspace: SF_GITHUB_TOKEN is not set in the environment file\.$/m);
    assert.equal((await runCli(env, ['mr', 'open', 'app', 'T-1'])).code, 2);
    assert.equal((await runCli(env, ['mr', 'create', 'app'])).code, 2);
  } finally {
    await stop(served);
  }
  await envFile(env, [`SF_GITHUB_TOKEN=${TOKEN}`, `SF_GITHUB_API=${fake.url}`]);
  ({ served } = await serveLogged(env));
  try {
    fake.fail.push({ match: /^GET /, status: 401, body: { message: 'Bad credentials' } });
    const unauthorized = await runCli(env, ['mr', 'create', 'app', 'T-1']);
    assert.equal(unauthorized.code, 1);
    assert.match(unauthorized.stderr, /^sf: GitHub refused the token in SF_GITHUB_TOKEN \(401: Bad credentials\)\. Check the token and its permissions\.$/m);
    assert.equal((await jobs.read('app', 'T-1'))!.mr, null);

    assert.equal((await runCli(env, ['mr', 'create', 'app', 'T-1'])).code, 0);
    fake.mrs[0]!.mergeable = false;
    fake.mrs[0]!.mergeableState = 'dirty';
    const status = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.match(status.stdout, /^mergeable: no\nreason: it has conflicts with main$/m);
    const conflicts = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
    assert.equal(conflicts.code, 1);
    assert.match(conflicts.stderr, /^sf: GitHub cannot merge pull request #1: it has conflicts with main\.$/m);
    fake.mrs[0]!.mergeable = true;
    fake.mrs[0]!.mergeableState = 'blocked';
    const blocked = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
    assert.match(blocked.stderr, /^sf: GitHub refused to merge pull request #1: Required status check "test" is failing\. \(it is blocked: required checks or reviews have not passed\)\.$/m);
    assert.deepEqual([fake.mrs[0]!.state, (await jobs.read('app', 'T-1'))!.mr?.state], ['open', 'open']);
    // A refused merge deletes nothing.
    assert.deepEqual(fake.requests.filter((r) => r.method === 'DELETE'), []);

    // Merged by hand on the host: sf mr status records it.
    fake.mrs[0]!.state = 'merged';
    fake.mrs[0]!.merge_commit = FAKE_MERGE_SHA;
    fake.mrs[0]!.merged_at = '2026-11-04T11:00:00Z';
    assert.match((await runCli(env, ['mr', 'status', 'app', 'T-1'])).stdout, /^merge request: #1 merged$/m);
    assert.deepEqual((await jobs.read('app', 'T-1'))!.mr, { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged', merge_commit: FAKE_MERGE_SHA, merged_at: '2026-11-04T11:00:00Z' });

    // A wrong host: the origin moved to Bitbucket; nothing is sent.
    const requests = fake.requests.length;
    await jobs.write({ ...(await jobs.read('app', 'T-1'))!, mr: null });
    git(repo, 'remote', 'set-url', 'origin', 'https://bitbucket.org/acme/app.git');
    const wrong = await runCli(env, ['mr', 'create', 'app', 'T-1']);
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /^sf: Merge requests are off for this workspace: bitbucket\.org is not GitHub or gitlab\.com; if it is a GitLab, set SF_GITLAB_URL to its API \(https:\/\/bitbucket\.org\/api\/v4\)\.$/m);
    assert.equal(fake.requests.length, requests);

    // Not pushed yet and not ready: refused.
    await jobs.write({ ...(await jobs.read('app', 'T-1'))!, state: 'awaiting_review' });
    assert.match((await runCli(env, ['mr', 'create', 'app', 'T-1'])).stderr, /sf mr create needs pushed, or ready_for_human_review \(approve, then the merge request\); the job is awaiting_review\./);
    assert.doesNotMatch(await allText(env.state), /E2ESECRET/);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('sf mr against GitLab: SF_GITLAB_URL for the origin\'s host; create with the description, merge through PUT .../merge', async () => {
  const fake = await startFakeForge('gitlab', 'group/app');
  const env = await newEnv('mr-gitlab');
  await envFile(env, [`SF_GITLAB_TOKEN=${GL_TOKEN}`, `SF_GITLAB_URL=${fake.url}/api/v4`]);
  const { jobs } = await pushedJob(env, 'mr-gitlab-repo', `${fake.url}/group/app.git`);
  const { served, log } = await serveLogged(env);
  try {
    const created = await runCli(env, ['mr', 'create', 'app', 'T-1']);
    assert.equal(created.code, 0, created.stderr);
    assert.match(created.stdout, new RegExp(`^merge request: #1 opened\\nurl: ${fake.url}/group/app/-/merge_requests/1$`, 'm'));
    assert.deepEqual(fake.requests[1]!.body, { source_branch: 'T-1-change-readme', target_branch: 'main', title: TITLE, description: mrMessage(mrText(TITLE)).body });
    const merged = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
    assert.equal(merged.code, 0, merged.stderr);
    assert.ok(fake.requests.some((r) => r.method === 'PUT' && r.path === '/api/v4/projects/group%2Fapp/merge_requests/1/merge'));
    assert.equal(`${fake.requests.at(-1)!.method} ${fake.requests.at(-1)!.path}`, 'DELETE /api/v4/projects/group%2Fapp/repository/branches/T-1-change-readme');
    assert.deepEqual(fake.deleted, ['T-1-change-readme']);
    assert.match(merged.stdout, /\nremote branch: T-1-change-readme deleted\n$/);
    assert.equal((await jobs.read('app', 'T-1'))!.mr?.state, 'merged');
    assert.ok(fake.requests.every((r) => r.headers.authorization === `Bearer ${GL_TOKEN}`));
    assert.doesNotMatch((await allText(env.state)) + log(), /E2ESECRET/);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('sf mr merge: a branch the host already deleted is already gone; a deletion the host refuses keeps the branch, says why, and leaves the merge as it is', async () => {
  const cases = [
    { status: 422, body: { message: 'Reference does not exist' }, line: 'remote branch: T-1-change-readme already gone' },
    {
      status: 403, body: { message: 'Resource not accessible by personal access token' },
      line: 'remote branch: T-1-change-readme kept: GitHub refused to delete the branch T-1-change-readme: HTTP 403: Resource not accessible by personal access token (does SF_GITHUB_TOKEN have access to the repository?).',
    },
  ];
  for (const [index, { status, body, line }] of cases.entries()) {
    const fake = await startFakeForge('github', 'acme/app');
    const env = await newEnv(`mr-delete-${index}`);
    await envFile(env, [`SF_GITHUB_TOKEN=${TOKEN}`, `SF_GITHUB_API=${fake.url}`]);
    const { jobs } = await pushedJob(env, `mr-delete-${index}-repo`, 'git@github.com:acme/app.git');
    const { served } = await serveLogged(env);
    try {
      assert.equal((await runCli(env, ['mr', 'create', 'app', 'T-1'])).code, 0);
      fake.fail.push({ match: /^DELETE /, status, body });
      const merged = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
      assert.equal(merged.code, 0, merged.stdout + merged.stderr);
      assert.equal(merged.stdout.split('\n').at(-2), line);
      assert.deepEqual(fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.path), ['/repos/acme/app/git/refs/heads/T-1-change-readme']);
      assert.deepEqual(fake.deleted, []);
      assert.deepEqual((await jobs.read('app', 'T-1'))!.mr, { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged', merge_commit: FAKE_MERGE_SHA, merged_at: fake.mrs[0]!.merged_at });
    } finally {
      await stop(served);
      await fake.close();
    }
  }
});

test('sf mr status without a record (SF-200): a handed-over job\'s merge request opened by hand is found by its branch and base, recorded with a found event and its pipeline shown; then read by number; none and two found; GET only', async () => {
  const fake = await startFakeForge('gitlab', 'group/app');
  const env = await newEnv('mr-found');
  await envFile(env, [`SF_GITLAB_TOKEN=${GL_TOKEN}`, `SF_GITLAB_URL=${fake.url}/api/v4`]);
  const { jobs } = await pushedJob(env, 'mr-found-repo', `${fake.url}/group/app.git`, { state: 'handed_over' });
  const opened = (number: number, branch: string, base: string): FakeMr => ({
    number, branch, base, title: `MR ${number}`, body: '', state: 'open', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null,
  });
  const events = async (): Promise<Array<Record<string, unknown>>> => (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => ''))
    .split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'merge_request');
  const { served } = await serveLogged(env);
  try {
    // None open for the branch (one of another branch, one into another base): said so, exit 0, nothing recorded.
    fake.mrs.push(opened(1, 'T-1-other', 'main'), opened(2, 'T-1-change-readme', 'develop'));
    const none = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.equal(none.code, 0, none.stderr);
    assert.match(none.stdout, /^No open merge request for branch T-1-change-readme\.$/m);
    assert.doesNotMatch(none.stdout, /merge request: #/);
    assert.equal((await jobs.read('app', 'T-1'))!.mr, null);
    assert.deepEqual(await events(), []);

    // One open: recorded with a found event, shown as a recorded one with its pipeline.
    fake.mrs.push(opened(3, 'T-1-change-readme', 'main'));
    const found = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.equal(found.code, 0, found.stderr);
    assert.match(found.stdout, /^Found by branch T-1-change-readme\nmerge request: #3 open\nurl: .*\/group\/app\/-\/merge_requests\/3\nmergeable: yes\nchecks: pipeline success$/m);
    const mr = { host: 'gitlab', number: 3, url: `${fake.url}/group/app/-/merge_requests/3`, state: 'open' };
    assert.deepEqual((await jobs.read('app', 'T-1'))!.mr, mr);
    assert.equal((await jobs.read('app', 'T-1'))!.state, 'handed_over');
    assert.deepEqual((await events()).map(({ ts: _ts, iteration: _iteration, ...event }) => event), [{ type: 'merge_request', action: 'found', host: 'gitlab', number: 3, url: mr.url, mr_state: 'open' }]);

    // A second refresh reads it by number: no list, no second event.
    const before = fake.requests.length;
    const again = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.doesNotMatch(again.stdout, /Found by branch/);
    assert.match(again.stdout, /^merge request: #3 open$/m);
    assert.deepEqual(fake.requests.slice(before).map((r) => `${r.method} ${r.path}`), ['GET /api/v4/projects/group%2Fapp/merge_requests/3?include_diverged_commits_count=true']);
    assert.equal((await events()).length, 1);

    // Two open: the newest, with the count.
    await jobs.write({ ...(await jobs.read('app', 'T-1'))!, mr: null });
    fake.mrs.push(opened(4, 'T-1-change-readme', 'main'));
    const two = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.match(two.stdout, /^Found by branch T-1-change-readme \(newest of 2 open\)\nmerge request: #4 open$/m);
    assert.equal((await jobs.read('app', 'T-1'))!.mr?.number, 4);

    // Read only: every request a GET, the list asked for the job's branch into its base.
    assert.deepEqual([...new Set(fake.requests.map((r) => r.method))], ['GET']);
    assert.ok(fake.requests.filter((r) => r.path.includes('merge_requests?')).every((r) => r.path.includes('source_branch=T-1-change-readme&target_branch=main')));
    assert.deepEqual(fake.mrs.map((entry) => entry.state), ['open', 'open', 'open', 'open']);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('dashboard mr routes: POST only, an empty body, the Execution called once with the job; refusals mapped; mr and mr_host in the job data', async () => {
  const fake = fakeActions();
  fake.mrHost = { host: null, reason: 'SF_GITHUB_TOKEN is not set in the environment file' };
  await withDashboard('dash-mr-routes', fake, async (dashboard) => {
    const base = dashboard.url;
    assert.ok(['mr-create', 'mr-merge', 'mr-status'].every((action) => postRoute(action, 'job') !== undefined));
    for (const [action, method] of [['mr-create', 'createMergeRequest'], ['mr-merge', 'mergeMergeRequest'], ['mr-status', 'mergeRequestStatus']] as const) {
      assert.equal((await act(base, `api/jobs/app/T-1/${action}`, {}, { method: 'GET' })).status, 405);
      assert.equal((await act(base, `api/jobs/app/T-1/${action}`, { x: 1 })).status, 400);
      fake.answer = { state: 'pushed', branch: 'T-1-demo', mr: { host: 'github', number: 3, url: 'https://github.com/acme/app/pull/3', state: 'open' } };
      const reply = await act(base, `api/jobs/app/T-1/${action}`, {});
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(JSON.parse(reply.body).result, fake.answer);
      assert.deepEqual(fake.calls.at(-1), [method, 'app', 'T-1']);
    }
    assert.equal(fake.calls.length, 3);
    for (const [code, status] of [['mr_not_mergeable', 409], ['mr_token_missing', 409], ['mr_host_unsupported', 409], ['mr_auth_failed', 502], ['mr_host_error', 502], ['mr_host_unreachable', 502]] as const) {
      fake.answer = new FactoryError(code, `The ${code} message.`);
      const reply = await act(base, 'api/jobs/app/T-1/mr-merge', {});
      assert.deepEqual([reply.status, JSON.parse(reply.body).error], [status, { code, message: `The ${code} message.` }], code);
    }
    const jobs = JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).jobs;
    assert.deepEqual([jobs[0].mr, jobs[0].mr_host], [null, { host: null, reason: 'SF_GITHUB_TOKEN is not set in the environment file' }]);
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body);
    assert.deepEqual([detail.mr_title, detail.job.mr_host.reason], [null, 'SF_GITHUB_TOKEN is not set in the environment file']);
  });
});

test('dashboard mr-status: the pages that show the job get its detail again, so a merge request merged on the host shows merged without another state change', async () => {
  const fake = fakeActions();
  await withDashboard('dash-mr-status-refresh', fake, async (dashboard, store) => {
    const opened = { ...store.job, state: 'pushed' as const, mr: { host: 'github' as const, number: 2, url: 'https://github.com/acme/app/pull/2', state: 'open' as const } };
    await store.jobs.write(opened);
    const stream = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal((await stream.next('job')).job.mr.state, 'open');
    await stream.opened();
    // What Execution.mergeRequestStatus does when the host says merged: the record changes, no state change.
    fake.answer = async () => {
      await store.jobs.write({ ...opened, mr: { ...opened.mr, state: 'merged' } });
      return { state: 'pushed', branch: opened.branch, mr: { ...opened.mr, state: 'merged' }, status: { number: 2, url: opened.mr.url, state: 'merged', draft: false, mergeable: false, reason: 'it is merged' } };
    };
    const reply = await act(dashboard.url, 'api/jobs/app/T-1/mr-status', {});
    assert.equal(reply.status, 200, reply.body);
    // As on a state change: the jobs and the job's detail.
    assert.equal((await stream.next('jobs')).jobs.find((row: { ticket: string }) => row.ticket === 'T-1').mr.state, 'merged');
    const detail = await stream.next('job');
    assert.deepEqual([detail.job.state, detail.job.mr.state], ['pushed', 'merged']);
  });
});

test('sf info never prints the credentials of SF_GITLAB_URL: a valid one is shown as checked, an invalid one as its redacted refusal', async () => {
  const env = await newEnv('mr-info');
  await envFile(env, ['SF_GITLAB_URL=https://user:hunter2secret@git.example/api/v4']);
  const refused = await runCli(env, ['info']);
  assert.equal(refused.code, 0, refused.stderr);
  assert.match(refused.stdout, /^git hosts {5}invalid: SF_GITLAB_URL must be an http\(s\) URL without credentials, query or fragment, got "https:\/\/\[redacted\]@git\.example\/api\/v4"\.$/m);
  assert.doesNotMatch(refused.stdout + refused.stderr, /hunter2secret|user:/);
  await envFile(env, ['SF_GITLAB_URL=https://git.example/api/v4/', `SF_GITLAB_TOKEN=${GL_TOKEN}`]);
  const shown = await runCli(env, ['info']);
  assert.match(shown.stdout, /^git hosts {5}SF_GITHUB_TOKEN not set, SF_GITLAB_TOKEN set, SF_GITLAB_URL https:\/\/git\.example\/api\/v4$/m);
  assert.doesNotMatch(shown.stdout, /E2ESECRET/);
});

test('the notification of a pushed job names its merge request once opened or merged', () => {
  const job: Job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'pushed', iteration: 1, session_id: null, created_at: '2026-11-04T10:00:00.000Z',
    updated_at: '2026-11-04T10:00:00.000Z', engine: 'workflow', mr: { host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', state: 'open' },
  };
  assert.deepEqual(jobNotification(job, [TITLE, 'Merge request #7: https://github.com/acme/app/pull/7']), {
    title: 'T-1: merge request #7 opened', body: `branch: T-1-x\n${TITLE}\nMerge request #7: https://github.com/acme/app/pull/7`, priority: 'low', tags: 'white_check_mark',
  });
  assert.equal(jobNotification({ ...job, mr: { ...job.mr!, state: 'merged' } }).title, 'T-1: merge request #7 merged');
  assert.equal(jobNotification({ ...job, mr: null }).title, 'T-1: pushed');
});

// ---------- SF-080: the Merge request screen's Save and Reset, in-process ----------

const EDIT_TITLE = 'feat(T-1): Change the README for readers';
const EDIT_BODY = mrMessage(mrText(TITLE)).body.replace('Changes the README.', 'Changes the README for the readers.');
const BRANCH = 'T-1-change-readme';
const AUTHOR_DATE = '2026-11-01T09:00:00+00:00';

interface MrWorld {
  env: Env;
  repo: string;
  origin: string;
  worktree: string;
  execution: Execution;
  jobs: JobStore;
  prepared: string;
  target: string;
  job: Job;
  config: Config;
}

// A job ready for review as Clean leaves it, without a session: its worktree on the branch with
// one commit on origin/main whose message is the MR text, mr.md, and the job record; no test command
// (as pushedJob). Its workflow run stands at Commit; a test that gives the engine in extra writes the
// records of the run itself.
async function mrWorld(name: string, extra: Partial<Job> = {}, forge: Partial<Config['forge']> = {}): Promise<MrWorld> {
  const env = await newEnv(name);
  // Git as the factory runs it in-process: the user's identity of the test's HOME.
  process.env.HOME = env.home;
  const repo = await newRepo(env, `${name}-repo`, true, null);
  const origin = join(temp, `${name}-repo-origin.git`);
  const worktree = join(env.state, 'worktrees', 'app', 'T-1');
  await mkdir(join(env.state, 'worktrees', 'app'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worktree, 'origin/main');
  await writeFile(join(worktree, 'README.md'), 'hello world\n');
  git(worktree, 'add', 'README.md');
  execFileSync('git', ['commit', '-q', '--cleanup=verbatim', '-F', '-'], {
    cwd: worktree, input: messageText(mrMessage(mrText(TITLE))), env: { ...process.env, GIT_AUTHOR_DATE: AUTHOR_DATE },
  });
  const prepared = git(repo, 'rev-parse', BRANCH).trim();
  const target = git(repo, 'rev-parse', 'origin/main').trim();
  const config: Config = {
    stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot: join(env.state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined, ...forge }, handoff: 'off', smokeProbeAllow: undefined,
  };
  const execution = new Execution(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)) });
  const jobs = execution.jobs;
  const job: Job = {
    workspace: 'app', ticket: 'T-1', branch: BRANCH, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: target, target_commit: target, worktree, prepared_commit: prepared,
    mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'ready_for_human_review', iteration: 1, session_id: null, mr: null,
    created_at: '2026-11-04T10:00:00.000Z', updated_at: '2026-11-04T10:05:00.000Z', engine: 'workflow', ...extra,
  };
  await jobs.write(job);
  if (extra.engine === undefined) {
    await runAtCommit(config, job);
  }
  await jobs.appendEvent('app', 'T-1', { ts: job.updated_at, iteration: 1, state: { from: 'preparing_mr', to: 'ready_for_human_review' } });
  await jobs.writeMrText('app', 'T-1', mrText(TITLE));
  return { env, repo, origin, worktree, execution, jobs, prepared, target, job, config };
}

// The user's approval of the commit the world's job has prepared.
const approvalOf = async (world: Pick<MrWorld, 'jobs'>): Promise<{ run: string; commit: string }> => {
  const job = (await world.jobs.read('app', 'T-1'))!;
  return { run: job.created_at, commit: job.prepared_commit! };
};

const refusal = async (work: Promise<unknown>): Promise<{ code: string; message: string }> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof FactoryError) {
      return { code: error.code, message: error.message };
    }
    throw error;
  }
  throw new Error('not refused');
};

const messageOf = (repo: string, ref: string): string => git(repo, 'log', '-1', '--format=%B', ref);
const mrEvents = async (world: MrWorld): Promise<Array<Record<string, unknown>>> =>
  (await readFile(world.jobs.eventsPath('app', 'T-1'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((record) => record.type === 'mr_edited');
const filesOf = async (world: MrWorld): Promise<[string | undefined, string | undefined]> => [await world.jobs.readMrText('app', 'T-1'), await world.jobs.readMrFactoryText('app', 'T-1')];

test('mr-view: the factory\'s notes of the job (a finding not fixed) beside the MR text, which stays as it is', async () => {
  const world = await mrWorld('mr-notes');
  const { execution, jobs } = world;
  await jobs.writeLedger('app', 'T-1', [{
    id: 'R1', iteration: 1, reviewer: 'claude', severity: 'major', path: 'a.ts', problem: 'Problem of R1.', expected: 'Better.', status: 'accepted_risk',
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: { decision: 'accept', note: 'Known risk.', at: '2026-11-05T00:00:00.000Z' },
  }]);
  const view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.equal(view.notes, '### Review findings not fixed\n- R1 [major, accepted risk] `a.ts`: Problem of R1. — Known risk.');
  assert.deepEqual({ title: view.title, body: view.body }, mrMessage(mrText(TITLE)));
  assert.equal(await jobs.readMrText('app', 'T-1'), mrText(TITLE));
});

test('SF-080 save: mr.md as the commit message is written, mr-factory.md kept once, the prepared commit reworded with the same tree, author and parent; reset copies the factory text back', async () => {
  const world = await mrWorld('mr-save');
  const { execution, repo } = world;
  const tree = git(repo, 'rev-parse', `${BRANCH}^{tree}`).trim();
  const author = git(repo, 'log', '-1', '--format=%an <%ae> %aI', BRANCH);
  let view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual([view.edited, view.edited_at, view.factory, view.commit_differs, view.editable, view.readonly_reason, view.problems, view.notes], [false, null, mrMessage(mrText(TITLE)), false, true, null, [], '']);
  assert.deepEqual([view.branch, view.base, view.branch_editable, view.branch_reason, view.base_editable, view.target], [BRANCH, 'main', true, null, true, { host: null, repository: null }]);
  assert.deepEqual(view.rules.manual_claim, { source: MANUAL_CLAIM.source, flags: MANUAL_CLAIM.flags });
  assert.deepEqual([view.rules.commit_types, view.rules.max_header_chars, view.rules.required_headings, view.rules.exact_headings], [COMMIT_TYPES, 72, MR_REQUIRED_HEADINGS, false]);
  assert.deepEqual(view.rules.title, { source: titleRule(DEFAULT_MR_FORM.title, 'T-1').source, flags: 'u', shown: '<type>(T-1): <summary>' });

  // CRLF and trailing blanks go as mrMessage takes them; the stored text is the commit message's form.
  const saved = await execution.saveMr('app', 'T-1', { title: EDIT_TITLE, body: `\r\n${EDIT_BODY.replaceAll('\n', '\r\n')}  \r\n\r\n` });
  const text = `${EDIT_TITLE}\n\n${EDIT_BODY}\n`;
  const tip = git(repo, 'rev-parse', BRANCH).trim();
  assert.deepEqual(saved, { state: 'ready_for_human_review', branch: BRANCH, base: 'main', edited: true, prepared_commit: tip });
  assert.deepEqual(await filesOf(world), [text, mrText(TITLE)]);
  assert.notEqual(tip, world.prepared);
  assert.equal(messageOf(repo, BRANCH), `${text}\n`);
  assert.deepEqual([git(repo, 'rev-parse', `${BRANCH}^{tree}`).trim(), git(repo, 'rev-parse', `${BRANCH}~1`).trim(), git(repo, 'log', '-1', '--format=%an <%ae> %aI', BRANCH)], [tree, world.target, author]);
  assert.equal(git(world.worktree, 'rev-parse', 'HEAD').trim(), tip);
  assert.equal((await world.jobs.read('app', 'T-1'))!.prepared_commit, tip);
  assert.deepEqual((await mrEvents(world)).map(({ type, action, branch, base }) => ({ type, action, branch, base })), [{ type: 'mr_edited', action: 'saved', branch: undefined, base: undefined }]);
  view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual([view.title, view.body, view.edited, typeof view.edited_at, view.commit, view.commit_differs], [EDIT_TITLE, EDIT_BODY, true, 'string', { title: EDIT_TITLE, body: EDIT_BODY }, false]);

  // A second save keeps the factory's text as it was.
  await execution.saveMr('app', 'T-1', { title: TITLE, body: EDIT_BODY });
  assert.deepEqual(await filesOf(world), [`${TITLE}\n\n${EDIT_BODY}\n`, mrText(TITLE)]);

  // Reset: the factory's text back as mr.md, the commit message too; mr-factory.md stays.
  const reset = await execution.resetMr('app', 'T-1');
  assert.deepEqual([reset.edited, reset.branch], [false, BRANCH]);
  assert.deepEqual(await filesOf(world), [mrText(TITLE), mrText(TITLE)]);
  assert.equal(messageOf(repo, BRANCH), `${messageText(mrMessage(mrText(TITLE)))}\n`);
  assert.equal(git(repo, 'rev-parse', `${BRANCH}^{tree}`).trim(), tree);
  assert.deepEqual((await mrEvents(world)).map((record) => record.action), ['saved', 'saved', 'reset']);
  view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual([view.edited, view.edited_at, view.commit_differs], [false, null, false]);
  assert.deepEqual(await refusal(execution.resetMr('app', 'T-1')), { code: 'invalid_state', message: "The MR text is already the factory's." });
});

test('SF-080 save: the text passes the factory\'s rules or is refused (mr_text_invalid) and nothing changes; refused outside ready_for_human_review and needs_human after a failed push; runner_active while a request waits', async () => {
  const world = await mrWorld('mr-save-refused');
  const { execution, jobs, repo } = world;
  const body = mrMessage(mrText(TITLE)).body;
  const cases: Array<[MrInput, RegExp]> = [
    [{ title: 'Change the README', body }, /^The MR text is invalid: its first line "Change the README" is not a valid title: it must match/],
    [{ title: `${TITLE}.`, body }, /it ends with a period\.$/],
    [{ title: `feat(T-1): ${'x'.repeat(70)}`, body }, /it has 81 characters, more than 72\.$/],
    [{ title: `${TITLE}\nmore`, body }, /^The MR title must be one line\.$/],
    [{ title: TITLE, body: body.replace('## Why the change\n', '') }, /it lacks the heading\(s\) ## Why the change\.$/],
    [{ title: TITLE, body: body.replace('npm test: passed', '- By hand: opened the page') }, /its ## Testing line "- By hand: opened the page" reads as a check that was run/],
    [{ title: TITLE, body: `${body}\n${'x'.repeat(70 * 1024)}` }, /bytes, more than 65536\.$/],
    [{ title: TITLE, body: body.replace('- None.\n', '- None.\n### Review findings not fixed\n- R5 [minor] a\n') }, /^The MR text is invalid: it holds the factory's notes, which never go into the MR text; delete these lines of the description: 11-12 \("### Review findings not fixed" and the line under it\)\.$/],
    [{ title: TITLE, body: body.replace('One line.', 'One line (D-2).') }, /^The MR text is invalid: line 6 of the description, "One line \(D-2\)\.", carries "D-2", an id of a decision or a finding: The MR text speaks to the colleagues who review the merge request, /],
  ];
  for (const [input, message] of cases) {
    const refused = await refusal(execution.saveMr('app', 'T-1', input));
    assert.equal(refused.code, 'mr_text_invalid');
    assert.match(refused.message, message);
  }
  assert.deepEqual(await filesOf(world), [mrText(TITLE), undefined]);
  assert.equal(git(repo, 'rev-parse', BRANCH).trim(), world.prepared);
  assert.deepEqual(await mrEvents(world), []);

  const input = { title: EDIT_TITLE, body: EDIT_BODY };
  for (const [state, error] of [['working', undefined], ['awaiting_review', undefined], ['preparing_mr', undefined], ['handed_over', undefined], ['pushed', undefined], ['needs_human', { code: 'mr_conflict', message: 'x' }]] as const) {
    await jobs.write({ ...world.job, state, ...(error !== undefined ? { error } : {}) });
    assert.equal((await refusal(execution.saveMr('app', 'T-1', input))).code, 'invalid_state', state);
    assert.equal((await refusal(execution.resetMr('app', 'T-1'))).code, 'invalid_state', state);
  }
  const view = (await execution.mergeRequestView('app', 'T-1'))!;
  // The screen is read-only; the branch and the base follow the job only (not pushed, not handed over, no merge request).
  assert.deepEqual([view.editable, view.readonly_reason, view.branch_editable, view.branch_reason, view.base_editable, view.base_reason], [false, 'The MR text can be edited when the job waits for your review.', true, null, true, null]);
  await jobs.write({ ...world.job, state: 'handed_over' });
  const handed = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual([handed.readonly_reason, handed.branch_reason, handed.base_editable], ['The branch is in your checkout. Take it back to edit the MR text.', 'The branch is in your checkout.', false]);

  // A request for the runner waits: runner_active, nothing written.
  await jobs.write({ ...world.job, state: 'needs_human', error: { code: 'mr_push_failed', message: 'git push origin failed' } });
  await enqueue(jobs.dir('app', 'T-1'), { kind: 'say', message: 'one more thing' });
  assert.equal((await refusal(execution.saveMr('app', 'T-1', input))).code, 'runner_active');
  await rm(join(jobs.dir('app', 'T-1'), 'queue'), { recursive: true, force: true });
  assert.deepEqual(await filesOf(world), [mrText(TITLE), undefined]);

  // needs_human after a failed or a refused push takes the save.
  assert.equal((await execution.saveMr('app', 'T-1', input)).edited, true);
  await jobs.write({ ...(await jobs.read('app', 'T-1'))!, error: { code: 'mr_push_protected', message: 'refusing to push' } });
  assert.equal((await execution.resetMr('app', 'T-1')).edited, false);
});

test('Save and Reset refuse an old run before the text is looked at, whatever it is: a record without an engine, a classic one, a pinned one; nothing changes, and the screen still shows the text', async () => {
  const world = await mrWorld('mr-old-run');
  const { execution, jobs, repo } = world;
  const refused = { code: 'invalid_state', message: 'This run was made on the classic engine, which is gone. Start again with the files: sf abort app T-1, then sf restart app T-1 --keep-files.' };
  const record = join(jobs.dir('app', 'T-1'), 'job.json');
  const events = await readFile(jobs.eventsPath('app', 'T-1'), 'utf8');
  // Written as the file it is: a write of the store keeps the engine of the same run.
  const saved = JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>;
  const olds: Array<[kind: string, old: Record<string, unknown>]> = [
    ['no engine', { ...saved, engine: undefined }], ['classic', { ...saved, engine: 'classic' }], ['pinned', { ...saved, workflow_superseded: 'command' }],
  ];
  for (const [kind, old] of olds) {
    const bytes = JSON.stringify(old);
    await writeFile(record, bytes);
    // A text Save takes, one it refuses, and one with another branch.
    for (const input of [{ title: EDIT_TITLE, body: EDIT_BODY }, { title: 'x', body: '' }, { title: EDIT_TITLE, body: EDIT_BODY, branch: `${BRANCH}-2` }]) {
      assert.deepEqual(await refusal(execution.saveMr('app', 'T-1', input)), refused, `${kind}: Save ${JSON.stringify(input)}`);
    }
    // The text is the factory's own, which a Reset of any other run is told.
    assert.deepEqual(await refusal(execution.resetMr('app', 'T-1')), refused, `${kind}: Reset`);
    assert.deepEqual([await readFile(record, 'utf8'), await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')], [bytes, events], kind);
    assert.deepEqual([await filesOf(world), git(repo, 'rev-parse', BRANCH).trim()], [[mrText(TITLE), undefined], world.prepared], kind);
    assert.equal(git(repo, 'branch', '--list', `${BRANCH}-2`), '', kind);
    assert.equal((await execution.mergeRequestView('app', 'T-1'))?.title, TITLE, kind);
  }
});

test('SF-080 save: a hand-edited branch tip is branch_changed, a removed worktree invalid_state; nothing written either way', async () => {
  const world = await mrWorld('mr-save-tip');
  const { execution, repo } = world;
  const input = { title: EDIT_TITLE, body: EDIT_BODY };
  const tree = git(repo, 'rev-parse', `${BRANCH}^{tree}`).trim();
  const edited = git(repo, 'commit-tree', tree, '-p', world.prepared, '-m', 'by hand').trim();
  git(world.worktree, 'reset', '-q', '--soft', edited);
  const changed = await refusal(execution.saveMr('app', 'T-1', input));
  assert.equal(changed.code, 'branch_changed');
  assert.match(changed.message, new RegExp(`^The tip of ${BRANCH} is ${edited.slice(0, 12)}, not the prepared ${world.prepared.slice(0, 12)}: it was edited by hand\\.`));
  assert.deepEqual(await filesOf(world), [mrText(TITLE), undefined]);
  git(world.worktree, 'reset', '-q', '--soft', world.prepared);
  git(repo, 'worktree', 'remove', '--force', world.worktree);
  assert.deepEqual(await refusal(execution.saveMr('app', 'T-1', input)), { code: 'invalid_state', message: "The job's worktree is gone; the commit message cannot be changed." });
  assert.deepEqual(await filesOf(world), [mrText(TITLE), undefined]);
  assert.equal(git(repo, 'rev-parse', BRANCH).trim(), world.prepared);
});

test('SF-080 save: the rewrite follows the user\'s commit.gpgSign as Clean does (the signing program is called, the commit is signed) and keeps the author', async () => {
  const world = await mrWorld('mr-save-sign');
  const { execution, repo } = world;
  const log = join(temp, 'mr-save-sign-gpg.log');
  const gpg = join(temp, 'mr-save-sign-gpg.sh');
  await writeFile(gpg, `#!/bin/sh\necho "$@" >> '${log}'\ncat > /dev/null\nprintf '\\n[GNUPG:] SIG_CREATED D 1 8 00 1 X\\n' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nfake\\n-----END PGP SIGNATURE-----\\n'\n`);
  await chmod(gpg, 0o755);
  git(repo, 'config', 'commit.gpgSign', 'true');
  git(repo, 'config', 'gpg.program', gpg);
  const author = git(repo, 'log', '-1', '--format=%an <%ae> %aI', BRANCH);
  await execution.saveMr('app', 'T-1', { title: EDIT_TITLE, body: EDIT_BODY });
  assert.match(await readFile(log, 'utf8'), /-bsau/);
  assert.match(git(repo, 'cat-file', 'commit', BRANCH), /^gpgsig -----BEGIN PGP SIGNATURE-----$/m);
  assert.equal(git(repo, 'log', '-1', '--format=%an <%ae> %aI', BRANCH), author);

  // A signing program that fails: mr_commit_failed, nothing written.
  await writeFile(gpg, '#!/bin/sh\nexit 1\n');
  const before = git(repo, 'rev-parse', BRANCH).trim();
  const failed = await refusal(execution.saveMr('app', 'T-1', { title: TITLE, body: EDIT_BODY }));
  assert.equal(failed.code, 'mr_commit_failed');
  assert.deepEqual([git(repo, 'rev-parse', BRANCH).trim(), (await filesOf(world))[0]], [before, `${EDIT_TITLE}\n\n${EDIT_BODY}\n`]);
});

test('SF-080 rename before the first push: the worktree follows; refused when invalid, protected, taken here or on origin, checked out elsewhere, after the first push, or when origin cannot be asked', async () => {
  const world = await mrWorld('mr-rename');
  const { execution, repo, jobs } = world;
  const body = mrMessage(mrText(TITLE)).body;
  const locked = async (branch: string, message: RegExp): Promise<void> => {
    const refused = await refusal(execution.saveMr('app', 'T-1', { title: TITLE, body, branch }));
    assert.equal(refused.code, 'branch_locked', branch);
    assert.match(refused.message, message);
    assert.equal((await jobs.read('app', 'T-1'))!.branch, BRANCH);
  };
  await locked('bad..name', /^The branch cannot be renamed to bad\.\.name: it is not a valid branch name\.$/);
  await locked('-x', /not a valid branch name/);
  await locked('main', /nothing is pushed to main, master or the base branch \(main\) directly/);
  await locked('master', /nothing is pushed to main/);
  git(repo, 'branch', 'taken', 'main');
  await locked('taken', /a branch of that name exists in the checkout/);
  git(repo, 'push', '-q', 'origin', 'main:refs/heads/on-origin');
  await locked('on-origin', /a branch of that name exists on origin/);
  const other = join(temp, 'mr-rename-other');
  git(repo, 'worktree', 'add', '-q', '-f', other, BRANCH);
  await locked('T-1-other', new RegExp(`${BRANCH} is checked out in .*mr-rename-other\\.$`));
  git(repo, 'worktree', 'remove', '--force', other);
  git(repo, 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git'));
  await locked('T-1-other', new RegExp(`^Could not check origin for ${BRANCH}: `));
  git(repo, 'remote', 'set-url', 'origin', world.origin);
  assert.equal(git(repo, 'rev-parse', BRANCH).trim(), world.prepared);
  // A rename that fails after the checks (a ref lock held): the reworded commit is put back, nothing written.
  const lock = join(repo, '.git', 'refs', 'heads', 'T-1-locked.lock');
  await writeFile(lock, '');
  const failed = await refusal(execution.saveMr('app', 'T-1', { title: EDIT_TITLE, body: EDIT_BODY, branch: 'T-1-locked' }));
  assert.equal(failed.code, 'branch_locked');
  assert.match(failed.message, /^The branch cannot be renamed to T-1-locked: git branch failed: /);
  await rm(lock);
  assert.deepEqual([git(repo, 'rev-parse', BRANCH).trim(), git(world.worktree, 'rev-parse', 'HEAD').trim(), await filesOf(world), await mrEvents(world)], [world.prepared, world.prepared, [mrText(TITLE), undefined], []]);

  // Allowed: renamed in the checkout, the job's worktree follows, the job and the event record it.
  const saved = await execution.saveMr('app', 'T-1', { title: EDIT_TITLE, body: EDIT_BODY, branch: 'T-1-readers' });
  assert.equal(saved.branch, 'T-1-readers');
  assert.equal(git(repo, 'branch', '--list', BRANCH), '');
  assert.equal(git(world.worktree, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/T-1-readers');
  const job = (await jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.branch, job.prepared_commit], ['T-1-readers', git(repo, 'rev-parse', 'T-1-readers').trim()]);
  assert.deepEqual((await mrEvents(world)).map(({ action, branch }) => [action, branch]), [['saved', 'T-1-readers']]);
  assert.equal(messageOf(repo, 'T-1-readers'), `${EDIT_TITLE}\n\n${EDIT_BODY}\n\n`);

  // Once on origin (a push that failed after reaching it, or one by hand): fixed.
  git(repo, 'push', '-q', 'origin', 'T-1-readers');
  const pushed = await refusal(execution.saveMr('app', 'T-1', { title: EDIT_TITLE, body: EDIT_BODY, branch: 'T-1-again' }));
  assert.deepEqual(pushed, { code: 'branch_locked', message: 'The branch cannot be renamed to T-1-again: T-1-readers is already on origin; it is fixed after the first push.' });
  await jobs.write({ ...job, state: 'pushed' });
  const view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual([view.branch_editable, view.branch_reason, view.base_reason, view.pushed, view.editable], [false, 'Fixed after the first push.', 'Fixed after the first push.', true, false]);
});

test('SF-080 base change: allowed when the new base on origin contains the commit the change was rebased onto; refused otherwise (base_unrelated), nothing changed; never rebased', async () => {
  const world = await mrWorld('mr-base');
  const { execution, repo, jobs } = world;
  const body = mrMessage(mrText(TITLE)).body;
  const unrelated = async (base: string, message: string): Promise<void> => {
    const refused = await refusal(execution.saveMr('app', 'T-1', { title: TITLE, body, base }));
    assert.deepEqual(refused, { code: 'base_unrelated', message }, base);
    assert.equal((await jobs.read('app', 'T-1'))!.base, 'main');
  };
  await unrelated('no-such-base', 'The base no-such-base does not exist on origin.');
  // A branch of origin that does not contain the target: an unrelated history.
  const orphan = git(repo, 'commit-tree', git(repo, 'rev-parse', 'main^{tree}').trim(), '-m', 'unrelated').trim();
  git(repo, 'push', '-q', 'origin', `${orphan}:refs/heads/legacy`);
  await unrelated('legacy', 'The change was prepared on main; restart the job with base legacy instead.');
  await unrelated(BRANCH, `"${BRANCH}" cannot be the base of ${BRANCH}.`);
  assert.deepEqual(await mrEvents(world), []);

  // A base that contains the target (ahead of it): recorded; the commit stays on the target.
  const ahead = git(repo, 'commit-tree', git(repo, 'rev-parse', 'main^{tree}').trim(), '-p', world.target, '-m', 'ahead').trim();
  git(repo, 'push', '-q', 'origin', `${ahead}:refs/heads/release`);
  const saved = await execution.saveMr('app', 'T-1', { title: TITLE, body, base: 'release' });
  assert.deepEqual([saved.base, saved.edited, saved.prepared_commit], ['release', false, world.prepared]);
  assert.equal(git(repo, 'rev-parse', `${BRANCH}~1`).trim(), world.target);
  assert.equal((await jobs.read('app', 'T-1'))!.base, 'release');
  assert.deepEqual((await mrEvents(world)).map(({ action, base }) => [action, base]), [['saved', 'release']]);
});

test('SF-080 base change after a push that failed but reached origin: refused (base_unrelated), nothing changed; an origin that cannot be asked refuses too', async () => {
  const world = await mrWorld('mr-base-pushed', { state: 'needs_human', error: { code: 'mr_push_failed', message: 'git push origin T-1-change-readme failed: the connection was reset' } });
  const { execution, repo, jobs } = world;
  const body = mrMessage(mrText(TITLE)).body;
  const ahead = git(repo, 'commit-tree', git(repo, 'rev-parse', 'main^{tree}').trim(), '-p', world.target, '-m', 'ahead').trim();
  git(repo, 'push', '-q', 'origin', `${ahead}:refs/heads/release`);
  // The remote took the branch before the push failed.
  git(repo, 'push', '-q', 'origin', BRANCH);
  const refused = await refusal(execution.saveMr('app', 'T-1', { title: EDIT_TITLE, body: EDIT_BODY, base: 'release' }));
  assert.deepEqual(refused, { code: 'base_unrelated', message: `The base is fixed after the push; ${BRANCH} is already on origin for main.` });
  assert.deepEqual([(await jobs.read('app', 'T-1'))!.base, git(repo, 'rev-parse', BRANCH).trim(), await filesOf(world), await mrEvents(world)], ['main', world.prepared, [mrText(TITLE), undefined], []]);
  git(repo, 'push', '-q', 'origin', `:refs/heads/${BRANCH}`);
  git(repo, 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git'));
  const unasked = await refusal(execution.saveMr('app', 'T-1', { title: TITLE, body, base: 'release' }));
  assert.equal(unasked.code, 'branch_locked');
  assert.match(unasked.message, new RegExp(`^Could not check origin for ${BRANCH}: `));
  git(repo, 'remote', 'set-url', 'origin', world.origin);
  // Not on origin: the base changes.
  assert.equal((await execution.saveMr('app', 'T-1', { title: TITLE, body, base: 'release' })).base, 'release');
});

// SF-398: delivery never waits for advice, through production. The job's runner is a runner-mode Execution (runJob): its pickup
// at the paired screenshots captures, publishes and walks on to the hand-over, while its VisualStep's judgement (injected,
// deferred) pends; the runner is then advisory through Execution.advisory, WorkflowDispatch.advisory and the classic part.
// sf serve's approve settles at once (Runners.settled) and pushes; the judgement then resolves and publishes for the unchanged capture.
const VISUAL_TEMPLATE = {
  schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
  bindings: {
    executors: { command: { kind: 'command', handler: 'command' }, builtin: { kind: 'builtin', handler: 'builtin' } },
    actions: { visual: { executor: 'command', handler: 'visual', settings: { on_unavailable: 'evidence' } }, evidence: { executor: 'builtin', handler: 'evidence' }, commit: { executor: 'builtin', handler: 'commit' } },
    commands: { visual: { shell: 'sh "$SF_VISUAL_CHANGE_DIR/capture.sh"' } },
  },
  flow: {
    id: 'root', kind: 'sequential', children: [
      { id: 'visual', executor: 'command', action: 'visual', command: 'visual', timeout_ms: 30_000, lock: null, ports: [] },
      { id: 'evidence', executor: 'builtin', action: 'evidence', floor: 'evidence' }, { id: 'commit', executor: 'builtin', action: 'commit' },
    ],
  },
};
// The change's capture: one equal pair and one pair with its diff.
const CAPTURE_SCRIPT = [
  'a="$SF_VISUAL_ARTIFACT_DIR"', 'for n in b1 c1 b2 c2 d2; do cp fixtures/eq.png "$a/$n.png"; done',
  `printf '%s' '${JSON.stringify({ schema_version: 1, profile_sha256: 'a'.repeat(64), cases: [
    { id: 'board', label: 'Board', status: 'equal', base: 'b1.png', change: 'c1.png' }, { id: 'job-page', label: 'Job page', status: 'different', base: 'b2.png', change: 'c2.png', diff: 'd2.png' },
  ] })}' > "$a/visual.json"`, 'exit 1', '',
].join('\n');

test('SF-398 approve while the runner\'s screenshot judgement pends: the runner-mode Execution counts as advisory, sf serve settles at once and pushes; the judgement then publishes for the unchanged capture', async () => {
  const world = await mrWorld('mr-approve-advice', { engine: 'workflow', state: 'preparing_mr' });
  const { jobs, worktree, target, origin, config } = world;
  const dir = jobs.dir('app', 'T-1');
  // The prepared commit carries the capture's script and fixture (its message, the MR text, kept).
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 3]).copy(png);
  await mkdir(join(worktree, 'fixtures'));
  await writeFile(join(worktree, 'fixtures', 'eq.png'), png);
  await writeFile(join(worktree, 'capture.sh'), CAPTURE_SCRIPT);
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '--amend', '--cleanup=verbatim', '-C', 'HEAD');
  const job: Job = { ...world.job, prepared_commit: git(worktree, 'rev-parse', 'HEAD').trim() };
  await jobs.write(job);
  await mkdir(jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  await writeFile(join(jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify({ iteration: 1, base_commit: target, commit_tree: git(worktree, 'rev-parse', 'HEAD^{tree}').trim() }));
  // The MR text turn's draft, as it leaves it in the worktree.
  await mkdir(join(worktree, '.software-factory'), { recursive: true });
  await writeFile(join(worktree, '.software-factory', 'T-1.mr.md'), mrText(TITLE));
  // The frozen workflow, its cursor at the paired screenshots with an active attempt, and the approval with one [visual] criterion.
  const workflow = buildWorkflow('mini', JSON.stringify(VISUAL_TEMPLATE)).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const core = new Core(config, (name) => resolveWorkspace(name, world.env.config), () => undefined, '', {});
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  const position = { stepId: 'visual', attempt: null, iterations: 1, edgeUses: {} };
  const store = await checkpointStore({ store: core, locks: core, settings: core }, job);
  await store.initialize(position, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  await store.beginAttempt(position, '2026-11-04T10:06:00.000Z', []);
  await taken.held.release();
  const task = '# T-1: Change the readme\n\n## Acceptance\n\n- [visual] The board stays as it was.\n';
  await freezeApprovedAcceptance(dir, { read: async () => [{ ts: job.created_at, kind: 'plan_approved', by: 'you', sha256: taskSha256(task) }] }, job, task);
  // A fake bwrap on PATH: it enters --chdir and runs the command.
  const bin = join(world.env.state, 'fake-bin');
  await mkdir(bin);
  await writeFile(join(bin, 'bwrap'), ['#!/bin/sh', 'dir=', 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift',
    'if [ -n "$dir" ]; then cd "$dir" || exit 1; fi', 'exec "$@"', ''].join('\n'));
  await chmod(join(bin, 'bwrap'), 0o755);
  await mkdir(join(world.env.state, 'judgement-tmp'));
  // The runner's judgement: pending until released.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let judged = 0;
  const judge = () => async (): Promise<IsolatedOutcome<unknown>> => {
    judged += 1;
    await released;
    return { ok: true, reply: { verdicts: [{ id: 'job-page', kind: 'unexpected', criterion: null, reason: 'The header moved.' }] }, usage: null, model: null, startedAt: job.created_at, endedAt: job.created_at };
  };
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const runner = new Execution(config, (name) => resolveWorkspace(name, world.env.config), () => {}, '', {
    runner: { workspace: 'app', ticket: 'T-1' }, visual: { judge, tmpRoot: join(world.env.state, 'judgement-tmp') },
  });
  const loop = runJob(dir, runner, { pollMs: 10 });
  try {
    // The pickup captured, published and walked on: the job prepared, the runner advisory (its marker set) while the judgement pends.
    for (const deadline = Date.now() + 60_000; !(judged === 1 && runner.advisory && (await readFile(join(dir, 'runner-advisory'), 'utf8').catch(() => '')).startsWith(`${process.pid} `));) {
      assert.ok(Date.now() < deadline, `the runner never became advisory: ${JSON.stringify((await jobs.read('app', 'T-1'))?.error ?? (await jobs.read('app', 'T-1'))?.state)}`);
      await sleep(20);
    }
    const ready = (await jobs.read('app', 'T-1'))!;
    assert.deepEqual([ready.state, runner.idle, runner.advisory], ['ready_for_human_review', false, true]);
    const current = await currentVisualResult(jobs, ready);
    assert.ok(typeof current === 'object');
    const started = Date.now();
    const pushed = await world.execution.approve('app', 'T-1', false, { run: ready.created_at, commit: ready.prepared_commit! });
    assert.equal(pushed.state, 'pushed');
    assert.ok(Date.now() - started < 9_000, 'the push did not wait for the judgement');
    assert.equal(git(origin, 'rev-parse', `refs/heads/${BRANCH}`).trim(), ready.prepared_commit);
    // The judgement still pending: nothing published, the runner still advisory.
    assert.deepEqual([(await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')).includes('"visual_judgement"'), runner.advisory], [false, true]);
    release();
    await loop;
    // Published for the unchanged capture after the push; the job as the push left it.
    const events = (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"visual_judgement"')).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(events.map((event) => [event.attempt, event.sha256, event.verdicts]), [[current.result.attempt, current.sha256, [{ id: 'job-page', kind: 'unexpected', reason: 'The header moved.' }]]]);
    assert.equal((await jobs.read('app', 'T-1'))!.state, 'pushed');
  } finally {
    process.env.PATH = path;
    release();
    await runner.stop().catch(() => undefined);
  }
});

// SF-398: the whole run through sf serve and its runner (sf run: a runner-mode Execution), on the workflow engine with the
// paired screenshots inserted by the workspace's private overlay. Start's initial turn leaves no reply behind; the runner's
// capture publishes and its judgement (the SF_TEST_JUDGEMENT_WAIT hook) is held; the job is prepared and its runner left
// running for the advice alone; sf serve's approve settles at once and pushes; the judgement then publishes for the unchanged capture.
// The world of a whole run (named name): sf serve's settings with the held judgement (released by writing release), workspace
// app with its origin, a passing test command, the capture on main and the overlay inserting the paired screenshots; Task T-9
// with one [visual] criterion; for each of runs runs, the Implementer's turn and the MR text turn, and a clean review.
async function visualRunWorld(name: string, runs = 1): Promise<{ env: Env; repo: string; release: string; ticket: string }> {
  const release = join(temp, `${name}-judge`);
  const reply = { verdicts: [{ id: 'job-page', kind: 'expected', criterion: 'V1', reason: null }] };
  const env = await newEnv(name, { SF_TEST_JUDGEMENT_WAIT: release, SF_TEST_JUDGEMENT_REPLY: JSON.stringify(reply) });
  const repo = await newRepo(env, `${name}-repo`, true);
  // The workflow engine requires the tests check: a test command that passes.
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'true' } } }, env.config);
  // The capture the change carries (on main, so both the target and the change have it): one equal pair, one with its diff.
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 3]).copy(png);
  await mkdir(join(repo, 'fixtures'));
  await writeFile(join(repo, 'fixtures', 'eq.png'), png);
  await writeFile(join(repo, 'capture.sh'), CAPTURE_SCRIPT);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'capture');
  git(repo, 'push', '-q', 'origin', 'main');
  // The workspace's private overlay: the paired screenshots after the last review.
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), [
    'schema_version: 1', 'extends: classic', 'bindings:', '  actions:', '    visual: {executor: command, handler: visual, settings: {on_unavailable: evidence}}',
    '  commands:', '    visual: {shell: "sh capture.sh"}', 'insert_after:', '  - after: last_review',
    '    step: {id: visual, executor: command, action: visual, command: visual, timeout_ms: 60000, lock: null, ports: []}', '',
  ].join('\n'));
  // The Task with one [visual] criterion, approved before the claim; the Implementer's turn and the MR text turn; a clean review.
  const ticket = 'T-9';
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket,
    `---\nticket: ${ticket}\ntitle: Greet the reader\nbase: main\n---\n\n# ${ticket}: Greet the reader\n\nChange the README.\n\n## Acceptance\n\n- [visual] The job page shows the greeting.\n`, new JobStore(env.state));
  const turns = [{ write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' }, { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Greet the reader`) }, text: 'prepared' }];
  await script(env, Array.from({ length: runs }, () => turns).flat());
  await reviewScript(env, Array.from({ length: runs }, () => ({ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } })));
  // The fake bubblewrap hides nothing: the capture's own mounts are another test's matter (test/workflow-visual.test.ts).
  await writeFile(join(env.home, 'fake-bwrap.json'), JSON.stringify({ open: true }));
  return { env, repo, release, ticket };
}

// Starts the world's ticket, its Task approved first; resolves once the job is prepared and its runner advisory (marker set).
async function preparedRun(env: Env, served: Awaited<ReturnType<typeof serve>>, ticket: string): Promise<{ jobs: JobStore; dir: string; job: Job }> {
  const approved = await runCli(env, ['plan', 'approve', 'app', ticket]);
  assert.equal(approved.code, 0, approved.stderr);
  const started = await runCli(env, ['start', 'app', ticket]);
  assert.equal(started.code, 0, started.stderr);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', ticket);
  await waitFor(served, ticket, 'ready_for_human_review', 1);
  for (const deadline = Date.now() + 20_000; !(await readFile(join(dir, 'runner-advisory'), 'utf8').catch(() => '')).includes(' ');) {
    assert.ok(Date.now() < deadline, 'the runner never marked itself advisory');
    await sleep(50);
  }
  return { jobs, dir, job: (await jobs.read('app', ticket))! };
}

test('SF-398 the whole run: Start\'s initial turn leaves no reply; the runner captures and holds its judgement; sf serve approves and pushes while it pends; it then publishes for the unchanged capture', async () => {
  const { env, release, ticket } = await visualRunWorld('mr-visual-run');
  const served = await serve(env);
  try {
    const { jobs, dir, job } = await preparedRun(env, served, ticket);
    // The initial turn's request was taken and answered by the job's state alone: no reply left behind.
    assert.deepEqual(await readdir(join(dir, 'replies')).catch(() => []), []);
    // The capture published with its difference; the judgement held, the runner still there for it alone.
    const prepared = job.prepared_commit!;
    const current = await currentVisualResult(jobs, job);
    assert.ok(typeof current === 'object', 'a published capture');
    assert.equal((current.result.visual?.cases ?? []).filter((entry) => entry.status === 'different').length, 1);
    const hasJudgement = async (): Promise<boolean> => (await readFile(jobs.eventsPath('app', ticket), 'utf8')).includes('"visual_judgement"');
    assert.equal(await hasJudgement(), false);
    // sf serve's approve: settled at once (the runner left running), pushed.
    const started = Date.now();
    const pushed = await runCli(env, ['approve', 'app', ticket, '--commit', prepared]);
    assert.equal(pushed.code, 0, pushed.stderr);
    assert.equal((await jobs.read('app', ticket))!.state, 'pushed');
    assert.ok(Date.now() - started < 9_000, 'the push did not wait for the judgement');
    assert.equal(git(join(temp, 'mr-visual-run-repo-origin.git'), 'rev-parse', `refs/heads/${job.branch}`).trim(), prepared);
    assert.equal(await hasJudgement(), false);
    // The judgement released: published for the unchanged capture; the job as the push left it.
    await writeFile(release, '');
    for (const deadline = Date.now() + 20_000; !(await hasJudgement());) {
      assert.ok(Date.now() < deadline, 'the judgement never published');
      await sleep(50);
    }
    const events = (await readFile(jobs.eventsPath('app', ticket), 'utf8')).split('\n').filter((line) => line.includes('"visual_judgement"')).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(events.map((event) => [event.attempt, event.sha256, event.verdicts]), [[current.result.attempt, current.sha256, [{ id: 'job-page', kind: 'expected', criterion: 'V1' }]]]);
    assert.equal((await jobs.read('app', ticket))!.state, 'pushed');
  } finally {
    await writeFile(release, '').catch(() => undefined);
    await stop(served);
  }
});

// SF-398: a Start of the ticket that its claim refuses (here the overlay no longer valid) while the pushed run's judgement
// pends: the old runner is stopped only once a claim is validated, so it and its advice live on and publish.
test('SF-398 a refused Start while the pushed run\'s judgement pends: the old runner and its judgement live on, which then publishes for the unchanged capture', async () => {
  const { env, release, ticket } = await visualRunWorld('mr-visual-refused', 2);
  const served = await serve(env);
  try {
    const first = await preparedRun(env, served, ticket);
    const current = await currentVisualResult(first.jobs, first.job);
    assert.ok(typeof current === 'object', 'a published capture');
    const pushed = await runCli(env, ['approve', 'app', ticket, '--commit', first.job.prepared_commit!]);
    assert.equal(pushed.code, 0, pushed.stderr);
    const old = (await liveOwner(lockPath(first.dir)))!;
    // The overlay broken: the new claim's snapshot does not validate, and the Start is refused.
    await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps: [\n');
    const refusedStart = await runCli(env, ['start', 'app', ticket]);
    assert.notEqual(refusedStart.code, 0);
    // Refused at the claim's snapshot, inside the claim (after the point where the old runner used to be stopped).
    assert.match(refusedStart.stderr, /workflows\/app\.yaml.*Invalid YAML/u);
    // The old runner still there with its advisory marker, the job as the push left it.
    assert.equal(await liveOwner(lockPath(first.dir)), old);
    assert.ok((await readFile(join(first.dir, 'runner-advisory'), 'utf8')).startsWith(`${old} `));
    assert.deepEqual([(await first.jobs.read('app', ticket))!.state, (await first.jobs.read('app', ticket))!.created_at], ['pushed', first.job.created_at]);
    // Its judgement released: published for the unchanged capture.
    await writeFile(release, '');
    for (const deadline = Date.now() + 20_000; !(await readFile(first.jobs.eventsPath('app', ticket), 'utf8')).includes('"visual_judgement"');) {
      assert.ok(Date.now() < deadline, 'the judgement never published');
      await sleep(50);
    }
    const events = (await readFile(first.jobs.eventsPath('app', ticket), 'utf8')).split('\n').filter((line) => line.includes('"visual_judgement"')).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(events.map((event) => [event.created_at, event.attempt, event.sha256]), [[first.job.created_at, current.result.attempt, current.sha256]]);
  } finally {
    await writeFile(release, '').catch(() => undefined);
    await stop(served);
  }
});

// SF-398: a new run of the ticket while the pushed run's judgement still pends. Start stops the old run's runner (its
// judgement cancelled and drained) before it archives the folder and claims it again; the new run's initial turn runs in a
// runner of its own, under its own lock, and the old run's advice never reaches the new run's log.
test('SF-398 a new run of the ticket while the pushed run\'s judgement pends: the old runner is stopped first; the new initial turn runs under its own lock', async () => {
  const { env, repo, release, ticket } = await visualRunWorld('mr-visual-rerun', 2);
  const served = await serve(env);
  try {
    const first = await preparedRun(env, served, ticket);
    const pushed = await runCli(env, ['approve', 'app', ticket, '--commit', first.job.prepared_commit!]);
    assert.equal(pushed.code, 0, pushed.stderr);
    // The pushed run's runner left running for its pending judgement alone.
    const old = (await liveOwner(lockPath(first.dir)))!;
    assert.notEqual(old, undefined);
    // A new run: the Task's title changed (a new branch), approved again, started again.
    await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket,
      `---\nticket: ${ticket}\ntitle: Greet the reader again\nbase: main\n---\n\n# ${ticket}: Greet the reader again\n\nChange the README.\n\n## Acceptance\n\n- [visual] The job page shows the greeting.\n`, new JobStore(env.state));
    const second = await preparedRun(env, served, ticket);
    // The old runner gone, its judgement never published here; the new run's initial turn ran (the job prepared) under its own lock.
    assert.notEqual(second.job.created_at, first.job.created_at);
    assert.throws(() => process.kill(old, 0));
    const owner = await liveOwner(lockPath(second.dir));
    assert.ok(owner !== undefined && owner !== old, `the new run's own runner holds its lock (${String(owner)})`);
    assert.ok((await readFile(second.jobs.eventsPath('app', ticket), 'utf8')).includes('"visual_capture"'));
    assert.equal((await readFile(second.jobs.eventsPath('app', ticket), 'utf8')).includes('"visual_judgement"'), false);
  } finally {
    await writeFile(release, '').catch(() => undefined);
    await stop(served);
  }
});

test('SF-080 approve refuses while mr.md fails the rules or is not the prepared commit\'s message; a valid save clears it and the pushed commit carries the saved text', async () => {
  const world = await mrWorld('mr-approve-check');
  const { execution, jobs, repo, origin } = world;
  // The user's text kept at a new Clean that committed the factory's: not the commit's message.
  await jobs.writeMrFactoryText('app', 'T-1', mrText(TITLE));
  await jobs.writeMrText('app', 'T-1', `${EDIT_TITLE}\n\n${EDIT_BODY}\n`);
  const approve = async (): ReturnType<Execution['approve']> => execution.approve('app', 'T-1', false, await approvalOf(world));
  const differs = await refusal(approve());
  assert.deepEqual(differs, { code: 'mr_text_invalid', message: `The MR text differs from the message of the prepared commit ${world.prepared.slice(0, 12)}, which the push would carry: save the text or reset it on the Merge request screen.` });
  let view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual([view.commit, view.commit_differs, view.edited], [mrMessage(mrText(TITLE)), true, true]);
  await jobs.writeMrText('app', 'T-1', `${EDIT_TITLE}\n\n## What\nOnly this.\n`);
  const invalid = await refusal(approve());
  assert.equal(invalid.code, 'mr_text_invalid');
  assert.match(invalid.message, /^The MR text is invalid: it lacks the heading\(s\) ## Why, /);
  view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual(view.problems.map((problem) => problem.message), ['## Why', '## How', '## Why the change', '## Special things to note', '## Change outline', '## Testing', '## Checklist'].map((heading) => `Missing heading: ${heading}.`));
  assert.equal(git(origin, 'branch', '--list', BRANCH), '');

  // A text of a job prepared while the factory's notes went into it: refused, naming the lines of
  // the description to delete; nothing is pushed.
  await jobs.writeMrText('app', 'T-1', mrText(TITLE).replace('- None.\n', '- None.\n### Review findings not fixed\n- R5 [minor] Rename the helper\n- R6 [nit] Shorter comment\n\n'));
  const notes = 'it holds the factory\'s notes, which never go into the MR text; delete these lines of the description: 11-13 ("### Review findings not fixed" and the 2 lines under it)';
  assert.deepEqual(await refusal(approve()), { code: 'mr_text_invalid', message: `The MR text is invalid: ${notes}. Save a valid text, or reset it to the factory's, on the Merge request screen.` });
  view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual(view.problems, [{ field: 'body', message: `Not for the reviewers: ${notes}.` }]);
  assert.equal(git(origin, 'branch', '--list', BRANCH), '');
  // The user deletes exactly those lines of the Description field and saves; approve pushes.
  const description = view.body.split('\n');
  assert.deepEqual(description.splice(10, 3), ['### Review findings not fixed', '- R5 [minor] Rename the helper', '- R6 [nit] Shorter comment']);
  await execution.saveMr('app', 'T-1', { title: EDIT_TITLE, body: description.join('\n') });
  const pushed = await approve();
  assert.deepEqual([pushed.state, pushed.title], ['pushed', EDIT_TITLE]);
  const commit = git(origin, 'cat-file', 'commit', `refs/heads/${BRANCH}`);
  assert.equal(commit.slice(commit.indexOf('\n\n') + 2), (await jobs.readMrText('app', 'T-1'))!);
  view = (await execution.mergeRequestView('app', 'T-1'))!;
  assert.deepEqual([view.pushed, view.editable, view.branch_editable, typeof view.pushed_at], [true, false, false, 'string']);
  assert.match(view.readonly_reason!, /^Pushed at \d\d:\d\d\. The MR text is read-only now\.$/);
  assert.equal(git(repo, 'rev-parse', BRANCH).trim(), (await jobs.read('app', 'T-1'))!.prepared_commit);
});

// The registry with the workspace's own hand-over setting (SF-083), read again at each ready.
const handoff = (env: Env, repo: string, mode: 'checkout' | 'off'): Promise<void> => saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', handoff: mode } } }, env.config);

test('SF-080 a new Clean after an edit keeps the user\'s text as mr.md and in the commit (and the hand-over\'s template), the new factory text as mr-factory.md with factory_new; an invalid user text commits the factory\'s and approve refuses; without an edit mr-factory.md goes; a handed-over push of the user\'s own commit is not checked', async () => {
  const env = await newEnv('mr-new-clean');
  const repo = await newRepo(env, 'mr-new-clean-repo', true);
  const origin = join(temp, 'mr-new-clean-repo-origin.git');
  await putTask(env, repo, 'T-1', 'Change README');
  const factory = (n: number): string => mrText(`feat(T-1): Change the README, take ${n}`);
  const turns = [1, 2, 3, 4].flatMap((n) => [
    { write: { 'README.md': `hello ${n}\n` }, text: `iteration ${n}` },
    { write: { '.software-factory/T-1.mr.md': factory(n) }, text: 'MR text' },
  ]);
  await script(env, turns);
  const served = await serve(env);
  const jobs = new JobStore(env.state);
  const branch = 'T-1-change-readme';
  const user = `${EDIT_TITLE}\n\n${EDIT_BODY}\n`;
  // mr.md and mr-factory.md; each Clean puts the run of the tests under Testing in both.
  const texts = async (): Promise<Array<string | undefined>> => [await jobs.readMrText('app', 'T-1'), await jobs.readMrFactoryText('app', 'T-1')].map((text) => text && seconds(text));
  const view = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1/mr-view', served.dashboard))).body);
  const again = async (iteration: number, state = 'ready_for_human_review'): Promise<void> => {
    await runCli(env, ['say', 'app', 'T-1', 'one', 'more', 'change']);
    await waitFor(served, 'T-1', 'awaiting_review', iteration);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', state, iteration);
  };
  const actions = async (): Promise<unknown[]> => (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((record) => record.type === 'mr_edited').map((record) => record.action);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const saved = await act(served.dashboard!, 'api/jobs/app/T-1/mr-save', { title: EDIT_TITLE, body: EDIT_BODY });
    assert.equal(saved.status, 200, saved.body);

    // Clean 2, handed over: the user's text stays, the commit and the checkout's template carry it.
    await handoff(env, repo, 'checkout');
    await again(2, 'handed_over');
    assert.deepEqual(await texts(), [withPassedTests(user), withPassedTests(factory(2))]);
    const job = (await jobs.read('app', 'T-1'))!;
    assert.equal(seconds(git(repo, 'log', '-1', '--format=%B', job.handover!.saved)), `${withPassedTests(user)}\n`);
    assert.equal(seconds(await readFile(await commitMessagePath(repo, 'T-1'), 'utf8')), withPassedTests(user).trimEnd());
    assert.deepEqual(await actions(), ['saved', 'factory_new']);
    let shown = await view();
    assert.deepEqual([shown.edited, typeof shown.factory_new_at, shown.factory.title, shown.commit_differs, shown.editable], [true, 'string', 'feat(T-1): Change the README, take 2', false, false]);
    assert.match(describeEvent(JSON.stringify({ ts: 'x', iteration: 2, type: 'mr_edited', action: 'factory_new' }))!.lines[0]!, /Clean wrote a new MR text; yours is kept\. Use the factory's text on the Merge request screen\.$/);
    const back = await runCli(env, ['takeback', 'app', 'T-1']);
    assert.equal(back.code, 0, back.stderr);
    await handoff(env, repo, 'off');

    // Clean 3 with a user text that fails the rules (written by hand): the factory's text is committed, mr.md kept; approve refuses.
    const invalid = `${EDIT_TITLE}\n\n## What\nOnly this.\n`;
    await jobs.writeMrText('app', 'T-1', invalid);
    await again(3);
    assert.deepEqual(await texts(), [invalid, withPassedTests(factory(3))]);
    assert.equal(seconds(git(repo, 'log', '-1', '--format=%B', branch)), `${messageText(mrMessage(withPassedTests(factory(3))))}\n`);
    shown = await view();
    assert.deepEqual([shown.commit_differs, shown.commit.title, shown.problems.length > 0, shown.editable], [true, 'feat(T-1): Change the README, take 3', true, true]);
    const refused = await approveCli(env);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /^sf: The MR text is invalid: it lacks the heading\(s\) ## Why, /m);

    // Reset, then Clean 4 without an edit: mr.md is the factory's, mr-factory.md goes, edited is false.
    const reset = await act(served.dashboard!, 'api/jobs/app/T-1/mr-reset', {});
    assert.equal(reset.status, 200, reset.body);
    await handoff(env, repo, 'checkout');
    await again(4, 'handed_over');
    assert.deepEqual(await texts(), [withPassedTests(factory(4)), undefined]);
    shown = await view();
    assert.deepEqual([shown.edited, shown.factory_new_at, shown.editable, shown.readonly_reason], [false, null, false, 'The branch is in your checkout. Take it back to edit the MR text.']);
    assert.deepEqual(await actions(), ['saved', 'factory_new', 'factory_new', 'reset']);

    // The user commits in the checkout and approves: their own commit is pushed, the MR text not checked against it.
    await jobs.writeMrText('app', 'T-1', invalid);
    git(repo, 'commit', '-q', '-a', '-m', 'feat(T-1): my own commit');
    const pushed = await approveCli(env, git(repo, 'rev-parse', 'HEAD').trim());
    assert.equal(pushed.code, 0, pushed.stderr);
    assert.equal(git(origin, 'log', '-1', '--format=%s', branch).trim(), 'feat(T-1): my own commit');
    assert.equal((await jobs.read('app', 'T-1'))!.state, 'pushed');
  } finally {
    await stop(served);
  }
});

const approveCli = async (env: Env, commit?: string): Promise<{ code: number | null; stdout: string; stderr: string }> => runCli(env, ['approve', 'app', 'T-1', ...await approving(env, 'T-1', commit)]);

// The merge_request events of the job's log.
async function mrEventsOf(jobs: JobStore): Promise<Array<Record<string, unknown>>> {
  return (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'merge_request');
}

const keyOf = (r: { method: string; path: string }): string => `${r.method} ${r.path.split('?')[0]}`;

test('sf mr merge (GitHub): the host merge time comes from the one status read after the PUT, kept verbatim in job.json and the merged event, whose ts is when the merge returned, before that read', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const env = await newEnv('mr-time-github');
  await envFile(env, [`SF_GITHUB_TOKEN=${TOKEN}`, `SF_GITHUB_API=${fake.url}`]);
  const { jobs } = await pushedJob(env, 'mr-time-github-repo', 'git@github.com:acme/app.git');
  const { served } = await serveLogged(env);
  try {
    assert.equal((await runCli(env, ['mr', 'create', 'app', 'T-1'])).code, 0);
    const time = '2026-11-04T12:00:00.25+01:00';
    // The status read before the PUT sees the open pull request; the one after it answers the time, 300 ms late.
    fake.hold.push(
      { match: /^PUT /, run: async () => { fake.statusTime = { merged_at: time }; } },
      { match: /^GET \/repos\/acme\/app\/pulls\/1$/, after: /^PUT /, run: () => sleep(300) },
    );
    const merged = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
    assert.equal(merged.code, 0, merged.stdout + merged.stderr);
    const put = fake.requests.findIndex((r) => r.method === 'PUT');
    assert.deepEqual(fake.requests.slice(put).map(keyOf), ['PUT /repos/acme/app/pulls/1/merge', 'GET /repos/acme/app/pulls/1', 'DELETE /repos/acme/app/git/refs/heads/T-1-change-readme']);
    assert.equal((await jobs.read('app', 'T-1'))!.mr?.merged_at, time);
    const event = (await mrEventsOf(jobs)).find((entry) => entry.action === 'merged')!;
    assert.equal(event.merged_at, time);
    assert.ok(Date.parse(event.ts as string) <= fake.requests[put + 1]!.at, `${String(event.ts)} after the fallback read`);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('sf mr merge (GitLab): a valid reply time wins over the status time with no read after the PUT; a missing or malformed one asks the status once; a failed read leaves the time unknown and the branch is still deleted', async () => {
  const fake = await startFakeForge('gitlab', 'group/app');
  const env = await newEnv('mr-time-gitlab');
  await envFile(env, [`SF_GITLAB_TOKEN=${GL_TOKEN}`, `SF_GITLAB_URL=${fake.url}/api/v4`]);
  const { jobs } = await pushedJob(env, 'mr-time-gitlab-repo', `${fake.url}/group/app.git`);
  const { served } = await serveLogged(env);
  const statusTime = '2026-11-04T06:00:00Z';
  const cases: Array<{ reply: { merged_at?: unknown }; reads: number; fail?: boolean; expected: string | undefined }> = [
    { reply: { merged_at: '2026-11-04T12:00:00+05:30' }, reads: 0, expected: '2026-11-04T12:00:00+05:30' },
    { reply: {}, reads: 1, expected: statusTime },
    { reply: { merged_at: null }, reads: 1, expected: statusTime },
    { reply: { merged_at: '2026-11-04T25:00:00Z' }, reads: 1, expected: statusTime },
    { reply: { merged_at: '2026-11-04T12:00:00' }, reads: 1, expected: statusTime },
    { reply: {}, reads: 1, fail: true, expected: undefined },
  ];
  try {
    for (const [index, { reply, reads, fail, expected }] of cases.entries()) {
      const number = index + 1;
      const branch = `T-1-branch-${number}`;
      fake.mrs.push({ number, branch, base: 'main', title: 'MR', body: '', state: 'open', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null });
      const url = `${fake.url}/group/app/-/merge_requests/${number}`;
      await jobs.write({ ...(await jobs.read('app', 'T-1'))!, branch, mr: { host: 'gitlab', number, url, state: 'open' } });
      fake.mergeReplyTime = reply;
      fake.statusTime = { merged_at: statusTime };
      if (fail === true) {
        // Armed by this merge's PUT: the read after it fails.
        fake.hold.push({ match: /^PUT /, run: async () => { fake.fail.push({ match: /^GET .*\/merge_requests\/\d+$/, status: 500, body: { message: 'boom' } }); } });
      }
      const from = fake.requests.length;
      const merged = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
      assert.equal(merged.code, 0, merged.stdout + merged.stderr);
      assert.match(merged.stdout, new RegExp(`\\nremote branch: ${branch} deleted\\n$`), String(index));
      const after = fake.requests.slice(from).map(keyOf);
      const put = after.findIndex((key) => key.startsWith('PUT '));
      assert.deepEqual(after.slice(put + 1), [
        ...Array.from({ length: reads }, () => `GET /api/v4/projects/group%2Fapp/merge_requests/${number}`), `DELETE /api/v4/projects/group%2Fapp/repository/branches/${branch}`,
      ], String(index));
      const mr = (await jobs.read('app', 'T-1'))!.mr!;
      assert.deepEqual([mr.state, mr.merged_at], ['merged', expected], String(index));
      const event = (await mrEventsOf(jobs)).filter((entry) => entry.action === 'merged').at(-1)!;
      assert.deepEqual([event.number, event.merged_at], [number, expected], String(index));
    }
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('sf mr status: a merge on the host is recorded with its time and one updated event; a merged record gains a missing time without an event; the first time stays; a stale reply for a replaced run or merge request writes nothing', async () => {
  const fake = await startFakeForge('gitlab', 'group/app');
  const env = await newEnv('mr-time-status');
  await envFile(env, [`SF_GITLAB_TOKEN=${GL_TOKEN}`, `SF_GITLAB_URL=${fake.url}/api/v4`]);
  const { jobs } = await pushedJob(env, 'mr-time-status-repo', `${fake.url}/group/app.git`);
  const { served } = await serveLogged(env);
  const read = async (): Promise<Job> => (await jobs.read('app', 'T-1'))!;
  try {
    assert.equal((await runCli(env, ['mr', 'create', 'app', 'T-1'])).code, 0);
    const url = `${fake.url}/group/app/-/merge_requests/1`;
    // Merged on the host by hand.
    Object.assign(fake.mrs[0]!, { state: 'merged', merged_at: '2026-11-04T09:30:00-02:00', merge_commit: 'f'.repeat(40) });
    const external = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.equal(external.code, 0, external.stderr);
    assert.deepEqual((await read()).mr, { host: 'gitlab', number: 1, url, state: 'merged', merge_commit: 'f'.repeat(40), merged_at: '2026-11-04T09:30:00-02:00' });
    assert.deepEqual((await mrEventsOf(jobs)).map((event) => [event.action, event.mr_state, event.merged_at]), [['created', 'open', undefined], ['updated', 'merged', '2026-11-04T09:30:00-02:00']]);
    // Again, with another time on the host: the first stays, no second landing.
    fake.statusTime = { merged_at: '2026-11-05T09:30:00Z' };
    assert.equal((await runCli(env, ['mr', 'status', 'app', 'T-1'])).code, 0);
    assert.equal((await read()).mr?.merged_at, '2026-11-04T09:30:00-02:00');
    assert.equal((await mrEventsOf(jobs)).length, 2);

    // A merged record without a time (an older job.json): filled, no event; refreshed again, nothing new.
    const { merged_at: _dropped, ...legacy } = (await read()).mr!;
    await jobs.write({ ...(await read()), mr: legacy });
    assert.equal((await runCli(env, ['mr', 'status', 'app', 'T-1'])).code, 0);
    assert.equal((await read()).mr?.merged_at, '2026-11-05T09:30:00Z');
    assert.equal((await runCli(env, ['mr', 'status', 'app', 'T-1'])).code, 0);
    assert.equal((await mrEventsOf(jobs)).length, 2);
    // A malformed host time fills nothing.
    await jobs.write({ ...(await read()), mr: legacy });
    fake.statusTime = { merged_at: '2026-11-05 09:30:00Z' };
    assert.equal((await runCli(env, ['mr', 'status', 'app', 'T-1'])).code, 0);
    assert.deepEqual((await read()).mr, legacy);

    // A record of another repository's URL (the origin moved): the host's merged #1 is not it; nothing changes, the reply is left out.
    const moved = { host: 'gitlab' as const, number: 1, url: `${fake.url}/group/other/-/merge_requests/1`, state: 'open' as const };
    await jobs.write({ ...(await read()), mr: moved });
    const before = (await mrEventsOf(jobs)).length;
    const other = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.equal(other.code, 0, other.stderr);
    assert.doesNotMatch(other.stdout, /merge request: #1/);
    assert.deepEqual((await read()).mr, moved);
    assert.equal((await mrEventsOf(jobs)).length, before);

    // Stale replies: the job's run, or its merge request, replaced while the host answered.
    fake.statusTime = { merged_at: '2026-11-06T09:30:00Z' };
    const open = { host: 'gitlab' as const, number: 1, url, state: 'open' as const };
    for (const replace of [
      (job: Job): Job => ({ ...job, created_at: '2026-11-05T10:00:00.000Z' }),
      (job: Job): Job => ({ ...job, mr: { ...open, number: 2, url: `${fake.url}/group/app/-/merge_requests/2` } }),
      (job: Job): Job => ({ ...job, mr: { ...open, url: `${fake.url}/group/app/-/merge_requests/1/other` } }),
    ]) {
      await jobs.write({ ...(await read()), created_at: '2026-11-04T10:00:00.000Z', mr: open });
      const events = (await mrEventsOf(jobs)).length;
      let replaced: Job | undefined;
      fake.hold.push({ match: /^GET .*\/merge_requests\/1$/, run: async () => { replaced = replace(await read()); await jobs.write(replaced); } });
      const stale = await runCli(env, ['mr', 'status', 'app', 'T-1']);
      assert.equal(stale.code, 0, stale.stderr);
      assert.doesNotMatch(stale.stdout, /merge request: #1/);
      assert.deepEqual((await read()).mr, replaced!.mr);
      assert.equal((await read()).created_at, replaced!.created_at);
      assert.equal((await mrEventsOf(jobs)).length, events);
    }
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('sf mr status by branch: a merge between the list and the status is recorded merged with its time and one found event; a reply after the run was replaced records nothing', async () => {
  const fake = await startFakeForge('gitlab', 'group/app');
  const env = await newEnv('mr-time-found');
  await envFile(env, [`SF_GITLAB_TOKEN=${GL_TOKEN}`, `SF_GITLAB_URL=${fake.url}/api/v4`]);
  const { jobs } = await pushedJob(env, 'mr-time-found-repo', `${fake.url}/group/app.git`, { state: 'handed_over' });
  const { served } = await serveLogged(env);
  try {
    fake.mrs.push({ number: 3, branch: 'T-1-change-readme', base: 'main', title: 'MR 3', body: '', state: 'open', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null });
    // A reply that comes after the run was replaced: nothing recorded, no status shown.
    fake.hold.push({ match: /^GET .*\/merge_requests\/3$/, run: async () => { await jobs.write({ ...(await jobs.read('app', 'T-1'))!, created_at: '2026-11-05T10:00:00.000Z' }); } });
    const stale = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.equal(stale.code, 0, stale.stderr);
    assert.doesNotMatch(stale.stdout, /merge request: #3/);
    assert.equal((await jobs.read('app', 'T-1'))!.mr, null);
    assert.deepEqual(await mrEventsOf(jobs), []);

    // Merged on the host between the list and the status read.
    fake.hold.push({ match: /^GET .*\/merge_requests\/3$/, run: async () => { Object.assign(fake.mrs[0]!, { state: 'merged', merged_at: '2026-11-05T11:00:00.000+00:00' }); } });
    const raced = await runCli(env, ['mr', 'status', 'app', 'T-1']);
    assert.equal(raced.code, 0, raced.stderr);
    const url = `${fake.url}/group/app/-/merge_requests/3`;
    assert.deepEqual((await jobs.read('app', 'T-1'))!.mr, { host: 'gitlab', number: 3, url, state: 'merged', merged_at: '2026-11-05T11:00:00.000+00:00' });
    assert.deepEqual((await mrEventsOf(jobs)).map(({ ts: _ts, iteration: _iteration, ...event }) => event), [
      { type: 'merge_request', action: 'found', host: 'gitlab', number: 3, url, mr_state: 'merged', merged_at: '2026-11-05T11:00:00.000+00:00' },
    ]);
    // Refreshed again: no second landing.
    assert.equal((await runCli(env, ['mr', 'status', 'app', 'T-1'])).code, 0);
    assert.equal((await mrEventsOf(jobs)).length, 1);
  } finally {
    await stop(served);
    await fake.close();
  }
});

// ---------- SF-378: the delivery results of MR preparation and the push ----------

// The MR text step in-process: a session that records what it is sent, the job's worktree as the
// draft's place, the job store as the results' place. The job is on the workflow engine, its frozen
// step for the text without a form of its own; a test of another form freezes its own steps over it.
async function mrTextWorld(name: string, admit?: MrTextStepPorts['admit']): Promise<{ env: Env; jobs: JobStore; step: MrTextStep; live: Live; sent: string[]; job: Job; draft: (text: string | undefined) => Promise<void> }> {
  const env = await newEnv(name);
  const jobs = new JobStore(env.state);
  const cwd = join(env.state, 'worktree');
  await mkdir(join(cwd, '.software-factory'), { recursive: true });
  const job: Job = {
    workspace: 'app', ticket: 'T-1', branch: BRANCH, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: 'b'.repeat(40), target_commit: 'a'.repeat(40), worktree: cwd,
    prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'preparing_mr', iteration: 1, session_id: null, mr: null,
    created_at: '2026-11-04T10:00:00.000Z', updated_at: '2026-11-04T10:05:00.000Z', engine: 'workflow',
  };
  await jobs.write(job);
  await freeze(jobs.dir('app', 'T-1'), [{ id: 'words' }]);
  const sent: string[] = [];
  const session = { send: (prompt: string) => void sent.push(prompt), busy: false } as unknown as ImplementerSession;
  const workspace = { name: 'app' } as Workspace;
  const live: Live = { workspace, session, cwd };
  // The prompts quote the Handbook's Git rules and MR template: the real one.
  const handbook = (await loadHandbook(fileURLToPath(new URL('../../HANDBOOK.md', import.meta.url)))).text;
  const ports = { store: { jobs }, sessions: { live: new Map([['app/T-1', live]]) }, settings: { handbook }, session: () => session, ...(admit === undefined ? {} : { admit }) } as unknown as MrTextStepPorts;
  // The step reads its form from this run; a job off the workflow engine has none.
  assert.deepEqual((await frozenRun(ports, job))?.steps.map((each) => [each.step.id, each.handler]), [['words', 'mr_text'], ['commit', 'commit']]);
  const draft = async (text: string | undefined): Promise<void> => {
    const path = join(cwd, '.software-factory', 'T-1.mr.md');
    await (text === undefined ? rm(path, { force: true }) : writeFile(path, text));
  };
  return { env, jobs, step: new MrTextStep(ports), live, sent, job, draft };
}

test('the MR text turn names the target of the job it is launched with, read again by the test step after the turn was fixed; the turn\'s own only for a job without one', async () => {
  const { step, live, sent, job } = await mrTextWorld('mr-text-target');
  const [older, newer] = ['a'.repeat(40), 'c'.repeat(40)];
  const turn = { targetRef: 'origin/main', targetCommit: older, attempt: 1, previousError: undefined };
  await step.launch({ ...job, target_commit: newer }, live.workspace, turn);
  await step.launch({ ...job, target_commit: null }, live.workspace, turn);
  assert.deepEqual(sent.map((prompt) => [prompt.includes(older.slice(0, 12)), prompt.includes(newer.slice(0, 12))]), [[false, true], [true, false]]);
});

test('budget fuse: a guard rewrite the workflow budget refuses (its first draft reached the cap) sends no new MR text turn; the draft is settled once and the job keeps the rewrite\'s count', async () => {
  const admitted: Job[] = [];
  const { jobs, step, live, sent, job, draft } = await mrTextWorld('mr-text-budget', async (current) => (admitted.push(current), false));
  const terms: GuardTerm[] = [{ kind: 'name', text: 'Secretco', label: 'a workspace name', pattern: /Secretco/g }];
  await step.launch(job, live.workspace, { targetRef: 'origin/main', targetCommit: 'a'.repeat(40), attempt: 1, previousError: undefined });
  await draft(mrText(TITLE).replace('Changes the README.', 'Changes the README for Secretco.'));
  assert.equal((await step.validate(job, live, terms, false)).kind, 'rewrite');
  assert.deepEqual([sent.length, step.pending(job), admitted.map((each) => each.mr_attempts)], [1, false, [2]]);
  assert.deepEqual(await deliveryRows(jobs), [['mr_text', 1, 'fail', 'guard refused']]);
});

test('SF-378 the MR text step: each send one mr_text result, settled once before the resend or the commit: a valid draft passes, an invalid one fails, a guard hit fails and resends until the last turn refuses for the user; the user\'s saved text is chosen; a cancellation is a human stop once; a recreated job gets nothing and nothing is logged', async () => {
  const { jobs, step, live, sent, job, draft } = await mrTextWorld('mr-text-step');
  const turn = { targetRef: 'origin/main', targetCommit: 'a'.repeat(40), attempt: 1, previousError: undefined };
  await step.launch(job, live.workspace, turn);
  assert.deepEqual([sent.length, step.pending(job), live.mr], [1, true, { targetRef: 'origin/main' }]);
  await draft(mrText(TITLE));
  const valid = await step.validate(job, live, [], false);
  assert.deepEqual([valid.kind, valid.kind === 'valid' && valid.text, valid.kind === 'valid' && valid.usersOwn, step.pending(job)], ['valid', mrText(TITLE), false, false]);
  // No draft at all: invalid.
  await step.launch(job, live.workspace, turn);
  await draft(undefined);
  const missing = await step.validate(job, live, [], false);
  assert.deepEqual([missing.kind, missing.kind === 'invalid' && missing.code], ['invalid', 'mr_text_missing']);
  assert.deepEqual(await deliveryRows(jobs), [['mr_text', 1, 'pass', null], ['mr_text', 1, 'fail', 'invalid draft']]);

  // A guard term in the Implementer's own line: each turn fails and resends, the last refuses.
  const terms: GuardTerm[] = [{ kind: 'name', text: 'Secretco', label: 'a workspace name', pattern: /Secretco/g }];
  await step.launch(job, live.workspace, turn);
  await draft(mrText(TITLE).replace('Changes the README.', 'Changes the README for Secretco.'));
  for (let turns = 0; turns < GUARD_MAX_MR_TURNS; turns += 1) {
    const before = sent.length;
    // Each idle reads the job as the resend wrote it.
    assert.equal((await step.validate((await jobs.read('app', 'T-1'))!, live, terms, false)).kind, 'rewrite');
    assert.deepEqual([sent.length - before, step.pending(job), live.mr?.guardTurns], [1, true, turns + 1]);
    assert.match(sent.at(-1)!, /The guard found text that must not be published/);
  }
  const refused = await step.validate((await jobs.read('app', 'T-1'))!, live, terms, false);
  assert.deepEqual([refused.kind, step.pending(job)], ['refused', false]);
  assert.equal((await jobs.read('app', 'T-1'))!.mr_attempts, 1 + GUARD_MAX_MR_TURNS);
  const guarded = (await deliveryRows(jobs)).slice(2);
  assert.deepEqual(guarded, [...Array.from({ length: GUARD_MAX_MR_TURNS }, () => ['mr_text', 1, 'fail', 'guard refused']), ['mr_text', 1, 'needs_human', 'guard refused']]);

  // The user's saved text (mr.md differs from mr-factory.md) is the text to commit.
  live.mr = { targetRef: 'origin/main' };
  const usersText = mrText('feat(T-1): Change the README for readers');
  await jobs.writeMrFactoryText('app', 'T-1', mrText(TITLE));
  await jobs.writeMrText('app', 'T-1', usersText);
  await step.launch(job, live.workspace, turn);
  await draft(mrText(TITLE));
  const edited = await step.validate(job, live, [], false);
  assert.deepEqual([edited.kind, edited.kind === 'valid' && edited.usersOwn, edited.kind === 'valid' && edited.text], ['valid', true, usersText]);

  // A cancellation (the session retires): one human stop, a second cancel adds nothing.
  await step.launch(job, live.workspace, turn);
  await step.cancel('app', 'T-1');
  await step.cancel('app', 'T-1');
  assert.deepEqual((await deliveryRows(jobs)).slice(-2), [['mr_text', 1, 'pass', null], ['mr_text', 1, 'needs_human', 'human stop']]);

  // A job recreated (or moved to another iteration) since the send: nothing written, nothing logged.
  const count = (await deliveryRows(jobs)).length;
  const logged: unknown[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    await step.launch(job, live.workspace, turn);
    await jobs.write({ ...job, created_at: '2026-11-05T10:00:00.000Z' });
    assert.equal((await step.validate(job, live, [], false)).kind, 'valid');
    await jobs.write({ ...job, iteration: 2 });
    await step.launch(job, live.workspace, turn);
    await step.cancel('app', 'T-1');
  } finally {
    console.error = error;
  }
  assert.deepEqual([(await deliveryRows(jobs)).length, logged], [count, []]);
});

test('SF-378 MR preparation e2e: a conflict at the commit is one needs_human result at its detection, whether the turn of its Fix then leaves the markers (the job stops) or resolves them (back to review); a first unreviewed change fails its commit and goes back to review; the next Clean passes; no push before approval', async () => {
  const env = await newEnv('mr-delivery-conflict');
  const repo = await newRepo(env, 'mr-delivery-conflict-repo', true);
  const origin = join(temp, 'mr-delivery-conflict-repo-origin.git');
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'MR text' },
    // The turn of the Fix Conflict changes nothing: the markers stay.
    { text: 'Could not resolve.' },
    // The message's turn resolves the file.
    { write: { 'README.md': 'hello world and upstream\n' }, text: '# Report: T-1, iteration 2\n\n## Done\nREADME.md: kept both changes.' },
    // The next Clean's MR text turn, with the MR text still in the worktree, writes a file no reviewer saw; the one after commits it.
    { write: { 'extra.txt': 'extra\n' }, text: 'MR text kept, with an extra file' },
    { text: 'MR text kept' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    // The target moves in the same line.
    const upstream = join(temp, 'mr-delivery-conflict-upstream');
    execFileSync('git', ['clone', '-q', origin, upstream]);
    await writeFile(join(upstream, 'README.md'), 'hello upstream\n');
    git(upstream, 'commit', '-q', '-am', 'upstream');
    git(upstream, 'push', '-q', 'origin', 'main');
    const jobs = new JobStore(env.state);

    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    assert.deepEqual((await waitFor(served, 'T-1', 'needs_human')).error, { code: 'mr_conflict', message: 'The change conflicts with origin/main: the merge had conflicts in README.md; conflict markers are left in README.md.' });
    assert.deepEqual(await deliveryRows(jobs), [['mr_text', 1, 'pass', null], ['commit', 1, 'needs_human', 'rebase conflict']]);
    // No reviewer sees the markers; the job's worktree stands on the target with them.
    assert.equal((await reviewLog(env)).length, 1);
    const said = await runCli(env, ['say', 'app', 'T-1', 'Keep both changes.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    // Still that one result of the conflict: the resolution writes none.
    assert.deepEqual(await deliveryRows(jobs), [['mr_text', 1, 'pass', null], ['commit', 1, 'needs_human', 'rebase conflict']]);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 3);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 3);
    assert.deepEqual(await deliveryRows(jobs), [
      ['mr_text', 1, 'pass', null], ['commit', 1, 'needs_human', 'rebase conflict'],
      ['mr_text', 2, 'pass', null], ['commit', 2, 'fail', 'unreviewed change'],
      ['mr_text', 3, 'pass', null], ['commit', 3, 'pass', null],
    ]);
    // How the branch came onto the target, as base_preparation events (a rebase, no landing): the conflict at Clean, nothing for
    // the Fix's turns, which work on the target already, nor for the unreviewed change, current at the last Clean.
    const preparations = (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"base_preparation"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>).map((event) => [event.iteration, event.method, event.state, event.landing_id, event.conflict_files]);
    assert.deepEqual(preparations, [
      [1, 'rebase', 'failed', null, ['README.md']],
      [3, 'rebase', 'current', null, []],
    ]);
    assert.equal(execFileSync('git', ['--git-dir', origin, 'branch', '--list', BRANCH], { encoding: 'utf8' }), '');
  } finally {
    await stop(served);
  }
});

// The fake Claude Code whose refused sign-in follows the assistant message Claude Code reports it with,
// which the factory reads as a hold of the turn.
async function signInClaude(name: string): Promise<string> {
  const path = join(temp, `${name}-claude.mjs`);
  await writeFile(path, `#!/usr/bin/env node
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const line = String(chunk);
  if (line.includes('"type":"result"') && line.includes('"api_error_status":401')) {
    const { session_id } = JSON.parse(line);
    write(JSON.stringify({ type: 'assistant', session_id, uuid: crypto.randomUUID(), parent_tool_use_id: null, error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: 'Please sign in.' }] } }) + '\\n');
  }
  return write(chunk, ...rest);
};
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`, { mode: 0o755 });
  return path;
}

// How the turn ends over the open rebase.
const TURN_ENDS = {
  ordinary: {},
  hold: { loginExpired: {} },
  limit: { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] },
} as const;

// The look for a rebase asks Git for the worktree's Git directory: while the file at mark exists, this Git
// ends that question with exit code 1 and no output, once or every time. Returns env's PATH with it first.
async function gitWithoutDir(name: string, env: Env, mark: string, times: 'once' | 'always'): Promise<string> {
  const bin = join(temp, `${name}-git`);
  await mkdir(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh
case "$*" in *'rev-parse --git-dir')
  if [ -e '${mark}' ]; then ${times === 'once' ? `rm '${mark}'; ` : ''}exit 1; fi;;
esac
exec '${real}' "$@"
`, { mode: 0o755 });
  return `${bin}${delimiter}${processEnv(env).PATH}`;
}

// The stop over an open rebase; when Git did not answer the look for it, in working and in both looks of
// MR preparation, the stop of a failure inside the factory.
const OPEN_REBASE = {
  code: 'mr_conflict',
  message: 'A rebase is in progress in the worktree of app/T-1. It was left as it is. Finish or abort it there, then tell the Implementer to go on.',
};
const NOT_PUBLISHED = { code: 'publish_failed', message: 'The Report and Patch could not be published.' };
const NO_GIT_DIR = { code: 'mr_failed', message: 'MR preparation failed inside the factory: git rev-parse failed: ' };

test('an open rebase stops an idle turn without publishing', { concurrency: 4 }, async (t) => {
  // Then the person aborts the rebase, or finishes it, and says to go on. unanswered: how often Git does not
  // answer the look for the rebase at the turn's end.
  interface Case { state: 'preparing_mr' | 'working'; end: keyof typeof TURN_ENDS; then: 'aborted' | 'finished'; unanswered?: 'once' | 'always'; error?: { code: string; message: string } }
  const cases: Case[] = [
    ...(['preparing_mr', 'working'] as const).flatMap((state): Case[] => [
      ...(['ordinary', 'hold', 'limit'] as const).map((end): Case => ({ state, end, then: 'aborted' })),
      { state, end: 'ordinary', then: 'finished' },
    ]),
    { state: 'working', end: 'ordinary', then: 'aborted', unanswered: 'once', error: NOT_PUBLISHED },
    { state: 'preparing_mr', end: 'ordinary', then: 'aborted', unanswered: 'once' },
    { state: 'preparing_mr', end: 'ordinary', then: 'aborted', unanswered: 'always', error: NO_GIT_DIR },
  ];
  await Promise.all(cases.map(({ state, end, then, unanswered, error = OPEN_REBASE }, index) => t.test(`${state}, ${end}, then ${then}${unanswered === undefined ? '' : `, the look for the rebase unanswered ${unanswered}`}`, async () => {
    const name = `rebase-${index}`; // short: the socket's path has a limit
    const env = await newEnv(name, { SF_CLAUDE: await signInClaude(name) });
    const noGitDir = join(env.home, 'no-git-dir');
    if (unanswered !== undefined) env.extra = { ...env.extra, PATH: await gitWithoutDir(name, env, noGitDir, unanswered) };
    const repo = await newRepo(env, `${name}-repo`, true);
    await putTask(env, repo, 'T-1', 'Change README');
    const base = git(repo, 'rev-parse', 'origin/main').trim();
    const idle = { startFile: 'idle-started', waitFile: 'idle-go', ...TURN_ENDS[end] };
    const next = { write: { 'extra.txt': 'after the rebase\n' }, text: 'after the rebase' };
    // The hold's case ends its next turn, without a rebase, the same way: that stop shows that the end is a hold.
    const turns = [idle, ...(end === 'hold' ? [TURN_ENDS.hold] : []), next];
    await script(env, state === 'working' ? turns : [{ write: { 'README.md': 'the change\n' } }, ...turns]);
    const served = await serve(env);
    try {
      const key = { workspace: 'app', ticket: 'T-1' };
      const jobs = new JobStore(env.state);
      const iteration = state === 'working' ? 0 : 1;
      await call(served, 'start', key);
      if (state === 'preparing_mr') {
        await waitFor(served, 'T-1', 'awaiting_review', iteration);
      } else {
        await until('the turn to start', () => exists(join(env.home, idle.startFile)));
      }
      // The target moves, with a change of the same file.
      const upstream = join(temp, `${name}-upstream`);
      execFileSync('git', ['clone', '-q', join(temp, `${name}-repo-origin.git`), upstream]);
      await writeFile(join(upstream, 'README.md'), 'upstream\n');
      git(upstream, 'commit', '-q', '-am', 'upstream');
      git(upstream, 'push', '-q', 'origin', 'main');
      const target = git(upstream, 'rev-parse', 'HEAD').trim();
      if (state === 'preparing_mr') {
        await call(served, 'mark_clean', key);
        await until('the MR text turn to start', () => exists(join(env.home, idle.startFile)));
      }
      const active = (await jobs.read('app', 'T-1'))!;
      assert.equal(active.state, state);
      const cwd = active.worktree!;
      git(cwd, 'fetch', '-q', 'origin');
      const gitPath = (file: string): string => git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', file).trim();
      await writeFile(join(cwd, 'README.md'), 'the change\n');
      git(cwd, 'add', 'README.md');
      git(cwd, 'commit', '-qm', 'the change');
      assert.throws(() => git(cwd, 'rebase', '--merge', 'origin/main'), /could not apply/);
      await writeFile(join(cwd, 'staged.txt'), 'staged\n');
      git(cwd, 'add', 'staged.txt');
      await writeFile(join(cwd, 'staged.txt'), 'unstaged too\n');
      await writeFile(join(cwd, 'untracked.txt'), 'untracked\n');
      // As the sandbox leaves one: it goes before the person works in the worktree, who could stage it.
      await writeFile(join(cwd, '.placeholder'), '', { mode: 0o444 });
      const snapshot = async () => ({
        head: git(cwd, 'rev-parse', 'HEAD').trim(),
        rebase: await allText(gitPath('rebase-merge')),
        index: await readFile(gitPath('index')),
        files: await Promise.all(['README.md', 'staged.txt', 'untracked.txt'].map((file) => readFile(join(cwd, file), 'utf8'))),
      });
      const before = await snapshot();
      assert.equal(before.head, target);
      if (unanswered !== undefined) await writeFile(noGitDir, '');
      await writeFile(join(env.home, idle.waitFile), '');
      const stopped = await waitFor(served, 'T-1', 'needs_human', iteration);
      assert.deepEqual(stopped.error, error);
      assert.equal(await exists(noGitDir), unanswered === 'always'); // once: the question that went unanswered was asked
      await rm(noGitDir, { force: true });
      assert.equal(await rebaseInProgress(cwd), true);
      assert.deepEqual(await snapshot(), before);
      assert.equal(await exists(join(cwd, '.placeholder')), false);
      const job = (await jobs.read('app', 'T-1'))!;
      assert.deepEqual([job.base_commit, job.target_commit], [base, state === 'working' ? null : target]);
      assert.equal(await exists(jobs.iterationDir('app', 'T-1', iteration + 1)), false);
      assert.deepEqual(await deliveryRows(jobs), state === 'working' ? [] : [['mr_text', 1, 'needs_human', 'human stop']]);
      // The stop's decision row names the record of the turn that ended so.
      let row: DecisionRow | undefined;
      await until('the stop\'s decision row', async () => {
        const last = JSON.parse((await readFile(join(jobs.dir('app', 'T-1'), DECISIONS_FILE), 'utf8')).trimEnd().split('\n').at(-1)!) as DecisionRow;
        row = last.to === 'needs_human' ? last : undefined;
        return row !== undefined;
      });
      assert.deepEqual([row!.from, row!.action], [state, state === 'working' ? 'publish' : 'mr_turn_end']);
      if (error !== NO_GIT_DIR) { // MR preparation's own failure stop names no record
        assert.equal(row!.results?.length, 1);
        const record = JSON.parse(await readFile(join(jobs.dir('app', 'T-1'), row!.results![0]!.path), 'utf8')) as { implementer?: { outcome?: string } };
        assert.equal(record.implementer?.outcome, { ordinary: 'done', hold: 'execution_error', limit: 'usage_limit' }[end]);
      }

      if (then === 'aborted') {
        git(cwd, 'rebase', '--abort');
      } else {
        await writeFile(join(cwd, 'README.md'), 'upstream and the change\n');
        git(cwd, 'add', '-A');
        git(cwd, '-c', 'core.editor=true', 'rebase', '--continue');
      }
      const goOn = async (): Promise<void> => {
        const said = await runCli(env, ['say', 'app', 'T-1', 'Go on.']);
        assert.equal(said.code, 0, said.stdout + said.stderr);
      };
      await goOn();
      if (end === 'hold') {
        await until('the hold\'s own stop', async () => (await jobs.read('app', 'T-1'))?.error?.code === 'workflow_auth_refresh_required');
        await goOn();
      }
      await waitFor(served, 'T-1', 'awaiting_review', iteration + 1);
      const published = jobs.iterationDir('app', 'T-1', iteration + 1);
      assert.match(await readFile(join(published, 'report.md'), 'utf8'), /after the rebase/);
      if (then === 'finished') {
        // Measured against the target: only the change, over what the target has.
        assert.equal((await jobs.read('app', 'T-1'))!.base_commit, target);
        const patch = await readFile(join(published, 'patch.diff'), 'utf8');
        assert.match(patch, /^-upstream\n\+upstream and the change$/m);
        assert.match(patch, /^\+after the rebase$/m);
        assert.doesNotMatch(patch, /\.placeholder/);
      }
    } finally {
      await stop(served);
    }
  })));
});

test('a conflict at the commit whose Fix cannot be entered stops with the reason, the rebase aborted first and the reviewed change back on its base', async () => {
  const { env: extra } = await preload(`
const { TurnsPart } = await import(${JSON.stringify(new URL('../src/execution/turns.js', import.meta.url).href)});
TurnsPart.prototype.fix = async () => { throw new Error('The workflow has no Fix step.'); };
`);
  const env = await newEnv('mr-no-fix-step', extra);
  const repo = await newRepo(env, 'mr-no-fix-step-repo', true);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'the change\n' } }, { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'MR text' }]);
  const served = await serve(env);
  try {
    const key = { workspace: 'app', ticket: 'T-1' };
    await call(served, 'start', key);
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    const upstream = join(temp, 'mr-no-fix-step-upstream');
    execFileSync('git', ['clone', '-q', join(temp, 'mr-no-fix-step-repo-origin.git'), upstream]);
    await writeFile(join(upstream, 'README.md'), 'upstream\n');
    git(upstream, 'commit', '-q', '-am', 'upstream');
    git(upstream, 'push', '-q', 'origin', 'main');
    await call(served, 'mark_clean', key);
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.deepEqual(stopped.error, { code: 'mr_failed', message: 'MR preparation failed inside the factory: The workflow has no Fix step.' });
    const jobs = new JobStore(env.state);
    const job = (await jobs.read('app', 'T-1'))!;
    const cwd = job.worktree!;
    assert.deepEqual(
      [await rebaseInProgress(cwd), git(cwd, 'symbolic-ref', '--short', 'HEAD').trim(), git(cwd, 'rev-parse', 'HEAD').trim(), await readFile(join(cwd, 'README.md'), 'utf8')],
      [false, BRANCH, job.base_commit, 'the change\n'],
    );
    assert.deepEqual(await deliveryRows(jobs), [['mr_text', 1, 'pass', null], ['commit', 1, 'needs_human', 'rebase conflict']]);
  } finally {
    await stop(served);
  }
});

test('a published iteration whose review cannot start refuses Retry',{ concurrency: 2 }, async (t) => {
  // The end of MR preparation publishes an unreviewed change as iteration 2, then fails: at the change to
  // awaiting_review, or once the job is there.
  const faults = {
    preparing_mr: `
const transition = Core.prototype.transition;
Core.prototype.transition = function (job, to, action, ...args) {
  if (job.iteration === 2 && to === 'awaiting_review' && action === 'mr_turn_end') throw new Error('Review could not start.');
  return transition.call(this, job, to, action, ...args);
};
`,
    awaiting_review: `
const { ReviewsPart } = await import(${JSON.stringify(new URL('../src/execution/reviews.js', import.meta.url).href)});
const startReview = ReviewsPart.prototype.startReview;
ReviewsPart.prototype.startReview = function (job) {
  if (job.iteration === 2) throw new Error('Review could not start.');
  return startReview.call(this, job);
};
`,
  };
  await Promise.all((['preparing_mr', 'awaiting_review'] as const).map((state) => t.test(state, async () => {
    const { env: extra } = await preload(faults[state]);
    const name = `mr-unseen-${state}`;
    const env = await newEnv(name, extra);
    const repo = await newRepo(env, `${name}-repo`, true);
    await putTask(env, repo, 'T-1', 'Change README');
    await script(env, [
      { write: { 'README.md': 'the change\n' }, text: 'iteration 1' },
      { write: { '.software-factory/T-1.mr.md': mrText(TITLE), 'extra.txt': 'extra\n' }, text: 'unreviewed change' },
      { text: 'gone on' },
    ]);
    const served = await serve(env);
    try {
      const key = { workspace: 'app', ticket: 'T-1' };
      await call(served, 'start', key);
      await waitFor(served, 'T-1', 'awaiting_review', 1);
      await call(served, 'mark_clean', key);
      const stopped = await waitFor(served, 'T-1', 'needs_human', 2);
      assert.deepEqual(stopped.error, { code: 'mr_failed', message: 'MR preparation failed inside the factory: Review could not start.' });
      const jobs = new JobStore(env.state);
      const job = (await jobs.read('app', 'T-1'))!;
      assert.equal(job.mr_conflict_turn, true);
      const published = jobs.iterationDir('app', 'T-1', 2);
      const report = await readFile(join(published, 'report.md'), 'utf8');
      const patch = await readFile(join(published, 'patch.diff'), 'utf8');
      assert.match(report, /unreviewed change/);
      assert.match(patch, /^\+extra$/m);
      assert.equal((await reviewLog(env)).length, 1);

      const retry = await runCli(env, ['retry', 'app', 'T-1']);
      assert.notEqual(retry.code, 0);
      assert.match(retry.stderr + retry.stdout, /tell the Implementer to go on/i);
      assert.deepEqual(await jobs.read('app', 'T-1'), job);
      const { actions } = jobActions(job, NO_FACTS, new Date());
      assert.ok(actions.some(({ label }) => label === 'Tell it to go on'));
      assert.ok(actions.every(({ action }) => action !== 'retry'));

      // A message goes on: a new turn, whose iteration is reviewed; the kept one stays as it was.
      const said = await runCli(env, ['say', 'app', 'T-1', 'Go on.']);
      assert.equal(said.code, 0, said.stdout + said.stderr);
      await waitFor(served, 'T-1', 'awaiting_review', 3);
      await until('the review of iteration 3', async () => (await reviewLog(env)).length === 2);
      assert.deepEqual([await readFile(join(published, 'report.md'), 'utf8'), await readFile(join(published, 'patch.diff'), 'utf8')], [report, patch]);
    } finally {
      await stop(served);
    }
  })));
});

test('SF-378 MR preparation e2e: a change with nothing to commit fails its commit (commit empty); an unreviewed change again after one that went back to review needs the user (unreviewed change)', async () => {
  const env = await newEnv('mr-delivery-empty');
  const repo = await newRepo(env, 'mr-delivery-empty-repo', true);
  await putTask(env, repo, 'T-1', 'Change nothing');
  await putTask(env, repo, 'T-2', 'Change README');
  await script(env, [
    // T-1: an iteration that changes nothing, then its MR text.
    { text: 'iteration 1, no change' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'MR text' },
    // T-2: each MR text turn writes a file no reviewer saw.
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-2.mr.md': mrText('feat(T-2): Change the README'), 'one.txt': 'one\n' }, text: 'MR text, with a file' },
    { write: { 'two.txt': 'two\n' }, text: 'MR text, with another file' },
  ]);
  const served = await serve(env);
  try {
    const jobs = new JobStore(env.state);
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human')).error.code, 'mr_empty');
    assert.deepEqual(await deliveryRows(jobs, 'T-1'), [['mr_text', 1, 'pass', null], ['commit', 1, 'fail', 'commit empty']]);

    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 2);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    assert.equal((await waitFor(served, 'T-2', 'needs_human')).error.code, 'unreviewed_change');
    assert.deepEqual(await deliveryRows(jobs, 'T-2'), [
      ['mr_text', 1, 'pass', null], ['commit', 1, 'fail', 'unreviewed change'],
      ['mr_text', 2, 'pass', null], ['commit', 2, 'needs_human', 'unreviewed change'],
    ]);
  } finally {
    await stop(served);
  }
});

test('an origin that pushes to another project: Approve stops with mr_push_failed, names host and path only and sends nothing; once the address is repaired, Retry is refused and Push again, a new approval, pushes', async () => {
  const world = await mrWorld('mr-foreign-push');
  const approval = await approvalOf(world);
  git(world.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  git(world.repo, 'remote', 'set-url', '--push', 'origin', 'https://user:hunter2@gitlab.invalid/acme/app.git');
  const error = {
    code: 'mr_push_failed',
    message: `refusing to push ${BRANCH}: origin's push address is gitlab.invalid/acme/app, but its fetch address is github.com/acme/app. Make both the same project in your checkout, then push again; or push it yourself.`,
  };
  assert.deepEqual(await world.execution.approve('app', 'T-1', false, approval), { state: 'needs_human', branch: BRANCH, error });
  const stopped = (await world.jobs.read('app', 'T-1'))!;
  assert.deepEqual([stopped.state, stopped.error, stopped.prepared_commit, stopped.worktree], ['needs_human', error, world.prepared, world.worktree]);
  assert.equal(git(world.origin, 'branch', '--list', BRANCH), '');
  assert.doesNotMatch(await allText(world.env.state), /hunter2/);

  git(world.repo, 'remote', 'set-url', '--push', 'origin', world.origin);
  assert.equal((await refusal(world.execution.retryMr('app', 'T-1'))).code, 'push_approval_required');
  assert.equal((await world.execution.approve('app', 'T-1', false, approval)).state, 'pushed');
  assert.equal(git(world.origin, 'rev-parse', BRANCH).trim(), world.prepared);
  assert.deepEqual(await deliveryRows(world.jobs), [['push', 1, 'fail', 'push failed'], ['push', 1, 'pass', null]]);
});

test('sf mr merge of a request whose target was changed on the host after it was opened: refused with mr_not_mergeable, no merge sent; the job stays pushed with its open request and its branch on the host; back on its base, it merges', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const { env, repo, origin, jobs, execution, prepared } = await mrWorld('mr-retargeted', {}, { githubToken: TOKEN, githubApi: fake.url });
  await envFile(env, [`SF_GITHUB_TOKEN=${TOKEN}`, `SF_GITHUB_API=${fake.url}`]);
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  git(repo, 'remote', 'set-url', '--push', 'origin', origin);
  const { served } = await serveLogged(env);
  try {
    const created = await runCli(env, ['mr', 'create', 'app', 'T-1', ...await approving(env, 'T-1')]);
    assert.equal(created.code, 0, created.stderr);
    const before = await jobs.read('app', 'T-1');
    fake.mrs[0]!.base = 'release';
    const refused = await runCli(env, ['mr', 'merge', 'app', 'T-1']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /^sf: Pull request #1 goes into release on GitHub now, but it was checked for main; nothing was merged\. Set its target back to main, or merge it on GitHub yourself\.$/m);
    // The CLI shows the message; the code beside it.
    assert.equal((await refusal(execution.mergeMergeRequest('app', 'T-1'))).code, 'mr_not_mergeable');
    assert.deepEqual(await jobs.read('app', 'T-1'), before);
    assert.deepEqual([before!.state, before!.mr?.state, fake.mrs[0]!.state], ['pushed', 'open', 'open']);
    assert.equal(git(origin, 'rev-parse', BRANCH).trim(), prepared);
    assert.deepEqual(fake.requests.filter((r) => r.method === 'PUT' || r.method === 'DELETE'), []);

    fake.mrs[0]!.base = 'main';
    assert.equal((await runCli(env, ['mr', 'merge', 'app', 'T-1'])).code, 0);
    assert.deepEqual([(await jobs.read('app', 'T-1'))!.mr?.state, fake.deleted], ['merged', ['T-1-change-readme']]);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('SF-378 the push: the host failing after the send leaves the job pushed with a passing push result; a send the origin rejects records a failure', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const world = await mrWorld('mr-delivery-host', {}, { githubToken: TOKEN, githubApi: fake.url });
    git(world.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(world.repo, 'remote', 'set-url', '--push', 'origin', world.origin);
    fake.fail.push({ match: /^POST /, status: 500, body: { message: 'host down' } });
    const outcome = await world.execution.createMergeRequest('app', 'T-1', await approvalOf(world));
    assert.equal(outcome.state, 'pushed');
    assert.ok(outcome.error !== undefined && outcome.mr === undefined, JSON.stringify(outcome));
    assert.equal(git(world.origin, 'rev-parse', BRANCH).trim(), world.prepared);
    assert.deepEqual(await deliveryRows(world.jobs), [['push', 1, 'pass', null]]);
  } finally {
    await fake.close();
  }
  const rejected = await mrWorld('mr-delivery-rejected');
  const hook = join(rejected.origin, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\nexit 1\n');
  await chmod(hook, 0o755);
  const failed = await rejected.execution.approve('app', 'T-1', false, await approvalOf(rejected));
  assert.deepEqual([failed.state, failed.error?.code], ['needs_human', 'mr_push_failed']);
  assert.deepEqual(await deliveryRows(rejected.jobs), [['push', 1, 'fail', 'push failed']]);
});

// ---------- The form of the merge request that the workspace's workflow states ----------

const OWN_FORM = { title: '{ticket} | {summary}', template: '## What changes\nOne short paragraph.\n\n## How to check it\nThe steps by hand, numbered.\n' };
const OWN_TITLE = 'T-1 | Change the README';
const OWN_BODY = '## What changes\nThe README greets the reader.\n\n## How to check it\n1. Open the README.';
const OWN_TEXT = `${OWN_TITLE}\n\n${OWN_BODY}\n`;
const OWN_TITLE_WORDS = 'it must match "T-1 | <imperative summary>"';
const OWN_HEADINGS = 'must have exactly these ## headings, in this order: What changes, How to check it';
const OWN_TITLE_PARAGRAPH = 'This workspace has its own form of the title. It takes the place of the header that the Git rules and the MR template name: `T-1 | <imperative summary>`. At most 72 characters, no trailing period.';
const carriesOwnForm = (prompt: string): boolean => prompt.includes(`<mr_template>\n${OWN_FORM.template.trimEnd()}\n</mr_template>`) && prompt.endsWith(`\n\n${OWN_TITLE_PARAGRAPH}`) && !prompt.includes('## Change outline');
const factorysForm = (prompt: string): boolean => prompt.includes('\n## Change outline\n') && !prompt.includes('This workspace has its own form');

// A frozen workflow of the steps given, each with the handler mr_text under an action of another name, and Commit after them.
async function freeze(dir: string, words: Array<Record<string, unknown>>): Promise<void> {
  const { workflow } = buildWorkflow('mini', JSON.stringify({
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, builtin: { kind: 'builtin', handler: 'builtin' } },
      actions: { describe: { executor: 'claude', handler: 'mr_text' }, commit: { executor: 'builtin', handler: 'commit' } },
    },
    flow: { id: 'root', kind: 'sequential', children: [...words.map((step) => ({ executor: 'claude', action: 'describe', ...step })), { id: 'commit', executor: 'builtin', action: 'commit' }] },
  }));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
}

// What console.error is told while work runs.
async function logged(work: () => Promise<void>): Promise<unknown[][]> {
  const lines: unknown[][] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void lines.push(args);
  try {
    await work();
  } finally {
    console.error = error;
  }
  return lines;
}
const UNREAD_FORM = 'app/T-1: the workflow run cannot be read, so the merge request uses the factory\'s form:';

test('the form of the merge request in the MR text step, from a renamed step of the frozen workflow: the prompt of a start, a retry and a guard rewrite carries it, the draft and the user\'s saved text are checked against it; a run that cannot be read has the factory\'s', async () => {
  const { jobs, step, live, sent, job, draft } = await mrTextWorld('mr-form-step');
  await freeze(jobs.dir('app', 'T-1'), [{ id: 'words', ...OWN_FORM }]);
  const turn = { targetRef: 'origin/main', targetCommit: 'a'.repeat(40), attempt: 1, previousError: undefined };
  await step.launch(job, live.workspace, turn);
  await draft(OWN_TEXT);
  const valid = await step.validate(job, live, [], false);
  assert.deepEqual([valid.kind, valid.kind === 'valid' && valid.text], ['valid', OWN_TEXT]);
  // A draft in the factory's form, and one with the title alone.
  for (const [text, problem] of [[mrText(TITLE), `its first line "${TITLE}" is not a valid title: ${OWN_TITLE_WORDS}`], [mrText(OWN_TITLE), `it ${OWN_HEADINGS}`]] as const) {
    await step.launch(job, live.workspace, { ...turn, attempt: 2, previousError: 'Failed.' });
    await draft(text);
    assert.deepEqual(await step.validate(job, live, [], false), { kind: 'invalid', code: 'mr_text_invalid', message: `.software-factory/T-1.mr.md is invalid: ${problem}.` });
  }
  // A guard hit sends the draft back with the same form.
  const terms: GuardTerm[] = [{ kind: 'name', text: 'Secretco', label: 'a workspace name', pattern: /Secretco/g }];
  await step.launch(job, live.workspace, turn);
  await draft(OWN_TEXT.replace('the reader', 'Secretco'));
  assert.equal((await step.validate(job, live, terms, false)).kind, 'rewrite');
  assert.match(sent.at(-1)!, /The guard found text that must not be published/);
  assert.deepEqual(sent.map(carriesOwnForm), [true, true, true, true, true]);
  // The user's own saved text goes into the commit while it follows the form; one in the factory's form does not.
  const users = OWN_TEXT.replace('greets the reader', 'greets every reader');
  await jobs.writeMrFactoryText('app', 'T-1', OWN_TEXT);
  await draft(OWN_TEXT);
  for (const [text, usersOwn] of [[users, true], [mrText(TITLE), false]] as const) {
    await jobs.writeMrText('app', 'T-1', text);
    const chosen = await step.validate((await jobs.read('app', 'T-1'))!, live, [], false);
    assert.deepEqual([chosen.kind, chosen.kind === 'valid' && chosen.usersOwn, chosen.kind === 'valid' && chosen.text], ['valid', usersOwn, usersOwn ? users : OWN_TEXT]);
  }
  await jobs.writeMrText('app', 'T-1', OWN_TEXT);

  // A run whose snapshot is cut off: the factory's form, and a line for each of the two reads.
  sent.length = 0;
  await draft(mrText(TITLE));
  const file = join(jobs.dir('app', 'T-1'), SNAPSHOT_FILE);
  const whole = await readFile(file);
  await writeFile(file, whole.subarray(0, whole.length / 2));
  const lines = await logged(async () => {
    await step.launch(job, live.workspace, turn);
    assert.equal((await step.validate(job, live, [], false)).kind, 'valid');
  });
  assert.ok(factorysForm(sent[0]!));
  assert.deepEqual(lines.map(([text, error]) => [text, (error as { code?: string }).code]), Array(2).fill([UNREAD_FORM, 'snapshot_malformed']));
});

// A record of a check that ran for two seconds.
const checkRecord = (extra: Partial<TestsRecord> = {}): TestsRecord => ({
  command: 'npm test', started_at: '2026-11-04T10:00:00.000Z', ended_at: '2026-11-04T10:00:02.000Z', duration_ms: 2000, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false, ...extra,
});

test('the factory\'s ### Checks in the draft and in the user\'s saved text go by the job\'s form: at the end of the section that {checks} marks, whatever the title and a code fence say; none without the word, with ## Testing in the template too; at the end of ## Testing without a template', async () => {
  const { jobs, step, live, job, draft } = await mrTextWorld('mr-form-checks');
  await jobs.writeTests('app', 'T-1', 1, checkRecord({ command: '/home/reader/private/run.sh' }));
  const checks = '\n\n### Checks\n- Tests: passed in 2 s.\n';
  const example = '```markdown\n## Testing\n- By hand: open the page\n```\n';
  // The text that the step gives the commit for a draft, and for a text the user saved over it.
  const composed = async (template: string | undefined, text: string): Promise<unknown[]> => {
    await freeze(jobs.dir('app', 'T-1'), [{ id: 'words', title: '{summary}', ...(template === undefined ? {} : { template }) }]);
    await draft(text);
    await jobs.writeMrFactoryText('app', 'T-1', text);
    await jobs.writeMrText('app', 'T-1', text);
    const drafted = await step.validate(job, live, [], false);
    await jobs.writeMrText('app', 'T-1', text.replace('Greets', 'Welcomes'));
    const stored = await step.validate(job, live, [], false);
    return [drafted, stored].map((found) => (found.kind === 'valid' ? [found.usersOwn, found.text.replace('Welcomes', 'Greets')] : found));
  };
  for (const title of ['## Testing', '```sh and its output', 'Change the README']) {
    const untested = `${title}\n\n## What changes\nGreets the reader.\n${example}`;
    assert.deepEqual(await composed('## What changes\n', untested), [[false, untested], [true, untested]], title);
    const tested = `${title}\n\n## What changes\nGreets the reader.\n${example}## Testing\n- npm run lint: passed\n`;
    assert.deepEqual(await composed('## What changes\n## Testing\n{checks}\n', tested), [false, true].map((usersOwn) => [usersOwn, `${tested.trimEnd()}${checks.trimEnd()}`]), title);
    assert.deepEqual(await composed('## What changes\n## Testing\n', tested), [[false, tested], [true, tested]], title);
    // Under the first heading of two, and an earlier preparation's part gives way to the new one.
    const marked = '## What changes\n{checks}\n## Testing\n';
    const first = tested.replace(`${example}## Testing`, `${example.trimEnd()}${checks}\n## Testing`);
    for (const text of [tested, first.replace('- Tests: passed in 2 s.', '- `/old/run.sh`: failed (exit 1).')]) {
      assert.deepEqual(await composed(marked, text), [[false, first], [true, first]], title);
    }
  }
  const factorys = mrText('Change the README').replace('Changes the README.', 'Greets the reader.');
  const listed = factorys.replace('\n## Testing\nnpm test: passed\n', `\n## Testing\nnpm test: passed${checks}\n`);
  assert.notEqual(listed, factorys);
  assert.deepEqual(await composed(undefined, factorys), [[false, listed], [true, listed]]);
});

test('the prompt of the MR text turn names the checks of the iteration in the words of the text, wherever the text lists them: an accepted failure as failed, no command and no reason, at a start, a retry and a guard rewrite; a record that cannot be read is logged and leaves the paragraph out, while the text itself needs it', async () => {
  const { jobs, step, live, sent, job: given, draft } = await mrTextWorld('mr-form-told');
  const job: Job = { ...given, engine: 'workflow', iteration: 2 };
  await jobs.write(job);
  const turn = { targetRef: 'origin/main', targetCommit: 'a'.repeat(40), attempt: 1, previousError: undefined };
  const lead = 'The factory ran these checks on this change and records them itself. Do not write about them, and do not name them as not checked:';
  // The bullets among the three lines after the paragraph's first: at most two checks, then a rule.
  const told = (prompt: string): string[] | undefined => (prompt.includes(lead) ? prompt.split(`${MR_READER_RULE}.\n${lead}\n`)[1]!.split('\n').slice(0, 3).filter((line) => line.startsWith('- ')) : undefined);
  // No check of the iteration ran, only one of an earlier one.
  await jobs.writeTests('app', 'T-1', 1, checkRecord());
  await step.launch(job, live.workspace, turn);
  assert.deepEqual(sent.map(told), [undefined]);
  await jobs.writeTests('app', 'T-1', 2, checkRecord({ command: '/home/reader/private/run.sh', outcome: 'accepted_failing', accepted_from: 'failed', exit_code: 1, reason: 'the test run changed /home/reader/private' }));
  await jobs.writeTests('app', 'T-1', 2, checkRecord({ command: '/home/reader/private/e2e.sh', outcome: 'accepted_failing', accepted_from: 'unavailable', exit_code: 127, reason: '/home/reader/private/e2e.sh is missing' }), 'e2e');
  const both = ['- Tests: failed.', '- End-to-end tests: could not run.'];
  // The factory's form, a template without a place for the checks and one with it.
  for (const words of [{}, OWN_FORM, { ...OWN_FORM, template: `${OWN_FORM.template}{checks}\n` }]) {
    await freeze(jobs.dir('app', 'T-1'), [{ id: 'words', ...words }]);
    sent.length = 0;
    await step.launch(job, live.workspace, turn);
    await step.launch(job, live.workspace, { ...turn, attempt: 2, previousError: 'Failed.' });
    assert.deepEqual(sent.map(told), [both, both]);
    assert.ok(sent.every((prompt) => !prompt.includes('/home/reader') && !prompt.includes('{checks}')));
  }
  assert.ok(sent.every(carriesOwnForm));
  // The guard sends the draft back: the new turn is told too.
  const terms: GuardTerm[] = [{ kind: 'name', text: 'Secretco', label: 'a workspace name', pattern: /Secretco/g }];
  await draft(OWN_TEXT.replace('the reader', 'Secretco'));
  assert.equal((await step.validate(job, live, terms, false)).kind, 'rewrite');
  assert.deepEqual([sent.length, told(sent.at(-1)!)], [3, both]);
  await draft(OWN_TEXT);
  const valid = await step.validate(job, live, [], false);
  assert.equal(valid.kind === 'valid' && valid.text, `${OWN_TEXT}\n### Checks\n${both.join('\n')}`);

  // One of the two records is cut off: no paragraph, one line in the log; the text stops on it.
  const file = join(jobs.dir('app', 'T-1'), 'e2e-2.json');
  const whole = await readFile(file);
  await writeFile(file, whole.subarray(0, whole.length / 2));
  const lines = await logged(() => step.launch(job, live.workspace, turn));
  assert.deepEqual([sent.length, told(sent.at(-1)!), sent.at(-1)!.includes('- Tests: failed.')], [4, undefined, false]);
  assert.deepEqual(lines.map(([text, error]) => [text, error instanceof SyntaxError]), [['app/T-1: the records of the checks cannot be read, so the prompt for the MR text does not name them:', true]]);
  await assert.rejects(step.validate(job, live, [], false), SyntaxError);
});

test('the form of the merge request is the step\'s with the handler mr_text that stands now, else the last one that ran, else the first enabled one; a field it does not state is the factory\'s, and so is every field of a run with a saved pin', async () => {
  const world = await mrWorld('mr-form-which', { engine: 'workflow' });
  const { execution, jobs, job } = world;
  const dir = jobs.dir('app', 'T-1');
  await freeze(dir, [
    { id: 'off', optional: true, enabled: false, title: 'off {summary}' }, { id: 'one', title: 'one {summary}' }, { id: 'two', title: 'two {summary}', template: OWN_FORM.template }, { id: 'plain' },
  ]);
  const form = async (): Promise<unknown[]> => {
    const { rules } = (await execution.mergeRequestView('app', 'T-1'))!;
    return [rules.title.shown, rules.commit_types.length, rules.required_headings, rules.exact_headings];
  };
  const ONE = ['one <summary>', 0, MR_REQUIRED_HEADINGS, false];
  const TWO = ['two <summary>', 0, ['## What changes', '## How to check it'], true];
  const FACTORYS = ['<type>(T-1): <summary>', COMMIT_TYPES.length, MR_REQUIRED_HEADINGS, false];
  assert.deepEqual(await form(), ONE);

  const core = new Core(world.config, (name) => resolveWorkspace(name, world.env.config), () => undefined, '', {});
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  try {
    const store = await checkpointStore({ store: core, locks: core, settings: core }, job);
    const at = (stepId: string) => ({ stepId, attempt: null, iterations: 1, edgeUses: {} });
    await store.initialize(at('two'), { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    assert.deepEqual(await form(), TWO);
    const begun = await store.beginAttempt(at('two'), '2026-11-04T10:06:00.000Z', []);
    assert.deepEqual(await form(), TWO);
    // It ran, and the workflow stands on Commit.
    const done = await store.completeAttempt({ stepId: 'two', attempt: begun.position.attempt!, status: 'pass', findings: [] }, {});
    await store.stageDecision('on', { source: positionOf(done), findings: [], iterationDelta: 0, kind: 'advance', to: 'commit', rule: { kind: 'sequential' } });
    assert.equal((await store.applyDecision('on')).position.stepId, 'commit');
    assert.deepEqual(await form(), TWO);
    // An old run: pinned in job.json.
    await jobs.write({ ...(await jobs.read('app', 'T-1'))!, workflow_superseded: 'move' });
    assert.deepEqual(await form(), FACTORYS);
  } finally {
    await taken.held.release();
  }
});

test('the form of the merge request on the Merge request screen and its Save: the view sends the rule and lists the problems by it, Save refuses a text that does not follow it; a run that cannot be read shows the factory\'s', async () => {
  const world = await mrWorld('mr-form-screen', { engine: 'workflow' });
  const { execution, jobs, repo } = world;
  const dir = jobs.dir('app', 'T-1');
  await freeze(dir, [{ id: 'words', ...OWN_FORM }]);
  const view = async () => (await execution.mergeRequestView('app', 'T-1'))!;
  const { rules, problems } = await view();
  const rule = titleRule(OWN_FORM.title, 'T-1');
  assert.deepEqual(rules, {
    title: { source: rule.source, flags: 'u', shown: 'T-1 | <summary>' }, commit_types: [], max_header_chars: 72, required_headings: ['## What changes', '## How to check it'], exact_headings: true,
    manual_claim: { source: MANUAL_CLAIM.source, flags: MANUAL_CLAIM.flags },
  });
  // The text of the world is in the factory's form.
  assert.deepEqual(problems, [{ field: 'title', message: 'The title must read "T-1 | <summary>".' }, { field: 'body', message: `It ${OWN_HEADINGS}.` }]);
  assert.deepEqual(await refusal(execution.saveMr('app', 'T-1', { title: TITLE, body: OWN_BODY })), { code: 'mr_text_invalid', message: `The MR text is invalid: its first line "${TITLE}" is not a valid title: ${OWN_TITLE_WORDS}.` });
  assert.deepEqual(await refusal(execution.saveMr('app', 'T-1', { title: OWN_TITLE, body: `${OWN_BODY}\n## Testing\nx` })), { code: 'mr_text_invalid', message: `The MR text is invalid: it ${OWN_HEADINGS}.` });
  assert.deepEqual([await filesOf(world), git(repo, 'rev-parse', BRANCH).trim()], [[mrText(TITLE), undefined], world.prepared]);
  await jobs.writeMrText('app', 'T-1', OWN_TEXT);
  assert.deepEqual((await view()).problems, []);
  // The run cannot be read for one view: the factory's form, said in the log.
  const file = join(dir, SNAPSHOT_FILE);
  const whole = await readFile(file);
  await writeFile(file, whole.subarray(0, whole.length / 2));
  const lines = await logged(async () => {
    const shown = await view();
    assert.deepEqual([shown.rules.title.shown, shown.rules.commit_types, shown.rules.exact_headings, shown.problems.length], ['<type>(T-1): <summary>', COMMIT_TYPES, false, 1 + MR_REQUIRED_HEADINGS.length]);
  });
  assert.deepEqual(lines.map(([text, error]) => [text, (error as { code?: string }).code]), [[UNREAD_FORM, 'snapshot_malformed']]);
});

// The whole run of a workspace whose workflow file states a form (OWN_FORM by default): the first turn
// waits for <env.home>/go, so the file can change after the start; then the turns given.
async function formRun(name: string, turns: Array<Record<string, unknown>>, mode: 'checkout' | 'off', form = OWN_FORM): Promise<{ env: Env; repo: string; origin: string; jobs: JobStore; served: Awaited<ReturnType<typeof serve>>; workflow: string }> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'true', handoff: mode } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  const workflow = join(env.config, 'workflows', 'app.yaml');
  await writeFile(workflow, formYaml(form));
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1', waitFile: 'go' }, ...turns]);
  await reviewScript(env, Array(2).fill({ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }));
  const served = await serve(env);
  return { env, repo, origin: join(temp, `${name}-repo-origin.git`), jobs: new JobStore(env.state), served, workflow };
}
const prepared = (text: string): Record<string, unknown> => ({ write: { '.software-factory/T-1.mr.md': text }, text: 'prepared' });
const formYaml = (form: { title: string; template: string }): string => `schema_version: 1\nextends: classic\nsteps:\n  mr_text: {title: ${JSON.stringify(form.title)}, template: ${JSON.stringify(form.template)}}\n`;

test('the form of the merge request in a whole run: the file changed after the start changes nothing, a draft in the factory\'s form stops the job and the next one passes, Save goes by the form and the push carries it', async () => {
  const { env, origin, jobs, served, workflow } = await formRun('mr-form-run', [prepared(mrText(TITLE)), { write: { 'README.md': 'hello dear reader\n' }, text: 'Done.' }, prepared(OWN_TEXT)], 'off');
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await writeFile(workflow, formYaml({ title: 'LATER {ticket}: {summary}', template: '## Later\n' }));
    await writeFile(join(env.home, 'go'), '');
    const stopped = await waitFor(served, 'T-1', 'needs_human');
    assert.deepEqual([stopped.error.code, stopped.error.message], ['mr_text_invalid', `.software-factory/T-1.mr.md is invalid: its first line "${TITLE}" is not a valid title: ${OWN_TITLE_WORDS}.`]);
    const said = await runCli(env, ['say', 'app', 'T-1', 'Greet the dear reader, then write it again.']);
    assert.equal(said.code, 0, said.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    const prompts = (await fakeLog(env)).map(({ prompt }) => prompt).filter((prompt) => prompt.startsWith('MR preparation for T-1'));
    assert.deepEqual(prompts.map(carriesOwnForm), [true, true]);
    // No {checks} in the template, so no ### Checks of the factory: the text is the draft.
    assert.equal(await jobs.readMrText('app', 'T-1'), OWN_TEXT);

    const shown = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1/mr-view', served.dashboard))).body);
    assert.deepEqual([shown.rules.title.shown, shown.rules.required_headings, shown.problems], ['T-1 | <summary>', ['## What changes', '## How to check it'], []]);
    const wrong = await act(served.dashboard!, 'api/jobs/app/T-1/mr-save', { title: 'LATER T-1: Change it', body: OWN_BODY });
    assert.deepEqual([wrong.status, wrong.body.includes('T-1 | <imperative summary>')], [400, true]);
    // The push's own check, on a text that no Save took.
    await jobs.writeMrText('app', 'T-1', mrText(TITLE));
    const refused = await approveCli(env);
    assert.equal(refused.code, 1);
    assert.ok(refused.stderr.includes(`The MR text is invalid: its first line "${TITLE}" is not a valid title: ${OWN_TITLE_WORDS}. Save a valid text`), refused.stderr);
    assert.equal(git(origin, 'branch', '--list', BRANCH), '');
    const edited = { title: 'T-1 | Greet the reader', body: OWN_BODY.replace('1. Open', '1. Read') };
    const saved = await act(served.dashboard!, 'api/jobs/app/T-1/mr-save', edited);
    assert.equal(saved.status, 200, saved.body);
    const pushed = await approveCli(env);
    assert.equal(pushed.code, 0, pushed.stderr);
    assert.equal(git(origin, 'log', '-1', '--format=%B', BRANCH), `${edited.title}\n\n${edited.body}\n\n`);
  } finally {
    await stop(served);
  }
});

test('the form of the merge request of a handed-over branch: the message has the ### Checks where {checks} stands, Approve checks the text against the form, but a branch with the person\'s own commits goes out as they wrote it', async () => {
  const { env, repo, origin, jobs, served } = await formRun('mr-form-handed', [prepared(OWN_TEXT)], 'checkout', { ...OWN_FORM, template: OWN_FORM.template.replace('One short paragraph.', '{checks}\nOne short paragraph.') });
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await writeFile(join(env.home, 'go'), '');
    await waitFor(served, 'T-1', 'handed_over', 1);
    const message = await readFile(await commitMessagePath(repo, 'T-1'), 'utf8');
    assert.equal(message.replace(/passed in \d+ s/u, 'passed in 0 s'), OWN_TEXT.trimEnd().replace('the reader.\n', 'the reader.\n\n### Checks\n- Tests: passed in 0 s.\n'));
    await jobs.writeMrText('app', 'T-1', mrText(TITLE));
    const refused = await approveCli(env);
    assert.equal(refused.code, 1);
    assert.ok(refused.stderr.includes(`The MR text is invalid: its first line "${TITLE}" is not a valid title: ${OWN_TITLE_WORDS}.`), refused.stderr);
    assert.equal(git(origin, 'branch', '--list', BRANCH), '');
    git(repo, 'commit', '-q', '-a', '-m', 'My own words');
    const pushed = await approveCli(env, git(repo, 'rev-parse', 'HEAD').trim());
    assert.equal(pushed.code, 0, pushed.stderr);
    assert.equal(git(origin, 'log', '-1', '--format=%s', BRANCH).trim(), 'My own words');
  } finally {
    await stop(served);
  }
});
