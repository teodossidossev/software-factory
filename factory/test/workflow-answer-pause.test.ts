// A command of the user while the turn of their answer runs, on the workflow engine, with the real sf
// serve, runner and CLI and the fake Claude: a message at a stop, a dispute settled with sf settle and
// a decision answered with sf decision resolve. The continuation that sent the turn is closed at the
// provider's first answer (src/execution/implementer-adapter.ts), so the job can be paused, and
// resumed, while the turn goes on; before that answer the pause is refused. Then a runner killed right
// after the close, a provider whose only answer is an error, and a close that fails. Each job stops at
// two contested findings the review reopened.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { killGroup } from './support/children.js';
import { call, type Env, fakeLog, newEnv, newRepo, putTask, reviewScript, runCli, runnerPids, script, serve, type Served, stop } from './support/harness.js';
import { CLEAN, mrText, until } from './support/pause.js';

const TIMEOUT = { timeout: 120_000 };
const WAIT_MS = 60_000;
const T = 'S-1';
const MESSAGE = 'Greet the reader by name.';
type Fields = Record<string, unknown>;

const item = (path: string, extra: Fields = {}): Fields => ({ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity: 'major', ...extra });
const fix = (...items: Fields[]): Fields => ({ output: { verdict: 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const REVIEWS = [
  fix(item('README.md'), item('guard.txt')),
  fix(...[['README.md', 'R1'], ['guard.txt', 'R2']].map(([path, id]) => item(path!, { problem: `${path} still greets anyone.`, reopens: id }))),
  { output: CLEAN },
];
const DISPUTE = [
  { write: { 'README.md': 'hello world\n', 'guard.txt': 'guard\n' }, text: 'Report of iteration 1' },
  { write: { 'a.txt': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |\n| R2 | contested | The guard is at guard.txt:1 |' },
];
const FIXED = { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |\n| R2 | fixed | Checked now. |' };
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): Greet the reader`) }, text: 'prepared' };
// The turn of the answer: one that answered and still works, one that has not answered yet.
const WORKING = { hangTool: {} };
const SILENT = { ...FIXED, startFile: 'turn-started', waitFile: 'turn-release' };

const BOUND = [
  'schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
  '    disputes: { category_handler: reviewer_dispute, mode: human, rule_version: v1, actions: { settle_findings: settle_findings, rerun_review: rerun_review } }', '',
].join('\n');
// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

interface World { env: Env; jobs: JobStore; served: Served }

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const fileOf = (w: World, name: string): string => join(w.jobs.dir('app', T), name);
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(fileOf(w, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const recorded = (w: World): Promise<string[]> => Promise.all(['job.json', CHECKPOINT_FILE, 'events.jsonl', 'ledger.json'].map((name) => readFile(fileOf(w, name), 'utf8')));
const atStop = (code: string) => (job: Job): boolean => job.state === 'needs_human' && job.error?.code === code;
const reached = (w: World, what: string, done: (job: Job) => boolean): Promise<void> => until(what, async () => done(await jobOf(w)), WAIT_MS);

async function cli(w: World, ...args: string[]): Promise<string> {
  const done = await runCli(w.env, args);
  assert.equal(done.code, 0, `sf ${args.join(' ')}: ${done.stdout}${done.stderr}`);
  return done.stdout;
}

// The three answers: how the user gives each one at its stop, how its turn's prompt is told, and what
// refuses a command meanwhile.
interface Answer { stop: string; overlay?: string; give: (w: World) => Promise<void>; sent: (prompt: string) => boolean; refusal: RegExp }
const UNRECONCILED = /A command of this job is not carried out yet: its runner reconciles it first, then takes the next command\. Only Abort and Reset change the job meanwhile\./;
const isFix = (prompt: string): boolean => prompt.startsWith(`/implement .software-factory/${T}.md Fix 2`);
const ANSWERS: Record<'message' | 'settle' | 'decision', Answer> = {
  message: { stop: 'review_disputed', give: async (w) => void (await cli(w, 'say', 'app', T, MESSAGE)), sent: (prompt) => prompt.includes(MESSAGE), refusal: UNRECONCILED },
  settle: {
    stop: 'review_disputed', sent: isFix, refusal: UNRECONCILED,
    give: async (w) => {
      await cli(w, 'settle', 'app', T, 'R1', 'fix');
      await cli(w, 'settle', 'app', T, 'R2', 'fix');
    },
  },
  decision: {
    stop: 'decision_requested', overlay: BOUND, sent: isFix, refusal: new RegExp(`A decision is pending: sf decision list app ${T}`),
    give: async (w) => {
      const request = /request ([0-9a-f]{64}) /.exec(await cli(w, 'decision', 'list', 'app', T))?.[1];
      assert.ok(request !== undefined);
      await cli(w, 'decision', 'resolve', 'app', T, request, 'none', 'settle_findings', JSON.stringify(['R1', 'R2'].map((id) => ({ id, choice: 'must_fix' }))), 'As agreed.');
    },
  },
};
const KINDS = Object.keys(ANSWERS) as Array<keyof typeof ANSWERS>;

// A job at its dispute's stop with the answer given, turns the ones from the answer's on; then body,
// and sf serve stopped.
async function answeredJob(name: string, answer: Answer, turns: unknown[], body: (w: World) => Promise<void>): Promise<void> {
  const env = await newEnv(`answer-${name}`, { SF_REVIEW: 'on' });
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  const repo = await newRepo(env, `answer-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  if (answer.overlay !== undefined) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), answer.overlay);
  }
  await putTask(env, repo, T, 'Greet the reader');
  await script(env, [...DISPUTE, ...turns]);
  await reviewScript(env, REVIEWS);
  const w: World = { env, jobs: new JobStore(env.state), served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await reached(w, `the stop ${answer.stop}`, atStop(answer.stop));
    await answer.give(w);
    await body(w);
  } finally {
    await stop(w.served);
  }
}

// The one continuation of the answer.
async function continuationOf(w: World): Promise<ContinuationRecord> {
  const records = Object.values((await checkpointOf(w)).continuations ?? {});
  assert.equal(records.length, 1, 'one continuation');
  return records[0]!;
}

// Waits until the continuation is closed, which leaves nothing of it, or of the decision's request, open.
async function closed(w: World): Promise<void> {
  await until('the continuation to be closed', async () => (await continuationOf(w)).continued_at !== null, WAIT_MS);
  const { decision_requests: requests } = await checkpointOf(w);
  assert.deepEqual([(await continuationOf(w)).intent!.effects.filter((effect) => !effect.done), Object.values(requests ?? {}).filter((entry) => !entry.continued)], [[], []]);
}

// The job's turn still runs: the answer's own, with no result.
async function stillWorking(w: World): Promise<void> {
  assert.deepEqual([(await jobOf(w)).state, (await fakeLog(w.env)).length, existsSync(fileOf(w, 'implementer.active.json'))], ['working', 3, true]);
}

// The job done on its frozen workflow, the answer's prompt sent once: the turns of the dispute, the
// answer's, more of them after it and the MR text's, every one in the Implementer's session.
async function ready(w: World, answer: Answer, more: number): Promise<void> {
  await reached(w, 'the job to be ready', (job) => job.state === 'ready_for_human_review');
  const [job, checkpoint] = [await jobOf(w), await checkpointOf(w)];
  assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined]);
  await closed(w);
  const runs = await fakeLog(w.env);
  assert.deepEqual([runs.length, runs.filter((run) => answer.sent(run.prompt)).length, new Set(runs.map((run) => run.sessionId)).size], [4 + more, 1, 1], JSON.stringify(runs.map((run) => run.prompt.slice(0, 200))));
}

