// Journaled workflow continuations whose real runner is SIGKILLed right after one of their writes
// (test/support/fault.ts's kill mode), beside the Skip's and the Say's in workflow-cutover.test.ts: a
// failed check's Accept (its waiver, tests and e2e, its edge's decision, attempt and join), a gate
// Accept, a Retry, a Simplify (its Fix's files, section and fix_added, on a Task with duplicate Fix
// headings too) and Says cut between prompt and response or between two deliveries; and a Guard Fix's
// entry into its step, inside such a journal and after a clean round, which has none. sf serve's
// restart completes each from its journal (or the saved Fix) with nothing given again, every write made
// once; a second pickup adds nothing. A Retry at a guard stop has no journal either: cut before its
// Guard Fix published working, it is given again. Kept apart so each file stays within the test
// runner's time per file.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { liveOwner, tryLock } from '../src/pid-lock.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { checkpointRedactor, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { call, codexScript, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop } from './support/harness.js';

const TIMEOUT = { timeout: 120_000 };
// Cases that share nothing (each its own environment, repository and marker), three at a time.
const PARALLEL = { concurrency: 3 };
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
async function stoppedAt(name: string, writer: string, workspace: Record<string, unknown>, turns: unknown[], reviews: unknown[], code: string, extraEnv: Record<string, string> = {}, skip = 0, task?: (repo: string, env: Env) => Promise<void>, canary = false):
  Promise<Started> {
  const started = await startedWith(name, writer, workspace, turns, reviews, extraEnv, skip, task, canary);
  await settled(started.jobs, (job) => job.state === 'needs_human' && job.error?.code === code);
  return started;
}

interface Started { env: Env; jobs: JobStore; repo: string; mark: string; served: Awaited<ReturnType<typeof serve>> }
// stoppedAt's job, just started.
async function startedWith(name: string, writer: string, workspace: Record<string, unknown>, turns: unknown[], reviews: unknown[], extraEnv: Record<string, string> = {}, skip = 0, task?: (repo: string, env: Env) => Promise<void>, canary = false): Promise<Started> {
  const { extra, mark } = await killedAfter(writer, skip);
  // canary: a recorded workflow claim (the production selector), which the guarded builtins and stops need.
  const env = await newEnv(name, { ...(canary ? {} : { SF_TEST_ENGINE: 'workflow' }), SF_REVIEW: 'on', ...extraEnv, ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, ...workspace } } }, env.config);
  await putTask(env, repo, 'K-1', 'Greet the reader');
  await task?.(repo, env);
  await script(env, turns);
  await reviewScript(env, reviews);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  await (canary ? runCli(env, ['start', 'app', 'K-1', '--workflow-canary']) : call(served, 'start', { workspace: 'app', ticket: 'K-1' }));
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

