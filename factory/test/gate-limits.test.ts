// End-to-end tests of the Codex gate (SF-039), split from test/gate.test.ts (SF-152: one file ran
// near run-tests' per-file limit): the round limit, the token ceiling, failures, abort and serve
// restart during a gate, the gate off, sf accept after the gate, the prompt's <user_decisions>,
// and runGate on its own inside its wrapper (SF-125). Each round's capture holds the gate's place
// (disabled, held by its budget before launch, gate-only or joint), the stop and the limits it was
// judged on, an important job's none. The shared helpers are test/support/gate.ts's.
import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { iterationLimitMessage } from '../src/execution/turns.js';
import { GATE_OUTPUT_FILE, GATE_SANDBOX_UNAVAILABLE, gateArgs, gateEnvironment, type GateOptions, gatePrompt, runGate } from '../src/gate.js';
import { JobStore } from '../src/jobs.js';
import { mrNotes } from '../src/mr-notes.js';
import { PACKAGE_ROOT } from '../src/package-root.js';
import { handbookSection } from '../src/prompts.js';
import { reviewPrompt } from '../src/review.js';
import { budgetMessage, gateRoundsMessage } from '../src/round.js';
import { loadHandbook } from '../src/server.js';
import { writeTask } from '../src/task-file.js';
import type { ReviewRoundInputV1 } from '../src/workflow-review-input.js';
import { fetchRaw } from './support/dashboard-client.js';
import { call, codexLog, codexScript, type Env, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, task, temp, waitFor, wholeFlow } from './support/harness.js';
import { alive, CLAUDE_CLEAN, eventsOf, exists, GATE_CLEAN, GATE_FIX, gateEnv, iterationDir, mrText, option, taskFile, until } from './support/gate.js';

wholeFlow();

// The Fix headings of a Task file, an earlier Fix's pointer line (src/fix-history.ts) read as its heading.
const FIX_HEADINGS = /^## Fix \d+(?=$| \(full text: )/gmu;

// The review round captures of the ticket's iteration, oldest first.
async function roundsIn(env: Env, ticket: string, iteration: number): Promise<ReviewRoundInputV1[]> {
  const dir = iterationDir(env, ticket, iteration);
  const names = (await readdir(dir)).filter((name) => /^review-round-.+\.json$/.test(name)).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as ReviewRoundInputV1));
}

test('SF_GATE_MAX_ROUNDS=1: the second fix of the gate is not applied; needs_human gate_rounds with both summaries', async () => {
  const env = await newEnv('gate-rounds', gateEnv({ SF_GATE_MAX_ROUNDS: '1' }));
  const repo = await newRepo(env, 'gate-rounds-repo', false);
  await putTask(env, repo, 'G-3', 'Rounds');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' }]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_FIX }, { output: { ...GATE_FIX, summary: 'Still wrong.' } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-3' });
    const limited = await waitFor(served, 'G-3', 'needs_human', 2);
    assert.equal(limited.error.code, 'gate_rounds');
    assert.ok(limited.error.message.includes("reached 1, the workflow's limit of 1 stalled gate rounds (stalled_gate_rounds). The fix was not applied."), limited.error.message);
    assert.ok(limited.error.message.includes(`Claude: ${CLAUDE_CLEAN.summary}`), limited.error.message);
    assert.ok(limited.error.message.includes('Codex: Still wrong.'), limited.error.message);
    assert.deepEqual((await taskFile(repo, 'G-3')).match(/^## Fix \d+$/gm), ['## Fix 1']);
    assert.equal((await new JobStore(env.state).read('app', 'G-3'))!.gate_fixes, 1);
    assert.equal((await fakeLog(env)).length, 2);
  } finally {
    await stop(served);
  }
});

