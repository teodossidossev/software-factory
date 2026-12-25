// End-to-end test of an important job (Task front matter important: true): SF_MAX_ITERATIONS,
// SF_GATE_MAX_ROUNDS and the gate budget never stop it, and its rounds without progress are still
// counted (stalled_fixes, gate_stalled). In a file of its own: test/gate-limits.test.ts runs near
// run-tests' per-file limit. Also the long Fix history of such a job (src/fix-history.ts): Fixes
// that together pass the Task file's cap, across a Pause in a review and an sf serve restart, and a
// cut Fix that reaches a new session whole: on a Resume, with sf say and after an sf serve restart.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixSectionBlock } from '../src/execution/prompts.js';
import { JobStore } from '../src/jobs.js';
import { MAX_TASK_BYTES, writeTask } from '../src/task-file.js';
import { assertRules, call, codexLog, codexScript, type Env, fakeLog, newEnv, newRepo, putRules, reviewScript, runCli, script, serve, stop, task, turnsStarted, waitFor, wholeFlow } from './support/harness.js';
import { CLAUDE_CLEAN, eventsOf, GATE_CLEAN, GATE_FIX, gateEnv, mrText, taskFile, until } from './support/gate.js';

wholeFlow();

// The Fix headings of a Task file, an earlier Fix's pointer line read as its heading.
const FIX_HEADINGS = /^## Fix \d+(?=$| \(full text: )/gmu;
const fixFile = (env: { state: string }, ticket: string, n: number): Promise<string> => readFile(join(env.state, 'jobs', 'app', ticket, 'iterations', String(n).padStart(3, '0'), 'fix.md'), 'utf8');

