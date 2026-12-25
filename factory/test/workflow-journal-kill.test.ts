// Journaled workflow continuations whose real runner is SIGKILLed right after one of their writes
// (test/support/fault.ts's kill mode), beside the Skip's and the Say's in workflow-cutover.test.ts: a
// failed check's Accept (its waiver, tests and e2e, its edge's decision, attempt and join), a gate
// Accept, a Retry, a Simplify (its Fix's files, section and fix_added, on a Task with duplicate Fix
// headings too) and a Say cut between its prompt and its response. sf serve's restart completes each
// from its journal with nothing given again, every write made once; a second pickup adds nothing. The
// Guard Fixes and the guard stops are workflow-journal-guard.test.ts's. Kept apart so each file stays
// within the test runner's time per file.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { call, codexScript, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, STUCK, STUCK_SKIP, unstick, wholeFlow } from './support/harness.js';
import { checkpointOf, CLEAN, eventsOf, eventually, finalized, FIX, FIX_ITEM, gated, killedAfter, killedAndPickedUp, logs, moves, MR_TEXT, PARALLEL, PREPARED, settled, stoppedAt, TIMEOUT } from './support/journal-world.js';

wholeFlow();

// Each write of the waiver's journal (its record, the accepted record, its mark), the publication's
// state change recorded after the preparation gate applied its decision (the sidecar and the
// finalization are the Skip's in workflow-cutover.test.ts), and the stock edge's checkpoint writes at
// the handler's first change: its decision applied, the destination's attempt and, mr_prep being a
// parallel group, its join begun. Then a transition cut twice: right after its job_write record, and
// its replay cut again right after the state event's record or right after job.json.
const TWICE = ['record:job_write,record:event', 'record:job_write,write:preparing_mr'];
describe('an Accept over failed tests, killed', PARALLEL, () => ['record:check_waiver', 'tests:tests', 'effect:check_waiver', 'record:job_write', 'apply:accept', 'attempt', 'join', ...TWICE].forEach((writer, index) => {
  test(`an Accept over failed tests whose runner is SIGKILLed right after ${writer}: completed once from its journal (the waiver, its event, the publication); a second pickup adds nothing`, TIMEOUT, async () => {
    const { extra, mark } = await killedAfter(writer);
    const env = await newEnv(`kill-waiver-${index}`, { SF_REVIEW: 'on', ...extra });
    const repo = await newRepo(env, `kill-waiver-${index}-repo`, false);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo two tests failed; exit 1' } } }, env.config);
    await putTask(env, repo, 'K-1', 'Accept');
    await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, { write: { '.software-factory/K-1.mr.md': MR_TEXT }, text: 'prepared' }]);
    await reviewScript(env, [CLEAN, CLEAN, CLEAN]);
    const jobs = new JobStore(env.state);
    const served = await serve(env);
    await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
    await settled(jobs, (job) => job.state === 'needs_human' && job.error?.code === 'tests_failed');
    await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review', writer.split(',').length);
    const key = await finalized(jobs, 'accept');
    const events = await eventsOf(jobs);
    assert.deepEqual(events.filter((event) => event.type === 'tests' && event.outcome === 'accepted_failing').map((event) => event.continuation), [key]);
    // The publication's state event: once, the journal's.
    const published = events.filter((event) => (event.state as { from?: string; to?: string } | undefined)?.from === 'needs_human' && (event.state as { to?: string }).to === 'preparing_mr');
    assert.deepEqual(published.map((event) => [event.continuation, event.effect]), [[key, 'event:state/preparing_mr/1']]);
    const record = JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), `tests-${(await jobs.read('app', 'K-1'))!.iteration}.json`), 'utf8')) as { outcome?: string; accepted_from?: string };
    assert.deepEqual([record.outcome, record.accepted_from], ['accepted_failing', 'failed']);
  });
}));