test('SF_GATE_MAX_ROUNDS=2 counts the gate\'s fix rounds without progress: a new low goes on, the second round without progress stops with gate_rounds', async () => {
  const env = await newEnv('gate-rounds-progress', gateEnv({ SF_GATE_MAX_ROUNDS: '2' }));
  const repo = await newRepo(env, 'gate-rounds-progress-repo', false);
  await putTask(env, repo, 'G-21', 'Rounds');
  await script(env, [
    { write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |\n| R2 | fixed | Done. |' },
    { write: { 'c.txt': '1\n' }, text: '| R3 | fixed | Done. |' }, { write: { 'c.txt': '2\n' }, text: '| R4 | fixed | Done. |' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  const missing = { path: 'c.txt', problem: 'Missing.', expected: 'A file.', severity: 'major' };
  await codexScript(env, [
    { output: { ...GATE_FIX, items: [{ path: 'a.txt', problem: 'Wrong.', expected: 'Right.', severity: 'major' }, { path: 'b.txt', problem: 'Wrong.', expected: 'Right.', severity: 'major' }] } },
    { output: { ...GATE_FIX, items: [missing] } },
    { output: { ...GATE_FIX, summary: 'Still wrong.', items: [missing] } },
    { output: { ...GATE_FIX, summary: 'Still wrong.', items: [missing] } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-21' });
    const limited = await waitFor(served, 'G-21', 'needs_human', 4);
    assert.equal(limited.error.code, 'gate_rounds');
    assert.equal(limited.error.message, gateRoundsMessage(2, 2, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, CLAUDE_CLEAN.summary, 'Still wrong.', true));
    // The earlier Fixes are pointer lines, their bodies saved whole in the job directory.
    assert.deepEqual((await taskFile(repo, 'G-21')).match(FIX_HEADINGS), ['## Fix 1', '## Fix 2', '## Fix 3']);
    assert.match((await readFile(join(env.state, 'jobs', 'app', 'G-21', 'iterations', '001', 'fix.md'), 'utf8')), /^## Fix 1\n\nReview by Claude: /u);
    const job = (await new JobStore(env.state).read('app', 'G-21'))!;
    assert.deepEqual([job.gate_fixes, job.gate_stalled], [3, 1]);
    // The stalled limit's round: its capture holds the counts it was judged on and the stop.
    const [stalled] = await roundsIn(env, 'G-21', 4);
    assert.deepEqual([stalled!.classic, stalled!.policy.gate_fixes, stalled!.policy.gate_stalled, stalled!.policy.gate_max_rounds], [{ kind: 'stop', code: 'gate_rounds', step: null }, 3, 1, 2]);
  } finally {
    await stop(served);
  }
});

test('SF_GATE_MAX_ROUNDS=1 in a joint round: the gate\'s fix at the limit beside a Claude fix makes Claude\'s Fix section alone, no gate_rounds stop, gate_fixes unchanged', async () => {
  const env = await newEnv('gate-rounds-claude', gateEnv({ SF_GATE_MAX_ROUNDS: '1' }));
  const repo = await newRepo(env, 'gate-rounds-claude-repo', false);
  await putTask(env, repo, 'G-13', 'Rounds');
  await script(env, [
    { write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' }, { write: { 'b.txt': '1\n' }, text: '| R2 | fixed | Done. |' },
    { write: { '.software-factory/G-13.mr.md': mrText('feat(G-13): Rounds') }, text: 'prepared' },
  ]);
  const claudeFix = { verdict: 'fix', summary: 'b.txt is missing.', items: [{ path: 'b.txt', problem: 'Missing.', expected: 'A file.', severity: 'major' }], accepted_sensitive: [] };
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: claudeFix }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_FIX }, { output: { ...GATE_FIX, summary: 'Still wrong.' } }, { output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-13' });
    await waitFor(served, 'G-13', 'ready_for_human_review', 3);
    assert.ok((await taskFile(repo, 'G-13')).includes('## Fix 2\n\nReview by Claude: b.txt is missing.\n\n1. [R2, major] `b.txt`: Missing. Expected: A file.\n'));
    const job = (await new JobStore(env.state).read('app', 'G-13'))!;
    assert.deepEqual([job.fixes, job.gate_fixes], [2, 1]);
    // The gate's item of iteration 2 got no ledger entry.
    assert.deepEqual((await new JobStore(env.state).readLedger('app', 'G-13')).map((entry) => [entry.id, entry.reviewer]), [['R1', 'codex'], ['R2', 'claude']]);
    assert.ok(!(await eventsOf(env, 'G-13')).some((record) => (record.state as { to?: string } | undefined)?.to === 'needs_human'));
  } finally {
    await stop(served);
  }
});

test('SF_GATE_MAX_TOKENS in a joint round: at the limit no gate starts and the Claude review runs alone: a fix is its Fix section, a clean verdict ends in gate_budget', async () => {
  const env = await newEnv('gate-budget-claude', gateEnv({ SF_GATE_MAX_TOKENS: '1000' }));
  const repo = await newRepo(env, 'gate-budget-claude-repo', false);
  await putTask(env, repo, 'B-3', 'At the limit');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' }, { write: { 'b.txt': '1\n' }, text: '| R2 | fixed | Done. |' }]);
  const claudeFix = { verdict: 'fix', summary: 'b.txt is missing.', items: [{ path: 'b.txt', problem: 'Missing.', expected: 'A file.', severity: 'major' }], accepted_sensitive: [] };
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: claudeFix }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_FIX, usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 100 } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-3' });
    const stopped = await waitFor(served, 'B-3', 'needs_human', 3);
    assert.equal(stopped.error.code, 'gate_budget');
    assert.match(stopped.error.message, /counted for this job \(1000\) reached its budget of 1000/);
    assert.ok((await taskFile(repo, 'B-3')).includes('## Fix 2\n\nReview by Claude: b.txt is missing.\n\n1. [R2, major] `b.txt`: Missing. Expected: A file.\n'));
    assert.deepEqual([(await codexLog(env)).length, (await reviewLog(env)).length], [1, 3]);
    // Post-run equality applies the gate's fix; at the budget the joint round holds the gate before launch.
    const captures = await Promise.all([1, 2, 3].map(async (n) => (await roundsIn(env, 'B-3', n))[0]!));
    assert.deepEqual(captures.map((round) => [round.place, round.children.codex_gate.eligibility, round.children.codex_gate.result_attempt === null, round.classic.kind, round.classic.code, round.policy.gate_tokens]), [
      ['joint', 'eligible', false, 'fix', null, 1000], ['budget', 'budget_held', true, 'fix', null, 1000], ['budget', 'budget_held', true, 'stop', 'gate_budget', 1000],
    ]);
    assert.equal(captures[0]!.policy.gate_max_tokens, 1000);
  } finally {
    await stop(served);
  }
});

test('SF_GATE_MAX_TOKENS: a run that pushes the job over is not applied, and no run starts once the job is at the limit (gate_budget)', async () => {
  const env = await newEnv('gate-budget', gateEnv({ SF_GATE_MAX_TOKENS: '1000' }));
  const repo = await newRepo(env, 'gate-budget-repo', false);
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' }, { write: { 'b.txt': '1\n' } }]);
  await reviewScript(env, []);
  await codexScript(env, [
    { output: GATE_FIX, usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 100 } },
    { output: GATE_CLEAN, usage: { input_tokens: 1400, cached_input_tokens: 1000, output_tokens: 100 } },
  ]);
  const served = await serve(env);
  try {
    // At the limit after its first run: the fix applies, the next gate does not start.
    await putTask(env, repo, 'B-1', 'At the limit');
    await call(served, 'start', { workspace: 'app', ticket: 'B-1' });
    const refused = await waitFor(served, 'B-1', 'needs_human', 2);
    assert.equal(refused.error.code, 'gate_budget');
    assert.match(refused.error.message, /counted for this job \(1000\) reached its budget of 1000/);
    assert.equal((await codexLog(env)).length, 1);
    assert.equal(await exists(join(iterationDir(env, 'B-1', 2), 'gate.json')), false);

    // Over the limit with its first run: the clean verdict is recorded, not applied.
    await putTask(env, repo, 'B-2', 'Over the limit');
    await call(served, 'start', { workspace: 'app', ticket: 'B-2' });
    const over = await waitFor(served, 'B-2', 'needs_human', 1);
    assert.equal(over.error.code, 'gate_budget');
    assert.match(over.error.message, /counted for this job \(1500\) went over its budget of 1000/);
    assert.deepEqual(over.review.gate, { status: 'done', verdict: 'clean', summary: GATE_CLEAN.summary });
    assert.equal((await new JobStore(env.state).read('app', 'B-2'))!.gate_tokens, 1500);
    // Post-run overage: the capture names the gate's passing attempt and the stop it was not applied with.
    const [overRound] = await roundsIn(env, 'B-2', 1);
    assert.deepEqual([overRound!.children.codex_gate.status, overRound!.classic.code, overRound!.policy.gate_tokens, overRound!.policy.gate_max_tokens], ['pass', 'gate_budget', 1500, 1000]);
  } finally {
    await stop(served);
  }
});

test('the gate as the only reviewer at its budget: the first run at equality applies its fix; the next round holds the gate before launch, captured with no attempt and named by the stop\'s row', async () => {
  const env = await newEnv('gate-budget-only', gateEnv({ SF_GATE_MAX_TOKENS: '1000' }));
  const repo = await newRepo(env, 'gate-budget-only-repo', false);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'B-4', task('B-4', 'Gate only').replace('base: main\n', 'base: main\nreview: codex\n'), new JobStore(env.state));
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' }]);
  await codexScript(env, [{ output: GATE_FIX, usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 100 } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-4' });
    assert.equal((await waitFor(served, 'B-4', 'needs_human', 2)).error.code, 'gate_budget');
  } finally {
    await stop(served);
  }
  assert.deepEqual([(await codexLog(env)).length, await exists(join(env.home, 'fake-review.log'))], [1, false]);
  const [first] = await roundsIn(env, 'B-4', 1);
  assert.deepEqual([first!.place, first!.children.claude_review.eligibility, first!.children.codex_gate.status, first!.classic.kind, first!.policy.gate_tokens], ['only', 'disabled', 'findings', 'fix', 1000]);
  const [held] = await roundsIn(env, 'B-4', 2);
  assert.deepEqual([held!.place, held!.children.claude_review.eligibility, held!.children.codex_gate], ['only', 'disabled', {
    eligibility: 'budget_held', origin: null, result_attempt: null, status: null, gap: null, findings: [], dropped: [],
  }]);
  assert.deepEqual([held!.classic, held!.ledger.proposed, held!.ledger.before.map((entry) => entry.id)], [{ kind: 'stop', code: 'gate_budget', step: null }, null, ['R1']]);
  const rows = (await readFile(join(env.state, 'jobs', 'app', 'B-4', 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { action: string; results?: Array<{ path: string }> });
  assert.deepEqual(rows.filter((row) => row.action === 'verdict').at(-1)!.results!.map((ref) => ref.path), [`iterations/002/review-round-${held!.group_attempt}.json`]);
});

test('an important job\'s capture keeps SF_GATE_MAX_TOKENS as configured and has no round limit and no Fix round limit: its tokens over the setting still applied clean', async () => {
  const env = await newEnv('gate-important', gateEnv({ SF_GATE_MAX_TOKENS: '1' }));
  const repo = await newRepo(env, 'gate-important-repo', false);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'I-1', task('I-1', 'Important').replace('base: main\n', 'base: main\nimportant: true\n'), new JobStore(env.state));
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { '.software-factory/I-1.mr.md': mrText('feat(I-1): Important') }, text: 'prepared' }]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'I-1' });
    await waitFor(served, 'I-1', 'ready_for_human_review', 1);
  } finally {
    await stop(served);
  }
  const [round] = await roundsIn(env, 'I-1', 1);
  assert.deepEqual([round!.classic.kind, round!.policy.gate_max_tokens, round!.policy.gate_max_rounds, round!.policy.max_iterations, round!.policy.gate_tokens], ['clean', 1, null, null, 1100]);
});

