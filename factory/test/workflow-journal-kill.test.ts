// Journaled workflow continuations whose real runner is SIGKILLed right after one of their writes
// (test/support/fault.ts's kill mode), beside the Skip's and the Say's in workflow-cutover.test.ts: a
// failed check's Accept (its waiver, tests and e2e, its edge's decision, attempt and join), a gate
// Accept, a Retry, a Simplify (its Fix's files, section and fix_added, on a Task with duplicate Fix
// headings too) and Says cut between prompt and
// response or between two deliveries. sf serve's restart completes each from its journal with
// nothing given again, every write made once; a second pickup adds nothing. Kept apart so each file
// stays within the test runner's time per file.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { call, codexScript, fakeCodex, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop } from './support/harness.js';

const TIMEOUT = { timeout: 120_000 };
type Env = Awaited<ReturnType<typeof newEnv>>;

// The fault preload in kill mode for the sf processes of a run, and its marker; skip: the first
// matching writes that pass.
async function killedAfter(writer: string, skip = 0): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const preload = new URL('./support/fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill', SF_TEST_FAULT_SKIP: String(skip) } };
}

// A workflow job of the real flow (sf serve, the fake Claude) stopped at the code: the workspace's
// settings, the Implementer's turns and the reviews given, the fault preload set.
async function stoppedAt(name: string, writer: string, workspace: Record<string, unknown>, turns: unknown[], reviews: unknown[], code: string, extraEnv: Record<string, string> = {}, skip = 0, task?: (repo: string, env: Env) => Promise<void>):
  Promise<{ env: Env; jobs: JobStore; repo: string; mark: string; served: Awaited<ReturnType<typeof serve>> }> {
  const { extra, mark } = await killedAfter(writer, skip);
  const env = await newEnv(name, { SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', ...extraEnv, ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, ...workspace } } }, env.config);
  await putTask(env, repo, 'K-1', 'Greet the reader');
  await task?.(repo, env);
  await script(env, turns);
  await reviewScript(env, reviews);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
  await settled(jobs, (job) => job.state === 'needs_human' && job.error?.code === code);
  return { env, jobs, repo, mark, served };
}

const moves = (events: Array<Record<string, unknown>>, from: string, to: string): number =>
  events.filter((event) => (event.state as { from?: string } | undefined)?.from === from && (event.state as { to?: string }).to === to).length;

// Waits (polling) until check holds; fails after 60 s naming what.
async function eventually(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Waits (polling) until the job meets the condition; fails after 60 s with the job as it is.
async function settled(jobs: JobStore, done: (job: Job) => boolean): Promise<Job> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const job = await jobs.read('app', 'K-1');
    if (job !== undefined && done(job)) {
      return job;
    }
    assert.ok(Date.now() < deadline, `timed out: ${JSON.stringify({ state: job?.state, error: job?.error })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const checkpointOf = async (jobs: JobStore): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const eventsOf = async (jobs: JobStore): Promise<Array<Record<string, unknown>>> =>
  (await readFile(jobs.eventsPath('app', 'K-1'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
const logs = async (jobs: JobStore): Promise<string[]> => Promise.all([readFile(jobs.eventsPath('app', 'K-1'), 'utf8'), readFile(join(jobs.dir('app', 'K-1'), 'decisions.jsonl'), 'utf8').catch(() => '')]);

// The continuation of the action, finalized with every effect of its journal done; its key.
async function finalized(jobs: JobStore, action: string): Promise<string> {
  const found = Object.entries((await checkpointOf(jobs)).continuations ?? {}).find(([, record]) => record.action === action);
  assert.ok(found !== undefined && found[1].intent !== undefined, JSON.stringify((await checkpointOf(jobs)).continuations));
  assert.deepEqual([typeof found[1].continued_at, found[1].intent.effects.filter((effect) => !effect.done)], ['string', []], JSON.stringify(found[1]));
  return found[0];
}

// The command given once, the runner killed at the fault (cuts: a sequence's, each later one in the
// pickup restarted after the one before; between: run once the runner is gone, before the pickup);
// sf serve restarted until the job meets done; then a second start of sf serve changes none of the job's logs.
async function killedAndPickedUp(env: Env, jobs: JobStore, served: Awaited<ReturnType<typeof serve>>, mark: string, command: string[], done: (job: Job) => boolean, cuts = 1, between?: () => Promise<void>): Promise<void> {
  const fired = async (): Promise<number> => (await readFile(mark, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '' && !line.startsWith('skip')).length;
  try {
    await runCli(env, command);
    assert.ok((await stat(mark)).isFile(), 'the runner was killed');
  } finally {
    await stop(served);
  }
  await between?.();
  for (let cut = 2; cut <= cuts; cut += 1) {
    const recovering = await serve(env);
    try {
      await eventually(`the pickup's runner killed at cut ${cut}`, async () => (await fired()) >= cut);
    } finally {
      await stop(recovering);
    }
  }
  const restarted = await serve(env);
  try {
    await settled(jobs, done);
  } finally {
    await stop(restarted);
  }
  const before = await logs(jobs);
  const again = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(jobs), before, 'a second pickup adds nothing');
}

