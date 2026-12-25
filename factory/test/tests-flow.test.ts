// End-to-end tests of the workspace's test command (SF-128) with the real sf serve and CLI, the fake
// Claude and the fake bubblewrap the harness puts first on PATH (test/support/fake-bwrap.ts, SF-125),
// which takes the sandbox's arguments and runs the command: a pass reaches ready with ### Checks in
// the MR text; a failure writes a Tests Fix and the next iteration runs; the third failure stops the
// job (tests_failed) and Accept prepares the MR; Retry after command_unavailable and after
// tests_unavailable runs the command again, and Accept over the latter is refused; a check answers
// while a slow run is under way, and Abort during the run leaves no process; a
// timeout is a failure, also in the real bubblewrap under the job's path denials (SF-152); a
// workspace without the key stops before the MR text; with the key both reviewers are told that the
// factory runs the whole suite (SF-346), without it neither is. With SF_TEST_LANE on (SF-348) a run
// waits for the machine-wide test lane held outside, and its limit counts from the grant; Abort
// during the wait takes nothing; a flock that fails lets the run go on without the lane; off, the
// run starts at once. With test_merged (SF-349-1), once origin's main moved after the job started,
// the run is on the change merged into it in a temporary worktree, removed however the run ends; a
// conflict runs nothing and gives the Fix Conflict on the target; a workspace without the key or a
// target that did not move runs on the worktree. Each
// run's result proves its command on the tree the command saw (captured before it ran, untracked
// output left after it notwithstanding; the merge's on the merge), a reuse binds its original pass,
// and the workflow readers (src/execution/workflow-command-adapters.ts) project each end: missing
// tests, a failure, its Accept, a run that could not happen, a changed tree or command; a cancelled run publishes nothing. The
// rest of the real sandbox is test/test-command.test.ts's.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { checkCommandEvidence, readCommandCheck } from '../src/execution/workflow-command-adapters.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { jobReviewResults } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import { durationText } from '../src/test-command.js';
import { CLAUDE_CLEAN, GATE_CLEAN, gateEnv } from './support/gate.js';
import { BWRAP_CANNOT_START, bubblewrapStarts, bwrapLog, call, codexLog, codexScript, type Env, fakeBwrapBin, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, STUCK, STUCK_SKIP, temp, unstick, waitFor, wholeFlow } from './support/harness.js';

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

// Workspace app with an origin and, unless command is undefined, its test_command.
async function testsEnv(name: string, command: string | undefined, extra: Record<string, string> = {}, options: { realBwrap?: boolean } = {}): Promise<{ env: Env; repo: string }> {
  const env = await newEnv(name, extra, options);
  const repo = await newRepo(env, `${name}-repo`, true);
  await setCommand(env, repo, command);
  await putTask(env, repo, 'T-1', 'Change README');
  return { env, repo };
}

const setCommand = (env: Env, repo: string, command: string | undefined): Promise<void> =>
  saveRegistry({ workspaces: { app: { read_checkout: repo, ...(command !== undefined ? { test_command: command } : {}) } } }, env.config);

const jobDir = (env: Env): string => join(env.state, 'jobs', 'app', 'T-1');

// The job store and the job as stored now, for the workflow readers.
async function stored(env: Env): Promise<{ jobs: JobStore; job: Job }> {
  const jobs = new JobStore(env.state);
  return { jobs, job: (await jobs.read('app', 'T-1'))! };
}

// The commit_tree of iteration n, and the job's tests results in the order they started.
const commitTree = async (env: Env, n: number): Promise<string> => (await new JobStore(env.state).readMeta('app', 'T-1', n)).commit_tree!;
const testsResults = async (env: Env): Promise<ReviewResult[]> => {
  const { jobs, job } = await stored(env);
  return (await jobReviewResults(jobs, job)).filter((result) => result.step === 'tests');
};
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const jobJson = async (env: Env): Promise<Record<string, any>> => JSON.parse(await readFile(join(jobDir(env), 'job.json'), 'utf8'));
const testsRecord = async (env: Env, iteration: number): Promise<Record<string, any>> => JSON.parse(await readFile(join(jobDir(env), `tests-${iteration}.json`), 'utf8'));
const taskText = (repo: string): Promise<string> => readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8');

