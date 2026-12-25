// The engine a test file's jobs start on, and the harness's help for the files whose jobs go the whole
// way: the default of a workspace without an engine file (test/support/harness.ts, the test hook
// defaultEngine of src/test-hooks.ts) in this process, in sf serve and in a process the test starts
// itself; and the verdict call() gives through the fake Claude's waiting code review (wholeFlow), in
// real runs of sf serve.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { callSocket } from '../src/ipc.js';
import { type Job, JobStore, type ReviewRecord } from '../src/jobs.js';
import { Redactor } from '../src/redact.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { runnerLauncher } from '../src/runner.js';
import { readEngineSettings, readWorkspaceEngine } from '../src/workspace-engine.js';
import { classicFiles } from './support/classic-files.js';
import { alive, exists, gateEnv, mrText, taskFile, until } from './support/gate.js';
import {
  call, CLI, codexScript, type Env, FAKE, newEnv, newRepo, processEnv, putTask, refused, reviewLog, reviewScript, runCli, script, type Served, serve, stop, temp, testFileName, waitFor, wholeFlow,
} from './support/harness.js';

wholeFlow();

const TIMEOUT = { timeout: 120_000 };
const T = 'T-1';
const JOB = { workspace: 'app', ticket: T };
const change = (text: string, extra: Record<string, string> = {}): unknown => ({ write: { 'README.md': `hello ${text}\n`, ...extra }, text: `Report of ${text}` });
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): Greet the reader`) }, text: 'prepared' };
const engineFile = (workspace: string, mode: string): string => JSON.stringify({ schema_version: 1, workspace, mode, revision: 0, history: [] });

const jobOf = async (env: Env, ticket = T, workspace = 'app'): Promise<Job> => (await new JobStore(env.state).read(workspace, ticket))!;
const reviewOf = async (env: Env, iteration: number, ticket = T): Promise<Extract<ReviewRecord, { verdict: string }> | undefined> =>
  await new JobStore(env.state).readReview('app', ticket, iteration) as Extract<ReviewRecord, { verdict: string }> | undefined;
const waitsDir = (env: Env): string => join(env.home, 'fake-review-waits');

async function putEngine(env: Env, workspace: string, text: string): Promise<void> {
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', `${workspace}.json`), text, { mode: 0o600 });
}

// An environment with a repository, a ticket and the Implementer's turns.
async function world(name: string, turns: unknown[], extra: Record<string, string> = {}, tickets = [T]): Promise<{ env: Env; repo: string }> {
  const env = await newEnv(name, extra);
  const repo = await newRepo(env, name, false);
  for (const ticket of tickets) {
    await putTask(env, repo, ticket, 'Greet the reader');
  }
  await script(env, turns);
  return { env, repo };
}

async function served(env: Env, work: (serving: Served) => Promise<void>): Promise<void> {
  const serving = await serve(env);
  try {
    await work(serving);
  } finally {
    await stop(serving);
  }
}

// The code review that waits in the ticket's worktree, once it wrote itself down.
async function waiting(env: Env, ticket = T): Promise<{ token: string; pid: number }> {
  let found: { token: string; pid: number; worktree: string } | undefined;
  await until(`the review of ${ticket} to wait`, async () => {
    const files = (await readdir(waitsDir(env))).filter((file) => file.endsWith('.json'));
    const reviews = await Promise.all(files.map(async (file) => JSON.parse(await readFile(join(waitsDir(env), file), 'utf8').catch(() => '{}')) as NonNullable<typeof found>));
    found = reviews.find((review) => review.worktree === join(env.state, 'worktrees', 'app', ticket));
    return found !== undefined;
  });
  return found!;
}

// Waits with this process stopped, so that a call() under way sees nothing of what happens meanwhile:
// its next look comes after it.
function frozenUntil(what: string, condition: () => boolean): void {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    assert.ok(Date.now() <= deadline, `timed out waiting for ${what}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

// The tokens of the reviews that are written down as waiting.
const tokensNow = (env: Env): string[] => readdirSync(waitsDir(env)).filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -'.json'.length));

