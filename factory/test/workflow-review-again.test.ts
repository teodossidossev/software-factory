// What the user does at a stop of a run of the workflow engine and that leaves it on its frozen workflow
// (src/execution/workflow-dispute-settlement.ts, workflow-escalation-settlement.ts), with the real sf
// serve, runner and CLI and the fake Claude and Codex: a settlement that resumes nothing (sf settle at
// review_churn and at a limit), the stop card's Fix at each limit of the gate and of the Fix rounds, and a
// new review of the same iteration, asked for by sf review and by the answer rerun_review. Then the
// refusals that write nothing, the corrected answer that brings no follow-up here, and a
// runner killed at each step of a new round and picked up again. Eight jobs at a time.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { findingFacts, stopFindings, type StopFindings } from '../src/stop-findings.js';
import { type AttemptRecord, CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { requestId } from '../src/workflow-decision-records.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { killGroup } from './support/children.js';
import { act } from './support/dashboard-client.js';
import { rowWritten } from './support/decision-rows.js';
import {
  call, codexLog, codexScript, type Env, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, stop,
} from './support/harness.js';

const TIMEOUT = { timeout: 170_000 };
const T = 'S-2';
type Fields = Record<string, unknown>;

const MR_TEXT = [
  `feat(${T}): Greet the reader`, '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: MR_TEXT }, text: 'prepared' };
const FIRST = { write: { 'README.md': 'hello world\n', 'guard.txt': 'guard\n' }, text: 'Report of iteration 1' };
const verdict = (...items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const item = (path: string, more: Fields = {}): Fields => ({ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity: 'major', ...more });
const reopened = (path: string, id: string): Fields => item(path, { problem: `${path} still greets anyone.`, reopens: id });
const CLEAN = verdict();
const FAILED = { noOutput: true };
const tokens = (input: number, output: number): Fields => ({ usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } });
// A Fix turn that changes a file and answers with these rows of the Report's table.
const turn = (text: string, ...rows: string[]): Fields => ({ write: { 'README.md': `${text}\n` }, text: rows.map((row) => `| ${row} |`).join('\n') });
const CONTESTED = ['R1 | contested | The reader is checked at README.md:1', 'R2 | contested | The guard is at guard.txt:1'];

const BOUND = [
  'schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
  '    disputes: { category_handler: reviewer_dispute, mode: human, rule_version: v1, actions: { settle_findings: settle_findings, rerun_review: rerun_review } }', '',
].join('\n');

// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

interface World { env: Env; jobs: JobStore; served: Served; frozen: Buffer }
// code: the stop to reach. turns, reviews, gates: the Implementer's, Claude review's and Codex gate's
// scripts (no gates: the gate is off). bound: the workspace binds the user's decisions at a dispute and at
// an escalation. alone: the gate is the Task's only reviewer. tests: the workspace's test command.
interface Setup { code: string; turns: Fields[]; reviews?: Fields[]; gates?: Fields[]; extra?: Record<string, string>; bound?: boolean; alone?: boolean; tests?: string }

// The Claude review of iteration 1 fails; the gate beside it is clean, so there is no Fix to go on with.
const REVIEW_FAILED: Setup = { code: 'review_failed', turns: [FIRST, PREPARED], reviews: [FAILED, CLEAN], gates: [CLEAN, CLEAN] };
// Both findings are contested and opened again by the review of iteration 2.
const DISPUTED: Setup = {
  code: 'decision_requested', bound: true, turns: [FIRST, turn('hello', ...CONTESTED), PREPARED],
  reviews: [verdict(item('README.md'), item('guard.txt')), verdict(reopened('README.md', 'R1'), reopened('guard.txt', 'R2')), CLEAN],
};
// The Fix turn asks the user about both findings.
const ESCALATED: Setup = {
  code: 'decision_requested', bound: true, turns: [FIRST, turn('hello', 'R1 | escalated | Which reader?', 'R2 | escalated | Which guard?'), PREPARED],
  reviews: [verdict(item('README.md'), item('guard.txt')), CLEAN],
};

// The gate's one finding is contested, and the Fix is blamed for what the gate finds next.
const CHURNED: Setup = {
  code: 'review_churn', turns: [FIRST, turn('hello reader', CONTESTED[0]!), PREPARED],
  reviews: [CLEAN, CLEAN], gates: [verdict(item('README.md')), verdict(item('b.txt', { problem: 'The Fix broke b.', caused_by: 'R1' }))],
};
// The finding is contested by a Fix whose tests fail, through both Tests Fix rounds.
const CHECK_FAILED: Setup = {
  code: 'tests_failed', tests: 'if grep -q broken README.md; then echo one test failed; exit 1; fi; echo all tests passed',
  turns: [FIRST, turn('broken', CONTESTED[0]!), turn('broken twice'), turn('broken again'), PREPARED], reviews: [verdict(item('README.md')), CLEAN],
};

// A job of the real flow at the setup's stop, sf serve running.
async function stopped(name: string, { code, turns, reviews = [], gates, extra, bound, alone, tests = 'echo all tests passed' }: Setup): Promise<World> {
  const env = await newEnv(`again-${name}`, { SF_REVIEW: 'on', ...(gates === undefined ? {} : { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex }), ...extra });
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  const repo = await newRepo(env, `again-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: tests } } }, env.config);
  if (bound === true) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), BOUND);
  }
  // The Task's front matter ends with its base, so a line more names its reviewer.
  await putTask(env, repo, T, 'Greet the reader', alone === true ? 'main\nreview: codex' : 'main');
  await script(env, turns);
  await reviewScript(env, reviews);
  await codexScript(env, gates ?? []);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: T });
    await reached(jobs, atStop(code));
  } catch (error) {
    await stop(served);
    throw error;
  }
  return { env, jobs, served, frozen: await readFile(join(jobs.dir('app', T), SNAPSHOT_FILE)) };
}

// Waits (polling) until the job meets the condition; fails after 60 s with the job as it is.
async function reached(jobs: JobStore, done: (job: Job) => boolean): Promise<Job> {
  for (const deadline = Date.now() + 60_000; ;) {
    const job = await jobs.read('app', T);
    if (job !== undefined && done(job)) {
      return job;
    }
    assert.ok(Date.now() < deadline, `timed out: ${JSON.stringify({ state: job?.state, iteration: job?.iteration, error: job?.error })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const isReady = (job: Job): boolean => job.state === 'ready_for_human_review';
const atStop = (code: string) => (job: Job): boolean => job.state === 'needs_human' && job.error?.code === code;
// The time a pickup that has nothing to do is given.
const quiet = (): Promise<void> => new Promise((done) => setTimeout(done, 1_500));

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const fileOf = (w: World, name: string): string => join(w.jobs.dir('app', T), name);
const jsonOf = async <V>(w: World, name: string): Promise<V> => JSON.parse(await readFile(fileOf(w, name), 'utf8')) as V;
const checkpointOf = (w: World): Promise<WorkflowCheckpointV1> => jsonOf<WorkflowCheckpointV1>(w, CHECKPOINT_FILE);
const eventsOf = async (w: World): Promise<Fields[]> => (await readFile(w.jobs.eventsPath('app', T), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Fields);
const settlesOf = async (w: World): Promise<unknown[]> => (await eventsOf(w)).filter((event) => event.type === 'user_action' && event.action === 'settle').map((event) => event.id ?? event.offer_id);
const statuses = async (w: World): Promise<string[]> => (await w.jobs.readLedger('app', T)).map((entry) => `${entry.id}:${entry.status}`);
// The saved Fix sections, by the iteration each was sent at (src/fix-history.ts).
const fixesOf = async (w: World): Promise<number[]> => (await Promise.all([1, 2, 3, 4].map((n) => readFile(join(w.jobs.iterationDir('app', T, n), 'fix.md')).then(() => [n], () => [])))).flat();
// The gate's stored verdict of iteration 1.
const gateOf = async (w: World): Promise<unknown> => ((await w.jobs.readGate('app', T, 1)) as { verdict?: unknown } | undefined)?.verdict;
// What a refusal must leave as it was.
async function recorded(w: World): Promise<string[]> {
  await rowWritten(w.jobs.dir('app', T));
  return Promise.all(['ledger.json', 'events.jsonl', CHECKPOINT_FILE, 'job.json', 'decisions.jsonl'].map((name) => readFile(fileOf(w, name), 'utf8').catch(() => '')));
}
// The same but the log, to which a restart of sf serve adds its own events.
const carried = async (w: World): Promise<string[]> => (await recorded(w)).toSpliced(1, 1);
const rounds = (checkpoint: WorkflowCheckpointV1): Array<[string, AttemptRecord]> => Object.entries(checkpoint.attempts).filter(([, record]) => record.stepId === 'review_round');

const again = (w: World): ReturnType<typeof runCli> => runCli(w.env, ['review', 'app', T]);
const requestOf = async (w: World): Promise<string> => Object.keys((await checkpointOf(w)).decision_requests!)[0]!;
const rerun = async (w: World, request?: string): ReturnType<typeof runCli> => runCli(w.env, ['decision', 'resolve', 'app', T, request ?? await requestOf(w), 'none', 'rerun_review', 'null', 'Look again.']);
const offerOf = async (w: World): Promise<StopFindings> => stopFindings(await jobOf(w), await findingFacts(w.jobs, await jobOf(w), 'workflow', new Date()), new Date())!;
const tick = async (w: World, id: string): ReturnType<typeof act> => act(w.served.dashboard!, `api/jobs/app/${T}/settle`, { offer_id: (await offerOf(w)).offer_id, selected_ids: [id], note: 'Greet in German.' });
async function done(command: ReturnType<typeof runCli>): Promise<string> {
  const { code, stdout, stderr } = await command;
  assert.equal(code, 0, stdout + stderr);
  return stdout;
}
const accept = (w: World): Promise<string> => done(runCli(w.env, ['accept', 'app', T]));

async function within(w: World, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await stop(w.served);
  }
}

// sf serve and the job's runner stopped, the files changed, and sf serve started again.
async function restarted(w: World, change: () => Promise<void> = async () => undefined): Promise<void> {
  await stop(w.served);
  for (const pid of await runnerPids(w.env.state)) {
    assert.ok(await killGroup(pid));
  }
  await change();
  w.served = await serve(w.env);
}

// The run on its frozen workflow: neither pin field, the snapshot's bytes unchanged, every continuation
// carried out, and each round's results its own: no attempt bound to the result of another.
async function onWorkflow(w: World): Promise<WorkflowCheckpointV1> {
  const [job, checkpoint] = [await jobOf(w), await checkpointOf(w)];
  assert.deepEqual([job.engine, 'workflow_superseded' in job, 'superseded' in checkpoint], ['workflow', false, false]);
  assert.deepEqual(await readFile(fileOf(w, SNAPSHOT_FILE)), w.frozen, 'the frozen workflow is unchanged');
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    assert.equal(typeof record.continued_at, 'string', key);
    assert.deepEqual((record.intent?.effects ?? []).filter((effect) => !effect.done).map((effect) => effect.kind), [], key);
  }
  const bound = resultsOf(checkpoint);
  assert.equal(new Set(bound).size, bound.length, bound.join());
  return checkpoint;
}
// The results bound to the reviewers' attempts of every round.
const resultsOf = (checkpoint: WorkflowCheckpointV1): string[] => rounds(checkpoint).flatMap(([id]) => Object.values(checkpoint.joins?.[id]?.childAttempts ?? {}).flatMap((child) => checkpoint.attempts[child]!.resultRef?.path ?? []));

// What the reviewers did until now: the sessions of the Claude review and the runs of the gate.
const judged = async (w: World): Promise<[number, number]> => [(await reviewLog(w.env).catch(() => [])).length, (await codexLog(w.env).catch(() => [])).length];

// The ready job of one new round for each stop asked about (stops: the checkpoint at each): the same
// iteration, one continuation each, no Fix, no edge charged, and every reviewer judged once more.
async function newRounds(w: World, how: 'review' | 'decision', stops: WorkflowCheckpointV1[], reviewed: [number, number], iteration: number): Promise<WorkflowCheckpointV1> {
  await reached(w.jobs, isReady);
  const after = await onWorkflow(w);
  const [first] = stops;
  const keys = how === 'review' ? stops.map(({ position }) => `command:review:${position.attempt}`) : Object.values(after.decision_requests!).map((entry) => `decision:${entry.consumed}`);
  assert.deepEqual(Object.entries(after.continuations!).map(([key, record]) => [key, record.action, record.route]), keys.map((key) => [key, 'rerun_review', 'workflow']));
  assert.deepEqual([rounds(after).length, (await jobOf(w)).iteration, await judged(w)], [rounds(first!).length + stops.length, iteration, reviewed]);
  assert.deepEqual([after.counters.edgeUses, await fixesOf(w)], [first!.counters.edgeUses, iteration === 1 ? [] : [1]]);
  // The reviewers of every new round began attempts of their own and are bound to their own results.
  const before = new Set(resultsOf(first!));
  assert.equal(resultsOf(after).filter((path) => !before.has(path)).length, stops.length * (reviewed[1] === 0 ? 1 : 2));
  return after;
}

// The run's workflow as another claim would have frozen it, its budget below what the run spent.
async function spent(w: World): Promise<void> {
  await restarted(w, async () => {
    const { payload } = await jsonOf<{ payload: WorkflowSnapshotV1 }>(w, SNAPSHOT_FILE);
    payload.workflow.limits.cost_usd = 0.000001;
    const digest = workflowSnapshotDigest(payload);
    const checkpoint = await checkpointOf(w);
    const requests = Object.values(checkpoint.decision_requests ?? {}).map((entry) => {
      const request = { ...entry.request, snapshot_digest: digest };
      return { ...entry, request: { ...request, id: requestId(request) } };
    });
    await writeFile(fileOf(w, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
    await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({
      ...checkpoint, snapshot_digest: digest, ...(requests.length === 0 ? {} : { decision_requests: Object.fromEntries(requests.map((entry) => [entry.request.id, entry])) }),
    }));
    w.frozen = await readFile(fileOf(w, SNAPSHOT_FILE));
  });
}

// Preloaded into every sf process: one character in the file for each write of the ledger. With
// SF_TEST_LEDGER_CUT, the process that first writes a settled entry kills itself right after that write.
// (test/support/fault.ts's ledger cut fires only inside a journal, which this settlement has none of.)
const COUNTED = `
  import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
  import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
  const { writeLedger } = JobStore.prototype;
  const cut = process.env.SF_TEST_LEDGER_CUT;
  JobStore.prototype.writeLedger = async function (...args) {
    await writeLedger.apply(this, args);
    appendFileSync(process.env.SF_TEST_LEDGER_WRITES, 'x');
    if (cut !== undefined && !existsSync(cut) && args[2].some((entry) => entry.settled !== null)) {
      writeFileSync(cut, '');
      process.kill(process.pid, 'SIGKILL');
    }
  };
`;
// The preload's environment, with the files it writes: the count, and the mark of its cut (cut: with one).
async function counted(cut = false): Promise<{ writes: string; mark: string; extra: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-writes-'));
  const [writes, mark] = [join(dir, 'ledger'), join(dir, 'cut')];
  await writeFile(writes, '');
  return { writes, mark, extra: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(COUNTED).replaceAll('\'', '%27')}`, SF_TEST_LEDGER_WRITES: writes, ...(cut ? { SF_TEST_LEDGER_CUT: mark } : {}) } };
}

describe('a settlement that resumes nothing', { concurrency: 8 }, () => {
  test('sf settle of a contested entry at review_churn: one write of the ledger, one event, the stop and the checkpoint as they were; Accept then takes its declared edge', TIMEOUT, async () => {
    const { writes, extra } = await counted();
    const w = await stopped('churn', { ...CHURNED, extra });
    await within(w, async () => {
      const [before, job, checkpoint, ledger] = [await readFile(writes, 'utf8'), await jobOf(w), await checkpointOf(w), await w.jobs.readLedger('app', T)];
      assert.match(await done(runCli(w.env, ['settle', 'app', T, 'R1', 'accept', 'Known.'])), /^state: needs_human$/m);
      const after = await w.jobs.readLedger('app', T);
      assert.deepEqual([(await readFile(writes, 'utf8')).length, await settlesOf(w), await jobOf(w), await checkpointOf(w)], [before.length + 1, ['R1'], job, checkpoint]);
      assert.deepEqual([after[0]!.status, after[0]!.settled?.note, after.slice(1)], ['accepted_risk', 'Known.', ledger.slice(1)]);
      await accept(w);
      await reached(w.jobs, isReady);
      const { decisions } = await onWorkflow(w);
      assert.deepEqual([await settlesOf(w), await fixesOf(w), decisions.applied.includes(`command:accept:${checkpoint.position.attempt}`)], [['R1'], [1], true]);
    });
  });

  for (const [index, setup] of [CHURNED, CHECK_FAILED].entries()) {
    test(`sf settle at ${setup.code}, the runner killed between the write of the ledger and the event: sf serve's restart records the one event and nothing else; another restart adds nothing`, TIMEOUT, async () => {
      const { writes, mark, extra } = await counted(true);
      const w = await stopped(`settle-cut-${index}`, { ...setup, extra });
      await within(w, async () => {
        const [job, checkpoint] = [await jobOf(w), await checkpointOf(w)];
        const work = async (): Promise<unknown[]> => [(await readFile(writes, 'utf8')).length, (await fakeLog(w.env)).length, await judged(w), await jobOf(w), await checkpointOf(w)];
        const [written, ...left] = await work() as [number, ...unknown[]];
        // The command's own runner is the one killed: whatever it answers.
        await runCli(w.env, ['settle', 'app', T, 'R1', 'accept', 'Known.']);
        await stop(w.served);
        assert.equal(await readFile(mark, 'utf8'), '', 'the runner was killed');
        assert.deepEqual([(await statuses(w))[0], await settlesOf(w)], ['R1:accepted_risk', []]);
        for (const pickup of ['first', 'second']) {
          await restarted(w);
          for (const deadline = Date.now() + 20_000; (await settlesOf(w)).length === 0;) {
            assert.ok(Date.now() < deadline, `the event is recorded by the ${pickup} pickup`);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          await quiet();
          assert.deepEqual([await settlesOf(w), await work()], [['R1'], [written + 1, ...left]], pickup);
        }
        const [event] = (await eventsOf(w)).filter(({ action }) => action === 'settle');
        assert.deepEqual([event!.ts, event!.iteration, event!.decision], [(await w.jobs.readLedger('app', T))[0]!.settled!.at, job.iteration, 'accept']);
        await accept(w);
        await reached(w.jobs, isReady);
        const { decisions } = await onWorkflow(w);
        assert.deepEqual([await settlesOf(w), decisions.applied.includes(`command:accept:${checkpoint.position.attempt}`)], [['R1'], true]);
      });
    });
  }

  test('sf settle of one contested entry to fix at the limit of the Fix rounds: recorded alone, no Fix', TIMEOUT, async () => {
    const w = await stopped('one-at-limit', {
      code: 'iteration_limit', turns: [FIRST, turn('hello reader', CONTESTED[0]!)], reviews: [verdict(item('README.md')), verdict(item('a.txt'))], extra: { SF_MAX_ITERATIONS: '1' },
    });
    await within(w, async () => {
      const [job, checkpoint] = [await jobOf(w), await checkpointOf(w)];
      await done(runCli(w.env, ['settle', 'app', T, 'R1', 'fix']));
      await quiet();
      assert.deepEqual([await jobOf(w), await checkpointOf(w), await settlesOf(w), await fixesOf(w), (await fakeLog(w.env)).length], [job, checkpoint, ['R1'], [1], 2]);
    });
  });
});

describe('the stop card with one tick at a limit', { concurrency: 8 }, () => {
  // ticked, other: the card's first finding and its second, by their numbers in the settled ledger. held:
  // the gate's token budget holds its next round too, whose stop the user then accepts.
  const LIMITS: Array<{ name: string; setup: Setup; ticked: string; other: string;reviewed: [number, number]; held?: true }> = [
    {
      name: 'the Fix rounds', ticked: 'R2', other: 'R3', reviewed: [3, 0],
      setup: { code: 'iteration_limit', turns: [FIRST, turn('hello reader', 'R1 | fixed | Done.'), turn('hallo', 'R2 | fixed | Done.'), PREPARED], reviews: [verdict(item('README.md')), verdict(item('a.txt'), item('b.txt')), CLEAN], extra: { SF_MAX_ITERATIONS: '1' } },
    },
    {
      name: 'the gate\'s rounds', ticked: 'R2', other: 'R3', reviewed: [3, 3],
      setup: {
        code: 'gate_rounds', turns: [FIRST, turn('hello reader', 'R1 | fixed | Done.'), turn('hallo', 'R2 | fixed | Done.'), PREPARED],
        reviews: [CLEAN, CLEAN, CLEAN], gates: [verdict(item('README.md')), verdict(item('a.txt'), item('b.txt')), CLEAN], extra: { SF_GATE_MAX_ROUNDS: '1' },
      },
    },
    {
      name: 'the gate\'s tokens, spent by its own run', ticked: 'R1', other: 'R2', reviewed: [2, 1], held: true,
      setup: { code: 'gate_budget', turns: [FIRST, turn('hallo', 'R1 | fixed | Done.'), PREPARED], reviews: [CLEAN, CLEAN], gates: [{ ...verdict(item('README.md'), item('guard.txt')), ...tokens(1400, 100) }], extra: { SF_GATE_MAX_TOKENS: '1000' } },
    },
    {
      name: 'the gate\'s tokens, the gate the only reviewer and held before its round', ticked: 'R1', other: 'R2', reviewed: [0, 1], held: true,
      setup: {
        code: 'gate_budget', alone: true, turns: [FIRST, turn('hello reader', ...CONTESTED), turn('hallo', 'R1 | fixed | Done.'), PREPARED],
        gates: [{ ...verdict(item('README.md'), item('guard.txt')), ...tokens(900, 100) }], extra: { SF_GATE_MAX_TOKENS: '1000' },
      },
    },
  ];
  for (const [index, { name, setup, ticked, other, reviewed, held }] of LIMITS.entries()) {
    test(`${name}: one Fix of the ticked finding, the other an accepted risk, and a fresh review`, TIMEOUT, async () => {
      const w = await stopped(`limit-${index}`, setup);
      await within(w, async () => {
        const [before, { iteration }, offer, turns] = [await checkpointOf(w), await jobOf(w), await offerOf(w), (await fakeLog(w.env)).length];
        assert.equal(offer.findings.length, 2);
        const answered = await tick(w, offer.findings[0]!.id);
        assert.deepEqual([answered.status, JSON.parse(answered.body)], [200, { ok: true, result: { state: 'working' } }], answered.body);
        if (held === true) {
          await reached(w.jobs, (job) => atStop('gate_budget')(job) && job.iteration === iteration + 1);
          await accept(w);
        }
        await reached(w.jobs, isReady);
        const after = await onWorkflow(w);
        assert.deepEqual([(await jobOf(w)).iteration, await settlesOf(w), (await fixesOf(w)).at(-1), (await fakeLog(w.env)).length], [iteration + 1, [offer.offer_id], iteration, turns + 2]);
        assert.deepEqual([Object.keys(after.continuations!)[0], rounds(after).length, after.counters.edgeUses], [`command:settle:${before.position.attempt}`, rounds(before).length + 1, before.counters.edgeUses]);
        assert.deepEqual(await judged(w), reviewed);
        assert.ok((await statuses(w)).includes(`${other}:accepted_risk`), (await statuses(w)).join());
        const fix = await readFile(join(w.jobs.iterationDir('app', T, iteration), 'fix.md'), 'utf8');
        assert.deepEqual([fix.includes(`[${ticked}, major]`), fix.includes(`[${other},`), fix.includes('Greet in German.')], [true, false, true], fix);
      });
    });
  }

  test('refused with nothing written while a result of the round is missing; whole again, it goes on', TIMEOUT, async () => {
    const w = await stopped('unproved', LIMITS[0]!.setup);
    await within(w, async () => {
      const [saved, result] = [await recorded(w), fileOf(w, resultsOf(await checkpointOf(w)).at(-1)!)];
      await rename(result, `${result}.away`);
      const refusal = await tick(w, 'R2');
      assert.equal(refusal.status, 409, refusal.body);
      assert.match(refusal.body, /a result of the review round changed or is missing/);
      assert.deepEqual(await recorded(w), saved);
      await rename(`${result}.away`, result);
      assert.equal((await tick(w, 'R2')).status, 200);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
    });
  });

  test('at the limit where a dispute\'s own settlement ended: the tick\'s Fix is a second settlement of the same round', TIMEOUT, async () => {
    const w = await stopped('after-dispute', {
      code: 'review_disputed', turns: [FIRST, turn('hello', CONTESTED[0]!), turn('hallo', 'R2 | fixed | Done.'), PREPARED],
      reviews: [verdict(item('README.md')), verdict(reopened('README.md', 'R1'), item('a.txt')), CLEAN], extra: { SF_MAX_ITERATIONS: '1' },
    });
    await within(w, async () => {
      const { position } = await checkpointOf(w);
      await done(runCli(w.env, ['settle', 'app', T, 'R1', 'accept']));
      await reached(w.jobs, atStop('iteration_limit'));
      const answered = await tick(w, 'R2');
      assert.equal(answered.status, 200, answered.body);
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual([Object.keys(after.continuations!).length, Object.keys(after.continuations!)[0], await fixesOf(w), await statuses(w)], [2, `command:settle:${position.attempt}`, [1, 2], ['R1:accepted_risk', 'R2:fixed']]);
    });
  });
});

describe('a new review by sf review', { concurrency: 8 }, () => {
  test('the gate off: one new round of the same iteration', TIMEOUT, async () => {
    const w = await stopped('plain', { code: 'review_failed', turns: [FIRST, PREPARED], reviews: [FAILED, CLEAN] });
    await within(w, async () => {
      const before = await checkpointOf(w);
      assert.match(await done(again(w)), /^state: awaiting_review\niteration: 1$/m);
      await newRounds(w, 'review', [before], [2, 0], 1);
      assert.deepEqual((await eventsOf(w)).flatMap((event) => ((event.state as { from?: string } | undefined)?.from === 'needs_human' ? [(event.state as { to: string }).to] : [])), ['awaiting_review']);
    });
  });

  test('the gate\'s verdict stored: both judge again, and the first round\'s usage is not charged again', TIMEOUT, async () => {
    const w = await stopped('both', REVIEW_FAILED);
    await within(w, async () => {
      const before = await checkpointOf(w);
      assert.equal(await gateOf(w), 'clean');
      await done(again(w));
      const { usage } = await newRounds(w, 'review', [before], [2, 2], 1);
      // One gate run and one Claude review more than at the stop; the Implementer's session reports one cost.
      assert.deepEqual([before, { usage }].map((at) => [at.usage.claude_usd.total.toFixed(4), at.usage.codex_tokens.total]), [['0.0123', 1100], ['0.0579', 2200]]);
    });
  });

  test('the review fails twice: each Retry is one round of its own', TIMEOUT, async () => {
    const w = await stopped('twice', { ...REVIEW_FAILED, reviews: [FAILED, FAILED, CLEAN], gates: [CLEAN, CLEAN, CLEAN] });
    await within(w, async () => {
      const first = await checkpointOf(w);
      await done(again(w));
      await reached(w.jobs, atStop('review_failed'));
      const second = await onWorkflow(w);
      await done(again(w));
      await newRounds(w, 'review', [first, second], [3, 3], 1);
    });
  });

  test('over the frozen budget: refused, the job\'s files unchanged', TIMEOUT, async () => {
    const w = await stopped('review-spent', REVIEW_FAILED);
    await within(w, async () => {
      await spent(w);
      const saved = await recorded(w);
      const refusal = await again(w);
      assert.equal(refusal.code, 1, refusal.stdout);
      assert.match(refusal.stderr, /cost/);
      await quiet();
      assert.deepEqual([await recorded(w), await judged(w), await gateOf(w)], [saved, [1, 1], 'clean']);
    });
  });
});

describe('a new review by the answer rerun_review', { concurrency: 8 }, () => {
  for (const [index, [name, setup, reviewed]] of ([
    ['a dispute with both verdicts stored', { ...DISPUTED, gates: [CLEAN, CLEAN, CLEAN] }, [3, 3]],
    ['a dispute without the gate', DISPUTED, [3, 0]],
    ['an escalation', ESCALATED, [2, 0]],
  ] as Array<[string, Setup, [number, number]]>).entries()) {
    test(`${name}: one new round of the same iteration, the ledger as it was`, TIMEOUT, async () => {
      const w = await stopped(`answer-${index}`, setup);
      await within(w, async () => {
        const [before, ledger] = [await checkpointOf(w), await w.jobs.readLedger('app', T)];
        await done(rerun(w));
        await newRounds(w, 'decision', [before], reviewed, 2);
        assert.deepEqual([await w.jobs.readLedger('app', T), await settlesOf(w)], [ledger, []]);
      });
    });
  }

  test('a dispute, the gate the only reviewer and its tokens spent: the round stops at gate_budget, and Accept makes the job ready', TIMEOUT, async () => {
    const w = await stopped('held', {
      code: 'decision_requested', bound: true, alone: true, turns: [FIRST, turn('hello', CONTESTED[0]!), PREPARED],
      gates: [{ ...verdict(item('README.md')), ...tokens(40, 10) }, { ...verdict(reopened('README.md', 'R1')), ...tokens(945, 5) }], extra: { SF_GATE_MAX_TOKENS: '1000' },
    });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await done(rerun(w));
      const job = await reached(w.jobs, atStop('gate_budget'));
      const checkpoint = await onWorkflow(w);
      assert.deepEqual([job.iteration, rounds(checkpoint).length, rounds(checkpoint).at(-1)![1].disposition], [2, rounds(before).length + 1, 'completed']);
      await accept(w);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.equal((await codexLog(w.env)).length, 2);
    });
  });

  test('over the frozen budget: refused and not recorded, the job at the budget\'s own stop', TIMEOUT, async () => {
    const w = await stopped('answer-spent', DISPUTED);
    await within(w, async () => {
      await spent(w);
      const refusal = await rerun(w);
      assert.equal(refusal.code, 1, refusal.stdout);
      assert.match(refusal.stderr, /cost limit reached/);
      const checkpoint = await onWorkflow(w);
      const [entry] = Object.values(checkpoint.decision_requests!);
      assert.deepEqual([(await jobOf(w)).error?.code, entry!.resolutions, entry!.consumed, checkpoint.continuations, await judged(w)], ['workflow_cost_cap', [], null, undefined, [2, 0]]);
    });
  });

  test('a corrected answer brings no follow-up where no review edge is declared: the job keeps its stop, the correction is listed for the user, and Retry review goes on', TIMEOUT, async () => {
    const w = await stopped('follow-up', { ...ESCALATED, turns: [...ESCALATED.turns.slice(0, 2), turn('hallo', 'R1 | fixed | Done.', 'R2 | fixed | Done.'), PREPARED], reviews: [ESCALATED.reviews![0]!, FAILED, CLEAN] });
    await within(w, async () => {
      const request = await requestOf(w);
      const answer = async (choice: string): Promise<string> => done(runCli(w.env, ['decision', 'resolve', 'app', T, request, (await checkpointOf(w)).decision_requests![request]!.head ?? 'none', 'settle_findings', JSON.stringify(['R1', 'R2'].map((id) => ({ id, choice }))), 'As agreed.']));
      await answer('must_fix');
      await reached(w.jobs, atStop('review_failed'));
      const { continuations } = await checkpointOf(w);
      await answer('accept_risk');
      const { decision_requests: requests, ...checkpoint } = await checkpointOf(w);
      assert.deepEqual([(await jobOf(w)).error?.code, Object.keys(requests!), checkpoint.continuations], ['review_failed', [request], continuations]);
      assert.match(await done(runCli(w.env, ['decision', 'list', 'app', T])), new RegExp(`^Manual follow-up required: correction ${requests![request]!.resolutions.at(-1)!.id}$`, 'm'));
      await done(again(w));
      await reached(w.jobs, isReady);
      await onWorkflow(w);
    });
  });
});

