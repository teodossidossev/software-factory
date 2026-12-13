// End-to-end tests of `sf smoke` that halt a step on its time budget, split from
// test/live-smoke-halt.test.ts: each waits out the budget, so in one file they held the whole
// suite's run. The shared helpers are test/support/live-smoke.ts's.
import assert from 'node:assert/strict';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, reviewScript, script } from './support/harness.js';
import { ALL_SKIP, BRANCH, CHECK_READY, CLEAN_TURNS, HALT_BUDGET_MIN, onlyChecksDir, processesOf, smoke, statuses, untouched } from './support/live-smoke.js';

test('a time budget of a fraction of a minute with a slow turn: the step running FAILs with "time budget", the rest SKIP, the job aborted, cleanup done; the workflow leg never starts', async () => {
  const ran = await smoke('smoke-time', ['--timeout-min', HALT_BUDGET_MIN, '--keep'], async (env) => {
    await script(env, [{ ...CLEAN_TURNS[0], delayMs: 60_000 }]);
    await reviewScript(env, [{ output: CHECK_READY }]);
  });
  try {
    assert.equal(ran.code, 1, ran.stdout + ran.stderr);
    assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
    assert.deepEqual(statuses(ran, 'workflow'), ALL_SKIP, ran.stdout);
    assert.equal(ran.dirs.workflow, undefined, 'a halted run makes no directory for the leg it skips');
    assert.match(ran.stdout, /\nsmoke: FAIL \(classic: 1 of 12 steps; workflow: skipped\), /);
    assert.equal(ran.rows.get('Implementer turn')!.detail, 'time budget');
    assert.match(ran.stdout, /\njob aborted \(sf abort smoke SMOKE-1\)\n/);
    assert.match(ran.rows.get('Cleanup')!.detail, /^job reset, sf serve stopped, kept /);
    // What the factory wrote: the job aborted (then archived by the reset), never pushed.
    const archived = (await readdir(join(ran.dir, 'state', 'jobs', 'smoke'))).filter((name) => name.startsWith('SMOKE-1.'));
    assert.equal(archived.length, 1);
    const job = JSON.parse(await readFile(join(ran.dir, 'state', 'jobs', 'smoke', archived[0]!, 'job.json'), 'utf8')) as { state: string };
    assert.equal(job.state, 'aborted');
    assert.equal(git(join(ran.dir, 'origin.git'), 'branch', '--list', BRANCH).trim(), '');
    assert.deepEqual(await processesOf(ran.env.home), []);
    await untouched(ran);
  } finally {
    await rm(ran.dir, { recursive: true, force: true });
  }
});

test('a halt during sf check-task ends its whole process group: the Task check\'s Claude Code does not outlive the stopped sf, nothing of the run is left', async () => {
  const ran = await smoke('smoke-group', ['--timeout-min', HALT_BUDGET_MIN], async (env) => {
    // The check's session would answer only after a minute, and lingers that long once its sf is gone.
    await reviewScript(env, [{ output: CHECK_READY, delayMs: 60_000 }]);
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ['PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
  assert.deepEqual(statuses(ran, 'workflow'), ALL_SKIP, ran.stdout);
  assert.equal(ran.rows.get('Task check')!.detail, 'time budget');
  // The fake review started (it counts its run first) and was ended with the group.
  assert.equal(await readFile(join(ran.env.home, 'fake-review.count'), 'utf8'), '1');
  assert.deepEqual(await processesOf(ran.env.home), []);
  await onlyChecksDir(ran.tmp);
});