async function events(env: Env): Promise<Array<Record<string, any>>> {
  return (await readFile(join(jobDir(env), 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

// The tests line of the Implementer's rules without a test command, and with one (SF-345).
const OWN_SUITE_LINE = "- While working, run the tests of the files you change; run the repository's full test suite once, before the report.";
const FACTORY_SUITE_LINE = "- While working, run the tests of the files you change and of the code that calls them; do not run the repository's whole test suite, even where a recurring check or the Task's Acceptance names it: the factory runs it itself once the reviews are clean, and a failure comes back to you as a Tests Fix.";

// The prompts the factory sent the Implementer, in order.
async function prompts(env: Env): Promise<string[]> {
  return (await events(env)).flatMap((event) => (typeof event.prompt === 'string' ? [event.prompt] : []));
}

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

test('a passing run reaches ready_for_human_review with ### Checks in the MR text and the commit', async () => {
  const { env, repo } = await testsEnv('tests-pass', 'exit 0');
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    assert.equal((await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' })).state, 'preparing_mr');
    const ready = await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const record = await testsRecord(env, 1);
    assert.deepEqual([record.command, record.outcome, record.exit_code, record.timed_out], ['exit 0', 'passed', 0, false]);
    // Its result proves the exact command on the iteration's tree, captured before the run; the
    // record names that result; the check of the completion is a fresh pass.
    const { jobs, job } = await stored(env);
    const tree = await commitTree(env, 1);
    const [result] = await testsResults(env);
    assert.deepEqual(record.workflow_result, { attempt: result!.attempt, tree });
    assert.deepEqual(result!.command_proof, { command_sha256: sha('exit 0'), started_at: record.started_at, ended_at: record.ended_at, outcome: 'passed', tree });
    const current = { step: 'tests', iteration: 1, attempt: result!.attempt };
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', tree, 'exit 0', 'completion', result!.attempt), {
      result: { stepId: 'tests', attempt: result!.attempt, status: 'pass', findings: [] }, disposition: 'fresh_pass', reason: null, floorEligible: true, attempt: current, evidenceAttempt: current,
    });
    // The command printed nothing: its empty log is the evidence cited.
    assert.deepEqual(await checkCommandEvidence(jobs, job, [await readCommandCheck(jobs, job, 'tests', tree, 'exit 0', 'completion', result!.attempt)]), { status: 'pass', attempt: current, path: `evidence/tests/${result!.attempt}/output.log` });
    // The command ran through bwrap (the fake, first on PATH) with the sandbox's arguments.
    const runs = await bwrapLog(env);
    assert.equal(runs.length, 1, JSON.stringify(runs));
    assert.deepEqual([runs[0]!.argv.slice(0, 3), runs[0]!.argv.at(-1)], [['--die-with-parent', '--unshare-pid', '--unshare-net'], 'exit 0']);
    const text = await readFile(join(jobDir(env), 'mr.md'), 'utf8');
    assert.match(text, /\n## Testing\nNot checked: nothing to run\.\n\n### Checks\n- Tests: passed in \d+ s\.\n\n## Screenshots\n/u);
    assert.match(git(repo, 'log', '-1', '--format=%B', ready.branch), /### Checks\n- Tests: passed in \d+ s\.\n/u);
    const types = (await events(env)).map((event) => event.type).filter((type) => type === 'tests_started' || type === 'tests');
    assert.deepEqual(types, ['tests_started', 'tests']);
    assert.equal((await jobJson(env)).mr_attempts, 1);
  } finally {
    await stop(served);
  }
});

test('a failure writes a Tests Fix and the next iteration runs; the third failure is tests_failed, and Accept prepares the MR', async () => {
  const { env, repo } = await testsEnv('tests-fail', 'echo "not ok 1"; exit 1', { SF_REVIEW: 'on', SF_MAX_ITERATIONS: '1' });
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
    assert.equal(stopped.error.code, 'tests_failed');
    assert.equal(stopped.error.message, 'The workspace\'s tests still fail after 2 Tests Fix rounds: `echo "not ok 1"; exit 1` (exit 1) on iteration 3. Accept the iteration without passing tests (sf accept), or tell the Implementer what to do (sf say).');
    const task = await taskText(repo);
    // The first Tests Fix is a pointer line now; its body is saved whole in the job directory.
    assert.equal(task.match(/^## Fix \d+: Tests(?=$| \(full text: )/gmu)?.length, 2);
    assert.match(task, /^## Fix 1: Tests \(full text: iterations\/001\/fix\.md in job /mu);
    assert.ok((await readFile(join(env.state, 'jobs', 'app', 'T-1', 'iterations', '001', 'fix.md'), 'utf8')).startsWith([
      '## Fix 1: Tests', '',
      "The factory ran the workspace's test command on your worktree, in a sandbox without network, and it failed: `echo \"not ok 1\"; exit 1`. It exited with 1. Make the tests pass; do not weaken or skip a test to get there.",
      '', 'The last lines of its output (all of it):', '', '```text', 'not ok 1', '```',
    ].join('\n')), task);
    // A Tests Fix uses up neither SF_MAX_ITERATIONS (1 here) nor an MR attempt: the job as each one's turn found it.
    assert.equal((await jobJson(env)).fixes, 0);
    for (const turn of ['job-2.json', 'job-3.json']) {
      const job = JSON.parse(await readFile(join(env.home, turn), 'utf8')) as Job;
      assert.deepEqual([job.state, job.fixes, job.mr_attempts], ['working', 0, 0], turn);
    }
    assert.deepEqual(await Promise.all([1, 2, 3].map(async (n) => (await testsRecord(env, n)).outcome)), ['failed', 'failed', 'failed']);
    // The first prompt and each Tests Fix prompt leave the whole suite to the factory (SF-345).
    const sent = await prompts(env);
    const fixPrompts = sent.filter((prompt) => / Fix \d+\n/.test(prompt));
    assert.equal(fixPrompts.length, 2, sent.join('\n---\n'));
    for (const prompt of [sent[0]!, ...fixPrompts]) {
      assert.ok(prompt.split('\n').includes(FACTORY_SUITE_LINE), prompt);
      assert.ok(!prompt.includes(OWN_SUITE_LINE), prompt);
    }
    // The third run's completion is a failure with its result's reason, not floor-eligible.
    const command = 'echo "not ok 1"; exit 1';
    const tree = await commitTree(env, 3);
    const failedRecord = await testsRecord(env, 3);
    const attempt = failedRecord.workflow_result.attempt as string;
    const current = { step: 'tests', iteration: 3, attempt };
    const before = await stored(env);
    assert.deepEqual(await readCommandCheck(before.jobs, before.job, 'tests', tree, command, 'completion', attempt), {
      result: { stepId: 'tests', attempt, status: 'fail', findings: [] }, disposition: 'failed', reason: 'exit 1', floorEligible: false, attempt: current,
    });
    const sidecar = await readFile(join(jobDir(env), `tests-3.result-${attempt}.json`), 'utf8');

    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 3);
    const record = await testsRecord(env, 3);
    assert.deepEqual([record.outcome, record.accepted_from, record.exit_code], ['accepted_failing', 'failed', 1]);
    // The Accept keeps the attachment and leaves the result as it was; bypassed, the check is an
    // accepted failure that cites the failed attempt and its log.
    assert.deepEqual(record.workflow_result, failedRecord.workflow_result);
    assert.equal(await readFile(join(jobDir(env), `tests-3.result-${attempt}.json`), 'utf8'), sidecar);
    const after = await stored(env);
    const check = await readCommandCheck(after.jobs, after.job, 'tests', tree, command, 'bypass');
    assert.deepEqual(check, {
      result: { stepId: 'tests', attempt, status: 'pass', findings: [] }, disposition: 'accepted_failure', reason: 'accepted_failure', floorEligible: true, attempt: current, evidenceAttempt: current,
    });
    assert.deepEqual(await checkCommandEvidence(after.jobs, after.job, [check]), { status: 'pass', attempt: current, path: `evidence/tests/${attempt}/output.log` });
    assert.ok((await readFile(join(jobDir(env), 'mr.md'), 'utf8')).includes('### Checks\n- Tests: failed.\n'));
    // The accepted iteration ran no test again.
    assert.equal((await events(env)).filter((event) => event.type === 'tests_started').length, 3);
  } finally {
    await stop(served);
  }
});

test('the stop at the third failure puts the MR attempts back to their value before the preparation', { todo: 'the stop of a check\'s gate keeps the MR attempt that the stopped preparation counted' }, async () => {
  const { env } = await testsEnv('tests-fail-attempts', 'exit 1');
  await script(env, [1, 2, 3].map((n) => ({ write: { 'README.md': `${n}\n` }, text: `iteration ${n}` })));
  await reviewScript(env, [1, 2, 3].map(() => ({ output: CLAUDE_CLEAN })));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 3)).error.code, 'tests_failed');
    assert.equal((await jobJson(env)).mr_attempts, 0);
  } finally {
    await stop(served);
  }
});

test('exit 127 stops the job as command_unavailable; Retry runs the command again', async () => {
  // Retry needs a clean Claude review of the iteration.
  const { env, repo } = await testsEnv('tests-retry', 'exit 127', { SF_REVIEW: 'on' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    // The message offers no Accept, which this engine refuses here.
    assert.deepEqual((await waitFor(served, 'T-1', 'needs_human', 1)).error, {
      code: 'command_unavailable', message: "the command was not found (exit 127).\nThe workspace's test command `exit 127` could not run on iteration 1. Fix it on this machine and run sf retry.",
    });
    assert.equal((await jobJson(env)).mr_attempts, 0);

    const again = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'command_unavailable');
    assert.equal((await events(env)).filter((event) => event.type === 'tests_started').length, 2);

    await setCommand(env, repo, 'exit 0');
    const fixed = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal((await testsRecord(env, 1)).outcome, 'passed');
  } finally {
    await stop(served);
  }
});

test('Retry after tests_unavailable runs the command again (its stock continuation applied before the preparation gate), and only the new run\'s result is bound as the tests check', { skip: STUCK_SKIP }, async () => {
  // Each run on the merge leaves a worktree that cannot be removed.
  const { env, repo, served } = await mergedJob('tests-retry-stock', { command: STUCK, merged: true });
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    // The message offers no Accept, which this engine refuses here.
    const { error } = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(error.code, 'tests_unavailable');
    assert.equal(error.message.split('\n').slice(1).join('\n'), `The workspace's test command \`${STUCK}\` could not run on iteration 1. Fix it on this machine and run sf retry.`);
    const first = (await testsRecord(env, 1)).workflow_result.attempt as string;
    unstick(env); // the next run removes what the last one left
    const again = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'tests_unavailable');
    assert.equal((await events(env)).filter((event) => event.type === 'tests_started').length, 2);
    unstick(env);
    await setMerged(env, repo, 'exit 0', true);
    const fixed = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const record = await testsRecord(env, 1);
    assert.equal(record.outcome, 'passed');
    assert.equal((await events(env)).filter((event) => event.type === 'tests_started').length, 3);
    // The tests check of the last preparation attempt binds the new run's result, never the first.
    const checkpoint = JSON.parse(await readFile(join(jobDir(env), 'workflow.checkpoint.json'), 'utf8')) as { attempts: Record<string, { stepId: string; resultRef?: { attempt: string } }>; superseded?: string };
    const bound = Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === 'tests' && attempt.resultRef !== undefined).map((attempt) => attempt.resultRef!.attempt);
    assert.equal(bound.at(-1), record.workflow_result.attempt);
    assert.notEqual(bound.at(-1), first);
    assert.equal(checkpoint.superseded, undefined, 'never pinned');
  } finally {
    unstick(env);
    await stop(served);
  }
});