test('the gate budget grows with the change: SF_GATE_MAX_TOKENS for every started 2000 changed lines, so a change of 2001 lines gets two runs before gate_budget', async () => {
  const env = await newEnv('gate-budget-lines', gateEnv({ SF_GATE_MAX_TOKENS: '1000' }));
  const repo = await newRepo(env, 'gate-budget-lines-repo', false);
  await putTask(env, repo, 'B-4', 'A large change');
  await script(env, [
    { write: { 'big.txt': 'x\n'.repeat(2001) } }, { write: { 'a.txt': '1\n' }, text: '| R1 | fixed | Done. |' }, { write: { 'b.txt': '1\n' }, text: '| R2 | fixed | Done. |' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  const usage = { input_tokens: 900, cached_input_tokens: 0, output_tokens: 100 };
  await codexScript(env, [
    { output: GATE_FIX, usage },
    { output: { ...GATE_FIX, summary: 'Still wrong.', items: [{ path: 'a.txt', problem: 'Missing.', expected: 'A line.', severity: 'major' }] }, usage },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-4' });
    const stopped = await waitFor(served, 'B-4', 'needs_human', 3);
    assert.equal(stopped.error.code, 'gate_budget');
    assert.equal(stopped.error.message, budgetMessage(2000, 2000, 2003, { frozen: true, value: { tokens_per_block: 1000, changed_lines_per_block: 2000 } }));
    assert.equal((await codexLog(env)).length, 2);
    assert.deepEqual((await taskFile(repo, 'B-4')).match(FIX_HEADINGS), ['## Fix 1', '## Fix 2']);
  } finally {
    await stop(served);
  }
});

test('a failed gate (a non-zero exit, no output, an invalid output, an invalid verdict, an error event, a timeout) is needs_human gate_failed', async () => {
  const env = await newEnv('gate-failed', gateEnv({ SF_MAX_JOBS: '6', SF_GATE_TIMEOUT_MS: '2000' }));
  const repo = await newRepo(env, 'gate-failed-repo', false);
  const cases = [
    { run: { exitCode: 3 }, message: /^Codex exited with code 3: fake codex: something went wrong$/ },
    { run: { noOutput: true }, message: /^Codex wrote no output\.$/ },
    { run: { invalid: true }, message: /^Codex returned output that is not JSON: not json at all$/ },
    { run: { output: { ...GATE_CLEAN, verdict: 'maybe' } }, message: /^Codex returned an invalid verdict: verdict: / },
    { run: { error: 'stream disconnected' }, message: /^Codex reported an error: stream disconnected$/ },
    { run: { delayMs: 10_000 }, message: /^Codex timed out after 2000 ms and was stopped \(SIGTERM\)\.$/ },
  ];
  await script(env, cases.map((_, index) => ({ write: { [`f${index}.txt`]: 'f\n' } })));
  await reviewScript(env, []);
  await codexScript(env, cases.map((entry) => entry.run));
  const served = await serve(env);
  try {
    for (const [index, entry] of cases.entries()) {
      const ticket = `F-${index + 1}`;
      await putTask(env, repo, ticket, `Fail ${index + 1}`);
      await call(served, 'start', { workspace: 'app', ticket });
      const failed = await waitFor(served, ticket, 'needs_human', 1);
      assert.equal(failed.error.code, 'gate_failed', JSON.stringify(failed.error));
      assert.match(failed.error.message, entry.message);
      assert.deepEqual(failed.review.gate, { status: 'failed', summary: failed.error.message });
      const recorded = await new JobStore(env.state).readGate('app', ticket, 1);
      assert.ok(recorded !== undefined && 'error' in recorded);
      assert.equal(recorded.error, failed.error.message);
      assert.doesNotMatch(await taskFile(repo, ticket), /## Fix/);
    }
    const timedOut = (await codexLog(env)).at(-1)!;
    assert.equal(alive(timedOut.pid), false);
    assert.match((await runCli(env, ['watch', 'app', 'F-2', '--once'])).stdout, /\[1\] review by codex failed: Codex wrote no output\.$/m);
  } finally {
    await stop(served);
  }
});

test('abort during a gate run kills Codex; its outcome is never applied', async () => {
  const env = await newEnv('gate-abort', gateEnv());
  const repo = await newRepo(env, 'gate-abort-repo', false);
  await putTask(env, repo, 'A-1', 'Abort');
  await script(env, [{ write: { 'a.txt': 'a\n' } }]);
  await reviewScript(env, []);
  await codexScript(env, [{ delayMs: 4000, output: GATE_FIX }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'A-1' });
    // In the joint round check shows the gate once Claude's verdict is stored.
    await until('the gate to run and the Claude review to end', async () => (await exists(join(env.home, 'fake-codex.log')))
      && (await new JobStore(env.state).readReview('app', 'A-1', 1)) !== undefined);
    const waiting = await call(served, 'check', { workspace: 'app', ticket: 'A-1' });
    assert.deepEqual([waiting.state, waiting.review.gate], ['awaiting_review', { status: 'running' }]);
    const [run] = await codexLog(env);
    assert.equal(alive(run!.pid), true);
    const aborted = await runCli(env, ['abort', 'app', 'A-1']);
    assert.equal(aborted.code, 0, aborted.stderr);
    await until('Codex to end', async () => !alive(run!.pid));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const checked = await call(served, 'check', { workspace: 'app', ticket: 'A-1' });
    assert.equal(checked.state, 'aborted');
    assert.equal(await new JobStore(env.state).readGate('app', 'A-1', 1), undefined);
    assert.equal(await exists(option(run!.argv, 'output-last-message')!), false);
    assert.equal(await exists(join(iterationDir(env, 'A-1', 1), 'gate-output.json')), false);
    assert.equal((await eventsOf(env, 'A-1')).filter((record) => record.reviewer === 'codex').length, 0);
  } finally {
    await stop(served);
  }
});

test('sf serve stopped during a gate run leaves the runner and Codex to finish, and a restarted one leaves them alone (SF-042); a runner killed during the gate: the next sf serve ends its Codex and runs the gate again', async () => {
  const env = await newEnv('gate-restart', gateEnv());
  const repo = await newRepo(env, 'gate-restart-repo', false);
  await putTask(env, repo, 'R-1', 'Restart');
  await putTask(env, repo, 'R-2', 'Killed');
  await script(env, [
    { write: { 'a.txt': 'a\n' } },
    { write: { '.software-factory/R-1.mr.md': mrText('feat(R-1): Restart') }, text: 'prepared' },
    { write: { 'b.txt': 'b\n' } },
    { write: { '.software-factory/R-2.mr.md': mrText('feat(R-2): Killed') }, text: 'prepared' },
  ]);
  await reviewScript(env, []);
  await codexScript(env, [{ delayMs: 5_000, output: GATE_CLEAN }, { delayMs: 30_000 }, { output: GATE_CLEAN }]);
  const jobs = new JobStore(env.state);
  const lock = (ticket: string): string => join(env.state, 'jobs', 'app', ticket, 'runner.pid');

  // sf serve stops while the gate of R-1 runs: the runner goes on, Clean prepares the branch.
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
    await until('the gate to run', async () => (await exists(join(env.home, 'fake-codex.log'))));
  } finally {
    await stop(served);
  }
  const [first] = await codexLog(env);
  assert.ok(alive(first!.pid), 'Codex outlives sf serve');
  // A restarted sf serve leaves the review of the live runner alone: no second gate run.
  served = await serve(env);
  try {
    assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'R-1' })).state, 'awaiting_review');
    await waitFor(served, 'R-1', 'ready_for_human_review', 1);
  } finally {
    await stop(served);
  }
  assert.equal((await codexLog(env)).length, 1);
  assert.equal((await jobs.readGate('app', 'R-1', 1) as { verdict?: string }).verdict, 'clean');
  await until('the runner of R-1 to end', async () => !(await exists(lock('R-1'))));

  // The runner of R-2 is killed during its gate, Codex with it: the next sf serve starts the gate again.
  served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-2' });
    await until('the gate of R-2 to run', async () => (await codexLog(env)).length === 2);
    // The joint round's Claude review runs beside the gate: its verdict is stored before the kill,
    // so the next sf serve runs the gate alone again (under load it can end after the gate starts).
    await until('the Claude review of R-2 to end', async () => {
      const review = await jobs.readReview('app', 'R-2', 1);
      return review !== undefined && 'verdict' in review;
    });
  } finally {
    await stop(served);
  }
  const runner = Number((await readFile(lock('R-2'), 'utf8')).trim().split(' ')[0]);
  const second = (await codexLog(env))[1]!;
  process.kill(runner, 'SIGKILL');
  await until('the runner to end', async () => !alive(runner));
  assert.ok(alive(second.pid), 'Codex is left behind by the killed runner');
  assert.equal((await jobs.read('app', 'R-2'))!.state, 'awaiting_review');
  served = await serve(env);
  try {
    await until('the Codex of the killed runner to end', async () => !alive(second.pid));
    await waitFor(served, 'R-2', 'ready_for_human_review', 1);
    assert.equal((await codexLog(env)).length, 3);
    assert.equal((await reviewLog(env)).length, 2);
  } finally {
    await stop(served);
  }
});