// The command given once (undefined: none, the start's own run goes on to the fault), the runner killed
// at the fault (cuts: a sequence's, each later one in the pickup restarted after the one before;
// between: run once the runner is gone, before the pickup); sf serve restarted until the job meets
// done; then a second start of sf serve changes none of the job's logs.
async function killedAndPickedUp(env: Env, jobs: JobStore, served: Awaited<ReturnType<typeof serve>>, mark: string, command: string[] | undefined, done: (job: Job) => boolean, cuts = 1, between?: () => Promise<void>): Promise<void> {
  const fired = async (): Promise<number> => (await readFile(mark, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '' && !line.startsWith('skip')).length;
  try {
    await (command === undefined ? eventually('the runner killed', async () => (await fired()) >= 1) : runCli(env, command));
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
    // The runner writes the last rows after the state that ends the wait above.
    await eventually('its runner to end', async () => (await stat(lockPath(jobs.dir('app', 'K-1'))).catch(() => undefined)) === undefined);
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
describe('an Accept over failed tests, killed', PARALLEL, () => ['record:check_waiver', 'tests:tests', 'effect:check_waiver', 'record:job_write', 'apply:accept', 'attempt', 'join', ...TWICE].forEach((writer, index) => {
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
}));

// Each write of a Simplify's journal: the Fix's record, its fix-ledger.json and fix.md, the Task file,
// fix_added, and the launch of the Fix turn.
describe('a Simplify, killed', PARALLEL, () => ['record:fix', 'fixledger', 'fixbody', 'task', 'history:fix_added', 'record:launch'].forEach((writer, index) => {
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
}));

const FIX_ITEM = { path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' };
const FIX = { output: { verdict: 'fix', summary: 'Unchecked.', items: [FIX_ITEM], accepted_sensitive: [] } };
const PREPARED = { write: { '.software-factory/K-1.mr.md': MR_TEXT }, text: 'prepared' };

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
  await enteredOnce(jobs, 1);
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

// The run on its frozen workflow, its Guard Fix of the iteration entered once: pinned on neither record,
// one decision of it applied.
async function enteredOnce(jobs: JobStore, iteration: number): Promise<void> {
  const checkpoint = await checkpointOf(jobs);
  assert.deepEqual([(await jobs.read('app', 'K-1'))!.workflow_superseded, checkpoint.superseded], [undefined, undefined]);
  assert.deepEqual(checkpoint.decisions.applied.filter((id) => id.startsWith('guard-fix:')), [`guard-fix:${iteration}`]);
}

// The whole text of a Fix in a prompt, by its number and its heading's end.
const wholeFix = (n: number, title = ''): RegExp => new RegExp(`<fix_section n="${n}"[^>]*>\\n## Fix ${n}${title}\\n`);

// The job ready after its one Guard Fix, of the iteration before its last: the run on its workflow
// (enteredOnce), one Guard section in the Task file, one change to working for it, one prompt of its
// iteration, which names the Fix, one review of it by each reviewer. whole: that prompt holds the whole
// Fix and opened a session of its own.
async function guardFixed(env: Env, jobs: JobStore, repo: string, reviewers: string[], from: string, whole: boolean): Promise<void> {
  const job = (await jobs.read('app', 'K-1'))!;
  assert.equal(job.state, 'ready_for_human_review');
  const n = job.iteration - 1;
  await enteredOnce(jobs, n);
  assert.equal((await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8')).match(/^## Fix \d+: Guard$/gm)?.length, 1);
  const events = await eventsOf(jobs);
  assert.deepEqual([moves(events, from, 'working'), moves(events, 'working', 'needs_human')], [1, 0]);
  const prompt = await promptedOnce(env, jobs, job.iteration, whole);
  assert.match(prompt, whole ? wholeFix(n, ': Guard') : new RegExp(`K-1\\.md Fix ${n}\\n`));
  assert.ok(!whole || prompt.includes('- G1: z.txt:1:1'), prompt);
  assert.deepEqual(events.filter((event) => event.type === 'review' && event.iteration === job.iteration).map((event) => event.reviewer).sort(), reviewers);
}

const resumedBy = ({ argv }: { argv: string[] }): string | undefined => argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) ?? (argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : undefined);

// The one prompt of the iteration, as the log and the one session it reached have it; opens: in a new
// session, which no earlier turn had.
async function promptedOnce(env: Env, jobs: JobStore, iteration: number, opens: boolean): Promise<string> {
  const prompts = (await eventsOf(jobs)).filter((event) => typeof event.prompt === 'string' && event.iteration === iteration).map((event) => event.prompt as string);
  assert.equal(prompts.length, 1, prompts.join('\n---\n'));
  const turns = await fakeLog(env);
  const at = turns.findIndex((turn) => turn.prompt === prompts[0]);
  assert.ok(at > 0, 'the prompt reached a session');
  if (opens) {
    assert.equal(resumedBy(turns[at]!), undefined);
    assert.ok(!turns.slice(0, at).some((turn) => turn.sessionId === turns[at]!.sessionId));
  }
  return prompts[0]!;
}

// An Accept at review_churn (accept_review_churn to mr_prep) whose worktree scan finds a term of the
// guard: its Guard Fix enters the frozen workflow's Fix step. The runner is SIGKILLed right after each
// part of that entry (fault.ts's guard), right after the Fix's launch was staged, and right after the Fix
// published working (its turn not queued). The restart completes the Accept once (one Guard Fix, one
// turn, one review of its iteration, the journal finalized) and the run reaches ready.
const CAUSED = { output: { verdict: 'fix', summary: 'The fix broke b.', items: [{ path: 'b.txt', problem: 'The fix broke b.', expected: 'b works.', severity: 'major', caused_by: 'R1' }], accepted_sensitive: [] } };
const GUARDED_TURNS = [
  { write: { 'README.md': 'hello world\n', 'z.txt': 'zebra\n' }, text: 'iteration 1' },
  { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' },
  { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' },
  PREPARED,
];
const ENTRY = ['guard:closed', 'guard:facts', 'guard:staged', 'guard:applied', 'guard:begun'];
describe('a Guard Fix of an Accept at review_churn, killed', PARALLEL, () => [...ENTRY, 'record:launch', 'state:needs_human>working'].forEach((writer, index) => {
  test(`an Accept at review_churn whose Guard Fix's runner is SIGKILLed right after ${writer}: no pin, one Guard Fix entered once, its turn and review once, ready; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, repo, mark, served } = await stoppedAt(`kill-guard-entry-${index}`, writer, { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', gated(), 0,
      async (_repo, at) => {
        await codexScript(at, [FIX, CAUSED, CLEAN]);
        await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
      });
    const guarded = async (): Promise<string[]> => (await checkpointOf(jobs)).decisions.applied.filter((id) => id.startsWith('guard-fix:'));
    await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review', 1, async () => {
      // The cut came in the entry or after it: the Fix saved, its facts and its decision there from their part on.
      assert.match((await jobs.readFix('app', 'K-1', { kind: 'iteration', n: 2 }))!, /^## Fix 2: Guard$/m);
      assert.deepEqual(await guarded(), ['guard:closed', 'guard:facts', 'guard:staged'].includes(writer) ? [] : ['guard-fix:2']);
      assert.equal((await checkpointOf(jobs)).context.facts.fix_due === true, writer !== 'guard:closed');
      // The change to working publishes the decision.
      assert.equal((await jobs.read('app', 'K-1'))!.workflow_decision === 'guard-fix:2', writer.startsWith('state:'));
    });
    const key = await finalized(jobs, 'accept');
    assert.equal((await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8')).split('\n').filter((line) => line === `<!-- continuation: ${key} -->`).length, 1);
    assert.equal((await jobs.read('app', 'K-1'))!.iteration, 3);
    await guardFixed(env, jobs, repo, ['claude', 'codex'], 'needs_human', writer.startsWith('state:'));
  });
}));

// The same Fix found at Clean after a clean round, with no command and so no journal: cut once its
// entry's decision was staged, and once it published working.
describe('a Guard Fix of a clean round, killed', PARALLEL, () => ['guard:staged', 'state:awaiting_review>working'].forEach((writer, index) => {
  test(`a clean round whose Guard Fix's runner is SIGKILLed right after ${writer}: no pin, one Guard Fix entered once, its turn and review once, ready; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, repo, mark, served } = await startedWith(`kill-guard-clean-${index}`, writer, { test_command: 'echo all tests passed', guard: true },
      [{ write: { 'z.txt': 'zebra\n' }, text: 'iteration 1' }, { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED], [CLEAN, CLEAN], {}, 0,
      (_repo, at) => writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n'));
    await killedAndPickedUp(env, jobs, served, mark, undefined, (job) => job.state === 'ready_for_human_review');
    assert.equal((await jobs.read('app', 'K-1'))!.iteration, 2);
    await guardFixed(env, jobs, repo, ['claude'], 'awaiting_review', writer.startsWith('state:'));
  });
}));

// A review's own Fix, in a workspace without the guard, cut once it published working: no session knows
// it, so the restart tells it whole to a new one, on a recorded claim whose Fix step resumes the
// Implementer's session too.
test('a Fix of a review whose runner is SIGKILLed right after its change to working: one prompt of its iteration, in a new session, with the whole Fix, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await startedWith('kill-review-fix', 'state:awaiting_review>working', { test_command: 'echo all tests passed' },
    [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' }, PREPARED], [FIX, CLEAN], {}, 0, undefined, true);
  await killedAndPickedUp(env, jobs, served, mark, undefined, (job) => job.state === 'ready_for_human_review');
  const job = (await jobs.read('app', 'K-1'))!;
  assert.deepEqual([job.iteration, job.workflow_superseded, (await checkpointOf(jobs)).superseded], [2, undefined, undefined]);
  const prompt = await promptedOnce(env, jobs, 2, true);
  assert.match(prompt, wholeFix(1));
  assert.ok(prompt.includes(FIX_ITEM.expected), prompt);
});

// A user's decision (Skip at the simplification's offer) whose command's Guard Fix published
// working, its turn never queued: the restart settles both journals, and the Fix step owes the turn.
test('a Skip decision whose Guard Fix\'s runner is SIGKILLed before the turn is queued: the turn sent once, to a new session told the whole Fix, the request and both journals finalized, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const suggestion = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] };
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-decision-guard', 'state:needs_human>working', { test_command: 'echo all tests passed', guard: true }, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n', 'z.txt': 'zebra\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED,
  ], [FIX, CLEAN, { output: { summary: 'One guard too many.', suggestions: [suggestion] } }, CLEAN, { output: { summary: 'Nothing.', suggestions: [] } }], 'decision_requested', { SF_SIMPLIFY: 'on' }, 0, async (_repo, at) => {
    await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    await mkdir(join(at.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(at.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
      '    offers: { category_handler: simplify_offered, mode: human, rule_version: v1, actions: { skip: skip, simplify: simplify } }', ''].join('\n'));
  });
  const [request] = Object.keys((await checkpointOf(jobs)).decision_requests!);
  await killedAndPickedUp(env, jobs, served, mark, ['decision', 'resolve', 'app', 'K-1', request!, 'none', 'skip', 'none', 'Not now.'], (job) => job.state === 'ready_for_human_review');
  assert.match(await finalized(jobs, 'skip'), /^decision:/);
  const checkpoint = await checkpointOf(jobs);
  const entry = checkpoint.decision_requests![request!]!;
  const key = `command:accept:${entry.request.origin.attempt}`;
  assert.deepEqual([entry.continued, typeof checkpoint.continuations![key]?.continued_at, checkpoint.continuations![key]!.intent!.effects.filter((effect) => !effect.done)], [true, 'string', []]);
  await guardFixed(env, jobs, repo, ['claude'], 'needs_human', true);
});

// The Accept's Guard Fix cut once its turn's keyed prompt was recorded, its journal not finalized: the
// turn was cut off as any other, and goes on in the session the Fix was sent to (a recorded claim's,
// whose Fix step resumes the Implementer's one).
test('a Guard Fix\'s turn cut after its keyed prompt: the turn goes on in its session, the journal finalized, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await stoppedAt('kill-guard-prompted', 'launched', { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', gated(), 0,
    async (_repo, at) => {
      await codexScript(at, [FIX, CAUSED, CLEAN]);
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    }, true);
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review' || job.error?.code === 'serve_restarted', 1, async () => {
    assert.equal((await jobs.read('app', 'K-1'))!.state, 'working');
    // The turns from here on, whether or not the turn cut off had taken its own.
    await script(env, GUARDED_TURNS.slice(2));
  });
  await finalized(jobs, 'accept');
  assert.equal((await jobs.read('app', 'K-1'))!.state, 'ready_for_human_review');
  await enteredOnce(jobs, 2);
  const events = await eventsOf(jobs);
  assert.equal(moves(events, 'working', 'needs_human'), 0);
  const prompts = events.filter((event) => typeof event.prompt === 'string' && event.iteration === 3).map((event) => event.prompt as string);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /K-1\.md Fix 2\n/);
  assert.match(prompts[1]!, /Continue where you stopped\./);
  const turns = await fakeLog(env);
  const again = turns.find((turn) => turn.prompt === prompts[1]);
  assert.ok(again !== undefined, 'the prompt reached a session');
  assert.equal(resumedBy(again), turns[0]!.sessionId);
});