test('the name of the test file a process runs', () => {
  assert.equal(testFileName('dist/test/queue.test.js'), 'queue');
  assert.equal(testFileName('/work/factory/dist/test/workflow-start.test.js'), 'workflow-start');
  for (const entry of ['dist/test/browser/board.test.js', '/work/factory/dist/test/browser/board.test.js', 'dist/test/support/harness.js', '/work/factory/dist/test/support/leaky-serve.js', 'dist/src/cli.js', undefined]) {
    assert.equal(testFileName(entry), undefined, entry);
  }
  assert.equal(testFileName(process.argv[1]), 'engine-default');
  assert.ok(!classicFiles.includes('engine-default'));
});

test('in the test\'s own process a workspace without an engine file is on the workflow engine, and so is a job claimed there; the given hooks and an engine file decide otherwise, and a broken file is refused', TIMEOUT, async () => {
  const { env } = await world('own-process', [{ ...change('world') as object, waitFile: 'never' }]);
  const fresh = { schema_version: 1, workspace: 'app', mode: 'workflow', revision: 0, history: [] };
  assert.deepEqual(await readEngineSettings('app', env.state), fresh);
  assert.deepEqual(await readEngineSettings('app', env.state, { defaultEngine: 'workflow' }), fresh);
  assert.deepEqual(await readEngineSettings('app', env.state, { defaultEngine: undefined }), { ...fresh, mode: 'classic' });
  assert.equal(await readWorkspaceEngine('app', env.state), 'workflow');

  // The claim reads the settings folder and HOME of this process.
  const own = processEnv(env);
  const { HOME, SF_CONFIG_DIR } = process.env;
  Object.assign(process.env, { HOME: env.home, SF_CONFIG_DIR: env.config });
  try {
    const execution = new Execution(loadConfig(own), (name) => resolveWorkspace(name, env.config), () => undefined, '', { launch: runnerLauncher(own) });
    await execution.start('app', T);
    assert.equal((await jobOf(env)).engine, 'workflow');
    await execution.abort('app', T, false);
  } finally {
    for (const [name, value] of Object.entries({ HOME, SF_CONFIG_DIR })) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }

  await putEngine(env, 'app', engineFile('app', 'classic'));
  assert.equal((await readEngineSettings('app', env.state)).mode, 'classic');
  await putEngine(env, 'app', '{"mode":"workflow"}');
  for (const defaultEngine of ['workflow', undefined] as const) {
    await assert.rejects(readEngineSettings('app', env.state, { defaultEngine }), { code: 'engine_settings_invalid' });
  }
});

test('in sf serve with the variables a workspace without an engine file claims on the workflow engine and refuses a canary; an engine file wins and a broken one is refused', TIMEOUT, async () => {
  const { env, repo } = await world('in-serve', [], {}, ['A-1', 'A-2', 'A-3', 'A-4']);
  const entry = { read_checkout: repo, work_checkout: repo };
  await saveRegistry({ workspaces: { app: entry, settled: entry, broken: entry } }, env.config);
  await putEngine(env, 'settled', engineFile('settled', 'classic'));
  await putEngine(env, 'broken', '{"mode":"workflow"}');
  await served(env, async (serving) => {
    await call(serving, 'start', { workspace: 'app', ticket: 'A-1' });
    await call(serving, 'start', { workspace: 'settled', ticket: 'A-2' });
    assert.equal((await jobOf(env, 'A-1')).engine, 'workflow');
    assert.notEqual((await jobOf(env, 'A-2', 'settled')).engine, 'workflow');
    assert.equal((await refused(serving, 'start', { workspace: 'broken', ticket: 'A-3' })).code, 'engine_settings_invalid');
    const canary = await callSocket(env.state, { command: 'start', args: ['app', 'A-4', '--workflow-canary'] });
    assert.equal(canary.ok ? 'claimed' : canary.error.code, 'workspace_not_classic');
    assert.equal(await jobOf(env, 'A-4'), undefined);
    for (const [workspace, ticket] of [['app', 'A-1'], ['settled', 'A-2']] as const) {
      const aborted = await runCli(env, ['abort', workspace, ticket]);
      assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    }
  });
});