const FAULT = `--import=${new URL('./support/fault.js', import.meta.url).href}`;

describe('a new review cut off', { concurrency: 8 }, () => {
  // The staging, the decision's application, the round's attempt and join, each verdict removed (an
  // answer's alone), the state change, its event, sf review's launch and the finalization. Each cut after the
  // first hits the pickup of the one before. LAST: the last effect in the journal at a cut that leaves
  // every effect marked and the continuation open. An answer's journal ends with the event, its round starts
  // outside it; sf review's launches the round after the event, so it is cut both before that launch is
  // recorded (effect:event) and once it is proved (effect:launch).
  const LAST: Record<string, [string, string]> = { 'effect:event': ['event', 'state/awaiting_review/1'], 'effect:launch': ['launch', 'review'] };
  const BOTH: Setup = { ...DISPUTED, gates: [CLEAN, CLEAN, CLEAN] };
  for (const [index, [how, at, setup, writers, reviewed]] of ([
    ['review', 'a failed review', REVIEW_FAILED, ['intent:review', 'apply:review', 'attempt', 'join', 'write:awaiting_review', 'final'], [2, 2]],
    ['decision', 'a dispute', BOTH, ['intent:decision', 'apply:decision', 'attempt', 'join', 'write:awaiting_review', 'final'], [3, 3]],
    ['decision', 'a dispute', BOTH, ['effect:review_reset', 'effect:review_reset'], [3, 3]],
    ['decision', 'an escalation', ESCALATED, ['intent:decision', 'apply:decision', 'attempt', 'join', 'write:awaiting_review', 'final'], [2, 0]],
    ['review', 'a failed review', REVIEW_FAILED, ['effect:event', 'final'], [2, 2]],
    ['review', 'a failed review', REVIEW_FAILED, ['effect:launch', 'final'], [2, 2]],
    ['decision', 'a dispute', BOTH, ['effect:event', 'final'], [3, 3]],
    ['decision', 'an escalation', ESCALATED, ['effect:event', 'final'], [2, 0]],
  ] as Array<['review' | 'decision', string, Setup, string[], [number, number]]>).entries()) {
    test(`${how === 'review' ? 'sf review' : 'the answer'} at ${at}, the runner killed right after ${writers.join(', then ')}: one continuation and one new round; another restart adds nothing`, TIMEOUT, async () => {
      const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
      const w = await stopped(`cut-${index}`, { ...setup, extra: { ...setup.extra, NODE_OPTIONS: FAULT, SF_TEST_FAULT: writers.join(','), SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_MODE: 'kill' } });
      await within(w, async () => {
        const before = await checkpointOf(w);
        // The command's own runner is the one killed: whatever it answers.
        await (how === 'review' ? again(w) : rerun(w));
        for (const [cut, writer] of writers.entries()) {
          for (const deadline = Date.now() + 25_000; (await readFile(mark, 'utf8').catch(() => '')).split('\n').length < cut + 2;) {
            assert.ok(Date.now() < deadline, `the runner was killed at ${writer}: ${JSON.stringify({ state: (await jobOf(w)).state, error: (await jobOf(w)).error })}`);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          await stop(w.served);
          if (LAST[writer] !== undefined) {
            // The round is published and every effect recorded has its proof, while the one continuation is still open.
            const records = Object.values((await checkpointOf(w)).continuations!);
            assert.deepEqual([(await jobOf(w)).state, records.map((record) => record.continued_at)], ['awaiting_review', [null]]);
            const { effects } = records[0]!.intent!;
            assert.deepEqual([effects.filter((effect) => !effect.done), effects.at(-1)!.kind, effects.at(-1)!.selector], [[], ...LAST[writer]]);
          }
          w.served = await serve(w.env);
        }
        await newRounds(w, how, [before], reviewed, setup === REVIEW_FAILED ? 1 : 2);
        // The ready job's own last records (its decision row) follow its state.
        await quiet();
        const [saved, turns] = [await carried(w), (await fakeLog(w.env)).length];
        await restarted(w);
        await quiet();
        assert.deepEqual([await carried(w), await judged(w), (await fakeLog(w.env)).length], [saved, reviewed, turns], 'another restart adds nothing');
      });
    });
  }
});