// The Accept's Guard Fix cut after working, sf serve's own look at the owed turn failing once while the
// runner it started is still coming up (fault.ts's probe): an unreadable record is no proof that no
// turn is owed.
test('a Guard Fix\'s owed turn whose checkpoint sf serve\'s pickup cannot read once, its runner not up yet: no serve_restarted, the turn sent once, ready', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await stoppedAt('kill-guard-probe', 'state:needs_human>working', { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', gated(), 0,
    async (_repo, at) => {
      await codexScript(at, [FIX, CAUSED, CLEAN]);
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    });
  const probeMark = `${mark}.probe`;
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review' || job.error?.code === 'serve_restarted', 1, async () => {
    Object.assign(env.extra!, { SF_TEST_FAULT_MODE: 'probe', SF_TEST_FAULT_MARK: probeMark });
  });
  assert.ok((await stat(probeMark)).isFile(), 'the read failed once');
  assert.equal((await jobs.read('app', 'K-1'))!.state, 'ready_for_human_review');
  await finalized(jobs, 'accept');
  const events = await eventsOf(jobs);
  assert.equal(events.filter((event) => typeof event.prompt === 'string' && event.iteration === 3).length, 1);
  assert.equal(moves(events, 'working', 'needs_human'), 0);
});

// An arbiter's Skip goes through the workflow's own stock edge, so its decision and the stock command
// each hold a journal. The arbiter's resolution is recorded and consumed here as its runner leaves it
// (no session runs outside the factory's own workspace); sf serve's runner carries it to the edge and
// is SIGKILLed right after the Guard Fix's decision was staged; the restart completes both journals.
test('an arbiter\'s Skip through the stock edge whose Guard Fix\'s runner is SIGKILLed right after its decision was staged: the stock command replayed under its decision, one Guard Fix turn, both journals finalized, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const suggestion = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] };
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-arbiter-guard', 'guard:staged', { test_command: 'echo all tests passed', guard: true }, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n', 'z.txt': 'zebra\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED,
  ], [FIX, CLEAN, { output: { summary: 'One guard too many.', suggestions: [suggestion] } }, CLEAN, { output: { summary: 'Nothing.', suggestions: [] } }], 'decision_requested', { SF_SIMPLIFY: 'on' }, 0, async (_repo, at) => {
    await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    await mkdir(join(at.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(at.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
      '    offers: { category_handler: simplify_offered, mode: human, rule_version: v1, actions: { skip: skip, simplify: simplify } }', ''].join('\n'));
  });
  await stop(served);
  const dir = jobs.dir('app', 'K-1');
  await eventually('the first runner to let go', async () => (await liveOwner(lockPath(dir))) === undefined);
  const { request } = Object.values((await checkpointOf(jobs)).decision_requests!)[0]!;
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  try {
    const job = (await jobs.read('app', 'K-1'))!;
    const store = new WorkflowCheckpointStore(dir, job, await checkpointRedactor({ worktree: job.worktree!, stateDir: env.state }));
    const { resolution } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action: 'skip', payload: null, actor: 'arbiter', at: new Date().toISOString(), reason: 'Not now.' });
    await store.consumeDecisionResolution(request.id, resolution.id, undefined, { action: 'skip', original_stop: { code: request.stop_code, message: request.stop_message ?? 'Offered.' }, continued_at: null, intent: { iteration: 2, effects: [] }, route: 'classic' });
  } finally {
    await taken.held.release();
  }
  const cut = await serve(env);
  try {
    await eventually('the runner killed at the entry', async () => existsSync(mark));
  } finally {
    await stop(cut);
  }
  const open = Object.entries((await checkpointOf(jobs)).continuations!).filter(([, record]) => record.continued_at === null).map(([key]) => key.split(':')[0]).sort();
  assert.deepEqual([open, (await checkpointOf(jobs)).decisions.pending?.id, (await jobs.read('app', 'K-1'))!.state], [['command', 'decision'], 'guard-fix:2', 'needs_human']);
  const restarted = await serve(env);
  try {
    await settled(jobs, (job) => job.state === 'ready_for_human_review');
  } finally {
    await stop(restarted);
  }
  await eventually('both journals finalized', async () => Object.values((await checkpointOf(jobs)).continuations!).every((record) => typeof record.continued_at === 'string' && record.intent!.effects.every((effect) => effect.done)));
  const checkpoint = await checkpointOf(jobs);
  assert.equal(checkpoint.decision_requests![request.id]!.continued, true);
  const command = Object.keys(checkpoint.continuations!).filter((key) => key.startsWith('command:'));
  assert.equal(command.length, 1);
  assert.deepEqual((await eventsOf(jobs)).filter((event) => typeof event.prompt === 'string' && event.iteration === 3).map((event) => event.launch), command);
  await guardFixed(env, jobs, repo, ['claude'], 'needs_human', false);
  const before = await logs(jobs);
  const again = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(jobs), before, 'a second pickup adds nothing');
});