test('a Retry\'s preparation cut off while its check ran is replayed by sf serve\'s recovery with that check run again; only the new run\'s result is bound', { skip: STUCK_SKIP }, async () => {
  const { env, repo, served } = await mergedJob('tests-retry-stock-cut', { command: STUCK, merged: true });
  let first = '';
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'tests_unavailable');
    first = (await testsRecord(env, 1)).workflow_result.attempt as string;
    unstick(env); // the next run removes what the last one left
    await setMerged(env, repo, 'sleep 30', true);
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await until(async () => (await events(env)).filter((event) => event.type === 'tests_started').length === 2, 'the Retry\'s run started');
    // The runner dies while the Retry's check runs.
    process.kill(Number((await readFile(join(jobDir(env), 'runner.pid'), 'utf8')).split(/\s/)[0]), 'SIGKILL');
  } finally {
    unstick(env);
    await stop(served);
  }
  await setMerged(env, repo, 'exit 0', true);
  const restarted = await serve(env);
  try {
    await waitFor(restarted, 'T-1', 'ready_for_human_review', 1);
    const record = await testsRecord(env, 1);
    assert.equal(record.outcome, 'passed');
    assert.equal((await events(env)).filter((event) => event.type === 'tests_started').length, 3);
    const checkpoint = JSON.parse(await readFile(join(jobDir(env), 'workflow.checkpoint.json'), 'utf8')) as { attempts: Record<string, { stepId: string; resultRef?: { attempt: string } }>; superseded?: string };
    const bound = Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === 'tests' && attempt.resultRef !== undefined).map((attempt) => attempt.resultRef!.attempt);
    assert.deepEqual([bound.at(-1), bound.includes(first) && bound.at(-1) === first, checkpoint.superseded], [record.workflow_result.attempt, false, undefined]);
  } finally {
    await stop(restarted);
  }
});

test('Accept over tests_unavailable is refused and changes nothing, and the check stays unavailable: a new run, not the Accept, earns credit', { skip: STUCK_SKIP }, async () => {
  const { env, repo, served } = await mergedJob('tests-accept-unavailable', { command: STUCK, merged: true });
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'tests_unavailable');
    const before = await testsRecord(env, 1);
    const attempt = before.workflow_result.attempt as string;
    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 1, accepted.stdout + accepted.stderr);
    assert.ok(accepted.stderr.includes('The test command could not run on iteration 1; an Accept counts only over a failed run. Run it again with sf retry.'), accepted.stderr);
    assert.deepEqual([(await jobJson(env)).state, (await jobJson(env)).error, await testsRecord(env, 1)], ['needs_human', stopped.error, before]);
    const { jobs, job } = await stored(env);
    const [result] = await testsResults(env);
    assert.match(result!.classic_reason!, /^the check's worktree \[path withheld\] could not be removed: /u);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', before.workflow_result.tree, STUCK, 'completion', attempt), {
      result: { stepId: 'tests', attempt, status: 'needs_human', findings: [] }, disposition: 'unavailable', reason: result!.classic_reason, floorEligible: false,
      attempt: { step: 'tests', iteration: 1, attempt },
    });
    unstick(env); // the next run removes what the last one left
    await setMerged(env, repo, 'exit 0', true);
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const record = await testsRecord(env, 1);
    const after = await stored(env);
    const check = await readCommandCheck(after.jobs, after.job, 'tests', record.workflow_result.tree, 'exit 0', 'completion', record.workflow_result.attempt);
    assert.deepEqual([record.outcome, check.disposition, check.floorEligible], ['passed', 'fresh_pass', true]);
  } finally {
    unstick(env);
    await stop(served);
  }
});

test('the proof\'s tree is the worktree\'s before the command ran: a run that leaves untracked output still proves the iteration\'s commit_tree, and its log is the evidence', async () => {
  const command = 'echo ran; echo out > untracked-output.txt';
  const { env } = await testsEnv('tests-untracked', command);
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    const worktree: string = (await jobJson(env)).worktree;
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await testsRecord(env, 1).catch(() => undefined))?.workflow_result !== undefined, 'the attached tests record');
    assert.equal(await readFile(join(worktree, 'untracked-output.txt'), 'utf8'), 'out\n');
    const record = await testsRecord(env, 1);
    const tree = await commitTree(env, 1);
    const [result] = await testsResults(env);
    assert.deepEqual([record.outcome, record.tree, record.workflow_result.tree, result!.command_proof?.tree], ['passed', tree, tree, tree]);
    const { jobs, job } = await stored(env);
    const check = await readCommandCheck(jobs, job, 'tests', tree, command, 'completion', result!.attempt);
    assert.equal(check.disposition, 'fresh_pass');
    const evidence = await checkCommandEvidence(jobs, job, [check]);
    assert.deepEqual(evidence, { status: 'pass', attempt: { step: 'tests', iteration: 1, attempt: result!.attempt }, path: `evidence/tests/${result!.attempt}/output.log` });
    assert.equal(await readFile(join(jobDir(env), evidence.status === 'pass' ? evidence.path : ''), 'utf8'), 'ran\n');
  } finally {
    await stop(served);
  }
});

test('a check answers while a slow run is under way, and Abort during the run leaves no process and no record', async () => {
  const sleep = slowSleep();
  const { env } = await testsEnv('tests-abort', sleep.join(' '));
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await processesOf(sleep)).length > 0, 'the run to start');
    const asked = Date.now();
    assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'T-1' })).state, 'preparing_mr');
    assert.ok(Date.now() - asked < 5000, `check took ${Date.now() - asked} ms`);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    await until(async () => (await processesOf(sleep)).length === 0, 'the run to end');
    assert.equal((await jobJson(env)).state, 'aborted');
    assert.equal((await events(env)).some((event) => event.type === 'tests'), false);
    await assert.rejects(readFile(join(jobDir(env), 'tests-1.json')), { code: 'ENOENT' });
    assert.deepEqual(await testsResults(env), []);
  } finally {
    await stop(served);
  }
});