test('gate off: SF_GATE=off, and SF_CODEX pointing at nothing (one line at sf serve), let the Claude verdict decide as in SF-038', async () => {
  for (const [name, extra, line, info] of [
    ['gate-off', { SF_GATE: 'off' }, undefined, /^gate {10}off \(SF_GATE=off\)$/m],
    ['gate-missing', { SF_CODEX: '/nonexistent/codex' }, /^gate: off \(SF_CODEX \/nonexistent\/codex is not an executable file\); the Claude review decides$/m, /^gate {10}off \(SF_CODEX \/nonexistent\/codex is not an executable file\)$/m],
  ] as const) {
    const env = await newEnv(name, gateEnv(extra));
    const repo = await newRepo(env, `${name}-repo`, false);
    await putTask(env, repo, 'O-1', 'Off');
    await script(env, [{ write: { 'o.txt': 'o\n' } }, { write: { '.software-factory/O-1.mr.md': mrText('feat(O-1): Off') }, text: 'prepared' }]);
    await reviewScript(env, []);
    const served = await serve(env);
    try {
      if (line === undefined) {
        assert.doesNotMatch(served.output, /^gate:/m);
      } else {
        assert.match(served.output, line);
      }
      await call(served, 'start', { workspace: 'app', ticket: 'O-1' });
      const ready = await waitFor(served, 'O-1', 'ready_for_human_review', 1);
      assert.deepEqual(ready.review, { status: 'done', verdict: 'clean', summary: 'Looks right.' });
      assert.equal(await exists(join(env.home, 'fake-codex.log')), false);
      assert.equal(await exists(join(iterationDir(env, 'O-1', 1), 'gate.json')), false);
      // No gate level either (SF-092).
      assert.equal(await exists(join(iterationDir(env, 'O-1', 1), 'gate-level.json')), false);
      assert.equal((await eventsOf(env, 'O-1')).filter((record) => record.type === 'gate_level').length, 0);
      assert.match((await runCli(env, ['info'])).stdout, info);
      // The capture tells a gate the configuration disabled from one its level skipped.
      const [round] = await roundsIn(env, 'O-1', 1);
      assert.deepEqual([round!.place, round!.children.codex_gate.eligibility, round!.children.codex_gate.origin, round!.children.claude_review.eligibility], ['off', 'disabled', null, 'eligible']);
    } finally {
      await stop(served);
    }
  }
});