test('in sf serve with SF_TEST_HOOKS=off a workspace without an engine file claims on the classic engine', TIMEOUT, async () => {
  const { env } = await world('hooks-off', [{ ...change('world') as object, waitFile: 'never' }], { SF_TEST_HOOKS: 'off' });
  assert.equal(processEnv(env).SF_TEST_DEFAULT_ENGINE, 'workflow');
  await served(env, async () => {
    const started = await runCli(env, ['start', 'app', T]);
    assert.equal(started.code, 0, started.stdout + started.stderr);
    assert.notEqual((await jobOf(env)).engine, 'workflow');
    assert.equal((await runCli(env, ['abort', 'app', T])).code, 0);
  });
});

test('a process that the test starts with its own environment has neither variable; an sf process of the harness has both, and what the test sets wins', async () => {
  const names = ['SF_TEST_HOOKS', 'SF_TEST_DEFAULT_ENGINE'];
  const printed = execFileSync(process.execPath, ['-p', `JSON.stringify(${JSON.stringify(names)}.filter((name) => name in process.env))`], { env: { ...process.env }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(printed), []);
  const env = await newEnv('both-variables');
  assert.deepEqual(names.map((name) => processEnv(env)[name]), ['on', 'workflow']);
  assert.equal(processEnv({ ...env, extra: { SF_TEST_DEFAULT_ENGINE: 'classic' } }).SF_TEST_DEFAULT_ENGINE, 'classic');
});

test('the default leaves the word workflow in the texts an sf process keeps, while another setting\'s value is still redacted', async () => {
  const env = processEnv(await newEnv('kept-words'));
  const redactor = new Redactor({ cwd: '/work/app', env: { ...env, OTHER_SETTING: 'value-of-another' } });
  assert.equal(redactor.freeText('The workflow agent sandbox could not start: value-of-another.'), 'The workflow agent sandbox could not start: [redacted].');
  assert.equal(redactor.text('the workflow\'s limit'), 'the workflow\'s limit');
});

test('request_fix and mark_clean each go through a round of the workflow engine, up to a job that is ready', TIMEOUT, async () => {
  const { env, repo } = await world('two-verdicts', [change('world'), change('reader', { 'package.json': '{}\n' }), PREPARED]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    await waitFor(serving, T, 'awaiting_review', 1);
    const fixing = await call(serving, 'request_fix', { ...JOB, content: 'Greet the reader, not the world.' });
    assert.ok(fixing.state !== 'awaiting_review' || fixing.iteration === 2, JSON.stringify(fixing));
    const item = { path: 'README.md', problem: 'Greet the reader, not the world.', expected: 'As asked.', severity: 'major' };
    const first = (await reviewOf(env, 1))!;
    assert.deepEqual([first.verdict, first.items.map(({ path, problem, expected, severity }) => ({ path, problem, expected, severity }))], ['fix', [item]]);
    await waitFor(serving, T, 'awaiting_review', 2);
    assert.match(await taskFile(repo, T), /## Fix 1\n[^]*\[R1, major\] `README\.md`: Greet the reader, not the world\. Expected: As asked\./);
    assert.equal(await reviewOf(env, 2), undefined, 'the second round waits for a verdict of its own');

    await call(serving, 'mark_clean', { ...JOB, sensitive: ['package.json'] });
    const second = (await reviewOf(env, 2))!;
    assert.deepEqual([second.verdict, second.items, second.accepted_sensitive], ['clean', [], ['package.json']]);
    await waitFor(serving, T, 'ready_for_human_review', 2);
  });
  const job = await jobOf(env);
  assert.deepEqual([job.engine, job.workflow_superseded], ['workflow', undefined]);
  assert.equal((await new JobStore(env.state).readTests('app', T, 2))?.outcome, 'passed');
  assert.equal((await reviewLog(env)).length, 2);
  assert.deepEqual(await readdir(waitsDir(env)), []);
});

test('two jobs in review at once each get their own verdict, in the other order than they started', TIMEOUT, async () => {
  const { env } = await world('two-jobs', [change('world'), change('world')], {}, ['A-1', 'A-2']);
  await served(env, async (serving) => {
    for (const ticket of ['A-1', 'A-2']) {
      await call(serving, 'start', { workspace: 'app', ticket });
      await waitFor(serving, ticket, 'awaiting_review', 1);
    }
    const first = await waiting(env, 'A-1');
    assert.notEqual((await waiting(env, 'A-2')).token, first.token);
    await call(serving, 'request_fix', { workspace: 'app', ticket: 'A-2', content: 'Only the second.' });
    assert.deepEqual((await reviewOf(env, 1, 'A-2'))!.items.map((item) => item.problem), ['Only the second.']);
    assert.equal(await reviewOf(env, 1, 'A-1'), undefined);
    assert.equal((await waiting(env, 'A-1')).token, first.token, 'the first job\'s review waits on');
    await call(serving, 'mark_clean', { workspace: 'app', ticket: 'A-1' });
    assert.equal((await reviewOf(env, 1, 'A-1'))!.verdict, 'clean');
    assert.equal((await reviewOf(env, 1, 'A-2'))!.verdict, 'fix');
    for (const ticket of ['A-1', 'A-2']) {
      assert.equal((await runCli(env, ['abort', 'app', ticket])).code, 0);
    }
  });
});

test('a Pause ends the waiting review, whose process and files go; after the Resume its second launch takes the verdict', TIMEOUT, async () => {
  const { env } = await world('paused', [change('world'), PREPARED]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    const first = await waiting(env);
    const paused = await runCli(env, ['pause', 'app', T]);
    assert.equal(paused.code, 0, paused.stdout + paused.stderr);
    assert.equal((await jobOf(env)).state, 'paused');
    await until('the paused review to end', async () => !alive(first.pid));
    assert.deepEqual(await readdir(waitsDir(env)), []);
    const resumed = await runCli(env, ['resume', 'app', T]);
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    assert.notEqual((await waiting(env)).token, first.token);
    await call(serving, 'mark_clean', JOB);
    assert.equal((await reviewOf(env, 1))!.verdict, 'clean');
    await waitFor(serving, T, 'ready_for_human_review', 1);
  });
  assert.equal((await reviewLog(env)).length, 2);
});

