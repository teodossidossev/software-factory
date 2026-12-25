// End-to-end tests of the e2e step of MR preparation with the real sf serve and CLI, the fake
// Claude and the fake bubblewrap the harness puts first on PATH (test/support/fake-bwrap.ts), as
// test/tests-flow.test.ts drives the test step: the test command, then the e2e command, both lines
// under ### Checks; a failure is an E2E Fix, the third e2e_failed, and Accept prepares the MR; exit
// 127 is command_unavailable and Retry runs only the e2e command again; a listed port that does not
// answer before the start is e2e_unavailable; a job waits for the host-wide e2e lock another holds, and Abort ends
// the wait; SF_E2E_TIMEOUT_MS; a workspace without e2e_command prepares the MR as before; each run
// of one iteration keeps its own unified result and output log; the runner's report (summary,
// failed-spec screenshots, exclusions) is kept as evidence of its attempt only. Each run's result
// proves its command and is attached to its record, as the workflow readers
// (src/execution/workflow-command-adapters.ts) check: a workspace without e2e_command has no e2e
// step, a pass with exclusions is a pass, a same-iteration bypass is a reused pass, an Accept over a
// failure qualifies, and one over a timeout the port probe reclassified (real bubblewrap) is refused.
// What the command remembers (e2e-state): replaced, kept, private, the job's own across a Restart,
// in the new worktree after a hand-over and Ask for changes, and left alone by a run that lost the job.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_E2E_TIMEOUT_MS, loadConfig, MAX_E2E_TIMEOUT_MS } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { checkCommandEvidence, readCommandCheck } from '../src/execution/workflow-command-adapters.js';
import { MAX_MR_TEXT_BYTES, withChecks } from '../src/mr.js';
import { TESTING_HEADING } from '../src/mr-form.js';
import { type Job, JobStore } from '../src/jobs.js';
import { loadRegistry, saveRegistry } from '../src/registry.js';
import { jobReviewResults } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import { BWRAP_CANNOT_START, bubblewrapStarts, bwrapLog, call, type Env, fakeLog, git, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

const TITLE = 'feat(T-1): Change the README';

function mrText(header = TITLE): string {
  return [
    header, '',
    '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'Not checked: nothing to run.', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
}

interface Commands {
  test?: string;
  e2e?: string;
  ports?: number[];
}

// An e2e command that passes and prints a line: the quality floor asks an e2e pass for evidence that
// is not empty, and a run that printed nothing and reported nothing has none.
const PASSES = 'echo passed';

const CLEAN = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };

// Workspace app with an origin and the commands given; the test command passes when none is given.
async function e2eEnv(name: string, commands: Commands, extra: Record<string, string> = {}, options: { realBwrap?: boolean } = {}): Promise<{ env: Env; repo: string }> {
  const env = await newEnv(name, extra, options);
  const repo = await newRepo(env, `${name}-repo`, true);
  await setCommands(env, repo, commands);
  await putTask(env, repo, 'T-1', 'Change README');
  return { env, repo };
}

const setCommands = (env: Env, repo: string, commands: Commands): Promise<void> => saveRegistry({ workspaces: { app: {
  read_checkout: repo, test_command: commands.test ?? 'exit 0', ...(commands.e2e !== undefined ? { e2e_command: commands.e2e } : {}),
  ...(commands.ports !== undefined ? { e2e_ports: commands.ports } : {}),
} } }, env.config);

const jobDir = (env: Env): string => join(env.state, 'jobs', 'app', 'T-1');
const jobJson = async (env: Env): Promise<Record<string, any>> => JSON.parse(await readFile(join(jobDir(env), 'job.json'), 'utf8'));
const record = async (env: Env, kind: 'tests' | 'e2e', iteration: number): Promise<Record<string, any>> => JSON.parse(await readFile(join(jobDir(env), `${kind}-${iteration}.json`), 'utf8'));
const taskText = (repo: string): Promise<string> => readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8');
const lockFile = (env: Env): string => join(env.state, 'e2e.lock');

async function events(env: Env): Promise<Array<Record<string, any>>> {
  return (await readFile(join(jobDir(env), 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

const ofType = async (env: Env, type: string): Promise<Array<Record<string, any>>> => (await events(env)).filter((event) => event.type === type);

// The e2e step's unified results of the job, in the order they started.
async function e2eResults(env: Env): Promise<ReviewResult[]> {
  const jobs = new JobStore(env.state);
  return (await jobReviewResults(jobs, (await jobs.read('app', 'T-1'))!)).filter((result) => result.step === 'e2e');
}

// The job store and the job as stored now, for the workflow readers; the commit_tree of iteration n.
async function storedJob(env: Env): Promise<{ jobs: JobStore; job: Job }> {
  const jobs = new JobStore(env.state);
  return { jobs, job: (await jobs.read('app', 'T-1'))! };
}
const commitTree = async (env: Env, n: number): Promise<string> => (await new JobStore(env.state).readMeta('app', 'T-1', n)).commit_tree!;

// The pids of the processes whose argv is exactly argv.
async function processesOf(argv: string[]): Promise<number[]> {
  const wanted = `${argv.join('\0')}\0`;
  const pids: number[] = [];
  for (const name of await readdir('/proc')) {
    if (/^\d+$/.test(name) && (await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')) === wanted) {
      pids.push(Number(name));
    }
  }
  return pids;
}

async function until(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// A `sleep 60` only this test runs: 60 seconds and a fraction nobody else uses.
const slowSleep = (): string[] => ['sleep', `60.${String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')}`];

// A TCP port of 127.0.0.1 nothing listens on (one the kernel just gave and took back).
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// Holds the e2e lock file as the coordinator's scripts do (`flock <file> <cmd>`), with "coordinator
// script" as its holder line, until release ends it.
async function holdLock(file: string): Promise<{ child: ChildProcess; release: () => Promise<void> }> {
  const child = spawn('flock', [file, '/bin/sh', '-c', `printf 'coordinator script\\n' > "$0"; echo held; exec cat >/dev/null`, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('error', reject);
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  return { child, release: async () => {
    child.stdin!.end();
    await exited;
  } };
}

// Whether something holds the file's flock lock now.
function lockHeld(file: string): boolean {
  try {
    execFileSync('flock', ['--nonblock', file, 'true']);
    return false;
  } catch {
    return true;
  }
}

test('withChecks: several lines in order; a list cut to fit MAX_MR_TEXT_BYTES names the records of the lines cut', () => {
  const testing = (body: string): string => `t\n\n## Testing\n${body}\n## Screenshots\nN/A\n`;
  const testLine = '- Tests: passed in 1 s.';
  const e2eLine = '- End-to-end tests: passed in 2 s.';
  assert.equal(withChecks(testing('- Unit tests.'), TESTING_HEADING, [testLine, e2eLine], 3, ['tests', 'e2e']), testing(`- Unit tests.\n\n### Checks\n${testLine}\n${e2eLine}\n`));
  // A body that leaves room for one line and the closing line, not for both lines.
  const filler = (room: number): string => `- ${'x'.repeat(MAX_MR_TEXT_BYTES - Buffer.byteLength(testing('- \n\n### Checks\n')) - room)}`;
  const one = filler(Buffer.byteLength(`${testLine}\n- See e2e-3.json of the job.\n`));
  assert.equal(withChecks(testing(one), TESTING_HEADING, [testLine, e2eLine], 3, ['tests', 'e2e']), testing(`${one}\n\n### Checks\n${testLine}\n- See e2e-3.json of the job.\n`));
  // Only the e2e command's line, cut: its own record is named.
  const none = filler(Buffer.byteLength('- See e2e-3.json of the job.\n'));
  assert.equal(withChecks(testing(none), TESTING_HEADING, [e2eLine], 3, ['e2e']), testing(`${none}\n\n### Checks\n- See e2e-3.json of the job.\n`));
  // One line as a string, longer than the closing line, cut: the test command's record.
  const bare = filler(Buffer.byteLength('- See tests-3.json of the job.\n'));
  assert.equal(withChecks(testing(bare), TESTING_HEADING, '- Tests: passed in 12 s in an earlier run on the same tree; not run again.', 3), testing(`${bare}\n\n### Checks\n- See tests-3.json of the job.\n`));
});

test('E2E-1: the test command, then the e2e command: both in order, and the MR text and the commit carry both ### Checks lines', async () => {
  const { env, repo } = await e2eEnv('e2e-pass', { test: 'exit 0', e2e: 'cat "$E2E_CHANGED_FILES"; echo "base=$E2E_BASE_COMMIT"' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    const base = (await jobJson(env)).base_commit as string;
    assert.match(base, /^[0-9a-f]{40}$/u);
    assert.equal((await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' })).state, 'preparing_mr');
    const ready = await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const e2e = await record(env, 'e2e', 1);
    assert.deepEqual([e2e.command, e2e.outcome, e2e.exit_code, e2e.output, e2e.ports, e2e.failed_tests], ['cat "$E2E_CHANGED_FILES"; echo "base=$E2E_BASE_COMMIT"', 'passed', 0, `README.md\nbase=${base}\n`, [], []]);
    assert.equal((await record(env, 'tests', 1)).outcome, 'passed');
    const steps = (await events(env)).filter((event) => ['tests_started', 'tests', 'e2e_waiting', 'e2e_started', 'e2e'].includes(event.type));
    assert.deepEqual(steps.map((event) => event.type), ['tests_started', 'tests', 'e2e_started', 'e2e']);
    const [, , started, ended] = steps;
    assert.deepEqual(Object.keys(started!).sort(), ['command', 'iteration', 'ports', 'run', 'timeout_ms', 'ts', 'type']);
    assert.deepEqual([started!.iteration, started!.command, started!.ports, started!.timeout_ms], [1, e2e.command, [], DEFAULT_E2E_TIMEOUT_MS]);
    // Output without a Cypress header gives no progress.
    assert.deepEqual(await ofType(env, 'e2e_progress'), []);
    assert.equal(ended!.run, started!.run);
    // The record starts at the lock's grant, before the e2e_started event was written.
    assert.ok(Date.parse(e2e.started_at) <= Date.parse(started!.ts as string), `${e2e.started_at} ${String(started!.ts)}`);
    assert.deepEqual([ended!.outcome, ended!.failed_tests, ended!.exit_code, ended!.timed_out], ['passed', 0, 0, false]);
    // The command ran through bwrap (the fake, first on PATH): the test command, then the e2e command.
    assert.deepEqual((await bwrapLog(env)).map((run) => run.argv.at(-1)), ['exit 0', e2e.command]);
    const checks = /\n## Testing\nNot checked: nothing to run\.\n\n### Checks\n- Tests: passed in \d+ s\.\n- End-to-end tests: passed in \d+ s\.\n\n## Screenshots\n/u;
    assert.match(await readFile(join(jobDir(env), 'mr.md'), 'utf8'), checks);
    assert.match(git(repo, 'log', '-1', '--format=%B', ready.branch), /### Checks\n- Tests: passed in \d+ s\.\n- End-to-end tests: passed in \d+ s\.\n/u);
    // The turn that wrote the text was told of both, in the same words and without a command.
    const asked = (await fakeLog(env)).map(({ prompt }) => prompt).find((prompt) => prompt.startsWith('MR preparation for T-1'))!;
    assert.match(asked, /do not name them as not checked:\n- Tests: passed in \d+ s\.\n- End-to-end tests: passed in \d+ s\.\n/u);
    assert.equal(asked.includes('E2E_CHANGED_FILES'), false);
    // The lock was let go: nobody holds it now.
    assert.equal(lockHeld(lockFile(env)), false);
    // The e2e result proves its command on the iteration's tree, captured once the lock was held.
    // Its completion is a fresh pass; bypassed on the same iteration (a later preparation), it is a
    // reused pass of that very attempt, which cites its log.
    const tree = await commitTree(env, 1);
    const [result] = await e2eResults(env);
    assert.deepEqual([e2e.workflow_result, result!.command_proof?.tree, result!.command_proof?.outcome], [{ attempt: result!.attempt, tree }, tree, 'passed']);
    const { jobs, job } = await storedJob(env);
    const current = { step: 'e2e', iteration: 1, attempt: result!.attempt };
    assert.equal((await readCommandCheck(jobs, job, 'e2e', tree, e2e.command, 'completion', result!.attempt)).disposition, 'fresh_pass');
    const bypassed = await readCommandCheck(jobs, job, 'e2e', tree, e2e.command, 'bypass');
    assert.deepEqual([bypassed.disposition, bypassed.result?.status, bypassed.attempt, bypassed.evidenceAttempt], ['reused_pass', 'pass', current, current]);
    assert.deepEqual(await checkCommandEvidence(jobs, job, [bypassed]), { status: 'pass', attempt: current, path: `evidence/e2e/${result!.attempt}/output.log` });
  } finally {
    await stop(served);
  }
});

test('E2E-2: a failure is an E2E Fix with the failing tests; the third is e2e_failed; Accept prepares the MR with the failed line and runs nothing again', async () => {
  const command = 'echo "E2E-FAILED: login.cy.ts › shows an error"; exit 1';
  const { env, repo } = await e2eEnv('e2e-fail', { test: 'exit 0', e2e: command }, { SF_REVIEW: 'on', SF_MAX_ITERATIONS: '1' });
  await script(env, [
    { write: { 'README.md': 'one\n' }, text: 'iteration 1' },
    { write: { 'README.md': 'two\n' }, run: [['cp', join(jobDir(env), 'job.json'), join(env.home, 'job-2.json')]], text: 'iteration 2' },
    { write: { 'README.md': 'three\n' }, run: [['cp', join(jobDir(env), 'job.json'), join(env.home, 'job-3.json')]], text: 'iteration 3' },
    { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' },
  ]);
  const clean = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
  await reviewScript(env, [clean, clean, clean]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 3);
    assert.equal(stopped.error.code, 'e2e_failed');
    assert.equal(stopped.error.message, `The workspace's e2e specs still fail after 2 E2E Fix rounds: \`${command}\` (exit 1) on iteration 3. Accept the iteration without passing e2e specs (sf accept), or tell the Implementer what to do (sf say).`);
    const task = await taskText(repo);
    // The first E2E Fix is a pointer line now, its body saved whole in the job directory.
    assert.equal(task.match(/^## Fix \d+: E2E(?=$| \(full text: )/gmu)?.length, 2, task);
    assert.equal(task.match(/^## Fix \d+: Tests/gmu), null, task);
    for (const n of [1, 2]) {
      const section = await readFile(join(env.state, 'jobs', 'app', 'T-1', 'iterations', String(n).padStart(3, '0'), 'fix.md'), 'utf8');
      assert.ok(section.startsWith(`## Fix ${n}: E2E\n`) && section.includes(['The failing tests it listed:', '', '```text', 'login.cy.ts › shows an error', '```'].join('\n')), section);
    }
    assert.ok(task.endsWith(await readFile(join(env.state, 'jobs', 'app', 'T-1', 'iterations', '002', 'fix.md'), 'utf8')), task);
    // An E2E Fix uses up neither SF_MAX_ITERATIONS (1 here) nor an MR attempt: the job as each one's turn found it.
    assert.equal((await jobJson(env)).fixes, 0);
    for (const turn of ['job-2.json', 'job-3.json']) {
      const job = JSON.parse(await readFile(join(env.home, turn), 'utf8')) as Job;
      assert.deepEqual([job.state, job.fixes, job.mr_attempts], ['working', 0, 0], turn);
    }
    assert.deepEqual(await Promise.all([1, 2, 3].map(async (n) => (await record(env, 'e2e', n)).outcome)), ['failed', 'failed', 'failed']);

    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 3);
    const e2e = await record(env, 'e2e', 3);
    assert.deepEqual([e2e.outcome, e2e.accepted_from, e2e.exit_code, e2e.failed_tests, e2e.ports], ['accepted_failing', 'failed', 1, ['login.cy.ts › shows an error'], []]);
    const text = await readFile(join(jobDir(env), 'mr.md'), 'utf8');
    assert.match(text, /\n### Checks\n- Tests: passed in \d+ s\.\n- End-to-end tests: failed\.\n/u);
    // The accepted iteration ran nothing again: three runs of each command, and the Accept's e2e event.
    assert.equal((await ofType(env, 'e2e_started')).length, 3);
    assert.equal((await ofType(env, 'tests_started')).length, 3);
    const last = (await ofType(env, 'e2e')).at(-1)!;
    assert.deepEqual([last.outcome, last.failed_tests, last.iteration], ['accepted_failing', 1, 3]);
    // For the workflow: the Accept qualifies over the proved failure and cites the failed attempt;
    // the tests of the iteration passed and were not bypassed.
    const tree = await commitTree(env, 3);
    const proved = await storedJob(env);
    const failedAttempt = { step: 'e2e', iteration: 3, attempt: e2e.workflow_result.attempt };
    const acceptedCheck = await readCommandCheck(proved.jobs, proved.job, 'e2e', tree, command, 'bypass');
    assert.deepEqual([acceptedCheck.disposition, acceptedCheck.result?.status, acceptedCheck.reason, acceptedCheck.floorEligible, acceptedCheck.evidenceAttempt], ['accepted_failure', 'pass', 'accepted_failure', true, failedAttempt]);
    const testsCheck = await readCommandCheck(proved.jobs, proved.job, 'tests', tree, 'exit 0', 'completion', (await record(env, 'tests', 3)).workflow_result.attempt);
    assert.equal(testsCheck.disposition, 'fresh_pass');
    // Its evidence: each check its own, the tests' empty log (they printed nothing) and the e2e
    // failure's log; the pass names the first check's.
    const testsAttempt = testsCheck.evidenceAttempt!;
    assert.deepEqual(await checkCommandEvidence(proved.jobs, proved.job, [testsCheck, acceptedCheck]), { status: 'pass', attempt: testsAttempt, path: `evidence/tests/${testsAttempt.attempt}/output.log` });
    assert.deepEqual(await checkCommandEvidence(proved.jobs, proved.job, [acceptedCheck, testsCheck]), { status: 'pass', attempt: failedAttempt, path: `evidence/e2e/${failedAttempt.attempt}/output.log` });
  } finally {
    await stop(served);
  }
});

test('E2E-2: the stop at the third failure puts the MR attempts back to their value before the preparation', { todo: 'the stop of a check\'s gate keeps the MR attempt that the stopped preparation counted' }, async () => {
  const { env } = await e2eEnv('e2e-fail-attempts', { e2e: 'exit 1' });
  await script(env, [1, 2, 3].map((n) => ({ write: { 'README.md': `${n}\n` }, text: `iteration ${n}` })));
  await reviewScript(env, [CLEAN, CLEAN, CLEAN]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 3)).error.code, 'e2e_failed');
    assert.equal((await jobJson(env)).mr_attempts, 0);
  } finally {
    await stop(served);
  }
});

test('E2E-3: exit 127 is command_unavailable; Retry runs the e2e command again, not the tests', async () => {
  // Retry needs a clean Claude review of the iteration.
  const { env, repo } = await e2eEnv('e2e-retry', { test: 'exit 0', e2e: 'exit 127' }, { SF_REVIEW: 'on' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    // The message offers no Accept, which this engine refuses here.
    assert.equal(stopped.error.code, 'command_unavailable');
    assert.deepEqual(stopped.error.message.split('\n'), [
      'the command was not found (exit 127).',
      "The workspace's e2e command `exit 127` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry.",
    ]);
    assert.equal((await jobJson(env)).mr_attempts, 0);

    const again = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'command_unavailable');
    assert.equal((await ofType(env, 'e2e_started')).length, 2);
    assert.equal((await ofType(env, 'tests_started')).length, 1);

    await setCommands(env, repo, { test: 'exit 0', e2e: PASSES });
    const fixed = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal((await record(env, 'e2e', 1)).outcome, 'passed');
    assert.equal((await ofType(env, 'tests_started')).length, 1);
    // The Retries bypassed the tests: for the workflow their pass on this iteration is a reused
    // pass of the one run. The e2e completion holds only the last run's attempt.
    const tree = await commitTree(env, 1);
    const { jobs, job } = await storedJob(env);
    const testsAttempt = (await record(env, 'tests', 1)).workflow_result.attempt;
    const testsCheck = await readCommandCheck(jobs, job, 'tests', tree, 'exit 0', 'bypass');
    assert.deepEqual([testsCheck.disposition, testsCheck.evidenceAttempt], ['reused_pass', { step: 'tests', iteration: 1, attempt: testsAttempt }]);
    const runs = await e2eResults(env);
    assert.deepEqual(runs.map((result) => [result.status, result.command_proof?.outcome]), [['needs_human', 'unavailable'], ['needs_human', 'unavailable'], ['pass', 'passed']]);
    assert.equal((await record(env, 'e2e', 1)).workflow_result.attempt, runs[2]!.attempt);
    assert.equal((await readCommandCheck(jobs, job, 'e2e', tree, PASSES, 'completion', runs[2]!.attempt)).disposition, 'fresh_pass');
    assert.equal((await readCommandCheck(jobs, job, 'e2e', tree, 'exit 127', 'completion', runs[0]!.attempt)).reason, 'proof_gap');
  } finally {
    await stop(served);
  }
});

test('E2E-3: a command that says why it cannot run (E2E-CANNOT-RUN: and exit 126) stops the job with those words, the exit and the usual text; the same line with exit 1 is an E2E Fix', async () => {
  const says = "echo 'E2E-CANNOT-RUN: the dependencies are not installed'";
  const { env, repo } = await e2eEnv('e2e-cannot-run', { e2e: `${says}; exit 126` }, { SF_REVIEW: 'on' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello again\n' }, text: 'iteration 2' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }, { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.deepEqual(stopped.error, {
      code: 'command_unavailable',
      message: `the dependencies are not installed (exit 126).\nThe workspace's e2e command \`${says}; exit 126\` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry.`,
    });
    await setCommands(env, repo, { e2e: `${says}; if grep -q again README.md; then exit 127; fi; exit 1` });
    const again = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    // The failure of iteration 1 is a Fix; the command says it cannot run again on iteration 2.
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 2)).error.message.split('\n')[0], 'the dependencies are not installed (exit 127).');
    const failed = await record(env, 'e2e', 1);
    assert.deepEqual([failed.outcome, failed.exit_code, Object.hasOwn(failed, 'reason')], ['failed', 1, false]);
    assert.equal((await taskText(repo)).match(/^## Fix \d+: E2E(?=$| \(full text: )/gmu)?.length, 1);
  } finally {
    await stop(served);
  }
});

test('E2E-4: a listed port that does not answer is e2e_unavailable and the command does not run', async () => {
  const port = await freePort();
  const { env } = await e2eEnv('e2e-port', { e2e: 'echo ran', ports: [port] });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'e2e_unavailable');
    assert.equal(stopped.error.message.split('\n')[0], `nothing answers on 127.0.0.1:${port}.`);
    const e2e = await record(env, 'e2e', 1);
    assert.deepEqual([e2e.outcome, e2e.reason, e2e.ports, e2e.output], ['unavailable', `nothing answers on 127.0.0.1:${port}`, [port], '']);
    assert.deepEqual((await ofType(env, 'e2e_started')).map((event) => event.ports), [[port]]);
    // Nothing but the test command ran in the sandbox.
    assert.deepEqual((await bwrapLog(env)).map((run) => run.argv.at(-1)), ['exit 0']);
    assert.equal((await jobJson(env)).fixes, 0);
  } finally {
    await stop(served);
  }
});

test('E2E-5: a job waits for the e2e lock held outside the factory, says so with the holder, then runs', async () => {
  // SF_E2E_TIMEOUT_MS runs from the lock's grant: a wait longer than it does not time the run out.
  const { env } = await e2eEnv('e2e-wait', { e2e: PASSES }, { SF_E2E_TIMEOUT_MS: '2000' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await mkdir(env.state, { recursive: true });
  const held = await holdLock(lockFile(env));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await ofType(env, 'e2e_waiting').catch(() => [])).length > 0, 'the e2e_waiting event');
    const [waiting] = await ofType(env, 'e2e_waiting');
    assert.deepEqual([waiting!.holder, waiting!.iteration, typeof waiting!.run], ['coordinator script', 1, 'string']);
    // While held, past the limit: no run, the job still preparing.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.deepEqual(await ofType(env, 'e2e_started'), []);
    assert.equal((await jobJson(env)).state, 'preparing_mr');
    await held.release();
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const [started] = await ofType(env, 'e2e_started');
    assert.equal(started!.run, waiting!.run);
    const e2e = await record(env, 'e2e', 1);
    assert.deepEqual([e2e.outcome, e2e.timed_out], ['passed', false]);
    assert.equal(lockHeld(lockFile(env)), false);
  } finally {
    await held.release();
    await stop(served);
  }
});

test('E2E-6: Abort while the job waits for the lock: aborted, no e2e_started, no record, and the lock still with its holder', async () => {
  const { env } = await e2eEnv('e2e-abort', { e2e: 'exit 0' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }]);
  await mkdir(env.state, { recursive: true });
  const held = await holdLock(lockFile(env));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await ofType(env, 'e2e_waiting').catch(() => [])).length > 0, 'the e2e_waiting event');
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    await until(async () => (await jobJson(env)).state === 'aborted', 'the abort');
    // Past a poll of the lock: the aborted wait takes nothing.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(await ofType(env, 'e2e_started'), []);
    assert.deepEqual(await ofType(env, 'e2e'), []);
    await assert.rejects(readFile(join(jobDir(env), 'e2e-1.json')), { code: 'ENOENT' });
    // A cancelled run leaves no unified result either.
    assert.deepEqual(await e2eResults(env), []);
    assert.equal(lockHeld(lockFile(env)), true);
    assert.equal(await readFile(lockFile(env), 'utf8'), 'coordinator script\n');
    assert.equal(held.child.exitCode, null);
  } finally {
    await held.release();
    await stop(served);
  }
});

test('E2E-7: SF_E2E_TIMEOUT_MS: a run past it fails, and its E2E Fix names the timeout; loadConfig takes 1 to 14400000, gives 1800000 unset, refuses 0 and 14400001 with invalid_config', async () => {
  const sleep = slowSleep();
  const { env, repo } = await e2eEnv('e2e-timeout', { e2e: sleep.join(' ') }, { SF_E2E_TIMEOUT_MS: '1000' });
  const { state } = env;
  assert.equal(DEFAULT_E2E_TIMEOUT_MS, 1_800_000);
  assert.equal(MAX_E2E_TIMEOUT_MS, 14_400_000);
  assert.equal(loadConfig({ SF_STATE_DIR: state, SF_GATE: 'off' }).e2eTimeoutMs, 1_800_000);
  for (const value of [1, 60_000, 14_400_000]) {
    assert.equal(loadConfig({ SF_STATE_DIR: state, SF_GATE: 'off', SF_E2E_TIMEOUT_MS: String(value) }).e2eTimeoutMs, value);
  }
  for (const value of ['0', '14400001', '-1', 'soon', '1.5']) {
    assert.throws(() => loadConfig({ SF_STATE_DIR: state, SF_GATE: 'off', SF_E2E_TIMEOUT_MS: value }), (error: unknown) =>
      error instanceof FactoryError && error.code === 'invalid_config' && error.message.includes('SF_E2E_TIMEOUT_MS'), value);
  }

  await script(env, [{ write: { 'README.md': 'one\n' }, text: 'iteration 1' }, { write: { 'README.md': 'two\n' }, text: 'iteration 2' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    const e2e = await record(env, 'e2e', 1);
    assert.deepEqual([e2e.outcome, e2e.timed_out, e2e.exit_code], ['failed', true, null]);
    // Its unified result: fail with the timeout as its reason; the command printed nothing, so no log.
    assert.deepEqual((await e2eResults(env)).map((result) => [result.iteration, result.status, result.reason, result.evidence, result.omissions]), [[1, 'fail', 'timed out after 1 s', [], []]]);
    const task = await taskText(repo);
    assert.ok(task.includes('## Fix 1: E2E'), task);
    assert.ok(task.includes('It timed out after 1 s and was stopped.'), task);
    await until(async () => (await processesOf(sleep)).length === 0, 'the timed-out run to end', 5000);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  } finally {
    await stop(served);
  }
});

test('E2E-12: the Cypress spec headers of a run are e2e_progress events in order before its end, afresh on a rerun; the outcomes and the start\'s keys stay, with the configured timeout_ms', async () => {
  // Two specs, the first header coloured and printed twice, one on stderr, then an exit that cannot run.
  const headers = 'printf "\\033[90m  Running:  \\033[0mlogin page.cy.ts      (1 of 2)\\n"; printf "  Running:  login page.cy.ts  (1 of 2)\\n"; printf "  Running:  forms/a.cy.ts  (2 of 2)\\n" >&2';
  const { env, repo } = await e2eEnv('e2e-progress', { test: 'exit 0', e2e: `${headers}; exit 127` }, { SF_REVIEW: 'on', SF_E2E_TIMEOUT_MS: '600000' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'command_unavailable');
    assert.equal(stopped.error.message.split('\n')[0], 'the command was not found (exit 127).');
    await setCommands(env, repo, { test: 'exit 0', e2e: `${headers}; exit 0` });
    const again = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal((await record(env, 'e2e', 1)).outcome, 'passed');
    const steps = (await events(env)).filter((event) => ['e2e_started', 'e2e_progress', 'e2e'].includes(event.type));
    assert.deepEqual(steps.map((event) => event.type === 'e2e_progress' ? `${event.n}/${event.m} ${event.spec}` : `${event.type}${event.type === 'e2e' ? ` ${event.outcome}` : ''}`), [
      'e2e_started', '1/2 login page.cy.ts', '2/2 forms/a.cy.ts', 'e2e unavailable',
      'e2e_started', '1/2 login page.cy.ts', '2/2 forms/a.cy.ts', 'e2e passed',
    ]);
    for (const [index, event] of steps.entries()) {
      const started = steps[index < 4 ? 0 : 4]!;
      assert.equal(event.run, started.run);
      assert.equal(event.iteration, 1);
      assert.ok(Date.parse(event.ts as string) >= Date.parse(started.ts as string), `${String(event.ts)} ${String(started.ts)}`);
      if (event.type === 'e2e_progress') {
        assert.deepEqual(Object.keys(event).sort(), ['iteration', 'm', 'n', 'run', 'spec', 'ts', 'type']);
      }
    }
    assert.notEqual(steps[0]!.run, steps[4]!.run);
    assert.deepEqual(Object.keys(steps[0]!).sort(), ['command', 'iteration', 'ports', 'run', 'timeout_ms', 'ts', 'type']);
    assert.deepEqual([steps[0]!.timeout_ms, steps[4]!.timeout_ms], [600_000, 600_000]);
  } finally {
    await stop(served);
  }
});

test('E2E-9: each run of one iteration (unavailable, Retry, Retry) keeps its own unified result and log; the record is the last run\'s, and the stops and the MR text name none of them', async () => {
  const command = 'echo "e2e run $(date +%s%N)"; exit 127';
  const { env, repo } = await e2eEnv('e2e-results', { test: 'exit 0', e2e: command }, { SF_REVIEW: 'on' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.deepEqual([stopped.error.code, stopped.error.message.split('\n')[0]], ['command_unavailable', 'the command was not found (exit 127).']);
    const again = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'command_unavailable');
    await setCommands(env, repo, { test: 'exit 0', e2e: 'echo e2e passed' });
    const fixed = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const results = await e2eResults(env);
    assert.deepEqual(results.map((result) => [result.iteration, result.status, result.reason, result.classic_reason, result.omissions]), [
      [1, 'needs_human', 'the command was not found (exit 127)', 'the command was not found (exit 127)', []],
      [1, 'needs_human', 'the command was not found (exit 127)', 'the command was not found (exit 127)', []],
      [1, 'pass', null, null, []],
    ]);
    assert.equal(new Set(results.map((result) => result.attempt)).size, 3);
    const logs = await Promise.all(results.map(async (result) => readFile(join(jobDir(env), result.evidence[0]!.path), 'utf8')));
    assert.match(logs[0]!, /^e2e run \d+\n$/u);
    assert.match(logs[1]!, /^e2e run \d+\n$/u);
    assert.notEqual(logs[0], logs[1]);
    assert.equal(logs[2], 'e2e passed\n');
    // The record is the last run's, and the MR text names neither results nor evidence.
    assert.deepEqual([(await record(env, 'e2e', 1)).outcome, (await record(env, 'e2e', 1)).output], ['passed', 'e2e passed\n']);
    const text = await readFile(join(jobDir(env), 'mr.md'), 'utf8');
    assert.ok(text.includes('\n- End-to-end tests: passed in '), text);
    assert.equal(/evidence|result-|output\.log/u.test(text), false, text);
    // One e2e event per run, as before.
    assert.equal((await ofType(env, 'e2e')).length, 3);
  } finally {
    await stop(served);
  }
});

test('E2E-10: the runner\'s report: a failure keeps its summary and failed-spec screenshot as evidence, a pass its exclusions; the classic Fix, records, stops and MR text are as without them', async () => {
  const command = [
    'd="$E2E_ARTIFACT_DIR"',
    'if grep -q two README.md; then printf \'["known.cy.ts › skipped"]\' > "$d/exclusions.json"; printf \'all passing\\n\' > "$d/summary.txt"; exit 0; fi',
    'printf \'2 failing\\n\' > "$d/summary.txt"', 'printf \'\\211PNG\\r\\n\\032\\nshot\' > "$d/login.png"',
    'printf \'[{"spec":"login.cy.ts › shows an error","file":"login.png"},{"spec":"x","file":"../escape.png"}]\' > "$d/screenshots.json"',
    'echo "E2E-FAILED: login.cy.ts › shows an error"', 'exit 1',
  ].join('; ');
  const { env, repo } = await e2eEnv('e2e-report', { test: 'exit 0', e2e: command }, { SF_REVIEW: 'on' });
  await script(env, [
    { write: { 'README.md': 'one\n' }, text: 'iteration 1' },
    { write: { 'README.md': 'two\n' }, text: 'iteration 2' },
    { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' },
  ]);
  const clean = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
  await reviewScript(env, [clean, clean]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    const [failed, passed, ...more] = await e2eResults(env);
    assert.deepEqual(more, []);
    assert.deepEqual([failed!.iteration, failed!.status, failed!.reason, 'exclusions' in failed!], [1, 'fail', 'exit 1', false]);
    const folder = `evidence/e2e/${failed!.attempt}/`;
    assert.deepEqual(failed!.evidence.map((entry) => [entry.kind, entry.path, entry.note, entry.producer]), [
      ['log', `${folder}output.log`, "the command's combined stdout and stderr, redacted", 'e2e'],
      ['summary', `${folder}summary.txt`, 'e2e run summary', 'e2e'],
      ['screenshot', `${folder}failed-1.png`, 'login.cy.ts › shows an error', 'e2e'],
    ]);
    assert.deepEqual(failed!.omissions, [{ kind: 'screenshot', reason: 'unsafe path' }]);
    assert.equal(await readFile(join(jobDir(env), folder, 'summary.txt'), 'utf8'), '2 failing\n');
    assert.deepEqual(await readFile(join(jobDir(env), folder, 'failed-1.png')), Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\nshot', 'latin1')]));
    // A pass with exclusions stays a pass and lists them (its command printed nothing: no log).
    assert.deepEqual([passed!.iteration, passed!.status, passed!.exclusions, passed!.evidence.map((entry) => entry.kind), passed!.omissions], [2, 'pass', ['known.cy.ts › skipped'], ['summary'], []]);
    assert.equal(await readFile(join(jobDir(env), passed!.evidence[0]!.path), 'utf8'), 'all passing\n');
    // For the workflow the pass with its exclusions is a fresh pass; with no log, its summary is the evidence.
    const proved = await storedJob(env);
    const passCheck = await readCommandCheck(proved.jobs, proved.job, 'e2e', await commitTree(env, 2), command, 'completion', passed!.attempt);
    assert.deepEqual([passCheck.disposition, passCheck.result?.status, passCheck.floorEligible], ['fresh_pass', 'pass', true]);
    assert.deepEqual(await checkCommandEvidence(proved.jobs, proved.job, [passCheck]), { status: 'pass', attempt: { step: 'e2e', iteration: 2, attempt: passed!.attempt }, path: passed!.evidence[0]!.path });
    // The classic side: the records, one E2E Fix with the failing test, and an MR text without any of the report.
    const [first, second] = [await record(env, 'e2e', 1), await record(env, 'e2e', 2)];
    assert.deepEqual([first.outcome, first.failed_tests, second.outcome, second.failed_tests], ['failed', ['login.cy.ts › shows an error'], 'passed', []]);
    const task = await taskText(repo);
    assert.equal(task.match(/^## Fix \d+: E2E$/gmu)?.length, 1, task);
    // (The command itself, quoted in the Fix, names the runner's files; the report's contents and the
    // evidence do not appear.)
    const stored = (text: string): boolean => text.includes(failed!.attempt) || text.includes(passed!.attempt) || /evidence\/|failed-1\.png|e2e run summary|Excluded known failures/u.test(text);
    assert.equal(stored(task), false, task);
    const text = await readFile(join(jobDir(env), 'mr.md'), 'utf8');
    assert.ok(text.includes('\n- End-to-end tests: passed in '), text);
    assert.equal(stored(text), false, text);
    // The e2e event of each run came after its result, as before: one per run.
    assert.deepEqual((await ofType(env, 'e2e')).map((event) => event.outcome), ['failed', 'passed']);
  } finally {
    await stop(served);
  }
});

// A workspace whose e2e command runs the scripts given in the tests' home, one per run of the machine
// in order, each with $s the state's path; before each the state it finds goes to seen(run), a file
// outside every job. step writes a run's script; seen: the state a run found, undefined without one.
async function stateEnv(name: string, extra: Record<string, string> = {}): Promise<{ env: Env; repo: string; step: (run: number, script: string) => Promise<void>; seen: (run: number) => Promise<string | undefined>; runs: () => Promise<number> }> {
  const { env, repo } = await e2eEnv(name, {}, extra);
  const dir = join(env.home, 'state-steps');
  await mkdir(dir);
  await writeFile(join(dir, 'run.sh'), [
    `d='${dir}'`, 's="$E2E_ARTIFACT_DIR/state"', 'n=$(($(cat "$d/count" 2>/dev/null || echo 0) + 1))', 'echo "$n" > "$d/count"',
    'if [ -e "$s" ]; then cp "$s" "$d/seen-$n"; fi', '. "$d/step-$n.sh"', '',
  ].join('\n'));
  await setCommands(env, repo, { e2e: `. '${join(dir, 'run.sh')}'` });
  const read = (file: string): Promise<string | undefined> => readFile(join(dir, file), 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  return {
    env, repo, step: (run, text) => writeFile(join(dir, `step-${run}.sh`), `${text}\n`), seen: (run) => read(`seen-${run}`), runs: async () => Number((await read('count')) ?? 0),
  };
}

const stateFile = (env: Env, name = 'T-1'): string => join(env.state, 'jobs', 'app', name, 'e2e-state');

// The files under dir that hold text, relative to it (one gone since it was listed, such as the ended
// runner's pid file, holds nothing).
async function filesWith(dir: string, text: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && (await readFile(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? '' : Promise.reject(error)))).includes(text)) {
      found.push(relative(dir, path));
    }
  }
  return found.sort();
}

test('E2E-13: the state: each run finds what the last one that may leave it left; a missing one, a refused one (one omission) and a run that could not run keep it; its bytes stay out of evidence, logs, events, prompts and pages, and a reused pass runs nothing', async () => {
  const { env, step, seen, runs } = await stateEnv('e2e-state', { SF_REVIEW: 'on' });
  const [first, last] = ['remembered-by-run-1', 'remembered-by-run-5'];
  await step(1, `printf '${first}' > "$s"; echo 'E2E-FAILED: a.cy.ts'; exit 1`);
  await step(2, 'rm "$s"; exit 1');
  await step(3, 'head -c 262145 /dev/zero > "$s"; exit 1');
  await step(4, 'rm "$s"; ln -s /etc/hostname "$s"; exit 127');
  // The guard's list broken during the pass: the MR text's check stops the preparation, and the Retry goes on over the passed e2e record.
  const terms = join(env.config, 'guard-terms.txt');
  await saveRegistry({ workspaces: { app: { ...(await loadRegistry(env.config)).workspaces.app!, guard: true } } }, env.config);
  await step(5, `printf '${last}' > "$s"; echo 're:(unclosed' > '${terms}'; ${PASSES}`);
  const prepared = { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' };
  await script(env, [...['one', 'two', 'three', 'four'].map((text) => ({ write: { 'README.md': `${text}\n` }, text })), prepared, prepared]);
  await reviewScript(env, [CLEAN, CLEAN, CLEAN, CLEAN]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    // Three failures: the first left its state, the second none, the third one byte too many.
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 3)).error.code, 'e2e_failed');
    assert.deepEqual([await seen(1), await seen(2), await seen(3), await readFile(stateFile(env), 'utf8')], [undefined, first, first, first]);
    assert.equal((await stat(stateFile(env))).mode & 0o777, 0o600);
    assert.equal((await runCli(env, ['say', 'app', 'T-1', 'Go', 'on'])).code, 0);
    // A run that could not run leaves no state, and what it left is not even read: no omission.
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 4)).error.code, 'command_unavailable');
    assert.deepEqual([await seen(4), await readFile(stateFile(env), 'utf8')], [first, first]);
    assert.equal((await runCli(env, ['retry', 'app', 'T-1'])).code, 0);
    await until(async () => (await ofType(env, 'e2e')).length === 5, 'the fifth run');
    const stopped = await waitFor(served, 'T-1', 'needs_human', 4);
    assert.equal(stopped.error.code, 'guard_terms_invalid', JSON.stringify(stopped.error));
    await rm(terms);
    assert.deepEqual([await seen(5), await readFile(stateFile(env), 'utf8')], [first, last]);
    assert.deepEqual((await e2eResults(env)).map((result) => [result.status, result.omissions]), [
      ['fail', []], ['fail', []], ['fail', [{ kind: 'artifacts', reason: 'too large' }]], ['needs_human', []], ['pass', []],
    ]);
    // The Retry reuses the iteration's pass: no run, and the state's file is the very same one.
    const kept = await stat(stateFile(env));
    assert.equal((await runCli(env, ['retry', 'app', 'T-1'])).code, 0);
    await waitFor(served, 'T-1', 'ready_for_human_review', 4);
    const after = await stat(stateFile(env));
    assert.deepEqual([await runs(), after.ino, after.mtimeMs], [5, kept.ino, kept.mtimeMs]);
    // The bytes are in the job's file and nowhere else of the state directory (records, results, evidence, events, texts, the runner's log, worktrees), the
    // Task file, the agents' prompts or the job's pages.
    assert.deepEqual([await filesWith(env.state, first), await filesWith(env.state, last)], [[], ['jobs/app/T-1/e2e-state']]);
    for (const file of await filesWith(env.home, 'remembered-by-run')) {
      assert.match(file, /^state-steps\//u);
    }
    assert.ok((await fakeLog(env)).length > 0);
    for (const page of ['api/jobs/app/T-1', 'api/jobs/app/T-1/stream?from=0']) {
      const response = await fetch(new URL(page, served.dashboard));
      const text = await response.text();
      assert.deepEqual([response.status, text.includes('remembered-by-run')], [200, false], page);
    }
    assert.equal((await fetch(new URL('api/jobs/app/T-1/evidence?path=e2e-state', served.dashboard))).ok, false);
  } finally {
    await stop(served);
  }
});

test('E2E-14: the state is the job\'s: another job of the workspace finds none; a Restart starts empty, the archive keeping the file', async () => {
  const { env, repo, step, seen } = await stateEnv('e2e-state-jobs');
  await putTask(env, repo, 'T-2', 'Another');
  for (const run of [1, 2, 3]) {
    await step(run, `printf 'run ${run}' > "$s"; exit 1`);
  }
  // Each job's e2e run fails: its E2E Fix is the job's second iteration.
  await script(env, ['1', '1 fixed', '2', '2 fixed', '3', '3 fixed'].map((text) => ({ write: { 'README.md': `${text}\n` }, text })));
  const served = await serve(env);
  const toFixed = async (ticket: string): Promise<void> => {
    await waitFor(served, ticket, 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket });
    await waitFor(served, ticket, 'awaiting_review', 2);
  };
  try {
    for (const ticket of ['T-1', 'T-2']) {
      await call(served, 'start', { workspace: 'app', ticket });
      await toFixed(ticket);
    }
    assert.deepEqual([await seen(1), await seen(2), await readFile(stateFile(env), 'utf8'), await readFile(stateFile(env, 'T-2'), 'utf8')], [undefined, undefined, 'run 1', 'run 2']);
    assert.equal((await runCli(env, ['abort', 'app', 'T-1'])).code, 0);
    const restarted = await runCli(env, ['restart', 'app', 'T-1']);
    assert.equal(restarted.code, 0, restarted.stderr);
    const [archived, ...more] = (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('T-1.'));
    assert.deepEqual([more, await readFile(stateFile(env, archived!), 'utf8')], [[], 'run 1']);
    await assert.rejects(readFile(stateFile(env)), { code: 'ENOENT' });
    await toFixed('T-1');
    assert.deepEqual([await seen(3), await readFile(stateFile(env), 'utf8'), await readFile(stateFile(env, archived!), 'utf8')], [undefined, 'run 3', 'run 1']);
  } finally {
    await stop(served);
  }
});

test('E2E-15: after the hand-over took the worktree away, Ask for changes makes a new one, and the next run finds the state there', async () => {
  const { env, repo, step, seen } = await stateEnv('e2e-state-handover', { SF_HANDOFF: 'checkout' });
  await step(1, `printf "a.cy.ts passed" > "$s"; ${PASSES}`);
  await step(2, `printf "b.cy.ts passed" >> "$s"; ${PASSES}`);
  await script(env, [1, 2].flatMap((n) => [{ write: { 'README.md': `${n}\n` }, text: `iteration ${n}` }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    const worktree = (await jobJson(env)).worktree as string;
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'handed_over');
    await assert.rejects(stat(worktree), { code: 'ENOENT' });
    assert.equal(await readFile(stateFile(env), 'utf8'), 'a.cy.ts passed');
    await writeFile(join(repo, 'README.md'), 'edited by the user\n');
    const asked = await runCli(env, ['say', 'app', 'T-1', 'Please', 'change']);
    assert.equal(asked.code, 0, asked.stdout + asked.stderr);
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    assert.equal((await stat((await jobJson(env)).worktree as string)).isDirectory(), true);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'handed_over');
    assert.deepEqual([await seen(2), await readFile(stateFile(env), 'utf8')], ['a.cy.ts passed', 'a.cy.ts passedb.cy.ts passed']);
  } finally {
    await stop(served);
  }
});

test('E2E-16: a run that no longer owns the job when it ends leaves the job\'s state as it was: one an Abort stopped, and one that passed after the job had moved on', async () => {
  for (const how of ['abort', 'moved on'] as const) {
    const { env, step, seen } = await stateEnv(`e2e-state-owner-${how === 'abort' ? 'abort' : 'moved'}`);
    const [running, go] = [join(env.home, 'running'), join(env.home, 'go')];
    await step(1, 'printf kept > "$s"; exit 1');
    await step(2, `printf late > "$s"; touch '${running}'; while [ ! -e '${go}' ]; do sleep 0.1; done; exit 0`);
    await script(env, [{ write: { 'README.md': 'one\n' }, text: 'iteration 1' }, { write: { 'README.md': 'two\n' }, text: 'iteration 2' }]);
    const served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
      for (const iteration of [1, 2]) {
        await waitFor(served, 'T-1', 'awaiting_review', iteration);
        await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
      }
      await until(async () => (await stat(running).catch(() => undefined)) !== undefined, 'the second run');
      if (how === 'abort') {
        assert.equal((await runCli(env, ['abort', 'app', 'T-1'])).code, 0);
        await until(async () => (await jobJson(env)).state === 'aborted', 'the abort');
      } else {
        // The job is another run's by its created_at: the run goes on, and its end is not the job's.
        const { jobs, job } = await storedJob(env);
        await jobs.write({ ...job, created_at: new Date(Date.parse(job.created_at) + 1000).toISOString() });
      }
      await writeFile(go, '');
      await until(async () => !lockHeld(lockFile(env)), 'the end of the run');
      // Past the end's turn on the job's lock.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.deepEqual([await seen(2), await readFile(stateFile(env), 'utf8'), (await ofType(env, 'e2e')).length], ['kept', 'kept', 1], how);
    } finally {
      await stop(served);
    }
  }
});

test('E2E-17: a runner killed between the state and the run\'s record: the run is not the iteration\'s, the restarted sf serve\'s pickup runs the command again and it finds what the cut run left', async () => {
  const { env, step, seen, runs } = await stateEnv('e2e-state-cut', { SF_REVIEW: 'on' });
  const [preload, mark] = [join(env.home, 'cut.mjs'), join(env.home, 'cut')];
  // Loaded into every sf process: the first e2e record about to be written kills its process.
  await writeFile(preload, [
    "import { existsSync, writeFileSync } from 'node:fs';", `import { JobStore } from '${new URL('../src/jobs.js', import.meta.url).href}';`,
    'const write = JobStore.prototype.writeTests;',
    'JobStore.prototype.writeTests = function (...args) {',
    `  if (args[4] === 'e2e' && !existsSync('${mark}')) { writeFileSync('${mark}', ''); process.kill(process.pid, 'SIGKILL'); }`,
    '  return write.apply(this, args);', '};', '',
  ].join('\n'));
  env.extra = { ...env.extra, NODE_OPTIONS: `--import=${preload}` };
  await step(1, `printf "left before the cut" > "$s"; ${PASSES}`);
  // The second run keeps what the job's directory holds as it runs: the cut run left no record.
  await step(2, `ls '${jobDir(env)}' > '${join(env.home, 'found')}'; printf "left after it" > "$s"; ${PASSES}`);
  const prepared = { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' };
  await script(env, [{ write: { 'README.md': 'one\n' }, text: 'one' }, prepared]);
  await reviewScript(env, [CLEAN]);
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await stat(mark).catch(() => undefined)) !== undefined, 'the cut');
    // sf serve started again picks the job up without its runner: a new one goes on with the check
    // the cut one held, with no stop and no Retry.
    await stop(served);
    served = await serve(env);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const found = (await readFile(join(env.home, 'found'), 'utf8')).split('\n');
    assert.deepEqual([found.includes('job.json'), found.includes('e2e-1.json')], [true, false]);
    const states = (await events(env)).flatMap((event) => (event.state === undefined ? [] : [event.state.to]));
    assert.deepEqual([states.includes('ready_for_human_review'), states.includes('needs_human')], [true, false], states.join(' '));
    assert.deepEqual([await runs(), await seen(2), await readFile(stateFile(env), 'utf8'), (await e2eResults(env)).length], [2, 'left before the cut', 'left after it', 1]);
  } finally {
    await stop(served);
  }
});

test('E2E-18: a state that can neither be read nor replaced (a folder in its place) leaves the run\'s outcome alone: the command starts without one, and its pass prepares the MR', async () => {
  const { env, step, seen } = await stateEnv('e2e-state-broken');
  await step(1, `printf lost > "$s"; ${PASSES}`);
  await script(env, [{ write: { 'README.md': 'one\n' }, text: 'one' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await mkdir(stateFile(env));
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.deepEqual([await seen(1), (await record(env, 'e2e', 1)).outcome, await readdir(stateFile(env))], [undefined, 'passed', []]);
    assert.deepEqual((await readdir(jobDir(env))).filter((name) => name.includes('e2e-state')), ['e2e-state']);
    assert.deepEqual((await e2eResults(env)).map((result) => [result.status, result.omissions]), [['pass', []]]);
  } finally {
    await stop(served);
  }
});

// In the real bubblewrap (the fake has no network namespace for the forwarder): a run that times out
// after its listed port stopped answering could not run: the job stops with command_unavailable. Its
// result keeps fail (a timeout) and its proof the record's unavailable; for the workflow it is
// unavailable, and an Accept over it is refused: only a new run earns credit.
test('E2E-11: a timeout the port probe reclassified as unavailable: the result fails, the proof says unavailable, the check is unavailable, and Accept is refused and leaves it needing a human', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const sleep = slowSleep();
  const host = createServer((socket) => socket.end('up\n'));
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
  const { port } = host.address() as { port: number };
  // Closing stops new connections at once; its callback would wait for open ones, which nothing needs.
  let open = true;
  const close = (): void => {
    if (open) {
      open = false;
      host.close();
    }
  };
  const { env } = await e2eEnv('e2e-reclassified', { e2e: sleep.join(' '), ports: [port] }, { SF_E2E_TIMEOUT_MS: '4000', SF_REVIEW: 'on' }, { realBwrap: true });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    // Once the command runs (the probe before it answered), the port stops answering.
    await until(async () => (await processesOf(sleep)).length > 0, 'the e2e command to start');
    close();
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    const e2e = await record(env, 'e2e', 1);
    // The guarded run names no port (E2E_PORT_LOST in src/e2e-command.ts).
    const reason = 'an E2E port stopped answering during the run';
    assert.deepEqual(stopped.error, {
      code: 'command_unavailable', message: `${reason}.\nThe workspace's e2e command \`${sleep.join(' ')}\` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry.`,
    });
    assert.deepEqual([e2e.outcome, e2e.timed_out, e2e.reason], ['unavailable', true, reason]);
    const [result] = await e2eResults(env);
    assert.deepEqual([result!.status, result!.reason, result!.command_proof?.outcome, e2e.workflow_result.attempt], ['fail', 'timed out after 4 s', 'unavailable', result!.attempt]);
    const tree = await commitTree(env, 1);
    const unavailable = await readCommandCheck((await storedJob(env)).jobs, (await storedJob(env)).job, 'e2e', tree, sleep.join(' '), 'completion', result!.attempt);
    // The guarded run's stop code is the check's reason (readCommandCheck); its result keeps the run's own.
    assert.equal(result!.classic_reason, reason);
    assert.deepEqual([unavailable.disposition, unavailable.result?.status, unavailable.reason, unavailable.floorEligible], ['unavailable', 'needs_human', 'command_unavailable', false]);
    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 1, accepted.stdout + accepted.stderr);
    // This stop takes no Accept at all.
    assert.match(accepted.stderr, /^sf: sf accept needs needs_human after .*; the job is needs_human \(command_unavailable\)\.$/mu);
    // The refused Accept changed nothing: the stop, the record and the check are as they were.
    assert.deepEqual([(await jobJson(env)).state, (await jobJson(env)).error, await record(env, 'e2e', 1)], ['needs_human', stopped.error, e2e]);
    const { jobs, job } = await storedJob(env);
    assert.deepEqual(await readCommandCheck(jobs, job, 'e2e', tree, sleep.join(' '), 'completion', result!.attempt), unavailable);
    // Nor is there a pass, or an Accept, that a later preparation could take over.
    const check = await readCommandCheck(jobs, job, 'e2e', tree, sleep.join(' '), 'bypass');
    assert.deepEqual([check.disposition, check.reason, check.floorEligible], ['skip', 'no_reusable_pass', false]);
  } finally {
    close();
    await stop(served);
  }
});

test('E2E-8: a workspace without e2e_command prepares the MR as before: no lock file, no e2e record or event, ### Checks as before', async () => {
  const { env } = await e2eEnv('e2e-none', { test: 'exit 0' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.match(await readFile(join(jobDir(env), 'mr.md'), 'utf8'), /\n## Testing\nNot checked: nothing to run\.\n\n### Checks\n- Tests: passed in \d+ s\.\n\n## Screenshots\n/u);
    await assert.rejects(readFile(lockFile(env)), { code: 'ENOENT' });
    assert.deepEqual((await readdir(jobDir(env))).filter((name) => name.startsWith('e2e-')), []);
    assert.equal((await events(env)).some((event) => typeof event.type === 'string' && event.type.startsWith('e2e')), false);
    // For the workflow there is no e2e step: a skip, no result.
    const { jobs, job } = await storedJob(env);
    assert.deepEqual(await readCommandCheck(jobs, job, 'e2e', await commitTree(env, 1), undefined, 'bypass'), { result: null, disposition: 'skip', reason: 'e2e_unconfigured', floorEligible: false });
  } finally {
    await stop(served);
  }
});