// The checkpoint's read of the Guard Fix's admission fails once: no Fix, the job at its stop; the
// pickup's replay of the Accept then admits the Fix and goes on.
test('a Guard Fix whose checkpoint cannot be read at its admission: nothing pinned, no Fix written; the Accept replayed at the restart enters the Fix step and reaches ready, never pinned', TIMEOUT, async () => {
  const { env, jobs, repo, mark, served } = await stoppedAt('unread-guard-entry', 'unread:prepare', { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', { ...gated() }, 0,
    async (_repo, at) => {
      Object.assign(at.extra!, { SF_TEST_FAULT_MODE: '' });
      await codexScript(at, [FIX, CAUSED, CLEAN]);
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    });
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review', 1, async () => {
    const job = (await jobs.read('app', 'K-1'))!;
    assert.deepEqual([job.state, job.error?.code, job.workflow_superseded, (await checkpointOf(jobs)).superseded], ['needs_human', 'review_churn', undefined, undefined]);
    assert.doesNotMatch(await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8'), /: Guard/);
    assert.equal(await jobs.readFix('app', 'K-1', { kind: 'iteration', n: 2 }), undefined);
  });
  await finalized(jobs, 'accept');
  await guardFixed(env, jobs, repo, ['claude', 'codex'], 'needs_human', false);
});