test('an Abort ends the waiting review, whose process and files go; a verdict after it is refused', TIMEOUT, async () => {
  const { env } = await world('aborted', [change('world')]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    const { pid } = await waiting(env);
    assert.equal((await runCli(env, ['abort', 'app', T])).code, 0);
    await until('the aborted review to end', async () => !alive(pid));
    assert.deepEqual(await readdir(waitsDir(env)), []);
    assert.equal((await refused(serving, 'mark_clean', JOB)).code, 'invalid_state');
    await assert.rejects(call(serving, 'request_fix', { ...JOB, content: 'Too late.' }), /invalid_state/);
    assert.equal(await reviewOf(env, 1), undefined);
  });
});

test('a waiting review whose runner is killed ends by itself and removes its files', TIMEOUT, async () => {
  const { env } = await world('runner-killed', [change('world')]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    const { pid, token } = await waiting(env);
    process.kill(Number((await readFile(join(env.state, 'jobs', 'app', T, 'runner.pid'), 'utf8')).split(/\s/)[0]), 'SIGKILL');
    await until('the review to end', async () => !alive(pid));
    assert.equal(await exists(join(waitsDir(env), `${token}.json`)), false);
    assert.equal((await runCli(env, ['abort', 'app', T])).code, 0);
  });
  assert.deepEqual(await readdir(waitsDir(env)), []);
});