test('a run that times out is a failure: a Tests Fix names the timeout', async () => {
  const sleep = slowSleep();
  const { env, repo } = await testsEnv('tests-timeout', sleep.join(' '), { SF_TEST_TIMEOUT_MS: '1000' });
  await script(env, [{ write: { 'README.md': 'one\n' }, text: 'iteration 1' }, { write: { 'README.md': 'two\n' }, text: 'iteration 2' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    const record = await testsRecord(env, 1);
    assert.deepEqual([record.outcome, record.timed_out, record.exit_code], ['failed', true, null]);
    assert.ok((await taskText(repo)).includes('It timed out after 1 s and was stopped.'));
    await until(async () => (await processesOf(sleep)).length === 0, 'the timed-out run to end', 5000);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  } finally {
    await stop(served);
  }
});

// SF-152: the same through the real bubblewrap, under the path denials pathDenials builds for this
// test's state directory and worktree root (the fake bwrap for the agents alone); skipped where it cannot start.
test('with the real bubblewrap and the job\'s path denials, a run that times out ends at its limit: a Tests Fix names the timeout and no process is left', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  // A sleep of ten minutes only this test runs.
  const sleep = ['sleep', `600.${String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')}`];
  const { env, repo } = await testsEnv('tests-timeout-real', `echo before; ${sleep.join(' ')}`, { SF_TEST_TIMEOUT_MS: '2000' }, { realBwrap: true });
  await script(env, [{ write: { 'README.md': 'one\n' }, text: 'iteration 1' }, { write: { 'README.md': 'two\n' }, text: 'iteration 2' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    const record = await testsRecord(env, 1);
    assert.deepEqual([record.outcome, record.timed_out, record.exit_code, record.output], ['failed', true, null, 'before\n'], JSON.stringify(record));
    assert.ok(record.duration_ms >= 2000 && record.duration_ms < 15_000, String(record.duration_ms));
    // The real sandbox ran it: the fake one logs every call.
    assert.deepEqual(await bwrapLog(env), []);
    assert.ok((await taskText(repo)).includes('It timed out after 2 s and was stopped.'));
    await until(async () => (await processesOf(sleep)).length === 0, 'the timed-out run to end', 5000);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  } finally {
    await stop(served);
  }
});

test('a workspace without test_command stops with tests_unavailable before the MR text: no run, no record, no event, no MR text', async () => {
  const { env } = await testsEnv('tests-none', undefined);
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.deepEqual(stopped.error, {
      code: 'tests_unavailable',
      message: 'The workspace has no test command, so the required tests check cannot be met on the workflow engine. Add a test_command to the workspace and run sf retry, or roll the workspace back to classic.',
    });
    await assert.rejects(readFile(join(jobDir(env), 'mr.md')), { code: 'ENOENT' });
    assert.equal((await prompts(env)).length, 1, 'no MR text turn');
    assert.deepEqual((await readdir(jobDir(env))).filter((name) => name.startsWith('tests-')), []);
    assert.equal((await events(env)).some((event) => event.type === 'tests' || event.type === 'tests_started'), false);
    // For the workflow the required tests check stays unavailable: no result, never met.
    const { jobs, job } = await stored(env);
    const unavailable = { result: null, disposition: 'unavailable', reason: 'test_command_missing', floorEligible: false };
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', await commitTree(env, 1), undefined, 'bypass'), unavailable);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', await commitTree(env, 1), undefined, 'completion'), unavailable);
    // Without a test command the Implementer keeps today's tests line (SF-345).
    const [first] = await prompts(env);
    assert.ok(first!.split('\n').includes(OWN_SUITE_LINE), first);
    assert.ok(!first!.includes(FACTORY_SUITE_LINE), first);
  } finally {
    await stop(served);
  }
});

// The reviewers' claims line and, with a test command, the line after it (SF-346).
const CLAIMS_LINE = '- Verify the claims of the Report against the files. Do not trust them.';
const SUITE_REVIEW_LINE = "- The factory runs the workspace's test command itself once the reviews are clean, and a failure comes back to the Implementer as a Tests Fix: a Report without a run of the whole suite is expected, and is not a finding.";

// The Claude review's and the Codex gate's prompts of a job that both reviewers find clean, in a workspace with command (or none).
async function reviewerPrompts(name: string, command: string | undefined): Promise<string[]> {
  const { env } = await testsEnv(name, command, gateEnv());
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    // Without a test command the job stops after the reviews.
    const reviewed = await waitFor(served, 'T-1', command === undefined ? 'needs_human' : 'ready_for_human_review', 1);
    assert.equal(reviewed.error?.code, command === undefined ? 'tests_unavailable' : undefined);
    const prompts = [...(await reviewLog(env)), ...(await codexLog(env))].map((entry) => entry.prompt);
    assert.equal(prompts.length, 2);
    return prompts;
  } finally {
    await stop(served);
  }
}

test('with a test command the Claude review\'s and the Codex gate\'s prompts each hold the whole-suite line once, right after the claims line; without one neither holds it', async () => {
  for (const prompt of await reviewerPrompts('tests-reviewers', 'exit 0')) {
    const lines = prompt.split('\n');
    assert.equal(lines.filter((line) => line === SUITE_REVIEW_LINE).length, 1, prompt);
    assert.equal(lines[lines.indexOf(CLAIMS_LINE) + 1], SUITE_REVIEW_LINE);
  }
  for (const prompt of await reviewerPrompts('tests-reviewers-none', undefined)) {
    assert.ok(prompt.split('\n').includes(CLAIMS_LINE), prompt);
    assert.ok(!prompt.includes(SUITE_REVIEW_LINE), prompt);
  }
});

// SF-348: the machine-wide test lane (src/test-lane.ts), on in these cases only; each skips where
// flock --no-fork is not supported (util-linux before 2.38).
const LANE_SKIP = spawnSync('flock', ['--no-fork', '--nonblock', '/dev/null', 'true']).status === 0 ? false : 'flock --no-fork is not supported (util-linux before 2.38)';
const laneFile = (env: Env): string => join(env.state, 'test-lane.lock');
const markFile = (env: Env): string => join(env.state, 'test-lane-merge-check.lock');
const ofType = async (env: Env, type: string): Promise<Array<Record<string, any>>> => (await events(env)).filter((event) => event.type === type);

// Holds the test lane as the coordinator's scripts do (`flock <file> <cmd>`), with "coordinator
// script" as its holder line, until release ends it.
async function holdLane(file: string): Promise<{ child: ChildProcess; release: () => Promise<void> }> {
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
function laneHeld(file: string): boolean {
  try {
    execFileSync('flock', ['--nonblock', file, 'true']);
    return false;
  } catch {
    return true;
  }
}

// The pids, but the holder's own (its flock and that one's child), that have the lane or the mark
// open or name one in their argv.
async function laneProcesses(env: Env, holder: number): Promise<number[]> {
  const files = [laneFile(env), markFile(env)];
  const pids: number[] = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === holder) {
      continue;
    }
    const stat = await readFile(`/proc/${name}/stat`, 'utf8').catch(() => '');
    if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) === holder) {
      continue;
    }
    const argv = (await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')).split('\0');
    const fds = await readdir(`/proc/${name}/fd`).catch(() => [] as string[]);
    const open = await Promise.all(fds.map((fd) => readlink(`/proc/${name}/fd/${fd}`).catch(() => '')));
    if ([...argv, ...open].some((entry) => files.includes(entry))) {
      pids.push(Number(name));
    }
  }
  return pids;
}

// A workspace whose test command passes, a job that reaches Clean once, and the lane held outside.
async function laneEnv(name: string, extra: Record<string, string>): Promise<{ env: Env; held: Awaited<ReturnType<typeof holdLane>> }> {
  const { env } = await testsEnv(name, 'exit 0', extra);
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  await mkdir(env.state, { recursive: true });
  return { env, held: await holdLane(laneFile(env)) };
}

test('LANE-1: a run waits for the test lane held outside, says so once, and runs when it is let go; the wait does not count toward SF_TEST_TIMEOUT_MS', { skip: LANE_SKIP }, async () => {
  const { env, held } = await laneEnv('tests-lane-wait', { SF_TEST_LANE: 'on', SF_TEST_TIMEOUT_MS: '2000' });
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await ofType(env, 'tests_waiting').catch(() => [])).length > 0, 'the tests_waiting event');
    const [waiting] = await ofType(env, 'tests_waiting');
    assert.deepEqual([waiting!.holder, waiting!.iteration, typeof waiting!.run], ['coordinator script', 1, 'string']);
    // While held, past the limit: no run, the job still preparing.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.deepEqual(await ofType(env, 'tests_started'), []);
    assert.equal((await jobJson(env)).state, 'preparing_mr');
    await held.release();
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const [started] = await ofType(env, 'tests_started');
    const [ended] = await ofType(env, 'tests');
    assert.deepEqual([started!.run, ended!.run], [waiting!.run, waiting!.run]);
    const record = await testsRecord(env, 1);
    assert.deepEqual([record.outcome, record.timed_out], ['passed', false]);
    assert.equal(record.started_at, started!.ts);
    assert.equal((await ofType(env, 'tests_waiting')).length, 1);
    assert.equal(laneHeld(laneFile(env)), false);
  } finally {
    await held.release();
    await stop(served);
  }
});