test('important: true under SF_MAX_ITERATIONS=1, SF_GATE_MAX_ROUNDS=1 and SF_GATE_MAX_TOKENS=1: three gate fixes in a row, two without progress, then clean reach ready_for_human_review', async () => {
  const env = await newEnv('important-flow', gateEnv({ SF_MAX_ITERATIONS: '1', SF_GATE_MAX_ROUNDS: '1', SF_GATE_MAX_TOKENS: '1' }));
  const repo = await newRepo(env, 'important-flow-repo', false);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'IM-2', task('IM-2', 'Important').replace('base: main\n', 'base: main\nimportant: true\n'), new JobStore(env.state));
  await script(env, [
    { write: { 'a.txt': '1\n' } },
    { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' },
    { write: { 'a.txt': '3\n' }, text: '| R2 | fixed | Done. |' },
    { write: { 'a.txt': '4\n' }, text: '| R3 | fixed | Done. |' },
    { write: { '.software-factory/IM-2.mr.md': mrText('feat(IM-2): Important') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_FIX }, { output: GATE_FIX }, { output: GATE_FIX }, { output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'IM-2' });
    await waitFor(served, 'IM-2', 'ready_for_human_review', 4);
    assert.deepEqual((await taskFile(repo, 'IM-2')).match(FIX_HEADINGS), ['## Fix 1', '## Fix 2', '## Fix 3']);
    const job = (await new JobStore(env.state).read('app', 'IM-2'))!;
    assert.equal(job.important, true);
    assert.deepEqual([job.stalled_fixes, job.gate_stalled], [2, 2]);
  } finally {
    await stop(served);
  }
});

test('a long history: six large gate Fixes pass the old Task cap together, a Pause during a gate run survives an sf serve restart, and the job reaches ready with every Fix saved whole', async () => {
  const env = await newEnv('important-long', gateEnv({ SF_MAX_ITERATIONS: '1', SF_GATE_MAX_ROUNDS: '1', SF_GATE_MAX_TOKENS: '1' }));
  const repo = await newRepo(env, 'important-long-repo', false);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'IM-3', task('IM-3', 'Long').replace('base: main\n', 'base: main\nimportant: true\n'), new JobStore(env.state));
  // Each Fix about 50 KB: six of them pass 256 KiB.
  const big = (n: number) => ({ ...GATE_FIX, items: [{ path: 'a.txt', problem: `${'abcdefghi'.at(n)!.repeat(50_000)}`, expected: `Line ${n + 1}.`, severity: 'major' }] });
  await script(env, [
    { write: { 'a.txt': '0\n' } },
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ write: { 'a.txt': `${n}\n` }, text: `| R${n} | fixed | Done. |` })),
    { write: { '.software-factory/IM-3.mr.md': mrText('feat(IM-3): Long') }, text: 'prepared' },
  ]);
  await reviewScript(env, Array.from({ length: 7 }, () => ({ output: CLAUDE_CLEAN })));
  // The fourth gate run hangs: the Pause kills it, and the Resume after the restart runs the gate again.
  await codexScript(env, [{ output: big(0) }, { output: big(1) }, { output: big(2) }, { delayMs: 60_000, output: big(3) }, { output: big(3) }, { output: big(4) }, { output: big(5) }, { output: GATE_CLEAN }]);
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'IM-3' });
    await until('the fourth gate run', async () => (await codexLog(env).catch(() => [])).length >= 4);
    const paused = await runCli(env, ['pause', 'app', 'IM-3']);
    assert.equal(paused.code, 0, paused.stderr);
    assert.match(paused.stdout, /^step: (gate|review)$/m);
  } finally {
    await stop(served);
  }
  served = await serve(env);
  try {
    assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'IM-3' })).state, 'paused');
    const resumed = await runCli(env, ['resume', 'app', 'IM-3']);
    assert.equal(resumed.code, 0, resumed.stderr);
    await waitFor(served, 'IM-3', 'ready_for_human_review', 7);
    const text = await taskFile(repo, 'IM-3');
    assert.ok(Buffer.byteLength(text) <= MAX_TASK_BYTES);
    assert.deepEqual(text.match(FIX_HEADINGS), ['## Fix 1', '## Fix 2', '## Fix 3', '## Fix 4', '## Fix 5', '## Fix 6']);
    const job = (await new JobStore(env.state).read('app', 'IM-3'))!;
    assert.equal(text.match(/^## Fix \d+ \(full text: iterations\/00\d\/fix\.md in job [^)]+\)$/gmu)?.length, 5);
    assert.ok(text.includes(`(full text: iterations/001/fix.md in job ${job.created_at})`));
    let total = 0;
    for (let n = 1; n <= 6; n += 1) {
      const saved = await fixFile(env, 'IM-3', n);
      assert.ok(saved.startsWith(`## Fix ${n}\n\n`) && saved.includes('abcdefghi'.at(n - 1)!.repeat(50_000)), `Fix ${n}`);
      total += Buffer.byteLength(saved);
    }
    assert.ok(total > MAX_TASK_BYTES, String(total));
    // The latest Fix is in the Task whole; the job applied it and counted every Fix.
    assert.ok(text.endsWith(await fixFile(env, 'IM-3', 6)));
    assert.deepEqual([job.fixes, job.last_applied_fix], [6, { n: 6, visibility: 'full' }]);
    assert.ok((await eventsOf(env, 'IM-3')).some((event) => event.type === 'interrupted'));
  } finally {
    await stop(served);
  }
});