const MR_TEXT = [
  'feat(K-1): Greet the reader', '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };

// Each write of the waiver's journal (its record, the accepted record, its mark), the publication's
// state change recorded after the preparation gate applied its decision (the sidecar and the
// finalization are the Skip's in workflow-cutover.test.ts), and the stock edge's checkpoint writes at
// the handler's first change: its decision applied, the destination's attempt and, mr_prep being a
// parallel group, its join begun. Then a transition cut twice: right after its job_write record, and
// its replay cut again right after the state event's record or right after job.json.
const TWICE = ['record:job_write,record:event', 'record:job_write,write:preparing_mr'];
for (const [index, writer] of ['record:check_waiver', 'tests:tests', 'effect:check_waiver', 'record:job_write', 'apply:accept', 'attempt', 'join', ...TWICE].entries()) {
  test(`an Accept over failed tests whose runner is SIGKILLed right after ${writer}: completed once from its journal (the waiver, its event, the publication); a second pickup adds nothing`, TIMEOUT, async () => {
    const { extra, mark } = await killedAfter(writer);
    const env = await newEnv(`kill-waiver-${index}`, { SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', ...extra });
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
}

// Each write of a Simplify's journal: the Fix's record, its fix-ledger.json and fix.md, the Task file,
// fix_added, and the launch of the Fix turn.
for (const [index, writer] of ['record:fix', 'fixledger', 'fixbody', 'task', 'history:fix_added', 'record:launch'].entries()) {
  test(`a Simplify whose runner is SIGKILLed right after ${writer}: completed once from its journal (one Fix section, one fix_added, one event, the Fix turn); a second pickup adds nothing`, TIMEOUT, async () => {
    const { extra, mark } = await killedAfter(writer);
    const env = await newEnv(`kill-simplify-${index}`, { SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', SF_SIMPLIFY: 'on', ...extra });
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
}

const FIX_ITEM = { path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' };
const FIX = { output: { verdict: 'fix', summary: 'Unchecked.', items: [FIX_ITEM], accepted_sensitive: [] } };
const PREPARED = { write: { '.software-factory/K-1.mr.md': MR_TEXT }, text: 'prepared' };

// An Accept at the Fix round limit (its gate override, the findings it leaves unapplied): each write
// of its journal, the override's file, its event and its launch.
for (const [index, writer] of ['override', 'event:gate_overridden', 'record:launch'].entries()) {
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
}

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
for (const [index, writer] of ['record:check_waiver', 'tests:e2e'].entries()) {
  test(`an Accept over failed e2e specs whose runner is SIGKILLed right after ${writer}: completed once from its journal; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, served } = await stoppedAt(`kill-e2e-${index}`, writer, { test_command: 'echo all tests passed', e2e_command: 'echo one spec failed; exit 1' },
      [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, PREPARED], [CLEAN, CLEAN, CLEAN], 'e2e_failed');
    await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review');
    const key = await finalized(jobs, 'accept');
    const events = await eventsOf(jobs);
    assert.deepEqual(events.filter((event) => event.type === 'e2e' && event.outcome === 'accepted_failing').map((event) => event.continuation), [key]);
    assert.equal(moves(events, 'needs_human', 'preparing_mr'), 1);
  });
}

// The prepare branch the Accept's journal saved: its choice and the guard scan it was chosen on.
async function savedPrepare(jobs: JobStore): Promise<{ choice: string; inputs?: { hits: Array<{ where: string; match: string }>; failed: { code: string; message: string } | null } }> {
  const record = Object.values((await checkpointOf(jobs)).continuations ?? {}).find((each) => each.action === 'accept');
  const entry = record?.intent?.effects.find((effect) => effect.kind === 'branch' && effect.selector === 'prepare');
  assert.ok(entry !== undefined, JSON.stringify(record));
  return (JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), 'continuation-inputs', `${entry.input_sha256}.json`), 'utf8')) as { payload: Awaited<ReturnType<typeof savedPrepare>> }).payload;
}

// A gate Accept (Codex's gate failed) on a guarded workspace whose runner is SIGKILLed right after
// its prepare branch was saved, the guard's result changed before the pickup: the saved branch
// replays with the saved scan, the guard not scanned again.
// The fake Codex is made by the harness's before hook: read when a test runs.
const gated = (): Record<string, string> => ({ SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
const ZEBRA = [{ write: { 'README.md': 'hello zebra\n' }, text: 'iteration 1' }];
test('a gate Accept whose saved guard_fix is replayed after the guard\'s list became invalid: the Guard Fix names the saved hit, the new scan\'s failure is not its stop', TIMEOUT, async () => {
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-guard-fix', 'record:branch', { test_command: 'echo all tests passed', guard: true }, ZEBRA, [CLEAN], 'gate_failed', gated(), 0,
    (_repo, at) => codexScript(at, [{ error: 'Codex broke.' }]));
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
  try {
    await runCli(env, ['accept', 'app', 'K-1']);
    assert.ok((await stat(mark)).isFile(), 'the runner was killed');
  } finally {
    await stop(served);
  }
  const saved = await savedPrepare(jobs);
  assert.deepEqual([saved.choice, saved.inputs?.hits.map((hit) => [hit.where, hit.match]), saved.inputs?.failed], ['guard_fix', [['README.md:1:7', '*****']], null]);
  // A new scan would fail now.
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\nre:(unclosed\n');
  // The pickup until the Accept is carried out (its Guard Fix's turn launched).
  const restarted = await serve(env);
  try {
    await eventually('the Accept carried out', async () => Object.values((await checkpointOf(jobs)).continuations ?? {}).some((each) => each.action === 'accept' && typeof each.continued_at === 'string'));
  } finally {
    await stop(restarted);
  }
  const task = await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8');
  assert.match(task, /## Fix \d+: Guard\n[\s\S]*- G1: README\.md:1:7 \(5 characters, [^)]+\)/);
  // The Accept's own transitions: to the Guard Fix's turn, never to a stop.
  const key = await finalized(jobs, 'accept');
  const own = (await eventsOf(jobs)).filter((event) => event.continuation === key && event.state !== undefined).map((event) => (event.state as { to?: string }).to);
  assert.deepEqual(own, ['working']);
});

test('a gate Accept whose saved guard_stop is replayed after the guard\'s error is gone: the original stop, with its code and message', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await stoppedAt('kill-guard-stop', 'record:branch', { test_command: 'echo all tests passed', guard: true }, ZEBRA, [CLEAN], 'gate_failed', gated(), 0,
    (_repo, at) => codexScript(at, [{ error: 'Codex broke.' }]));
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\nre:(unclosed\n');
  let message = '';
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'needs_human' && job.error?.code !== 'gate_failed', 1, async () => {
    const saved = await savedPrepare(jobs);
    assert.deepEqual([saved.choice, saved.inputs?.hits, saved.inputs?.failed?.code], ['guard_stop', [], 'guard_terms_invalid']);
    message = saved.inputs!.failed!.message;
    // The error is gone, and no hit either: a new scan would let the preparation go on.
    await writeFile(join(env.config, 'guard-terms.txt'), 'nothing-here\n');
  });
  const job = (await jobs.read('app', 'K-1'))!;
  assert.deepEqual([job.state, job.error], ['needs_human', { code: 'guard_terms_invalid', message }]);
  assert.equal(moves(await eventsOf(jobs), 'needs_human', 'preparing_mr'), 0);
});

// A Retry of a check that could not run: its publication's job.json write and its launch (the
// preparation admitted, the step's recovery runs the check again).
for (const [index, [writer, skip]] of ([['write:preparing_mr', 1], ['record:launch', 0]] as const).entries()) {
  test(`a Retry whose runner is SIGKILLed right after ${writer}: completed once (one preparation, its check run once more); a second pickup adds nothing`, TIMEOUT, async () => {
    // skip: the first MR preparation's job.json write passes; the Retry's is the cut.
    const { env, jobs, mark, served } = await stoppedAt(`kill-retry-${index}`, writer, { test_command: 'exit 127' }, [{ write: { 'a.txt': '1\n' } }, PREPARED], [CLEAN], 'tests_unavailable', {}, skip);
    await killedAndPickedUp(env, jobs, served, mark, ['retry', 'app', 'K-1'], (job) => job.state === 'needs_human' && job.error?.code === 'tests_unavailable' && job.mr_attempts === 2);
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

// Says at a failed test run, the runner killed right after a marked prompt was recorded (before its
// answer): one Say cut between its prompt and its response; two identical Says queued together, cut
// between their deliveries (the second's prompt: the first answered, the second not). The second is
// admitted while the first's turn can still run in this runner (a Say handed on here guards nothing).
// The restart delivers each held request once by its own marker (a redelivery on a fresh attempt),
// each retired on its own.
for (const [index, says] of [1, 2].entries()) {
  test(`${says === 1 ? 'a Say' : 'two identical Says queued together'} whose runner is SIGKILLed right after ${says === 1 ? 'its' : 'the second\'s'} marked prompt: each delivered by its own marker on an attempt of its own, retired on its own; a second pickup adds nothing`, TIMEOUT, async () => {
    const turns = [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, ...Array.from({ length: 6 }, (_, n) => ({ write: { 'a.txt': `${4 + n}\n` }, text: 'told' }))];
    const { env, jobs, mark, served } = await stoppedAt(`kill-say-${index}`, 'prompt', { test_command: 'echo two tests failed; exit 1' }, turns, Array.from({ length: 6 }, () => CLEAN), 'tests_failed', {}, says - 1);
    const queue = join(jobs.dir('app', 'K-1'), 'queue');
    try {
      // Both queued at once; a reply may never come for one the cut caught before its answer.
      await Promise.all(Array.from({ length: says }, () => runCli(env, ['say', 'app', 'K-1', 'Make the tests pass.'])));
      await settled(jobs, () => existsSync(mark) && readFileSync(mark, 'utf8').split('\n').some((line) => /^\d+$/.test(line)));
    } finally {
      await stop(served);
    }
    const restarted = await serve(env);
    try {
      await settled(jobs, (job) => job.state === 'needs_human' && job.iteration > 3);
      await eventually('every request retired', async () => (await readdir(queue)).filter((name) => name.startsWith('.said-')).length === says);
    } finally {
      await stop(restarted);
    }
    const names = await readdir(queue);
    const retired = names.filter((name) => name.startsWith('.said-')).map((name) => name.slice('.said-'.length, -'.json'.length));
    assert.deepEqual([retired.length, names.filter((name) => name.startsWith('.say-') || (name.endsWith('.json') && !name.startsWith('.'))).length], [says, 0], names.join(' '));
    const events = await eventsOf(jobs);
    for (const id of retired) {
      // Its marked prompts (a redelivery's among them), and an answer of one of their own attempts.
      const prompts = events.filter((event) => typeof event.say === 'string' && (event.say as string).startsWith(`say: ${id}`));
      const attempts = new Set(prompts.map((prompt) => prompt.attempt));
      assert.ok(prompts.length >= 1 && events.some((event) => typeof event.message === 'object' && (event.message as { type?: string }).type === 'assistant' && attempts.has(event.attempt as string)), `${id}: ${JSON.stringify(prompts)}`);
    }
    assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, says);
    const before = await logs(jobs);
    const again = await serve(env);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    } finally {
      await stop(again);
    }
    assert.deepEqual(await logs(jobs), before, 'a second pickup adds nothing');
  });
}