test('LANE-2: Abort while the job waits for the test lane: aborted, no tests_started, no tests event, no record, and the lane still with its holder', { skip: LANE_SKIP }, async () => {
  const { env, held } = await laneEnv('tests-lane-abort', { SF_TEST_LANE: 'on' });
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await ofType(env, 'tests_waiting').catch(() => [])).length > 0, 'the tests_waiting event');
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    await until(async () => (await jobJson(env)).state === 'aborted', 'the abort');
    // Past a poll of the lane: the aborted wait takes nothing.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(await ofType(env, 'tests_started'), []);
    assert.deepEqual(await ofType(env, 'tests'), []);
    await assert.rejects(readFile(join(jobDir(env), 'tests-1.json')), { code: 'ENOENT' });
    // Nothing published either: no tests result, no evidence folder.
    assert.deepEqual(await testsResults(env), []);
    await assert.rejects(readdir(join(jobDir(env), 'evidence', 'tests')), { code: 'ENOENT' });
    assert.equal(laneHeld(laneFile(env)), true);
    assert.equal(await readFile(laneFile(env), 'utf8'), 'coordinator script\n');
    assert.equal(held.child.exitCode, null);
    await until(async () => (await laneProcesses(env, held.child.pid!)).length === 0, 'no flock process of the job', 5000);
  } finally {
    await held.release();
    await stop(served);
  }
});

test('LANE-3: a flock that fails lets the run go on without the test lane: one tests_lane_skipped event with the reason, no tests_waiting, and the run passes', { skip: LANE_SKIP }, async () => {
  const extra: Record<string, string> = { SF_TEST_LANE: 'on' };
  const { env } = await testsEnv('tests-lane-skip', 'exit 0', extra);
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const flockBin = join(env.home, '..', 'flock-bin');
  await mkdir(flockBin, { recursive: true });
  await writeFile(join(flockBin, 'flock'), '#!/bin/sh\nexit 1\n');
  await chmod(join(flockBin, 'flock'), 0o755);
  // extra comes last in processEnv and replaces its whole PATH: the fake flock first, then the
  // fake bubblewrap and the system's.
  extra.PATH = [flockBin, fakeBwrapBin, process.env.PATH ?? ''].join(delimiter);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal((await testsRecord(env, 1)).outcome, 'passed');
    const skipped = await ofType(env, 'tests_lane_skipped');
    assert.equal(skipped.length, 1, JSON.stringify(skipped));
    assert.equal(skipped[0]!.reason, 'the test lane could not be taken: flock exited with 1 on <state dir>/test-lane-merge-check.lock');
    const [started] = await ofType(env, 'tests_started');
    assert.equal(skipped[0]!.run, started!.run);
    assert.deepEqual(await ofType(env, 'tests_waiting'), []);
  } finally {
    await stop(served);
  }
});

// SF-349-1: test_merged. The registry of workspace app with command and, when merged, the key.
const setMerged = (env: Env, repo: string, command: string, merged: boolean): Promise<void> =>
  saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: command, ...(merged ? { test_merged: true } : {}) } } }, env.config);

// Lands a commit on origin's main that writes file, from a clone of its own, as the merge check's
// tests move the base (test/merge-check.test.ts); returns origin's main.
async function moveMain(repo: string, file: string, content: string): Promise<string> {
  const bare = git(repo, 'remote', 'get-url', 'origin').trim();
  const pusher = `${bare}-pusher-${String(Math.floor(Math.random() * 1_000_000))}`;
  execFileSync('git', ['clone', '-q', bare, pusher]);
  await writeFile(join(pusher, file), content);
  git(pusher, 'add', file);
  git(pusher, 'commit', '-q', '-m', `chore: ${file}`);
  git(pusher, 'push', '-q', 'origin', 'main');
  return git(pusher, 'rev-parse', 'HEAD').trim();
}

// Lands an empty commit on origin's main: the target moves, its tree does not; returns origin's main.
function moveMainEmpty(repo: string): string {
  const bare = git(repo, 'remote', 'get-url', 'origin').trim();
  const pusher = `${bare}-pusher-${String(Math.floor(Math.random() * 1_000_000))}`;
  execFileSync('git', ['clone', '-q', bare, pusher]);
  git(pusher, 'commit', '-q', '--allow-empty', '-m', 'chore: nothing');
  git(pusher, 'push', '-q', 'origin', 'main');
  return git(pusher, 'rev-parse', 'HEAD').trim();
}

// The worktrees of runs on the merge left on disk and registered in the checkout.
async function mergeLeftovers(env: Env, repo: string): Promise<string[]> {
  const onDisk = (await readdir(join(env.state, 'worktrees', 'app')).catch(() => [] as string[])).filter((name) => name.startsWith('.tests-merge-T-1-'));
  const registered = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.includes('.tests-merge-'));
  return [...onDisk, ...registered];
}

// The folder the fake bubblewrap ran the test command in (--chdir), for each run.
async function runFolders(env: Env): Promise<string[]> {
  return (await bwrapLog(env)).map((run) => run.argv[run.argv.indexOf('--chdir') + 1]!);
}