test('fresh fix sessions: a cut Fix\'s turn paused before its session started resumes in a new session with the rules as its system prompt and the saved Fix whole first in the message, and publishes', async () => {
  const env = await newEnv('important-fresh', { SF_REVIEW: 'on', SF_FIX_SESSION: 'fresh' });
  const repo = await newRepo(env, 'important-fresh-repo', false);
  const rules = await putRules(env, repo);
  // A base this large leaves no room for the whole Fix: the Task shows it cut.
  const base = `${task('IM-4', 'Fresh')}\n${`${'f'.repeat(99)}\n`.repeat(2_400)}`;
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'IM-4', base, new JobStore(env.state));
  const problem = `${'p'.repeat(199)} `.repeat(150).trimEnd();
  const fix = { verdict: 'fix', summary: 'Too short.', items: [{ path: 'README.md', problem, expected: 'Longer.', severity: 'major' }], accepted_sensitive: [] };
  await script(env, [
    { write: { 'README.md': 'one\n' } },
    { delayMs: 60_000 },
    { write: { 'README.md': 'one two\n' }, text: '| R1 | fixed | Done. |' },
    { write: { '.software-factory/IM-4.mr.md': mrText('feat(IM-4): Fresh') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: fix }, { output: CLAUDE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'IM-4' });
    await turnsStarted(env, 2);
    const jobs = new JobStore(env.state);
    const working = (await jobs.read('app', 'IM-4'))!;
    assert.deepEqual([working.state, working.session_id, working.last_applied_fix], ['working', null, { n: 1, visibility: 'cut' }]);
    const saved = await fixFile(env, 'IM-4', 1);
    const text = await taskFile(repo, 'IM-4');
    assert.ok(Buffer.byteLength(text) <= MAX_TASK_BYTES && text.endsWith(`\n\nFull Fix: iterations/001/fix.md in job ${working.created_at}\n`), text.slice(-300));
    assert.ok(!text.includes(problem));
    const block = fixSectionBlock(1, saved);
    // The fresh Fix turn was sent the block right after its command (the fake logs a run only once its delay is over).
    const sent = (await eventsOf(env, 'IM-4')).map((event) => event.prompt).filter((prompt): prompt is string => typeof prompt === 'string');
    assert.ok(sent.some((prompt) => prompt.startsWith(`/implement .software-factory/IM-4.md Fix 1\n\n${block}\n\n<previous_report iteration="1">\n`)), sent.map((prompt) => prompt.slice(0, 80)).join('\n'));

    assert.equal((await runCli(env, ['pause', 'app', 'IM-4'])).code, 0);
    const resumed = await runCli(env, ['resume', 'app', 'IM-4']);
    assert.equal(resumed.code, 0, resumed.stderr);
    await waitFor(served, 'IM-4', 'ready_for_human_review', 2);
    const run = (await fakeLog(env))[1]!;
    assert.ok(!run.argv.some((arg) => arg.startsWith('--resume')), run.argv.join(' '));
    assert.ok(run.prompt.startsWith(`${block}\n\nContinue where you stopped.\n\n`), run.prompt.slice(0, 400));
    assertRules(run, rules);
    assert.ok(run.prompt.includes(`\n${saved}\n</fix_section>`));
    assert.match((await jobs.readIteration('app', 'IM-4', 2)).report, /\| R1 \| fixed \| Done\. \|/u);
  } finally {
    await stop(served);
  }
});