test('a call whose review is killed before it takes the answer fails at once, and leaves no file', TIMEOUT, async () => {
  const { env } = await world('review-killed', [change('world')]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    const { pid, token } = await waiting(env);
    process.kill(pid, 'SIGSTOP');
    const given = assert.rejects(call(serving, 'mark_clean', JOB), /app\/T-1 did not take the verdict: its review ended without it/);
    await until('the call to answer', () => exists(join(waitsDir(env), `${token}.answer`)));
    // The runner first: it would end the job's review as failed.
    for (const each of [Number((await readFile(join(env.state, 'jobs', 'app', T, 'runner.pid'), 'utf8')).split(/\s/)[0]), pid]) {
      process.kill(each, 'SIGKILL');
    }
    await given;
    assert.equal(await reviewOf(env, 1), undefined);
    assert.equal((await runCli(env, ['abort', 'app', T])).code, 0);
  });
  assert.deepEqual(await readdir(waitsDir(env)), []);
});

test('two calls at once for one review: one gives its verdict, the other fails', TIMEOUT, async () => {
  const { env } = await world('two-calls', [change('world'), change('reader')]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    await waiting(env);
    const contents = ['The first call.', 'The second call.'];
    const ends = await Promise.allSettled(contents.map((content) => call(serving, 'request_fix', { ...JOB, content })));
    assert.deepEqual(ends.map((end) => end.status).sort(), ['fulfilled', 'rejected'], JSON.stringify(ends));
    const given = contents[ends.findIndex((end) => end.status === 'fulfilled')];
    assert.deepEqual((await reviewOf(env, 1))!.items.map((item) => item.problem), [given]);
    assert.equal((await runCli(env, ['abort', 'app', T])).code, 0);
  });
});

test('without a waiting review the verdict fails once its time is over, and at once when the job is aborted meanwhile', TIMEOUT, async () => {
  const { env } = await world('no-review', [change('world')]);
  // A script of reviews: its review waits for the test's file, not for a verdict.
  await reviewScript(env, [{ startFile: 'review.started', waitFile: 'never' }]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    await waitFor(serving, T, 'awaiting_review', 1);
    await until('the review to start', () => exists(join(env.home, 'review.started')));
    await assert.rejects(call(serving, 'mark_clean', JOB, { reviewMs: 500 }), { message: 'Timed out waiting for the Claude review of app/T-1.' });
    assert.equal((await jobOf(env)).state, 'awaiting_review');
    const given = assert.rejects(call(serving, 'mark_clean', JOB), /app\/T-1 did not take the verdict: the job is aborted/);
    // The call reads the job in review first.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal((await runCli(env, ['abort', 'app', T])).code, 0);
    await given;
    assert.equal(await reviewOf(env, 1), undefined);
  });
});