// A workspace with command and (merged) test_merged, a job at awaiting_review with README.md
// changed, and, unless still, origin's main moved after the job started by a commit that writes
// move's file (MOVED.md by default). Returns the served factory, the job's base, its worktree and
// origin's main.
async function mergedJob(name: string, options: { command: string | ((worktree: string) => string); merged: boolean; move?: { file: string; content: string }; still?: true; extra?: Record<string, string>; steps?: Array<Record<string, unknown>> }): Promise<{ env: Env; repo: string; served: Awaited<ReturnType<typeof serve>>; base: string; worktree: string; target: string }> {
  const { env, repo } = await testsEnv(name, 'exit 0', options.extra ?? {});
  await script(env, options.steps ?? [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    const job = await jobJson(env);
    const worktree: string = job.worktree;
    // The command as the registry holds it at MR preparation, which reads it then.
    await setMerged(env, repo, typeof options.command === 'string' ? options.command : options.command(worktree), options.merged);
    const { file, content } = options.move ?? { file: 'MOVED.md', content: 'moved\n' };
    const target = options.still === true ? git(repo, 'ls-remote', 'origin', 'main').split('\t')[0]! : await moveMain(repo, file, content);
    return { env, repo, served, base: job.base_commit, worktree, target };
  } catch (error) {
    await stop(served);
    throw error;
  }
}

test('MERGED-1: with test_merged and a moved target, the run is on the change merged into origin/main: it passes, merged_into in the record, one tests_merge event before tests_started, nothing left', async () => {
  // It passes only in the merge's worktree: MOVED.md there, none in the job's worktree.
  const { env, repo, served, base, target } = await mergedJob('tests-merged', { command: (worktree) => `test -f MOVED.md && test ! -e '${worktree}/MOVED.md'`, merged: true });
  try {
    assert.notEqual(target, base);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const ready = await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const record = await testsRecord(env, 1);
    assert.equal(record.outcome, 'passed', JSON.stringify(record));
    assert.deepEqual(record.merged_into, { ref: 'origin/main', commit: target, base });
    // The proof's tree is the merge's, carried from before its worktree went.
    const [result] = await testsResults(env);
    assert.match(record.tree, /^[0-9a-f]{40}$/u);
    assert.notEqual(record.tree, await commitTree(env, 1));
    assert.deepEqual([record.workflow_result, result!.command_proof?.tree], [{ attempt: result!.attempt, tree: record.tree }, record.tree]);
    const { jobs, job } = await stored(env);
    assert.equal((await readCommandCheck(jobs, job, 'tests', record.tree, record.command, 'completion', result!.attempt)).disposition, 'fresh_pass');
    const all = await events(env);
    const merges = all.filter((event) => event.type === 'tests_merge');
    assert.equal(merges.length, 1, JSON.stringify(merges));
    assert.deepEqual([merges[0]!.ref, merges[0]!.commit, merges[0]!.outcome, merges[0]!.reason], ['origin/main', target, 'merged', undefined]);
    const started = all.findIndex((event) => event.type === 'tests_started');
    assert.ok(all.indexOf(merges[0]!) < started, JSON.stringify(all.map((event) => event.type)));
    assert.equal(merges[0]!.run, all[started]!.run);
    // The command ran in the merge's worktree, gone now and no longer registered.
    const [folder] = await runFolders(env);
    assert.match(folder!, /\/worktrees\/app\/\.tests-merge-T-1-[0-9a-f]{12}$/u);
    assert.deepEqual(await mergeLeftovers(env, repo), []);
    // The commit the factory made sits on the target, as before.
    assert.equal(git(repo, 'rev-parse', `${ready.branch}~1`).trim(), target);
  } finally {
    await stop(served);
  }
});

test('MERGED-2: without test_merged the run is on the worktree: no merged_into, no tests_merge event', async () => {
  const { env, repo, served, target, base } = await mergedJob('tests-merged-off', { command: 'test ! -f MOVED.md', merged: false });
  try {
    assert.notEqual(target, base);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const record = await testsRecord(env, 1);
    assert.equal(record.outcome, 'passed');
    assert.equal(Object.hasOwn(record, 'merged_into'), false);
    assert.deepEqual(await ofType(env, 'tests_merge'), []);
    assert.deepEqual(await runFolders(env), [(await jobJson(env)).worktree]);
    assert.deepEqual(await mergeLeftovers(env, repo), []);
  } finally {
    await stop(served);
  }
});

test('MERGED-3: a run that fails on the merge only: the Tests Fix names origin/main, the target commit and the base, with the git diff line, in a worktree that stands on the target', async () => {
  const { env, repo, served, base, target, worktree } = await mergedJob('tests-merged-fix', {
    command: 'test ! -f MOVED.md', merged: true,
    steps: [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello again\n' }, text: 'iteration 2' }],
  });
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    const [b, t] = [base.slice(0, 12), target.slice(0, 12)];
    const task = await taskText(repo);
    assert.ok(task.includes([
      '## Fix 1: Tests', '',
      `The factory ran the workspace's test command on your change merged into origin/main as it was at MR preparation (${t}), in a sandbox without network, and it failed: \`test ! -f MOVED.md\`. It exited with 1. Your worktree now stands on origin/main (${t}) with your change merged in, uncommitted: the tree that failed. \`git diff ${b} ${t}\` shows what origin/main brought since; read a file again before you edit it. Make the tests pass; do not weaken or skip a test to get there.`,
    ].join('\n')), task);
    assert.equal(git(worktree, 'rev-parse', 'HEAD').trim(), target);
    assert.deepEqual((await testsRecord(env, 1)).merged_into, { ref: 'origin/main', commit: target, base });
    assert.deepEqual(await mergeLeftovers(env, repo), []);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  } finally {
    await stop(served);
  }
});

test('MERGED-4: a target that changed the line the change changes: one tests_merge event, conflict; no run on the worktree and no record; the Fix Conflict follows, in the worktree that stands on the target; nothing left', async () => {
  const { env, repo, served, target, worktree } = await mergedJob('tests-merged-conflict', {
    command: 'test ! -f MOVED.md', merged: true, move: { file: 'README.md', content: 'hello there\n' },
    steps: [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello world there\n' }, text: 'Resolved.' }],
  });
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    const merges = await ofType(env, 'tests_merge');
    assert.equal(merges.length, 1, JSON.stringify(merges));
    assert.deepEqual([merges[0]!.ref, merges[0]!.commit, merges[0]!.outcome, merges[0]!.reason], ['origin/main', target, 'conflict', undefined]);
    await assert.rejects(readFile(join(jobDir(env), 'tests-1.json')), { code: 'ENOENT' });
    assert.deepEqual([await ofType(env, 'tests_started'), await runFolders(env)], [[], []]);
    assert.ok((await taskText(repo)).includes(`## Fix 1: Conflict\n`), await taskText(repo));
    assert.equal(git(worktree, 'rev-parse', 'HEAD').trim(), target);
    assert.deepEqual(await mergeLeftovers(env, repo), []);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  } finally {
    await stop(served);
  }
});

test('MERGED-5: with test_merged and a target that did not move, the run is on the worktree: no tests_merge event', async () => {
  const { env, repo, served, target, base } = await mergedJob('tests-merged-still', { command: 'test ! -f MOVED.md', merged: true, still: true });
  try {
    assert.equal(target, base);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const record = await testsRecord(env, 1);
    assert.equal(record.outcome, 'passed');
    assert.equal(Object.hasOwn(record, 'merged_into'), false);
    assert.deepEqual(await ofType(env, 'tests_merge'), []);
    assert.deepEqual(await runFolders(env), [(await jobJson(env)).worktree]);
    assert.deepEqual(await mergeLeftovers(env, repo), []);
  } finally {
    await stop(served);
  }
});

test('MERGED-6: Abort while a run on the merge runs: aborted, no worktree of it left, no process of the run left', async () => {
  const sleep = slowSleep();
  const { env, repo, served } = await mergedJob('tests-merged-abort', { command: `test -f MOVED.md && ${sleep.join(' ')}`, merged: true });
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    // Only the merge's worktree has MOVED.md: the sleep runs there.
    await until(async () => (await processesOf(sleep)).length > 0, 'the run to start');
    assert.equal((await mergeLeftovers(env, repo)).length, 2);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    assert.equal((await jobJson(env)).state, 'aborted');
    assert.deepEqual(await processesOf(sleep), []);
    assert.deepEqual(await mergeLeftovers(env, repo), []);
    assert.deepEqual(await ofType(env, 'tests'), []);
    await assert.rejects(readFile(join(jobDir(env), 'tests-1.json')), { code: 'ENOENT' });
  } finally {
    await stop(served);
  }
});

test('MERGED-6: Abort while a run on the merge waits for the test lane held outside: aborted, no worktree of it left, no process of the run left', { skip: LANE_SKIP }, async () => {
  const { env, repo, served } = await mergedJob('tests-merged-lane', { command: 'exit 0', merged: true, extra: { SF_TEST_LANE: 'on' } });
  await mkdir(env.state, { recursive: true });
  const held = await holdLane(laneFile(env));
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await until(async () => (await ofType(env, 'tests_waiting').catch(() => [])).length > 0, 'the tests_waiting event');
    // The merge comes first: built, its worktree there while the run waits.
    assert.deepEqual((await ofType(env, 'tests_merge')).map((event) => event.outcome), ['merged']);
    assert.equal((await mergeLeftovers(env, repo)).length, 2);
    const aborted = await runCli(env, ['abort', 'app', 'T-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    assert.equal((await jobJson(env)).state, 'aborted');
    assert.deepEqual(await mergeLeftovers(env, repo), []);
    assert.deepEqual(await ofType(env, 'tests_started'), []);
    await until(async () => (await laneProcesses(env, held.child.pid!)).length === 0, 'no flock process of the job', 5000);
  } finally {
    await held.release();
    await stop(served);
  }
});

test('MERGED-7: exit 127 on the merge stops the job as command_unavailable, and the message says it ran on the merge in a new worktree', async () => {
  const { env, served, target } = await mergedJob('tests-merged-127', { command: 'exit 127', merged: true });
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'command_unavailable');
    const sentences = stopped.error.message.split('\n')[1];
    assert.equal(sentences, `The workspace's test command \`exit 127\` could not run on iteration 1. It ran on the change merged into origin/main (${target.slice(0, 12)}), in a new worktree: the command must install or link what it needs there. Fix it on this machine and run sf retry.`);
    assert.deepEqual((await testsRecord(env, 1)).merged_into?.commit, target);
  } finally {
    await stop(served);
  }
});