// A job whose Fix 1 the Task file shows cut and a new session applies: cutTurn is that session's turn,
// the next one fixes once the file fix-go is there, the last writes the MR text. The rules are the
// workspace's.
async function cutFixJob(name: string, ticket: string, cutTurn: Record<string, unknown>): Promise<{ env: Env; rules: string }> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_FIX_SESSION: 'fresh' });
  const repo = await newRepo(env, `${name}-repo`, false);
  const rules = await putRules(env, repo);
  // A base this large leaves no room for the whole Fix: the Task shows it cut.
  const base = `${task(ticket, 'Cut')}\n${`${'f'.repeat(99)}\n`.repeat(2_400)}`;
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, base, new JobStore(env.state));
  const problem = `${'p'.repeat(199)} `.repeat(150).trimEnd();
  const fix = { verdict: 'fix', summary: 'Too short.', items: [{ path: 'README.md', problem, expected: 'Longer.', severity: 'major' }], accepted_sensitive: [] };
  await script(env, [
    { write: { 'README.md': 'one\n' } },
    cutTurn,
    { waitFile: 'fix-go', write: { 'README.md': 'one two\n' }, text: '| R1 | fixed | Done. |' },
    { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Cut`) }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: fix }, { output: CLAUDE_CLEAN }]);
  return { env, rules };
}

test('fresh fix sessions: a cut Fix\'s turn whose session could not start: sf say opens a new session with the rules as its system prompt and the saved Fix whole before the message, and publishes', async () => {
  const { env, rules } = await cutFixJob('important-say', 'IM-6', { startupFailure: 'The sandbox could not start.' });
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'IM-6' });
    await waitFor(served, 'IM-6', 'needs_human', 1);
    const jobs = new JobStore(env.state);
    const stopped = (await jobs.read('app', 'IM-6'))!;
    assert.deepEqual([stopped.error?.code, stopped.session_id, stopped.last_applied_fix], ['sandbox_unavailable', null, { n: 1, visibility: 'cut' }]);
    const block = fixSectionBlock(1, await fixFile(env, 'IM-6', 1));
    const said = await runCli(env, ['say', 'app', 'IM-6', 'Go on.']);
    assert.equal(said.code, 0, said.stderr);
    await writeFile(join(env.home, 'fix-go'), '');
    await waitFor(served, 'IM-6', 'ready_for_human_review', 2);
    const run = (await fakeLog(env))[2]!;
    assert.ok(!run.argv.some((arg) => arg.startsWith('--resume')), run.argv.join(' '));
    assert.ok(run.prompt.startsWith(`${block}\n\nGo on.\n\n`), run.prompt.slice(0, 300));
    assertRules(run, rules);
    // The user's own words are recorded beside the prompt, so the Stream shows them and nothing of the frame.
    const userPrompts = (await eventsOf(env, 'IM-6')).filter((event) => event.by === 'user' && typeof event.prompt === 'string');
    assert.deepEqual(userPrompts.map((event) => event.said), ['Go on.']);
    assert.match((await jobs.readIteration('app', 'IM-6', 2)).report, /\| R1 \| fixed \| Done\. \|/u);
  } finally {
    await stop(served);
  }
});

test('fresh fix sessions: a cut Fix\'s turn cut off by an sf serve restart before its session started goes on by itself in a new session with the rules as its system prompt and the saved Fix whole first in the message, and publishes', async () => {
  const { env, rules } = await cutFixJob('important-restart', 'IM-5', { delayMs: 60_000 });
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'IM-5' });
    await turnsStarted(env, 2);
  } finally {
    // sf serve and the job's runner both die, as in a crash: the turn never settles.
    const pid = Number((await readFile(join(env.state, 'jobs', 'app', 'IM-5', 'runner.pid'), 'utf8')).trim().split(' ')[0]);
    await stop(served, 'SIGKILL');
    process.kill(-pid, 'SIGKILL');
    await until('the runner to die', async () => {
      try {
        process.kill(pid, 0);
        return (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1]!.startsWith('Z');
      } catch {
        return true;
      }
    });
  }
  served = await serve(env);
  try {
    const jobs = new JobStore(env.state);
    // The turn goes on from the checkpoint: no stop, and no command of the user's.
    const cut = (await jobs.read('app', 'IM-5'))!;
    assert.deepEqual([cut.state, cut.error, cut.session_id, cut.last_applied_fix], ['working', undefined, null, { n: 1, visibility: 'cut' }]);
    const block = fixSectionBlock(1, await fixFile(env, 'IM-5', 1));
    await writeFile(join(env.home, 'fix-go'), '');
    await waitFor(served, 'IM-5', 'ready_for_human_review', 2);
    const run = (await fakeLog(env))[1]!;
    assert.ok(!run.argv.some((arg) => arg.startsWith('--resume')), run.argv.join(' '));
    assert.ok(run.prompt.startsWith(`${block}\n\nContinue where you stopped.\n\n`), run.prompt.slice(0, 300));
    assertRules(run, rules);
    const events = await eventsOf(env, 'IM-5');
    assert.ok(!events.some((event) => (event.state as { to?: string } | undefined)?.to === 'needs_human'), JSON.stringify(events.filter((event) => event.state)));
    assert.match((await jobs.readIteration('app', 'IM-5', 2)).report, /\| R1 \| fixed \| Done\. \|/u);
  } finally {
    await stop(served);
  }
});