test('sf accept (SF-047): after gate_rounds with a clean Claude review the job goes on to MR preparation; the override is recorded; refused otherwise', async () => {
  const env = await newEnv('gate-accept', gateEnv({ SF_GATE_MAX_ROUNDS: '1' }));
  const repo = await newRepo(env, 'gate-accept-repo', false);
  await putTask(env, repo, 'G-8', 'Accept over the gate');
  // R1 reopened in another file, and a finding its fix caused, which is no entry of the ledger.
  const stillWrong = { ...GATE_FIX, summary: 'Still wrong.', items: [
    { path: 'a.txt', problem: 'A narrower variant.', expected: 'Even narrower.', severity: 'major', reopens: 'R1', caused_by: '' },
    { path: 'a.txt', problem: 'A new one.', expected: 'None.', severity: 'major', reopens: '', caused_by: 'R1' },
  ] };
  await script(env, [
    { write: { 'a.txt': '1\n' } },
    { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' },
    { write: { '.software-factory/G-8.mr.md': mrText('feat(G-8): Accept over the gate') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_FIX }, { output: stillWrong }]);
  const served = await serve(env);
  try {
    // Refused while the job is not stopped by the gate.
    await call(served, 'start', { workspace: 'app', ticket: 'G-8' });
    const limited = await waitFor(served, 'G-8', 'needs_human', 2);
    assert.equal(limited.error.code, 'gate_rounds');

    // Refused without a clean Claude review of the last iteration: nothing recorded, nothing moves.
    const reviewPath = join(iterationDir(env, 'G-8', 2), 'review.json');
    const review = await readFile(reviewPath, 'utf8');
    await writeFile(reviewPath, JSON.stringify({ ...JSON.parse(review), verdict: 'fix', items: [{ path: 'a.txt', problem: 'Wrong.', expected: 'Right.', severity: 'major' }] }));
    const notClean = await runCli(env, ['accept', 'app', 'G-8']);
    assert.equal(notClean.code, 1);
    assert.match(notClean.stderr, /^sf: sf accept needs a clean Claude review of the last iteration \(2\); it says fix/);
    assert.equal(await exists(join(iterationDir(env, 'G-8', 2), 'gate-override.json')), false);
    assert.equal((await new JobStore(env.state).read('app', 'G-8'))!.state, 'needs_human');
    await writeFile(reviewPath, review);

    const accepted = await runCli(env, ['accept', 'app', 'G-8']);
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.match(accepted.stdout, /^state: preparing_mr$/m);
    const ready = await waitFor(served, 'G-8', 'ready_for_human_review', 2);
    assert.equal(git(repo, 'show', `${ready.branch}:a.txt`), '2\n');

    const override = JSON.parse(await readFile(join(iterationDir(env, 'G-8', 2), 'gate-override.json'), 'utf8'));
    assert.match(override.at, /^\d{4}-\d\d-\d\dT/);
    // The command of the user's that made it.
    assert.match(override.continuation, /^command:accept:\d{8}T\d{9}Z-[0-9a-f]{8}$/);
    // The gate's items as written, each with the ledger entry its finding of the verdict's result reopens.
    assert.deepEqual({ ...override, at: undefined, continuation: undefined }, { at: undefined, continuation: undefined, code: 'gate_rounds', unapplied: stillWrong.items.map((item, at) => ({ ...item, ledger_id: at === 0 ? 'R1' : null })) });
    const linked = JSON.parse(await readFile(join(iterationDir(env, 'G-8', 2), 'gate.json'), 'utf8')) as { result_attempt: { id: string } };
    const result = JSON.parse(await readFile(join(iterationDir(env, 'G-8', 2), `gate.result-${linked.result_attempt.id}.json`), 'utf8')) as { findings: Array<Record<string, unknown>> };
    assert.deepEqual(result.findings.map((finding) => [finding.path, 'ledger_id' in finding, finding.ledger_id]), [['a.txt', true, 'R1'], ['a.txt', false, undefined]]);
    const events = await eventsOf(env, 'G-8');
    const index = events.findIndex((record) => record.type === 'gate_overridden');
    assert.deepEqual({ ...events[index], ts: undefined }, { ts: undefined, iteration: 2, type: 'gate_overridden', code: 'gate_rounds', unapplied: 2, continuation: override.continuation, effect: 'event:gate_overridden' });
    // Recorded before the job moved on to MR preparation.
    assert.deepEqual((events[index + 1]!.state as { from: string; to: string }), { from: 'needs_human', to: 'preparing_mr' });
    assert.match((await runCli(env, ['watch', 'app', 'G-8', '--once'])).stdout, /^\d\d:\d\d:\d\d \[2\] gate overridden by the user \(gate_rounds\): 2 Codex items not applied$/m);

    // The dashboard: the override in the iteration and in the state history.
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/G-8', served.dashboard!))).body);
    assert.equal(detail.gate, true);
    assert.deepEqual(detail.iterations[1].gate_override, override);
    assert.deepEqual(detail.history.filter((entry: Record<string, unknown>) => entry.event === 'gate_overridden').map(({ ts: _ts, ...entry }: Record<string, unknown>) => entry), [
      { event: 'gate_overridden', code: 'gate_rounds', unapplied: 2 },
    ]);
    assert.deepEqual([detail.job.fixes, detail.job.gate_fixes], [1, 1]);

    // Refused in any other state.
    const again = await runCli(env, ['accept', 'app', 'G-8']);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /^sf: sf accept needs needs_human after the gate or the ledger stopped the job or at the Fix round limit, or when the simplification pass offered suggestions \(gate_rounds, gate_budget, gate_failed, review_churn, review_disputed, iteration_limit, simplify_offered, tests_failed, e2e_failed, tests_unavailable, e2e_unavailable\); the job is ready_for_human_review/);
    assert.equal((await runCli(env, ['accept', 'app'])).code, 2);
  } finally {
    await stop(served);
  }
});

test('sf accept (SF-115, SF-131): at iteration_limit the job goes on to MR preparation whatever the last verdict; the refused Codex fix is an open ledger entry, which the override records and the MR text lists', async () => {
  const env = await newEnv('limit-accept', gateEnv({ SF_MAX_ITERATIONS: '1' }));
  const repo = await newRepo(env, 'limit-accept-repo', false);
  await putTask(env, repo, 'G-15', 'Accept at the Fix round limit');
  const another = { ...GATE_FIX, summary: 'Another problem.', items: [{ path: 'a.txt', problem: 'Another problem.', expected: 'Solved.', severity: 'major' }] };
  await script(env, [
    { write: { 'a.txt': '1\n' } },
    { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' },
    { write: { '.software-factory/G-15.mr.md': mrText('feat(G-15): Accept at the Fix round limit') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_FIX }, { output: another }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-15' });
    const limited = await waitFor(served, 'G-15', 'needs_human', 2);
    assert.deepEqual(limited.error, {
      code: 'iteration_limit',
      message: iterationLimitMessage(1, 1, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, 2, true),
    });
    // The refused verdict's item is an open ledger entry with its id.
    const ledger = JSON.parse(await readFile(join(env.state, 'jobs', 'app', 'G-15', 'ledger.json'), 'utf8')) as Array<{ id: string; status: string; problem: string }>;
    assert.deepEqual(ledger.map((entry) => [entry.id, entry.status, entry.problem]), [['R1', 'fixed', GATE_FIX.items[0]!.problem], ['R2', 'open', 'Another problem.']]);

    // A fix verdict of Claude's on the last iteration does not refuse it (SF-131).
    const reviewPath = join(iterationDir(env, 'G-15', 2), 'review.json');
    await writeFile(reviewPath, JSON.stringify({ ...JSON.parse(await readFile(reviewPath, 'utf8')), verdict: 'fix', items: [{ path: 'a.txt', problem: 'Wrong.', expected: 'Right.', severity: 'major' }] }));

    const accepted = await runCli(env, ['accept', 'app', 'G-15']);
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.match(accepted.stdout, /^state: preparing_mr$/m);
    const ready = await waitFor(served, 'G-15', 'ready_for_human_review', 2);
    assert.equal(git(repo, 'show', `${ready.branch}:a.txt`), '2\n');

    const override = JSON.parse(await readFile(join(iterationDir(env, 'G-15', 2), 'gate-override.json'), 'utf8'));
    assert.match(override.at, /^\d{4}-\d\d-\d\dT/);
    assert.match(override.continuation, /^command:accept:\d{8}T\d{9}Z-[0-9a-f]{8}$/);
    assert.deepEqual({ ...override, at: undefined, continuation: undefined }, { at: undefined, continuation: undefined, code: 'iteration_limit', unapplied: another.items.map((item) => ({ id: 'R2', path: item.path, problem: item.problem, expected: item.expected, severity: item.severity, ledger_id: 'R2' })) });
    const events = await eventsOf(env, 'G-15');
    const index = events.findIndex((record) => record.type === 'gate_overridden');
    assert.deepEqual({ ...events[index], ts: undefined }, { ts: undefined, iteration: 2, type: 'gate_overridden', code: 'iteration_limit', unapplied: 1, continuation: override.continuation, effect: 'event:gate_overridden' });
    const mr = await readFile(join(env.state, 'jobs', 'app', 'G-15', 'mr.md'), 'utf8');
    assert.ok(!mr.includes('### Accepted over a stop') && !mr.includes('The user accepted'), mr);
    const jobs = new JobStore(env.state);
    assert.match(await mrNotes(jobs, (await jobs.read('app', 'G-15'))!), /### Accepted over a stop\n- The user accepted iteration 2 over iteration_limit\.\n- R2 \[major\] `a\.txt`: Another problem\. Expected: Solved\./);
    assert.deepEqual((events[index + 1]!.state as { from: string; to: string }), { from: 'needs_human', to: 'preparing_mr' });
  } finally {
    await stop(served);
  }
});

test('sf accept (SF-047): a failed gate is accepted with its error as what goes unapplied; another needs_human code is refused', async () => {
  const env = await newEnv('gate-accept-failed', gateEnv());
  const repo = await newRepo(env, 'gate-accept-failed-repo', false);
  await putTask(env, repo, 'G-9', 'Accept a failed gate');
  await script(env, [
    { write: { 'a.txt': '1\n' } },
    { write: { '.software-factory/G-9.mr.md': mrText('feat(G-9): Accept a failed gate') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ exitCode: 3 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-9' });
    const failed = await waitFor(served, 'G-9', 'needs_human', 1);
    assert.equal(failed.error.code, 'gate_failed');
    const store = new JobStore(env.state);
    // Another code of needs_human is refused.
    const job = (await store.read('app', 'G-9'))!;
    await store.write({ ...job, error: { code: 'max_turns', message: 'x' } });
    const refused = await runCli(env, ['accept', 'app', 'G-9']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /^sf: sf accept needs needs_human.*the job is needs_human \(max_turns\)/);
    await store.write(job);

    assert.equal((await runCli(env, ['accept', 'app', 'G-9'])).code, 0);
    await waitFor(served, 'G-9', 'ready_for_human_review', 1);
    const override = JSON.parse(await readFile(join(iterationDir(env, 'G-9', 1), 'gate-override.json'), 'utf8'));
    assert.equal(override.code, 'gate_failed');
    assert.equal(typeof override.unapplied, 'string');
    assert.equal(override.unapplied, failed.error.message);
  } finally {
    await stop(served);
  }
});

test('the gate prompt carries <user_decisions> as the review does', async () => {
  const input = {
    ticket: 'G-1', iteration: 2, task: 't', report: 'r', patch: Buffer.from('p'), patchTruncated: false, files: [], handbook: (await loadHandbook()).text,
    userMessages: [{ iteration: 2, at: '2026-11-07T10:11:12.000Z', text: 'merge the rows into one' }],
  };
  const gate = gatePrompt({ ...input, baseCommit: 'abc' });
  const review = reviewPrompt(input);
  const section = '\n<user_decisions>\n<user_message iteration="2" at="2026-11-07T10:11:12.000Z">\nmerge the rows into one\n</user_message>\n</user_decisions>\n';
  const bullet = "\n- The user's messages to the job (<user_decisions>, below) are the user's decisions:";
  for (const prompt of [gate, review]) {
    assert.ok(prompt.includes(section) && prompt.includes(bullet), prompt);
  }
  // The same body after each reviewer's own preamble.
  assert.equal(gate.slice(gate.indexOf('\n\n- Verify the claims')), review.slice(review.indexOf('\n\n- Verify the claims')));
});

// SF-213: both reviewers are told to list every blocker and major item, not the first one found.
// The real factory/HANDBOOK.md, not SF_HANDBOOK or a fixture: dropping the rule, or moving it out
// of `## Review rules`, fails here.
test('the review prompt and the gate prompt ask for a complete verdict, from the real Handbook', async () => {
  const handbook = (await loadHandbook(fileURLToPath(new URL('HANDBOOK.md', PACKAGE_ROOT)))).text;
  const complete = 'A verdict is complete: it lists every blocker and major item the Patch has';
  const rules = handbookSection(handbook, '## Review rules');
  assert.match(rules, /\n- A `fix` lists concrete items[^\n]*\n(?: {2}[^\n]*\n)*- A verdict is complete: it lists every blocker and major item the Patch has, not the first one\n/);
  // The next bullet: an item names every place with the same defect, and a settled one is checked by its note.
  const everyPlace = [
    '- A blocker or major item names every place and case with the same defect that you can show, not the',
    '  first one you find. When such an item comes back as `fixed`, check the places and cases that its',
    '  note names, and look for one that it misses. One that it misses shows that the settlement is',
    '  wrong: set `reopens` to the item\'s id and name the place.',
  ].join('\n');
  const bullets = rules.split(/\n(?=- )/);
  assert.equal(bullets[bullets.findIndex((bullet) => bullet.startsWith(`- ${complete}`)) + 1], everyPlace);
  const input = { ticket: 'G-1', iteration: 1, task: 't', report: 'r', patch: Buffer.from('p'), patchTruncated: false, files: [], handbook };
  for (const prompt of [reviewPrompt(input), gatePrompt({ ...input, baseCommit: 'abc' })]) {
    assert.ok(prompt.includes(rules) && prompt.includes(complete) && prompt.includes(everyPlace), prompt);
  }
});

// SF-125: runGate on its own, with a fake bwrap and a fake codex of the test's own (they log to
// files of the test, never to $HOME): the bwrap logs its argv and runs the command after "--"; the
// codex logs its argv and answers with a clean verdict, or exits 1 after writing it (fail).
async function gateFakes(name: string): Promise<{ dir: string; bwrap: string; codex: string; bwrapArgs: string; codexArgs: string }> {
  const root = join(temp, name);
  const dir = join(root, 'iteration');
  await mkdir(dir, { recursive: true });
  const bwrapArgs = join(root, 'bwrap.args');
  const codexArgs = join(root, 'codex.args');
  const bwrap = join(root, 'bwrap');
  await writeFile(bwrap, `#!/bin/sh\nprintf '%s\\n' "$@" > '${bwrapArgs}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`);
  const codex = join(root, 'codex');
  await writeFile(codex, `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(codexArgs)}, argv.join('\\n') + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(${JSON.stringify(GATE_CLEAN)}));
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + '\\n');
  process.exit(process.env.CODEX_FAKE_EXIT === '1' ? 1 : 0);
});
`);
  await chmod(bwrap, 0o755);
  await chmod(codex, 0o755);
  return { dir, bwrap, codex, bwrapArgs, codexArgs };
}

const gateOptions = (fakes: { dir: string; codex: string }, extra: Partial<GateOptions>): GateOptions => ({
  codexPath: fakes.codex, cwd: fakes.dir, dir: fakes.dir, model: undefined, timeoutMs: 30_000, signal: new AbortController().signal, wrapper: undefined, bwrapPath: undefined, ...extra,
});

test('runGate inside the wrapper (SF-125): bwrap gets the wrapper, "--", the codex executable and gateArgs; gate-output.json is gone after the run', async () => {
  const fakes = await gateFakes('run-gate-wrapped');
  const wrapper = ['--die-with-parent', '--ro-bind', '/', '/', '--tmpfs', '/tmp'];
  const outcome = await runGate('the prompt', gateOptions(fakes, { wrapper, bwrapPath: fakes.bwrap, platform: 'linux' }));
  assert.ok(outcome.ok, JSON.stringify(outcome));
  assert.deepEqual(outcome.output, GATE_CLEAN);
  const args = gateArgs({ cwd: fakes.dir, dir: fakes.dir, model: undefined });
  assert.deepEqual((await readFile(fakes.bwrapArgs, 'utf8')).trimEnd().split('\n'), [...wrapper, '--', fakes.codex, ...args]);
  assert.deepEqual((await readFile(fakes.codexArgs, 'utf8')).trimEnd().split('\n'), args);
  assert.equal(await exists(join(fakes.dir, GATE_OUTPUT_FILE)), false);
});

test('runGate without a wrapper (SF_SANDBOX=off, SF-125) runs codex itself; a failed run leaves no gate-output.json either', async () => {
  const fakes = await gateFakes('run-gate-unwrapped');
  const outcome = await runGate('the prompt', gateOptions(fakes, { bwrapPath: fakes.bwrap }));
  assert.ok(outcome.ok, JSON.stringify(outcome));
  assert.equal(await exists(fakes.bwrapArgs), false);
  assert.deepEqual((await readFile(fakes.codexArgs, 'utf8')).trimEnd().split('\n'), gateArgs({ cwd: fakes.dir, dir: fakes.dir, model: undefined }));
  assert.equal(await exists(join(fakes.dir, GATE_OUTPUT_FILE)), false);

  // Codex wrote its answer, then exited 1: a failed run, and the answer is gone too.
  process.env.CODEX_FAKE_EXIT = '1';
  try {
    const failed = await runGate('the prompt', gateOptions(fakes, {}));
    assert.ok(!failed.ok && failed.code === undefined && /^Codex exited with code 1/.test(failed.message), JSON.stringify(failed));
  } finally {
    delete process.env.CODEX_FAKE_EXIT;
  }
  assert.equal(await exists(join(fakes.dir, GATE_OUTPUT_FILE)), false);
});

test('fail closed (SF-125, SF-161): with a wrapper and no bwrap, on another platform than Linux, or on an architecture the socket filter does not support, Codex never starts: gate_sandbox_unavailable naming the cause', async () => {
  const fakes = await gateFakes('run-gate-refused');
  const wrapper = ['--die-with-parent', '--ro-bind', '/', '/'];
  for (const [extra, cause] of [
    [{ wrapper, bwrapPath: undefined, platform: 'linux' }, /no bwrap on PATH/],
    [{ wrapper, bwrapPath: fakes.bwrap, platform: 'darwin' }, /on Linux, and this is darwin/],
    [{ wrapper, bwrapPath: fakes.bwrap, platform: 'linux', arch: 'ia32' }, /^The gate did not start: the gate's socket filter does not support ia32 \(gate_sandbox_unavailable\)/],
  ] as const) {
    const outcome = await runGate('the prompt', gateOptions(fakes, extra));
    assert.ok(!outcome.ok, JSON.stringify(outcome));
    assert.equal(outcome.code, GATE_SANDBOX_UNAVAILABLE);
    assert.match(outcome.message, cause);
    assert.ok(outcome.message.includes(GATE_SANDBOX_UNAVAILABLE), outcome.message);
    assert.deepEqual(outcome.tokens, { input: 0, cached_input: 0, output: 0 });
  }
  assert.equal(await exists(fakes.bwrapArgs), false);
  assert.equal(await exists(fakes.codexArgs), false);
});

test('the gate\'s environment (SF-125): the shell\'s, the locale\'s, the proxy\'s, OPENAI_* and CODEX_*; no other key, no SF_* setting, no SSH agent', () => {
  const env = {
    PATH: '/bin', HOME: '/h', LANG: 'C.UTF-8', LC_ALL: 'C', XDG_CONFIG_HOME: '/h/.config', TMPDIR: '/t', HTTPS_PROXY: 'http://proxy:3128', no_proxy: 'localhost',
    OPENAI_API_KEY: 'sk-x', CODEX_HOME: '/h/.codex', AWS_SECRET_ACCESS_KEY: 'a', GITHUB_TOKEN: 'g', ANTHROPIC_API_KEY: 'k', SF_X: 'x', SSH_AUTH_SOCK: '/run/agent.sock',
  };
  assert.deepEqual(gateEnvironment(env), {
    PATH: '/bin', HOME: '/h', LANG: 'C.UTF-8', LC_ALL: 'C', XDG_CONFIG_HOME: '/h/.config', TMPDIR: '/t', HTTPS_PROXY: 'http://proxy:3128', no_proxy: 'localhost',
    OPENAI_API_KEY: 'sk-x', CODEX_HOME: '/h/.codex',
  });
});