test('MERGED-9: a run on the merge that passed but whose worktree cannot be removed applies nothing: tests_unavailable with why, the record unavailable with its exit kept', { skip: STUCK_SKIP }, async () => {
  const { env, served } = await mergedJob('tests-merged-stuck', { command: `test -f MOVED.md && ${STUCK}`, merged: true });
  try {
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'tests_unavailable');
    assert.match(stopped.error.message.split('\n')[0]!, /^the check's worktree \S+\/\.tests-merge-T-1-[0-9a-f]{12} could not be removed: .+; the run \(passed\) is not applied\.$/u);
    const record = await testsRecord(env, 1);
    assert.deepEqual([record.outcome, record.exit_code, Object.hasOwn(record, 'merged_into')], ['unavailable', 0, false]);
    assert.equal((await ofType(env, 'tests_merge'))[0]!.outcome, 'merged');
  } finally {
    unstick(env);
    await stop(served);
  }
});

test('MERGED-10: a conflict whose merge worktree cannot be removed runs no command on the worktree: tests_unavailable with why, no tests_started', { skip: STUCK_SKIP }, async () => {
  const { env, repo, served } = await mergedJob('tests-merged-stuck-conflict', { command: 'exit 0', merged: true, move: { file: 'README.md', content: 'hello there\n' } });
  try {
    // A smudge filter of the checkout's makes the folder stuck in every worktree Git checks out
    // from now on: the merge's.
    git(repo, 'config', 'filter.stuck.smudge', `sh -c '${STUCK}; cat'`);
    await writeFile(join(repo, '.git', 'info', 'attributes'), '* filter=stuck\n');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 1);
    assert.equal(stopped.error.code, 'tests_unavailable');
    assert.match(stopped.error.message.split('\n')[0]!, /^the check's worktree \S+\/\.tests-merge-T-1-[0-9a-f]{12} could not be removed: .+; the test command did not run\.$/u);
    assert.deepEqual((await ofType(env, 'tests_merge')).map((event) => event.outcome), ['conflict']);
    assert.deepEqual(await ofType(env, 'tests_started'), []);
    assert.deepEqual(await bwrapLog(env), []);
    assert.equal((await testsRecord(env, 1)).outcome, 'unavailable');
  } finally {
    unstick(env);
    await stop(served);
  }
});

test('LANE-4: with SF_TEST_LANE=off a run starts at once while the lane is held outside, and passes', { skip: LANE_SKIP }, async () => {
  const { env, held } = await laneEnv('tests-lane-off', { SF_TEST_LANE: 'off' });
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal((await testsRecord(env, 1)).outcome, 'passed');
    assert.deepEqual(await ofType(env, 'tests_waiting'), []);
    assert.equal(laneHeld(laneFile(env)), true);
  } finally {
    await held.release();
    await stop(served);
  }
});