test('a review that starts to wait only after the call\'s time is over gets no answer from it, and waits for the next call', TIMEOUT, async () => {
  // The fake Claude, whose code review starts only once the test lets it.
  const held = join(temp, 'held-claude.mjs');
  await writeFile(held, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
const home = process.env.HOME;
if (process.argv.some((arg) => arg.includes('accepted_sensitive'))) {
  writeFileSync(home + '/review.held', '');
  while (!existsSync(home + '/review.go')) {
    if (!existsSync(home)) {
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`, { mode: 0o755 });
  const { env } = await world('late-review', [change('world'), PREPARED], { SF_CLAUDE: held });
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    await waitFor(serving, T, 'awaiting_review', 1);
    await until('the review to be held', () => exists(join(env.home, 'review.held')));
    const called = Date.now();
    const late = assert.rejects(call(serving, 'request_fix', { ...JOB, content: 'Too late.' }, { reviewMs: 1_500 }), { message: 'Timed out waiting for the Claude review of app/T-1.' });
    // The call looks for the review meanwhile; its time ends while this process is stopped, and so does
    // the review's start.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    writeFileSync(join(env.home, 'review.go'), '');
    frozenUntil('the late review to wait', () => tokensNow(env).length === 1 && Date.now() > called + 4_000);
    const [token] = tokensNow(env);
    await late;
    assert.deepEqual(await readdir(waitsDir(env)), [`${token}.json`]);
    assert.equal(await reviewOf(env, 1), undefined);
    assert.equal((await jobOf(env)).state, 'awaiting_review');

    await call(serving, 'mark_clean', JOB);
    assert.equal((await reviewOf(env, 1))!.verdict, 'clean');
    await waitFor(serving, T, 'ready_for_human_review', 1);
  });
  assert.equal((await reviewLog(env)).length, 1);
});

test('an answer that the job takes only after the call\'s time is over is no success; one that is not taken by then is withdrawn, and the next call answers the review', TIMEOUT, async (t) => {
  const { env } = await world('late-taken', [change('world'), change('reader'), PREPARED]);
  const jobFile = join(new JobStore(env.state).dir('app', T), 'job.json');
  // A mark_clean that answers the stopped review of the iteration, and whose minute is over at its next
  // look; meanwhile: what happens before that look.
  const overtime = async (serving: Served, { pid, token }: { pid: number; token: string }, meanwhile: () => void): Promise<void> => {
    process.kill(pid, 'SIGSTOP');
    const late = assert.rejects(call(serving, 'mark_clean', JOB),/^AssertionError.*Timed out waiting for app\/T-1 to take the verdict/);
    await until('the call to answer', () => exists(join(waitsDir(env), `${token}.answer`)));
    meanwhile();
    const now = Date.now.bind(Date);
    const clock = t.mock.method(Date, 'now', () => now() + 61_000);
    try {
      await late;
    } finally {
      clock.mock.restore();
    }
  };
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    const first = await waiting(env);
    await overtime(serving, first, () => undefined);
    assert.deepEqual(await readdir(waitsDir(env)), [`${first.token}.json`]);
    process.kill(first.pid, 'SIGCONT');
    await call(serving, 'request_fix', { ...JOB, content: 'Greet the reader.' });
    assert.equal((await reviewOf(env, 1))!.verdict, 'fix');

    await waitFor(serving, T, 'awaiting_review', 2);
    const second = await waiting(env);
    await overtime(serving, second, () => {
      process.kill(second.pid, 'SIGCONT');
      frozenUntil('the job to take the verdict', () => JSON.parse(readFileSync(jobFile, 'utf8')).state !== 'awaiting_review');
    });
    assert.equal((await reviewOf(env, 2))!.verdict, 'clean');
    await waitFor(serving, T, 'ready_for_human_review', 2);
  });
  assert.equal((await reviewLog(env)).length, 2);
  assert.deepEqual(await readdir(waitsDir(env)), []);
});

// A review that is launched again while a call waits for its answer to be taken: the first launch is
// stopped before it can take it, and the Pause and the Resume happen between two looks of the call.
async function launchedAgain(name: string, work: (serving: Served, env: Env, first: Promise<unknown>, again: () => string) => Promise<void>): Promise<void> {
  const { env } = await world(name, [change('world'), PREPARED]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    const { pid, token } = await waiting(env);
    process.kill(pid, 'SIGSTOP');
    const first = call(serving, 'mark_clean', JOB);
    first.catch(() => undefined); // the test awaits it later
    await until('the first call to answer', () => exists(join(waitsDir(env), `${token}.answer`)));
    await work(serving, env, first, () => {
      for (const command of ['pause', 'resume']) {
        execFileSync(process.execPath, [CLI, command, 'app', T], { env: processEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
      }
      frozenUntil('the second launch to wait', () => tokensNow(env).some((each) => each !== token));
      return tokensNow(env).find((each) => each !== token)!;
    });
    assert.equal(alive(pid), false);
    await waitFor(serving, T, 'ready_for_human_review', 1);
  });
  assert.equal((await reviewLog(env)).length, 2);
  assert.deepEqual(await readdir(waitsDir(env)), []);
}

test('a review launched again while a call is under way gets no answer from that call, which fails; it waits for one of its own', TIMEOUT, async () => {
  await launchedAgain('launched-again', async (serving, env, first, again) => {
    const second = again();
    await assert.rejects(first, /app\/T-1 did not take the verdict: its review ended without it/);
    assert.deepEqual(await readdir(waitsDir(env)), [`${second}.json`]);
    assert.equal(await reviewOf(env, 1), undefined);
    await call(serving, 'mark_clean', { ...JOB, sensitive: ['package.json'] });
    assert.deepEqual((await reviewOf(env, 1))!.accepted_sensitive, ['package.json']);
  });
});

test('a call does not take the same verdict of a later launch for its own', TIMEOUT, async () => {
  await launchedAgain('same-verdict', async (_serving, env, first, again) => {
    const second = again();
    const answer = join(waitsDir(env), `${second}.answer`);
    writeFileSync(`${answer}.tmp`, JSON.stringify({ verdict: 'clean', summary: 'Of the second launch.', items: [], accepted_sensitive: [] }));
    renameSync(`${answer}.tmp`, answer);
    const record = join(new JobStore(env.state).iterationDir('app', T, 1), 'review.json');
    frozenUntil('the second launch\'s verdict to be recorded', () => existsSync(record) && !existsSync(answer));
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).verdict, 'clean');
    await assert.rejects(first, /app\/T-1 did not take the verdict/);
    assert.equal((await reviewOf(env, 1))!.summary, 'Of the second launch.');
  });
});

test('a job at its Codex gate has no Claude review left: a second verdict fails, and the first call ends once the gate did', TIMEOUT, async () => {
  const { env } = await world('at-the-gate', [change('world'), PREPARED], gateEnv());
  await codexScript(env, [{ startFile: 'gate.started', waitFile: 'gate.go' }]);
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    await waitFor(serving, T, 'awaiting_review', 1);
    let ended = false;
    const first = call(serving, 'mark_clean', JOB).finally(() => (ended = true));
    await until('the verdict to be recorded', async () => (await reviewOf(env, 1)) !== undefined);
    await until('the gate to start', () => exists(join(env.home, 'gate.started')));
    await assert.rejects(call(serving, 'request_fix', { ...JOB, content: 'A second verdict.' }, { reviewMs: 500 }), { message: 'Timed out waiting for the Claude review of app/T-1.' });
    assert.equal(ended, false, 'the job awaits its gate');
    await writeFile(join(env.home, 'gate.go'), '');
    await first;
    assert.equal((await reviewOf(env, 1))!.verdict, 'clean');
    await waitFor(serving, T, 'ready_for_human_review', 1);
  });
});

test('a job on the classic engine gets its verdicts by the socket\'s commands, with no review', TIMEOUT, async () => {
  const { env } = await world('classic', [change('world'), change('reader'), PREPARED], { SF_REVIEW: 'off' });
  await putEngine(env, 'app', engineFile('app', 'classic'));
  await served(env, async (serving) => {
    await call(serving, 'start', JOB);
    await waitFor(serving, T, 'awaiting_review', 1);
    const fix = await call(serving, 'request_fix', { ...JOB, content: 'Greet the reader.' });
    assert.deepEqual([fix.iteration, typeof fix.check_after_minutes], [2, 'number']);
    await waitFor(serving, T, 'awaiting_review', 2);
    assert.equal(typeof (await call(serving, 'mark_clean', JOB)).branch, 'string');
    await waitFor(serving, T, 'ready_for_human_review', 2);
  });
  assert.notEqual((await jobOf(env)).engine, 'workflow');
  assert.equal(await reviewOf(env, 1), undefined);
  assert.equal(await exists(join(env.home, 'fake-review.log')), false);
});

test('newRepo\'s test command: one that passes by default in this file, the given one, or none', async () => {
  const commands: Array<string | undefined> = [];
  for (const [name, given] of [['by-default', []], ['given', ['exit 3']], ['none', [null]]] as const) {
    const env = await newEnv(`command-${name}`);
    await newRepo(env, `command-${name}`, false, ...given);
    commands.push((await resolveWorkspace('app', env.config)).testCommand);
  }
  assert.deepEqual(commands, ['echo all tests passed', 'exit 3', undefined]);
});