// A recorded workflow claim whose guarded Clean was refused, its infrastructure decision answered with
// Retry: the Retry's Guard Fix cut right after its decision was applied, the cursor off the step the
// Retry holds. The saved Fix goes on before that step is looked for.
test('a consumed Retry of a refused Clean builtin whose runner is SIGKILLed right after its Guard Fix\'s decision was applied: the first pickup completes the decision and the job reaches ready, never pinned; a second pickup adds nothing', TIMEOUT, async () => {
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-refused-clean', 'guard:applied', { test_command: 'echo all tests passed', guard: true }, [{ write: { 'z.txt': 'zebra\n' }, text: 'iteration 1' }, { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED], [CLEAN, CLEAN], 'decision_requested', { SF_TEST_FAULT_REFUSE: 'clean' }, 0,
    async (_repo, at) => {
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
      await mkdir(join(at.config, 'workflows'), { recursive: true, mode: 0o700 });
      await writeFile(join(at.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
        '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }', ''].join('\n'));
    }, true);
  const [request, entry] = Object.entries((await checkpointOf(jobs)).decision_requests!)[0]!;
  assert.equal(entry.request.stop_code, 'builtin_unavailable');
  await killedAndPickedUp(env, jobs, served, mark, ['decision', 'resolve', 'app', 'K-1', request, 'none', 'retry', 'none', 'Again.'], (job) => job.state === 'ready_for_human_review', 1, async () => {
    const { position, superseded } = await checkpointOf(jobs);
    assert.deepEqual([(await jobs.read('app', 'K-1'))!.state, position.stepId, superseded], ['needs_human', 'fix', undefined]);
  });
  await finalized(jobs, 'retry');
  assert.equal((await checkpointOf(jobs)).decision_requests![request]!.continued, true);
  const job = (await jobs.read('app', 'K-1'))!;
  assert.deepEqual([job.engine, job.workflow_superseded, job.iteration], ['workflow', undefined, 2]);
  await guardFixed(env, jobs, repo, ['claude'], 'needs_human', false);
});