// SF-349-2: the turns of two MR preparations of the same tree: iteration 1 and its MR text, then a
// message's iteration 2 that writes the same README.md again and its MR text.
const SAME_TREE_TWICE = [
  { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
  { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' },
  { write: { 'README.md': 'hello world\n' }, text: 'iteration 2: the same README' },
  { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared again' },
];

// From awaiting_review on iteration 1: Clean, ready; a message to the ready job; Clean, ready on
// iteration 2, or the stop given. between runs after the first preparation.
async function prepareTwice(env: Env, served: Awaited<ReturnType<typeof serve>>, between: () => Promise<void> = async () => undefined, stopCode?: string): Promise<void> {
  await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
  await waitFor(served, 'T-1', 'ready_for_human_review', 1);
  await between();
  const said = await runCli(env, ['say', 'app', 'T-1', 'Write the README again.']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  await waitFor(served, 'T-1', 'awaiting_review', 2);
  await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
  const { error } = await waitFor(served, 'T-1', stopCode === undefined ? 'ready_for_human_review' : 'needs_human', 2);
  assert.equal(error?.code, stopCode);
}

test('REUSE-1: a second MR preparation of the same tree with the same command runs nothing: tests-2.json reuses iteration 1\'s run, one tests_reused event, no second tests_started, the reused Checks line', async () => {
  const { env } = await testsEnv('tests-reuse', 'exit 0');
  await script(env, SAME_TREE_TWICE);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await prepareTwice(env, served);
    assert.equal((await bwrapLog(env)).length, 1);
    const [first, second] = [await testsRecord(env, 1), await testsRecord(env, 2)];
    assert.match(first.tree, /^[0-9a-f]{40}$/u);
    assert.deepEqual([second.outcome, second.command, second.tree, second.duration_ms, second.exit_code, second.output], ['passed', 'exit 0', first.tree, 0, 0, '']);
    assert.deepEqual(second.reused, { iteration: 1, started_at: first.started_at, duration_ms: first.duration_ms });
    const reused = await ofType(env, 'tests_reused');
    assert.equal(reused.length, 1, JSON.stringify(reused));
    assert.deepEqual([reused[0]!.iteration, reused[0]!.command, reused[0]!.tree, reused[0]!.reused], [2, 'exit 0', first.tree, second.reused]);
    assert.equal((await ofType(env, 'tests_started')).length, 1);
    assert.deepEqual((await ofType(env, 'tests')).map((event) => event.iteration), [1]);
    const text = await readFile(join(jobDir(env), 'mr.md'), 'utf8');
    assert.ok(text.includes(`### Checks\n- Tests: passed in ${durationText(first.duration_ms)} in an earlier run on the same tree; not run again.\n`), text);
    // The reuse's result binds the original pass by its own result; its check is a reused pass that
    // cites that attempt, and only on the same tree with the same command.
    const original = first.workflow_result.attempt as string;
    assert.deepEqual(second.workflow_result, { attempt: second.workflow_result.attempt, tree: first.tree, source: { iteration: 1, attempt: original } });
    const { jobs, job } = await stored(env);
    const check = await readCommandCheck(jobs, job, 'tests', first.tree, 'exit 0', 'completion', second.workflow_result.attempt);
    assert.deepEqual([check.disposition, check.result?.status, check.attempt, check.evidenceAttempt], ['reused_pass', 'pass', { step: 'tests', iteration: 2, attempt: second.workflow_result.attempt }, { step: 'tests', iteration: 1, attempt: original }]);
    assert.equal((await readCommandCheck(jobs, job, 'tests', 'f'.repeat(40), 'exit 0', 'completion', second.workflow_result.attempt)).reason, 'proof_gap');
    assert.equal((await readCommandCheck(jobs, job, 'tests', first.tree, 'exit  0', 'completion', second.workflow_result.attempt)).reason, 'proof_gap');
  } finally {
    await stop(served);
  }
});

test('REUSE-4: a selected record whose reuse metadata is null: tests-2.json reuses iteration 1, no second run; its proof binds no source, so its check is a proof gap and the pass is not taken over: the job stops before the commit', async () => {
  const { env } = await testsEnv('tests-reuse-null', 'exit 0');
  await script(env, SAME_TREE_TWICE);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await prepareTwice(env, served, async () => {
      const first = await testsRecord(env, 1);
      await writeFile(join(jobDir(env), 'tests-1.json'), `${JSON.stringify({ ...first, reused: null }, null, 2)}\n`);
    }, 'workflow_floor_unmet');
    assert.equal((await jobJson(env)).error.message, 'The quality floor is not met before the commit (tests: no_reusable_pass). Tell the Implementer what to do, or abort the job.');
    assert.equal((await bwrapLog(env)).length, 1);
    const [first, second] = [await testsRecord(env, 1), await testsRecord(env, 2)];
    assert.deepEqual([second.outcome, second.tree, second.reused], ['passed', first.tree, { iteration: 1, started_at: first.started_at, duration_ms: first.duration_ms }]);
    assert.deepEqual((await ofType(env, 'tests_reused')).map((event) => event.iteration), [2]);
    assert.deepEqual(second.workflow_result, { attempt: second.workflow_result.attempt, tree: first.tree });
    const { jobs, job } = await stored(env);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', first.tree, 'exit 0', 'completion', second.workflow_result.attempt), { result: null, disposition: 'needs_human', reason: 'proof_gap', floorEligible: false });
  } finally {
    await stop(served);
  }
});

test('REUSE-2: with the workspace\'s test_command changed between the two preparations, the command runs again', async () => {
  const { env, repo } = await testsEnv('tests-reuse-command', 'exit 0');
  await script(env, SAME_TREE_TWICE);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await prepareTwice(env, served, () => setCommand(env, repo, 'exit  0'));
    assert.deepEqual((await bwrapLog(env)).map((run) => run.argv.at(-1)), ['exit 0', 'exit  0']);
    const [first, second] = [await testsRecord(env, 1), await testsRecord(env, 2)];
    assert.deepEqual([second.outcome, second.command, second.tree, Object.hasOwn(second, 'reused')], ['passed', 'exit  0', first.tree, false]);
    assert.deepEqual(await ofType(env, 'tests_reused'), []);
    assert.equal((await ofType(env, 'tests_started')).length, 2);
    // A fresh run, no source; its proof holds the new command only.
    assert.deepEqual(second.workflow_result, { attempt: second.workflow_result.attempt, tree: first.tree });
    const { jobs, job } = await stored(env);
    assert.equal((await readCommandCheck(jobs, job, 'tests', first.tree, 'exit  0', 'completion', second.workflow_result.attempt)).disposition, 'fresh_pass');
    assert.equal((await readCommandCheck(jobs, job, 'tests', first.tree, 'exit 0', 'completion', second.workflow_result.attempt)).reason, 'proof_gap');
  } finally {
    await stop(served);
  }
});

test('REUSE-3: with test_merged and a target that moved before the first preparation and not since, the second preparation reuses the run on the merge; nothing of a merge is left', async () => {
  const { env, repo, served, base, target } = await mergedJob('tests-reuse-merged', { command: 'test -f MOVED.md', merged: true, steps: SAME_TREE_TWICE });
  try {
    await prepareTwice(env, served);
    assert.equal((await bwrapLog(env)).length, 1);
    const [first, second] = [await testsRecord(env, 1), await testsRecord(env, 2)];
    assert.deepEqual(first.merged_into, { ref: 'origin/main', commit: target, base });
    assert.match(first.tree, /^[0-9a-f]{40}$/u);
    assert.deepEqual([second.outcome, second.tree], ['passed', first.tree]);
    assert.deepEqual(second.reused, { iteration: 1, started_at: first.started_at, duration_ms: first.duration_ms });
    assert.equal((await ofType(env, 'tests_reused')).length, 1);
    // The first preparation moved the job's base to the target, so the second is on the worktree,
    // whose commit_tree is the merge's tree: one tests_merge event, no merged_into in tests-2.json.
    assert.equal((await jobJson(env)).base_commit, target);
    assert.deepEqual((await ofType(env, 'tests_merge')).map((event) => event.iteration), [1]);
    assert.equal(Object.hasOwn(second, 'merged_into'), false);
    assert.deepEqual(await mergeLeftovers(env, repo), []);
  } finally {
    await stop(served);
  }
});

test('REUSE-3: a second preparation on the merge (main moved again by an empty commit: the same merged tree) reuses the first run: merged_into of the new target, its merge worktree removed, no second run', async () => {
  const { env, repo, served } = await mergedJob('tests-reuse-merged-again', { command: 'test -f MOVED.md', merged: true, steps: SAME_TREE_TWICE });
  try {
    let again = '';
    await prepareTwice(env, served, async () => {
      again = moveMainEmpty(repo);
    });
    assert.equal((await bwrapLog(env)).length, 1);
    const [first, second] = [await testsRecord(env, 1), await testsRecord(env, 2)];
    assert.deepEqual([second.outcome, second.tree], ['passed', first.tree]);
    assert.deepEqual(second.reused, { iteration: 1, started_at: first.started_at, duration_ms: first.duration_ms });
    assert.deepEqual(second.merged_into, { ref: 'origin/main', commit: again, base: first.merged_into.commit });
    const merges = await ofType(env, 'tests_merge');
    assert.deepEqual(merges.map((event) => [event.iteration, event.outcome]), [[1, 'merged'], [2, 'merged']]);
    const reused = await ofType(env, 'tests_reused');
    assert.deepEqual(reused.map((event) => [event.iteration, event.run]), [[2, merges[1]!.run]]);
    assert.equal((await ofType(env, 'tests_started')).length, 1);
    assert.deepEqual(await mergeLeftovers(env, repo), []);
  } finally {
    await stop(served);
  }
});

test('a Tests Fix saved and not applied (a stop between its file and its turn): sf retry of MR preparation starts its turn as saved before any check, and no pass goes past it', async () => {
  // The run on the merge fails, and an index.lock left behind stops the move onto the target, between
  // the Fix's file and its turn.
  const { env, repo, served, worktree } = await mergedJob('tests-staged', {
    command: 'exit 1', merged: true,
    steps: [
      { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
      { write: { 'README.md': 'hello reader\n' }, text: 'Fixed as saved.' },
      { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' },
    ],
  });
  try {
    const lock = git(worktree, 'rev-parse', '--git-path', 'index.lock').trim();
    await writeFile(lock, '');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'mr_failed');
    const saved = await readFile(join(jobDir(env), 'iterations', '001', 'fix.md'), 'utf8');
    assert.ok(saved.startsWith('## Fix 1: Tests\n'), saved);
    await rm(lock);
    // From here on a check of iteration 1 would pass.
    await setMerged(env, repo, 'exit 0', true);
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    assert.match(retried.stdout, /^state: working$/m);
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    assert.ok((await taskText(repo)).endsWith(`\n\n${saved}`));
    // No other check ran on iteration 1 before the Fix; iteration 2's passed. A Tests Fix counts in no fixes.
    assert.deepEqual((await ofType(env, 'tests_started')).map((event) => event.iteration), [1, 2]);
    assert.deepEqual([(await testsRecord(env, 1)).outcome, (await testsRecord(env, 2)).outcome], ['failed', 'passed']);
    const job = await jobJson(env);
    assert.deepEqual([job.fixes, job.last_applied_fix], [0, { n: 1, visibility: 'full' }]);
  } finally {
    await stop(served);
  }
});

test('a Tests Fix saved and not applied, then sf say: the saved Fix\'s turn goes first with its Task text, the message is queued after it, and one iteration publishes both', async () => {
  const { env, repo } = await testsEnv('tests-staged-say', 'true', { SF_REVIEW: 'on' });
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, run: [['git', 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git')]], text: 'iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: 'Fixed as saved.' },
    { write: { 'b.txt': 'b\n' }, text: 'Went on as asked.' },
    { write: { '.software-factory/T-1.mr.md': mrText() }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'fetch_failed');
    const jobs = new JobStore(env.state);
    await jobs.writeLegacyFixIndex('app', 'T-1', []);
    await jobs.writeFixLedger('app', 'T-1', 1, { ledger: null, action: 'tests', by: 'factory', counts: {}, note: { results: ['tests-1.json'] } });
    await jobs.writeFix('app', 'T-1', { kind: 'iteration', n: 1 }, '## Fix 1: Tests\n\nThe tests failed before the stop.\n');
    git(repo, 'remote', 'set-url', 'origin', join(temp, 'tests-staged-say-repo-origin.git'));
    const said = await runCli(env, ['say', 'app', 'T-1', 'Go on.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    const text = await taskText(repo);
    assert.ok(text.endsWith('\n\n## Fix 1: Tests\n\nThe tests failed before the stop.\n'), text);
    // The worktree had the saved Fix's Task text when its turn ran.
    assert.equal(await readFile(join(env.state, 'worktrees', 'app', 'T-1', '.software-factory', 'T-1.md'), 'utf8'), text);
    const sent = (await prompts(env)).map((prompt) => prompt.split('\n')[0]);
    assert.deepEqual(sent.slice(1, 3), ['/implement .software-factory/T-1.md Fix 1', 'Go on.']);
    const job = await jobJson(env);
    assert.deepEqual([job.fixes, job.last_applied_fix, job.iteration], [0, { n: 1, visibility: 'full' }, 2]);
  } finally {
    await stop(served);
  }
});