// The runner of the turn still running killed, and sf serve stopped.
async function killRunner(w: World): Promise<void> {
  await stillWorking(w);
  const pids = await runnerPids(w.env.state);
  assert.equal(pids.length, 1);
  assert.ok(await killGroup(pids[0]!));
  await stop(w.served);
}

describe('a job whose turn carries out an answer', { concurrency: 4 }, () => {
  for (const kind of KINDS) {
    const answer = ANSWERS[kind];
    test(`${kind}: the provider answered and still works: the continuation is closed, sf pause pauses the job at its turn, and sf resume goes on in the same session, nothing sent again`, TIMEOUT, () => answeredJob(`pause-${kind}`, answer, [WORKING, FIXED, PREPARED], async (w) => {
      await closed(w);
      await stillWorking(w);
      await cli(w, 'pause', 'app', T);
      const { state, paused } = await jobOf(w);
      assert.deepEqual([state, paused?.from, paused?.step], ['paused', 'working', 'turn']);
      await cli(w, 'resume', 'app', T);
      await ready(w, answer, 1);
    }));

    test(`${kind}: the provider has not answered: sf pause is refused and changes nothing; the turn then goes on to the end`, TIMEOUT, () => answeredJob(`silent-${kind}`, answer, [SILENT, PREPARED], async (w) => {
      await until('the turn to start', async () => existsSync(join(w.env.home, SILENT.startFile)), WAIT_MS);
      const before = await recorded(w);
      const refused = await runCli(w.env, ['pause', 'app', T]);
      assert.equal(refused.code, 1, refused.stdout);
      assert.match(refused.stderr, answer.refusal);
      assert.deepEqual(await recorded(w), before);
      assert.equal((await continuationOf(w)).continued_at, null);
      await writeFile(join(w.env.home, SILENT.waitFile), '');
      await ready(w, answer, 0);
    }));

    test(`${kind}: the runner killed once the continuation is closed, its turn still running: sf serve's restart goes on once, nothing sent again`, TIMEOUT, () => answeredJob(`killed-${kind}`, answer, [WORKING, FIXED, PREPARED], async (w) => {
      await closed(w);
      await killRunner(w);
      w.served = await serve(w.env);
      await ready(w, answer, 1);
    }));

    // The stop of a Fix that never reached the provider closes its continuation as the runner ends
    // (launchEnded, src/execution/continuation-effects.ts); a message has no such proof.
    test(`${kind}: a provider whose only answer is an error: the job stops with sandbox_unavailable, the continuation ${kind === 'message' ? 'still open' : 'closed by that stop'}`, TIMEOUT, () => answeredJob(`error-${kind}`, answer, [{ startupFailure: 'The sandbox could not start.' }], async (w) => {
      await reached(w, 'the stop', atStop('sandbox_unavailable'));
      await until('the runner to end', async () => (await runnerPids(w.env.state)).length === 0, WAIT_MS);
      assert.equal(atStop('sandbox_unavailable')(await jobOf(w)), true);
      await (kind === 'message' ? continuationOf(w).then((record) => assert.equal(record.continued_at, null)) : closed(w));
    }));
  }

  test('a close that fails (the checkpoint unreadable) is logged once and changes nothing: the continuation stays open until the gate closes it at the turn\'s end', TIMEOUT, () => answeredJob('unread', ANSWERS.message, [{ ...SILENT, hangTool: { endAfterMs: 8_000 } }, PREPARED], async (w) => {
    await until('the turn to start', async () => existsSync(join(w.env.home, SILENT.startFile)), WAIT_MS);
    const failures = async (): Promise<number> => (await readFile(fileOf(w, 'runner.log'), 'utf8')).split('\n').filter((line) => line.startsWith('FactoryError: Workflow recovery data is missing or invalid.')).length;
    const before = await failures();
    await chmod(fileOf(w, CHECKPOINT_FILE), 0o000);
    try {
      await writeFile(join(w.env.home, SILENT.waitFile), '');
      await until('the failure to be logged', async () => (await failures()) > before);
    } finally {
      await chmod(fileOf(w, CHECKPOINT_FILE), 0o600);
    }
    await stillWorking(w);
    assert.equal((await continuationOf(w)).continued_at, null);
    await ready(w, ANSWERS.message, 0);
    assert.equal((await failures()) - before, 1);
  }));
});