// A Retry outside a command journal (no edge at the guard's stop) cut right after each part of its Guard
// Fix's entry: the job stays at its stop, over a restart of sf serve too, and the Retry given again (to
// the next runner) goes on to ready with that one Fix. Cut right after the change to working, the job goes
// on by itself at the restart.
const PUBLISHED = 'state:needs_human>working';
for (const restart of [true, false]) {
  const writers = restart ? [...ENTRY, PUBLISHED] : ENTRY;
  describe(`a Retry at a guard stop, killed in its Guard Fix's entry, ${restart ? 'sf serve restarted' : 'the same sf serve'}`, PARALLEL, () => writers.forEach((writer, index) => {
    test(`a Retry at a guard stop whose runner is SIGKILLed right after ${writer}, ${restart ? 'sf serve restarted' : 'the same sf serve'}: ${writer === PUBLISHED ? 'the job goes on by itself' : 'the stop is kept, and the Retry again goes on'}, never pinned, one Guard Fix and one prompt that names it, ready`, TIMEOUT, async () => {
      const { env, jobs, repo, mark, served } = await stoppedAt(`kill-held-entry-${restart}-${index}`, writer, { test_command: 'echo all tests passed', guard: true }, [{ write: { 'z.txt': 'zebra\n' }, text: 'iteration 1' }, { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED], [CLEAN, CLEAN], 'guard_terms_invalid', {}, 0,
        (_repo, at) => writeFile(join(at.config, 'guard-terms.txt'), 're:(unclosed\n'));
      let now = served;
      try {
        const stopped = (await jobs.read('app', 'K-1'))!;
        const atStop = async (): Promise<void> => {
          const job = (await jobs.read('app', 'K-1'))!;
          assert.deepEqual([job.state, job.error, job.workflow_superseded, (await checkpointOf(jobs)).superseded], ['needs_human', stopped.error, undefined, undefined]);
        };
        await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
        await runCli(env, ['retry', 'app', 'K-1']);
        assert.ok((await stat(mark)).isFile(), 'the runner was killed');
        if (writer !== PUBLISHED) {
          await atStop();
        }
        if (restart) {
          await stop(now);
          now = await serve(env);
        }
        if (writer !== PUBLISHED) {
          if (restart) {
            await new Promise((resolve) => setTimeout(resolve, 1_500));
            await atStop();
          }
          const again = await runCli(env, ['retry', 'app', 'K-1']);
          assert.equal(again.code, 0, again.stdout + again.stderr);
        }
        assert.equal((await settled(jobs, (job) => job.state === 'ready_for_human_review')).iteration, 2);
        await guardFixed(env, jobs, repo, ['claude'], 'needs_human', writer === PUBLISHED);
      } finally {
        await stop(now);
      }
    });
  }));
}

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
// answer): one Say cut between its prompt and its response, which the restart delivers again; two
// identical Says queued together, cut between their deliveries (the second's prompt: the first
// answered, the second not). The second is admitted while the first's turn still works after its
// answer, which closed the first's continuation: the second is a message to any working job, so the
// restart does not go on by itself. The job stops with serve_restarted, the first retired, the second
// held; one more Say sends the held one first (a redelivery on a fresh attempt), then its own words.
// Each request is delivered by its own marker and retired on its own.
for (const [index, says] of [1, 2].entries()) {
  test(`${says === 1 ? 'a Say' : 'two identical Says queued together'} whose runner is SIGKILLed right after ${says === 1 ? 'its' : 'the second\'s'} marked prompt: ${says === 1 ? '' : 'the job stops with serve_restarted, the second held until one more Say; '}each delivered by its own marker on an attempt of its own, retired on its own; a second pickup adds nothing`, TIMEOUT, async () => {
    // Of two, the first's turn works on after its answer: its continuation is closed, and the second admitted, meanwhile.
    const turns = [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, ...Array.from({ length: 6 }, (_, n) => ({ write: { 'a.txt': `${4 + n}\n` }, text: 'told', ...(says === 2 && n === 0 ? { hangTool: { endAfterMs: 3_000 } } : {}) }))];
    const sent = says === 1 ? 1 : 3; // with the one more Say after the stop
    const { env, jobs, mark, served } = await stoppedAt(`kill-say-${index}`, 'prompt', { test_command: 'echo two tests failed; exit 1' }, turns, Array.from({ length: 6 }, () => CLEAN), 'tests_failed', {}, says - 1);
    const queue = join(jobs.dir('app', 'K-1'), 'queue');
    try {
      // Both queued at once; a reply may never come for one the cut caught before its answer.
      await Promise.all(Array.from({ length: says }, () => runCli(env, ['say', 'app', 'K-1', 'Make the tests pass.'])));
      await settled(jobs, () => existsSync(mark) && readFileSync(mark, 'utf8').split('\n').some((line) => /^\d+$/.test(line)));
    } finally {
      await stop(served);
    }
    const idsOf = (names: string[], prefix: string): string[] => names.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length, -'.json'.length));
    let order: string[] | undefined; // of two: the requests as their marked prompts must follow each other, the last Say's added below
    const restarted = await serve(env);
    try {
      if (says === 2) {
        const stopped = await settled(jobs, (job) => job.state === 'needs_human');
        assert.deepEqual([stopped.error?.code, stopped.iteration], ['serve_restarted', 3]);
        await finalized(jobs, 'say');
        const names = await readdir(queue);
        const [first, second] = [idsOf(names, '.said-'), idsOf(names, '.say-')];
        assert.deepEqual([first.length, second.length], [1, 1], names.join(' '));
        order = [first[0]!, second[0]!, second[0]!];
        const more = await runCli(env, ['say', 'app', 'K-1', 'Go on.']);
        assert.equal(more.code, 0, more.stdout + more.stderr);
      }
      await settled(jobs, (job) => job.state === 'needs_human' && job.iteration > 3);
      await eventually('every request retired', async () => idsOf(await readdir(queue), '.said-').length === sent);
    } finally {
      await stop(restarted);
    }
    const names = await readdir(queue);
    const retired = idsOf(names, '.said-');
    assert.deepEqual([retired.length, names.filter((name) => name.startsWith('.say-') || (name.endsWith('.json') && !name.startsWith('.'))).length], [sent, 0], names.join(' '));
    const events = await eventsOf(jobs);
    if (order !== undefined) {
      // The first once, the second cut and sent again before the last one's own words, no attempt shared.
      const marked = events.filter((event) => typeof event.say === 'string');
      order.push(retired.find((id) => !order!.includes(id))!);
      assert.deepEqual(marked.map((event) => (event.say as string).split(' ')[1]), order);
      assert.equal(new Set(marked.map((event) => event.attempt)).size, marked.length);
      assert.deepEqual(marked.map((event) => (event.prompt as string).includes('Go on.')), [false, false, false, true]);
    }
    for (const id of retired) {
      // Its marked prompts (a redelivery's among them), and an answer of one of their own attempts.
      const prompts = events.filter((event) => typeof event.say === 'string' && (event.say as string).startsWith(`say: ${id}`));
      const attempts = new Set(prompts.map((prompt) => prompt.attempt));
      assert.ok(prompts.length >= 1 && events.some((event) => typeof event.message === 'object' && (event.message as { type?: string }).type === 'assistant' && attempts.has(event.attempt as string)), `${id}: ${JSON.stringify(prompts)}`);
    }
    assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, sent);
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