// Each write of a Simplify's journal: the Fix's record, its fix-ledger.json and fix.md, the Task file,
// fix_added, and the launch of the Fix turn.
describe('a Simplify, killed', PARALLEL, () => ['record:fix', 'fixledger', 'fixbody', 'task', 'history:fix_added', 'record:launch'].forEach((writer, index) => {
  test(`a Simplify whose runner is SIGKILLed right after ${writer}: completed once from its journal (one Fix section, one fix_added, one event, the Fix turn); a second pickup adds nothing`, TIMEOUT, async () => {
    const { extra, mark } = await killedAfter(writer);
    const env = await newEnv(`kill-simplify-${index}`, { SF_REVIEW: 'on', SF_SIMPLIFY: 'on', ...extra });
    const repo = await newRepo(env, `kill-simplify-${index}-repo`, false);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
    await putTask(env, repo, 'K-1', 'Greet the reader');
    await script(env, [
      { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
      { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' },
      { write: { 'guard.txt': 'guard\n' }, text: 'Simplified.' },
      { write: { '.software-factory/K-1.mr.md': MR_TEXT }, text: 'prepared' },
    ]);
    const fix = { output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' }], accepted_sensitive: [] } };
    const suggestion = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] };
    await reviewScript(env, [fix, CLEAN, { output: { summary: 'One guard too many.', suggestions: [suggestion] } }, CLEAN]);
    const jobs = new JobStore(env.state);
    const served = await serve(env);
    await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
    await settled(jobs, (job) => job.state === 'needs_human' && job.error?.code === 'simplify_offered');
    await killedAndPickedUp(env, jobs, served, mark, ['simplify', 'app', 'K-1'], (job) => ['ready_for_human_review', 'needs_human'].includes(job.state) && job.error?.code !== 'simplify_offered');
    const key = await finalized(jobs, 'simplify');
    const task = await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8');
    assert.equal(task.split('\n').filter((line) => line === `<!-- continuation: ${key} -->`).length, 1);
    assert.equal(task.split('\n').filter((line) => /^## Fix \d+: Simplify$/.test(line)).length, 1);
    const history = (await readFile(join(env.state, 'tickets', 'app', 'K-1', 'history.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(history.filter((event) => event.kind === 'fix_added' && event.continuation === key).length, 1);
    const events = await eventsOf(jobs);
    assert.deepEqual(events.filter((event) => event.type === 'simplify_chosen').map((event) => [event.choice, event.continuation]), [['simplify', key]]);
    assert.equal(events.filter((event) => (event.state as { from?: string; to?: string } | undefined)?.from === 'needs_human' && (event.state as { to?: string }).to === 'working').length, 1);
  });
}));

// An Accept at the Fix round limit (its gate override, the findings it leaves unapplied): each write
// of its journal, the override's file, its event and its launch.
describe('a gate Accept, killed', PARALLEL, () => ['override', 'event:gate_overridden', 'record:launch'].forEach((writer, index) => {
  test(`a gate Accept whose runner is SIGKILLed right after ${writer}: completed once from its journal (the override, its event, the publication); a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, served } = await stoppedAt(`kill-gate-${index}`, writer, { test_command: 'echo all tests passed' },
      [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello you\n' }, text: '| R1 | fixed | Checked. |' }, PREPARED], [FIX, FIX], 'iteration_limit', { SF_MAX_ITERATIONS: '1' });
    await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review');
    const key = await finalized(jobs, 'accept');
    const events = await eventsOf(jobs);
    assert.deepEqual(events.filter((event) => event.type === 'gate_overridden').map((event) => event.continuation), [key]);
    assert.equal(moves(events, 'needs_human', 'preparing_mr'), 1);
    const override = await overrideOf(jobs);
    assert.deepEqual([override.code, override.continuation], ['iteration_limit', key]);
    // Each item the ledger entry it lists, the ones the journal saved.
    assert.ok(override.unapplied.length > 0);
    assert.deepEqual(override.unapplied.map((item) => item.ledger_id), override.unapplied.map((item) => item.id));
    assert.deepEqual(override.unapplied, await savedUnapplied(jobs));
  });
}));

interface SavedItem { id?: string; path: string; ledger_id?: string | null }
// The override of iteration 2, and the items of the input the Accept's journal saved for it.
const overrideOf = async (jobs: JobStore): Promise<{ code?: string; continuation?: string; unapplied: SavedItem[] }> =>
  JSON.parse(await readFile(join(jobs.iterationDir('app', 'K-1', 2), 'gate-override.json'), 'utf8')) as Awaited<ReturnType<typeof overrideOf>>;
async function savedUnapplied(jobs: JobStore): Promise<SavedItem[]> {
  const record = Object.values((await checkpointOf(jobs)).continuations ?? {}).find((each) => each.action === 'accept');
  const entry = record?.intent?.effects.find((effect) => effect.kind === 'gate_override');
  assert.ok(entry !== undefined, JSON.stringify(record));
  return (JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), 'continuation-inputs', `${entry.input_sha256}.json`), 'utf8')) as { payload: { override: { unapplied: SavedItem[] } } }).payload.override.unapplied;
}

// An Accept at the gate's own round limit: its items are the verdict's, with the ledger entry the
// verdict's linked result names. The linked result is gone before the pickup: only the journal's
// saved input can give the replay the identities.
for (const [index, writer] of ['record:gate_override', 'override'].entries()) {
  test(`an Accept at gate_rounds whose runner is SIGKILLed right after ${writer}: the replay writes the saved override, its ledger identities with it, and one event; a second pickup adds nothing`, TIMEOUT, async () => {
    const moved = { ...FIX_ITEM, path: 'other.md', problem: 'It greets anyone, from another file.', reopens: 'R1', caused_by: '' };
    const caused = { ...FIX_ITEM, problem: 'It checks twice.', reopens: '', caused_by: 'R1' };
    const { env, jobs, mark, served } = await stoppedAt(`kill-gate-rounds-${index}`, writer, { test_command: 'echo all tests passed' },
      [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello you\n' }, text: '| R1 | fixed | Checked. |' }, PREPARED], [CLEAN, CLEAN], 'gate_rounds', { ...gated(), SF_GATE_MAX_ROUNDS: '1' }, 0,
      (_repo, at) => codexScript(at, [FIX, { output: { ...FIX.output, items: [moved, caused] } }]));
    let saved: SavedItem[] = [];
    await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review', 1, async () => {
      saved = await savedUnapplied(jobs);
      const gate = JSON.parse(await readFile(join(jobs.iterationDir('app', 'K-1', 2), 'gate.json'), 'utf8')) as { result_attempt: { path: string } };
      await rm(join(jobs.dir('app', 'K-1'), gate.result_attempt.path));
    });
    assert.deepEqual(saved, [{ ...moved, ledger_id: 'R1' }, { ...caused, ledger_id: null }]);
    const key = await finalized(jobs, 'accept');
    const override = await overrideOf(jobs);
    assert.deepEqual([override.code, override.continuation, override.unapplied], ['gate_rounds', key, saved]);
    assert.deepEqual((await eventsOf(jobs)).filter((event) => event.type === 'gate_overridden').map((event) => [event.continuation, event.unapplied]), [[key, 2]]);
  });
}

// An Accept over failed e2e specs: its waiver's record and the accepted e2e record.
describe('an Accept over failed e2e specs, killed', PARALLEL, () => ['record:check_waiver', 'tests:e2e'].forEach((writer, index) => {
  test(`an Accept over failed e2e specs whose runner is SIGKILLed right after ${writer}: completed once from its journal; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, served } = await stoppedAt(`kill-e2e-${index}`, writer, { test_command: 'echo all tests passed', e2e_command: 'echo one spec failed; exit 1' },
      [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, PREPARED], [CLEAN, CLEAN, CLEAN], 'e2e_failed');
    await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review');
    const key = await finalized(jobs, 'accept');
    const events = await eventsOf(jobs);
    assert.deepEqual(events.filter((event) => event.type === 'e2e' && event.outcome === 'accepted_failing').map((event) => event.continuation), [key]);
    assert.equal(moves(events, 'needs_human', 'preparing_mr'), 1);
  });
}));

// A Retry of a check that could not run (each run on the merge leaves a worktree that cannot be
// removed; main moves while the first turn runs): its publication's job.json write and its launch (the
// preparation admitted, the step's recovery runs the check again).
for (const [index, [writer, skip]] of ([['write:preparing_mr', 1], ['record:launch', 0]] as const).entries()) {
  test(`a Retry whose runner is SIGKILLed right after ${writer}: completed once (one preparation, its check run once more); a second pickup adds nothing`, { ...TIMEOUT, skip: STUCK_SKIP }, async () => {
    const moved = (repo: string): unknown[] => [{ write: { 'a.txt': '1\n' }, run: [['git', '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'chore: main moves']] }, PREPARED];
    // skip: the first MR preparation's job.json write passes; the Retry's is the cut.
    const { env, jobs, mark, served } = await stoppedAt(`kill-retry-${index}`, writer, { test_command: STUCK, test_merged: true }, moved, [CLEAN], 'tests_unavailable', {}, skip);
    try {
      unstick(env); // the next run removes what the last one left
      await killedAndPickedUp(env, jobs, served, mark, ['retry', 'app', 'K-1'], (job) => job.state === 'needs_human' && job.error?.code === 'tests_unavailable' && job.mr_attempts === 2);
    } finally {
      unstick(env);
    }
    await finalized(jobs, 'retry');
    const events = await eventsOf(jobs);
    assert.equal(moves(events, 'needs_human', 'preparing_mr'), 1);
    assert.equal(events.filter((event) => event.type === 'tests_started').length, 2);
  });
}

// A Simplify on a Task whose own text has duplicate Fix headings: its Fix found by its journal (its
// number), never by a heading; one Simplify section, one fix_added, the old sections kept.
test('a Simplify on a Task with duplicate Fix headings whose runner is SIGKILLed right after its Task file: completed once from its journal; a second pickup adds nothing', TIMEOUT, async () => {
  const suggestion = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] };
  const duplicate = async (repo: string): Promise<void> => {
    const path = join(repo, '.software-factory', 'K-1.md');
    await writeFile(path, `${await readFile(path, 'utf8')}\n## Fix 1\n\nAn old note.\n\n## Fix 1\n\nThe same heading again.\n`);
  };
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-duplicate', 'task', { test_command: 'echo all tests passed' }, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { 'guard.txt': 'guard\n' }, text: 'Simplified.' }, PREPARED,
  ], [FIX, CLEAN, { output: { summary: 'One guard too many.', suggestions: [suggestion] } }, CLEAN], 'simplify_offered', { SF_SIMPLIFY: 'on' }, 0, duplicate);
  await killedAndPickedUp(env, jobs, served, mark, ['simplify', 'app', 'K-1'], (job) => ['ready_for_human_review', 'needs_human'].includes(job.state) && job.error?.code !== 'simplify_offered');
  const key = await finalized(jobs, 'simplify');
  const task = await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8');
  assert.equal(task.split('\n').filter((line) => line === `<!-- continuation: ${key} -->`).length, 1);
  const history = (await readFile(join(env.state, 'tickets', 'app', 'K-1', 'history.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(history.filter((event) => event.kind === 'fix_added' && event.continuation === key).length, 1);
});

// A Say at a failed test run, the runner killed right after its marked prompt was recorded (before its
// answer): the restart delivers it again, by its own marker, and retires it.
test('a Say whose runner is SIGKILLed right after its marked prompt: delivered by its own marker on an attempt of its own, and retired; a second pickup adds nothing', TIMEOUT, async () => {
  const turns = [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, ...Array.from({ length: 6 }, (_, n) => ({ write: { 'a.txt': `${4 + n}\n` }, text: 'told' }))];
  const { env, jobs, mark, served } = await stoppedAt('kill-say', 'prompt', { test_command: 'echo two tests failed; exit 1' }, turns, Array.from({ length: 6 }, () => CLEAN), 'tests_failed');
  const queue = join(jobs.dir('app', 'K-1'), 'queue');
  try {
    // Its reply may never come: the cut can fall before the answer.
    await runCli(env, ['say', 'app', 'K-1', 'Make the tests pass.']);
    await settled(jobs, () => existsSync(mark) && readFileSync(mark, 'utf8').split('\n').some((line) => /^\d+$/.test(line)));
  } finally {
    await stop(served);
  }
  const restarted = await serve(env);
  try {
    await settled(jobs, (job) => job.state === 'needs_human' && job.iteration > 3);
    await eventually('the request retired', async () => (await readdir(queue)).some((name) => name.startsWith('.said-')));
  } finally {
    await stop(restarted);
  }
  const names = (await readdir(queue)).filter((name) => name.endsWith('.json'));
  assert.deepEqual([names.length, names[0]!.startsWith('.said-')], [1, true], names.join(' '));
  const id = names[0]!.slice('.said-'.length, -'.json'.length);
  const events = await eventsOf(jobs);
  // Its marked prompts (a redelivery's among them), and an answer of one of their own attempts.
  const prompts = events.filter((event) => typeof event.say === 'string' && event.say.startsWith(`say: ${id}`));
  const attempts = new Set(prompts.map((prompt) => prompt.attempt));
  assert.ok(prompts.length >= 1 && events.some((event) => typeof event.message === 'object' && (event.message as { type?: string }).type === 'assistant' && attempts.has(event.attempt as string)), `${id}: ${JSON.stringify(prompts)}`);
  assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, 1);
  const before = await logs(jobs);
  const again = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(jobs), before, 'a second pickup adds nothing');
});
