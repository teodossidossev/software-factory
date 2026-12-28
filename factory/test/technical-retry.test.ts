// The factory's own attempt at a stop of a technical failure (src/technical-retry.ts): the stops that
// get one and their commands, who gets none, the count over a job's log, the look of sf serve with a
// test clock, the words in the Stream, sf watch and the card, the Goals reader, and whole stops
// through the real sf serve and runner with the fake Claude Code.
import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { GO_ON_MESSAGE } from '../src/execution/agent-holds.js';
import { LOGIN_EXHAUSTED_MESSAGE } from '../src/execution/implementer-adapter.js';
import { AUTH_REFRESH_INSTRUCTION, STEP_AUTH_INSTRUCTION } from '../src/execution/workflow-agent-launch.js';
import { atPreparationStop, NO_TEST_COMMAND } from '../src/execution/workflow-dispatch-pickup.js';
import { GoalsRecords } from '../src/goals-records.js';
import type { EventRecord } from '../src/job-events.js';
import { lineEntries, streamContext } from '../src/job-stream.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';
import { ownStepUnstarted } from '../src/own-step-result.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { STOPS } from '../src/stops.js';
import { retriedNotifier, retryCommand, type RetryCommand, RETRIED_STOPS, RETRY_AFTER_MS, technicalRetryLook, technicalRetryNote } from '../src/technical-retry.js';
import { markerPath } from '../src/update.js';
import { formatEvent, technicalRetryText } from '../src/watch.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { eventsOf, exists, until } from './support/gate.js';
import { call, dashboardUrlOf, type Env, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, type Served, stop, waitFor } from './support/harness.js';

process.env.TZ = 'UTC';
const START = Date.parse('2026-12-23T14:00:00.000Z');
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
const FLOOR_RETRY = 'The tests did not run on the reviewed change. Run the checks again with sf retry, or abort the job.';
const FLOOR_TELL = 'The tests did not run on the reviewed change. Tell the Implementer what to do, or abort the job.';
// The stop of a workspace without a test command as job records with a longer sentence hold it, with either advice.
const SAVED_NO_TEST_COMMAND = ['.', ', or roll the workspace back to classic.'].map((end) =>
  `The workspace has no test command, so the required tests check cannot be met on the workflow engine. Add a test_command to the workspace and run sf retry${end}`);
const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

type RetryRow = Extract<EventRecord, { type: 'technical_retry' }>;

// A workflow job on real files with a clock of the test's own; its commands are the test's.
class World {
  minute = 0;
  readonly sent: Array<{ code: string | undefined; from: JobState | null; lines: string[] | undefined }> = [];
  readonly commands: string[] = [];
  refreshes = 0;
  // What a command does; by default it moves the job on, as the button's does.
  answer: (command: RetryCommand) => Promise<unknown> = (command) => this.move(command === 'go_on' ? 'working' : command === 'retry' ? 'preparing_mr' : 'awaiting_review');
  // What a notification waits for before it is sent.
  sending: Promise<void> = Promise.resolve();
  readonly jobs: JobStore;
  readonly notify: ReturnType<typeof retriedNotifier>['notify'];
  readonly settled: () => Promise<void>;
  look!: () => Promise<void>;
  close!: () => Promise<void>;

  constructor(readonly root: string) {
    this.jobs = new JobStore(root);
    ({ notify: this.notify, settled: this.settled } = this.notifier());
    this.restart();
  }

  readonly #clock = (): Date => new Date(START + this.minute * 60_000);
  readonly #send = async (job: Job, from: JobState | null, lines?: string[]): Promise<void> => {
    await this.sending;
    this.sent.push({ code: job.error?.code, from, lines });
  };

  notifier(): ReturnType<typeof retriedNotifier> {
    return retriedNotifier(this.#send, this.jobs, { stateDir: this.root } as Config, this.#clock);
  }

  // A new sf serve looks from now on.
  restart(answerMs?: number): void {
    ({ look: this.look, close: this.close } = this.#service(answerMs));
  }

  #service(answerMs = 200): ReturnType<typeof technicalRetryLook> {
    const give = async (command: RetryCommand, said: string): Promise<never> => {
      // The row stands in the log before the command.
      assert.equal((await this.rows()).at(-1)?.outcome, 'started');
      this.commands.push(said);
      return (await this.answer(command)) as never;
    };
    return technicalRetryLook({
      jobs: this.jobs, config: { stateDir: this.root } as Config, notify: this.#send, refresh: () => void (this.refreshes += 1), clock: this.#clock, answerMs,
      execution: { say: (_workspace, _ticket, message) => give('go_on', `say ${message}`), retryMr: () => give('retry', 'retry'), retryReview: () => give('review', 'review') },
    });
  }

  async job(): Promise<Job> {
    return (await this.jobs.read('app', 'T-1'))!;
  }

  // A state change as Core.transition writes one: job.json, then its row.
  async move(to: JobState, error?: { code: string; message: string }): Promise<Job> {
    const { error: _old, ...job } = await this.job();
    const ts = this.#clock().toISOString();
    const next = { ...job, state: to, updated_at: ts, ...(error === undefined ? {} : { error }) } as Job;
    await this.jobs.write(next);
    await this.jobs.appendEvent('app', 'T-1', { ts, iteration: job.iteration, state: { from: job.state, to, ...(error === undefined ? {} : { error }) } } as EventRecord);
    return next;
  }

  // The job stops at the minute and its notifier hears of it.
  async stops(minute: number, code = 'session_failed', message = 'It broke.', lines?: string[]): Promise<Job> {
    this.minute = minute;
    const from = (await this.job()).state;
    const job = await this.move('needs_human', { code, message });
    await this.notify(job, from, lines);
    return job;
  }

  async looks(minute: number): Promise<void> {
    this.minute = minute;
    await this.look();
  }

  async rows(): Promise<RetryRow[]> {
    const text = await readFile(this.jobs.eventsPath('app', 'T-1'), 'utf8');
    return text.split('\n').filter((line) => line.includes('"technical_retry"')).map((line) => JSON.parse(line) as RetryRow);
  }

  async outcomes(): Promise<string[]> {
    return (await this.rows()).map((row) => row.outcome);
  }
}

// A job in state from, its workflow with the number given (none: undefined).
async function world(retries?: number, from: JobState = 'working', extra: Partial<Job> = {}): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-technical-retry-'));
  roots.push(root);
  const w = new World(root);
  await w.jobs.write({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: from, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: at(-60), updated_at: at(-60), mr: null, engine: 'workflow', ...extra,
  } as unknown as Job);
  await w.jobs.appendEvent('app', 'T-1', { ts: at(-60), iteration: 1, state: { from: null, to: from } } as EventRecord);
  const { workflow } = buildWorkflow('mini', JSON.stringify({
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null, ...(retries === undefined ? {} : { technical_failure_retries: retries }) },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { fix: { executor: 'claude', handler: 'fix' } } },
    flow: { id: 'job', kind: 'sequential', children: [{ id: 'fix', executor: 'claude', action: 'fix' }] }, transitions: [],
  }));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(w.jobs.dir('app', 'T-1'), Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  return w;
}

test('retryCommand: every code and alias of STOPS, and workflow_floor_unmet: the listed ones alone, each with its own command; none at a usage limit, an exhausted login or a floor that asks for an instruction', () => {
  const commandOf = (code: string, message = 'It broke.'): RetryCommand | undefined => retryCommand({ state: 'needs_human', error: { code, message } }, new Date(START));
  const listed: Record<string, RetryCommand> = {
    session_failed: 'go_on', turn_failed: 'go_on', workflow_auth_refresh_required: 'go_on',
    tests_unavailable: 'retry', e2e_unavailable: 'retry', fetch_failed: 'retry', last_review_failed: 'retry', dashboard_screenshots_missing: 'retry', own_step_failed: 'retry', review_failed: 'review',
  };
  const codes = Object.entries(STOPS).flatMap(([code, row]) => [code, ...row.aliases]);
  assert.ok(codes.length > 40 && Object.keys(listed).every((code) => codes.includes(code)));
  assert.deepEqual(Object.fromEntries(codes.flatMap((code) => (commandOf(code) === undefined ? [] : [[code, commandOf(code)]]))), listed);
  assert.deepEqual(RETRIED_STOPS, { ...listed, workflow_floor_unmet: 'retry' });
  assert.deepEqual([commandOf('workflow_floor_unmet', FLOOR_RETRY), commandOf('workflow_floor_unmet', FLOOR_TELL), commandOf('a_new_stop'), commandOf('toString')], ['retry', undefined, undefined, undefined]);
  for (const code of Object.keys(RETRIED_STOPS)) {
    assert.equal(commandOf(code, "You've hit your session limit · resets 11:30pm (Europe/Sofia)"), undefined, code);
    assert.equal(commandOf(code, LOGIN_EXHAUSTED_MESSAGE), undefined, code);
  }
  // Before the first change the sign-in takes no message, and a sandbox that does not start gets no attempt.
  assert.deepEqual([commandOf('workflow_auth_refresh_required', STEP_AUTH_INSTRUCTION), commandOf('workflow_auth_refresh_required', AUTH_REFRESH_INSTRUCTION), commandOf('sandbox_unavailable')], ['retry', 'go_on', undefined]);
  // Only a job at its stop.
  assert.deepEqual([retryCommand({ state: 'working', error: { code: 'session_failed', message: 'x' } }, new Date(START)), retryCommand({ state: 'needs_human' }, new Date(START))], [undefined, undefined]);
});

test('the stop of a workspace without a test command, also in the longer sentence of a saved record: atPreparationStop takes its Retry and retryCommand gives none; any other tests_unavailable the other way round', () => {
  const routesOf = (message: string, state: JobState = 'needs_human', code = 'tests_unavailable'): unknown[] => {
    const job = { state, error: { code, message } } as Job;
    return [atPreparationStop(job), retryCommand(job, new Date(START))];
  };
  assert.ok(!SAVED_NO_TEST_COMMAND.includes(NO_TEST_COMMAND));
  for (const message of [NO_TEST_COMMAND, ...SAVED_NO_TEST_COMMAND]) {
    assert.deepEqual(routesOf(message), [true, undefined], message);
    // The message alone is no such stop: another state or code keeps its own answer.
    assert.deepEqual([routesOf(message, 'working'), routesOf(message, 'needs_human', 'e2e_unavailable')[0]], [[false, undefined], false], message);
  }
  for (const message of ['bwrap is not installed.', 'The workspace has no test command.', `The run failed: ${NO_TEST_COMMAND}`]) {
    assert.deepEqual(routesOf(message), [false, 'retry'], message);
  }
});

test('the wrapper plans the attempt five minutes after the stop and holds the notification back; a second call, in this process or another, adds no row; every other stop and state is sent as given', async () => {
  const w = await world();
  const job = await w.stops(1, 'session_failed', 'It broke.', ['a line']);
  const planned = { ts: at(1), iteration: 1, type: 'technical_retry', stop: at(1), command: 'go_on', outcome: 'planned', at: at(6) };
  assert.deepEqual([await w.rows(), w.sent], [[planned], []]);
  assert.equal(RETRY_AFTER_MS, 5 * 60_000);
  await Promise.all([w.notify(job, 'working'), w.notify(job, 'needs_human'), w.notifier().notify(job, 'working')]);
  assert.deepEqual([await w.rows(), w.sent], [[planned], []]);
  // Two calls at once make one row.
  const both = await world();
  both.minute = 1;
  const stopped = await both.move('needs_human', { code: 'fetch_failed', message: 'No network.' });
  // From a working job: the phase is the state it came from, whatever the code.
  await Promise.all([both.notify(stopped, 'working'), both.notify(stopped, 'working')]);
  assert.deepEqual([(await both.rows()).map((row) => [row.command, row.outcome]), both.sent], [[['retry', 'planned']], []]);
  // A stop off the list and a job that moved on.
  await w.move('working');
  await w.stops(2, 'max_turns', 'Too long.', ['kept']);
  await w.notify(await w.move('ready_for_human_review'), 'preparing_mr', ['title']);
  assert.deepEqual([(await w.rows()).length, w.sent], [1, [{ code: 'max_turns', from: 'working', lines: ['kept'] }, { code: undefined, from: 'preparing_mr', lines: ['title'] }]]);
});

test('a workspace without a test command: no row, no attempt, and the notification at once; any other tests_unavailable keeps its attempt', async () => {
  for (const message of [NO_TEST_COMMAND, ...SAVED_NO_TEST_COMMAND]) {
    const w = await world(1, 'preparing_mr');
    await w.stops(1, 'tests_unavailable', message, ['kept']);
    assert.deepEqual([await w.rows(), w.sent], [[], [{ code: 'tests_unavailable', from: 'preparing_mr', lines: ['kept'] }]], message);
    await w.looks(30);
    assert.deepEqual([w.commands, await w.rows(), w.sent.length], [[], [], 1], message);
  }
  const other = await world(1, 'preparing_mr');
  await other.stops(1, 'tests_unavailable', 'the command was not found (exit 127).');
  assert.deepEqual([(await other.rows()).map((row) => [row.command, row.outcome]), other.sent], [[['retry', 'planned']], []]);
});

test('no attempt, and the notification as given: old-run markers, an unreadable snapshot, checkpoint or log, a row that cannot be written, a stop from another state, and the number 0', async () => {
  const asBefore = async (what: string, w: World): Promise<void> => {
    await w.stops(1, 'session_failed', 'It broke.', ['kept']);
    assert.deepEqual([w.sent, (await readFile(w.jobs.eventsPath('app', 'T-1'), 'utf8')).includes('technical_retry')], [[{ code: 'session_failed', from: w.sent[0]?.from, lines: ['kept'] }], false], what);
    await w.looks(30);
    assert.deepEqual([w.commands, w.sent.length], [[], 1], what);
  };
  await asBefore('the old engine', await world(1, 'working', { engine: 'classic' }));
  await asBefore('a run moved to the old engine', await world(1, 'working', { workflow_superseded: 'quick_fix' }));
  await asBefore('the number 0', await world(0));
  await asBefore('a stop from a pause', await world(1, 'paused'));
  await asBefore('a stop from a usage limit', await world(1, 'waiting_limit'));
  await asBefore('a stop from ready', await world(1, 'ready_for_human_review'));
  const broken = async (what: string, change: (w: World, dir: string) => Promise<unknown>): Promise<void> => {
    const w = await world();
    await change(w, w.jobs.dir('app', 'T-1'));
    await asBefore(what, w);
  };
  await broken('no snapshot', (_w, dir) => rm(join(dir, SNAPSHOT_FILE)));
  await broken('a changed snapshot', async (_w, dir) => writeFile(join(dir, SNAPSHOT_FILE), (await readFile(join(dir, SNAPSHOT_FILE), 'utf8')).replace('"id": "job"', '"id": "jab"')));
  await broken('an unreadable checkpoint', (_w, dir) => writeFile(join(dir, CHECKPOINT_FILE), '{ torn'));
  await broken('a torn line in the log', (w) => appendFile(w.jobs.eventsPath('app', 'T-1'), '{"ts":"2026-12\n'));
  await broken('a malformed state change', (w) => appendFile(w.jobs.eventsPath('app', 'T-1'), '{"ts":"soon","iteration":1,"state":{"from":"working","to":"needs_human"}}\n'));
  // The row cannot be written: told as before, also at the next call.
  const w = await world();
  w.jobs.appendEvent = ((append) => async (workspace, ticket, record) => {
    if ((record as { type?: string }).type === 'technical_retry') {
      throw new Error('disk full');
    }
    await append.call(w.jobs, workspace, ticket, record);
  })(w.jobs.appendEvent);
  const job = await w.stops(1);
  await w.notify(job, 'needs_human');
  assert.deepEqual([await w.rows(), w.sent.map(({ code }) => code)], [[], ['session_failed', 'session_failed']]);
});

test('the count: a second death in the same phase gets no attempt and its failed row has the last attempt\'s time; a phase that ended well and a user\'s action each start it again', async () => {
  const w = await world();
  await w.stops(1);
  await w.looks(6);
  assert.deepEqual([w.commands, (await w.job()).state], [[`say ${GO_ON_MESSAGE}`], 'working']);
  await w.stops(10, 'turn_failed', 'It broke again.', ['kept']);
  assert.deepEqual([(await w.rows()).at(-1), w.sent], [
    { ts: at(10), iteration: 1, type: 'technical_retry', stop: at(10), command: 'go_on', outcome: 'failed', at: at(6) }, [{ code: 'turn_failed', from: 'working', lines: ['kept'] }],
  ]);
  // Told once; its second call tells it too, as the first did, and adds no row.
  await w.notifier().notify(await w.job(), 'needs_human');
  assert.deepEqual([(await w.outcomes()).filter((outcome) => outcome === 'failed').length, w.sent.length], [1, 2]);
  await w.looks(30);
  assert.equal(w.commands.length, 1);
  // The user goes on: the next death gets an attempt again.
  await w.move('working');
  await w.stops(40);
  assert.deepEqual([await w.outcomes(), w.sent.length], [['planned', 'started', 'failed', 'planned'], 2]);
  await w.looks(45);
  // The turn ends well, the review sends a Fix: a new turn's death gets its own.
  await w.move('awaiting_review');
  await w.move('working');
  await w.stops(50);
  assert.deepEqual((await w.outcomes()).slice(3), ['planned', 'started', 'planned']);
});

test('a workflow step before the first change is retried as often as its workflow says, five minutes after each stop, and only then told', async () => {
  const stops = [['own_step_failed', 'The step read failed. It broke. Run sf retry to run it again.'], ['workflow_auth_refresh_required', STEP_AUTH_INSTRUCTION]] as const;
  for (const [code, message] of stops) {
    for (const [retries, attempts] of [[0, 0], [undefined, 1], [2, 2]] as const) {
      const w = await world(retries, 'running_step', { iteration: 0 });
      w.answer = () => w.move('running_step');
      for (let stop = 0; stop <= attempts; stop += 1) {
        await w.stops(10 * stop, code, message);
        assert.equal(w.sent.length, stop < attempts ? 0 : 1, `${code}, ${retries}, stop ${stop}`);
        await w.looks(10 * stop + 4);
        assert.equal(w.commands.length, stop, 'not before the five minutes');
        await w.looks(10 * stop + 5);
      }
      assert.deepEqual([w.commands, w.sent.map((sent) => sent.code), (await w.job()).state], [Array<string>(attempts).fill('retry'), [code], 'needs_human'], `${code}, ${retries}`);
    }
  }
  // A command may have had an effect before it failed, so only a person runs it again.
  for (const code of ['own_command_failed', 'own_command_unknown']) {
    const w = await world(2, 'running_step', { iteration: 0 });
    await w.stops(1, code, 'The step launch has no result.');
    await w.looks(6);
    assert.deepEqual([w.commands, w.sent.map((sent) => sent.code), (await w.job()).state], [[], [code], 'needs_human'], code);
  }
  // A step whose files from an earlier one are lost has not started. Only a person can bring them back.
  for (const reason of ['The file route.txt that the step route left is missing or was changed.', 'The result of the step route, which lists its files, is missing or was changed.']) {
    const w = await world(2, 'running_step', { iteration: 0 });
    await w.stops(1, 'own_step_failed', ownStepUnstarted('read', reason));
    assert.deepEqual(w.sent.map((sent) => sent.code), ['own_step_failed'], 'told at once');
    await w.looks(6);
    assert.deepEqual([w.commands, await w.outcomes(), (await w.job()).state], [[], [], 'needs_human'], reason);
  }
});

test('a workflow step before the first change whose records cannot be read is told at once; one without a checkpoint gets its attempt', async () => {
  const broken = await world(undefined, 'running_step', { iteration: 0 });
  await writeFile(join(broken.jobs.dir('app', 'T-1'), CHECKPOINT_FILE), '{');
  await broken.stops(1, 'own_step_failed');
  await broken.looks(6);
  assert.deepEqual([broken.sent.length, broken.commands], [1, []]);
  const lost = await world(undefined, 'running_step', { iteration: 0 });
  lost.answer = () => lost.move('running_step');
  await lost.stops(1, 'own_step_failed');
  await lost.looks(6);
  assert.deepEqual([lost.sent.length, lost.commands], [0, ['retry']]);
});

test('the count: each phase has its own; a Fix and a review that end well between two deaths in the MR preparation give no new attempt, nor does a pause or a wait on a limit', async () => {
  // After an attempt that revived the dead first turn, the first review round has its own.
  const w = await world();
  await w.stops(1);
  await w.looks(6);
  await w.move('awaiting_review');
  await w.stops(10, 'review_failed');
  await w.looks(15);
  assert.deepEqual([w.commands, (await w.job()).state], [[`say ${GO_ON_MESSAGE}`, 'review'], 'awaiting_review']);
  await w.move('preparing_mr');
  await w.stops(20, 'session_failed');
  await w.looks(25);
  assert.deepEqual([w.commands.length, (await w.job()).state], [3, 'working']);
  await w.move('awaiting_review');
  await w.move('preparing_mr');
  await w.stops(30, 'tests_unavailable');
  assert.deepEqual([(await w.rows()).at(-1)?.outcome, (await w.rows()).at(-1)?.at, w.sent.length], ['failed', at(25), 1]);

  for (const between of ['paused', 'waiting_limit'] as const) {
    const paused = await world();
    await paused.stops(1);
    await paused.looks(6);
    await paused.move(between);
    await paused.move('working');
    await paused.stops(10);
    assert.deepEqual([await paused.outcomes(), paused.sent.length], [['planned', 'started', 'failed'], 1], between);
  }
});

test('the count: a stop right after a stop belongs to the earlier one\'s phase, and starts the count again unless the factory\'s attempt led to it; 2 allows a second attempt and no third', async () => {
  const w = await world(1, 'preparing_mr');
  w.answer = () => w.move('needs_human', { code: 'e2e_unavailable', message: 'No browser.' });
  await w.stops(1, 'tests_unavailable');
  await w.looks(6);
  // The command's own new stop, heard by the notifier.
  await w.notify(await w.job(), 'needs_human');
  assert.deepEqual([(await w.rows()).map((row) => [row.stop, row.outcome, row.at]), w.sent.length], [[[at(1), 'planned', at(6)], [at(1), 'started', at(6)], [at(6), 'failed', at(6)]], 1]);
  // Another stop that nobody's attempt led to: all counters start again, the phase stays.
  await w.stops(20, 'fetch_failed');
  assert.deepEqual([(await w.rows()).at(-1)?.outcome, w.sent.length], ['planned', 1]);
  // Directly after a stop that has no phase there is none either.
  const none = await world(1, 'paused');
  await none.stops(1);
  await none.stops(2, 'turn_failed');
  assert.deepEqual([await none.rows(), none.sent.length], [[], 2]);

  const two = await world(2);
  await two.stops(1);
  await two.looks(6);
  await two.stops(10);
  await two.looks(15);
  await two.stops(20);
  assert.deepEqual([(await two.outcomes()), (await two.rows()).at(-1)?.at, two.commands.length, two.sent.length], [['planned', 'started', 'planned', 'started', 'failed'], at(15), 2, 1]);
});

test('the look: no command before five minutes, then exactly one, its started row in the log before it; the board hears of each row; none once the user moved the job on', async () => {
  const w = await world();
  await w.stops(1);
  await w.looks(5.9);
  assert.deepEqual([w.commands, w.refreshes], [[], 1]); // the board: the planned row is new to this look
  await w.looks(5.95);
  assert.equal(w.refreshes, 1);
  await w.looks(6);
  assert.deepEqual([w.commands, await w.outcomes(), w.refreshes], [[`say ${GO_ON_MESSAGE}`], ['planned', 'started'], 2]);
  assert.deepEqual((await w.rows()).at(-1), { ts: at(6), iteration: 1, type: 'technical_retry', stop: at(1), command: 'go_on', outcome: 'started', at: at(6) });
  await w.looks(6.5);
  await w.looks(60);
  assert.deepEqual([w.commands.length, await w.outcomes(), w.sent], [1, ['planned', 'started'], []]);

  // The user was first: another state, or the same stop code at a later stop.
  const moved = await world();
  await moved.stops(1);
  await moved.move('working');
  await moved.looks(7);
  assert.deepEqual([moved.commands, await moved.outcomes(), moved.sent], [[], ['planned'], []]);
  moved.minute = 8;
  await moved.move('needs_human', { code: 'session_failed', message: 'It broke.' });
  await moved.looks(9);
  assert.deepEqual([moved.commands, await moved.outcomes()], [[], ['planned']]);

  // Between the look's list and the command.
  const raced = await world();
  await raced.stops(1);
  const read = raced.jobs.read.bind(raced.jobs);
  raced.jobs.read = async (workspace, ticket) => {
    raced.jobs.read = read;
    await raced.move('working');
    return read(workspace, ticket);
  };
  await raced.looks(7);
  assert.deepEqual([raced.commands, await raced.outcomes(), raced.sent], [[], ['planned'], []]);
});

test('the look: none under the updating marker; a new instance makes an overdue attempt at its first look; one look at a time; a job whose updated_at was written anew is still at its stop', async () => {
  const w = await world();
  await w.stops(1);
  await mkdir(w.root, { recursive: true });
  await writeFile(markerPath(w.root), 'x\n');
  await w.looks(7);
  assert.deepEqual([w.commands, await w.outcomes()], [[], ['planned']]);
  await rm(markerPath(w.root));
  // A settlement without a state change, and a reviewer's long event after the stop.
  await w.jobs.write({ ...(await w.job()), updated_at: at(6) });
  await appendFile(w.jobs.eventsPath('app', 'T-1'), Array.from({ length: 40 }, () => `${JSON.stringify({ ts: at(6), iteration: 1, type: 'review_message', reviewer: 'claude', message: { text: 'y'.repeat(10_000) } })}\n`).join(''));
  w.restart();
  w.minute = 60;
  await Promise.all([w.look(), w.look()]);
  assert.deepEqual([w.commands, (await w.rows()).map((row) => [row.outcome, row.at]), (await w.job()).state], [[`say ${GO_ON_MESSAGE}`], [['planned', at(6)], ['started', at(60)]], 'working']);

  // Jobs whose files cannot be read, and a list that fails, keep no other look or job from its attempt.
  const beside = await world(1, 'preparing_mr');
  await beside.stops(1, 'fetch_failed');
  await beside.jobs.write({ ...(await beside.job()), ticket: 'T-0' });
  await mkdir(beside.jobs.eventsPath('app', 'T-0'));
  await mkdir(beside.jobs.dir('app', 'T-00'));
  await writeFile(join(beside.jobs.dir('app', 'T-00'), 'job.json'), '{ torn');
  // A copy of the job under another workspace does not give it a second command.
  await mkdir(beside.jobs.dir('other', 'T-1'), { recursive: true });
  await copyFile(join(beside.jobs.dir('app', 'T-1'), 'job.json'), join(beside.jobs.dir('other', 'T-1'), 'job.json'));
  await assert.rejects(beside.jobs.list());
  const listAll = beside.jobs.listAll.bind(beside.jobs);
  beside.jobs.listAll = async () => {
    beside.jobs.listAll = listAll;
    throw new Error('cannot list');
  };
  await beside.looks(7);
  assert.deepEqual(beside.commands, []);
  await beside.looks(7.5);
  assert.deepEqual([beside.commands, await beside.outcomes(), (await beside.job()).state], [['retry'], ['planned', 'started'], 'preparing_mr']);
});

test('the look: an attempt that is no longer allowed when it is due gives no command, and one notification: the record marks an old run or cannot be read, or the stop\'s command is another or none', async () => {
  const FLOOR = 'workflow_floor_unmet';
  const says = (message: string) => async (w: World): Promise<void> => w.jobs.write({ ...(await w.job()), error: { code: (await w.job()).error!.code, message } });
  for (const [what, change, code] of [
    ['moved to the old engine', async (w) => w.jobs.write({ ...(await w.job()), workflow_superseded: 'quick_fix' }), 'session_failed'],
    ['an unreadable snapshot', (w) => writeFile(join(w.jobs.dir('app', 'T-1'), SNAPSHOT_FILE), '{ torn'), 'session_failed'],
    ['an unreadable checkpoint', (w) => writeFile(join(w.jobs.dir('app', 'T-1'), CHECKPOINT_FILE), '{ torn'), 'session_failed'],
    ['a usage limit', says("You've hit your session limit · resets 11:30pm (Europe/Sofia)"), 'session_failed'],
    ['a floor that asks for an instruction', says(FLOOR_TELL), FLOOR],
    ['a row with another command', async (w) => writeFile(w.jobs.eventsPath('app', 'T-1'), (await readFile(w.jobs.eventsPath('app', 'T-1'), 'utf8')).replace('"command":"go_on"', '"command":"review"')), 'session_failed'],
  ] as Array<[string, (w: World) => Promise<void>, string]>) {
    const w = await world();
    await w.stops(1, code, code === FLOOR ? FLOOR_RETRY : 'It broke.');
    assert.deepEqual([await w.outcomes(), w.sent], [['planned'], []], what);
    await change(w);
    // Another call for the stop before the attempt is due still holds the notification back.
    await w.notifier().notify(await w.job(), 'needs_human');
    assert.deepEqual(w.sent, [], what);
    await w.looks(6);
    await w.looks(30);
    assert.deepEqual([w.commands, w.sent], [[], [{ code, from: 'needs_human', lines: undefined }]], what);
    assert.deepEqual((await w.rows()).slice(1).map((row) => [row.outcome, row.at, row.code]), [['started', at(6), undefined], ['failed', at(6), 'attempt_not_allowed']], what);
  }
});

test('a log whose last line has no end: each row is a line of its own, so the attempt is planned and made; a line behind the planned stop that cannot be read gives no command and one notification; a last line that is cut off before the plan plans nothing and the notification goes out', async () => {
  const cut = (w: World, text: string): Promise<void> => appendFile(w.jobs.eventsPath('app', 'T-1'), text);
  const whole = JSON.stringify({ ts: at(1), iteration: 1, prompt: 'no end' });
  for (const [behind, readable] of [
    [whole, true],
    ['{"ts":"2026-12', false],
    [`${JSON.stringify({ ts: at(2), iteration: 1, state: { from: 'needs_human' } })}\n`, false],
  ] as const) {
    const w = await world();
    w.minute = 1;
    const job = await w.move('needs_human', { code: 'session_failed', message: 'It broke.' });
    await cut(w, whole);
    await w.notify(job, 'working');
    assert.deepEqual([await w.outcomes(), w.sent], [['planned'], []]);
    // What is written after the plan; another call for the stop still holds the notification back.
    await cut(w, behind);
    await w.notifier().notify(job, 'needs_human');
    assert.deepEqual(w.sent, [], behind);
    w.answer = () => Promise.reject(new FactoryError('job_busy', 'Busy.'));
    await w.looks(6);
    await w.looks(30);
    assert.deepEqual([w.commands.length, await w.outcomes(), (await w.rows()).at(-1)?.code, w.sent.length], [readable ? 1 : 0, ['planned', 'started', 'failed'], readable ? 'job_busy' : 'attempt_not_allowed', 1], behind);
    const lines = (await readFile(w.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n');
    assert.ok(lines.includes(whole) && lines.includes(behind.trimEnd()));
  }

  const torn = await world();
  torn.minute = 1;
  const stopped = await torn.move('needs_human', { code: 'session_failed', message: 'It broke.' });
  await cut(torn, whole.slice(0, -4));
  await torn.notify(stopped, 'working', ['kept']);
  assert.deepEqual([await torn.rows(), torn.sent], [[], [{ code: 'session_failed', from: 'working', lines: ['kept'] }]]);
});

test('the shutdown of sf serve waits for a plan, a failed row and a notification under way and starts no attempt; the next sf serve loses and repeats nothing', async () => {
  const gate = (): { open: () => void; opened: Promise<void> } => {
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };
  // Whether the promise is still pending a moment later.
  const waits = (promise: Promise<unknown>): Promise<boolean> => Promise.race([promise.then(() => false), new Promise<boolean>((resolve) => setTimeout(resolve, 100, true))]);
  // The next append of a technical_retry row waits for the gate.
  const slowAppend = (w: World, opened: Promise<void>): void => {
    const append = w.jobs.appendEvent.bind(w.jobs);
    w.jobs.appendEvent = async (workspace, ticket, record) => {
      if ((record as { type?: string }).type === 'technical_retry') {
        w.jobs.appendEvent = append;
        await opened;
      }
      await append(workspace, ticket, record);
    };
  };

  // A plan whose row is being written, then the notification of a stop whose attempts are used up.
  const w = await world();
  const row = gate();
  slowAppend(w, row.opened);
  const planning = w.stops(1);
  await until('the row under way', async () => (await w.job()).state === 'needs_human');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const settled = w.settled();
  assert.equal(await waits(settled), true);
  row.open();
  await settled;
  assert.deepEqual([await w.outcomes(), w.sent], [['planned'], []]);
  await planning;
  await w.looks(6);
  const send = gate();
  w.sending = send.opened;
  const failing = w.stops(10);
  await until('the failed row', async () => (await w.outcomes()).at(-1) === 'failed');
  const told = w.settled();
  assert.equal(await waits(told), true);
  send.open();
  await told;
  assert.equal(w.sent.length, 1);
  await failing;
  await w.settled(); // nothing under way

  // The look: a refused attempt whose failed row, then whose notification, is under way.
  for (const slow of ['row', 'notification'] as const) {
    const refused = await world();
    const held = gate();
    refused.answer = () => {
      if (slow === 'row') {
        slowAppend(refused, held.opened);
      }
      return Promise.reject(new FactoryError('job_busy', 'Busy.'));
    };
    refused.sending = slow === 'notification' ? held.opened : refused.sending;
    await refused.stops(1);
    refused.minute = 6;
    void refused.look();
    await until('the command', async () => refused.commands.length === 1 && (slow === 'row' || (await refused.outcomes()).at(-1) === 'failed'));
    const closed = refused.close();
    assert.equal(await waits(closed), true, slow);
    held.open();
    await closed;
    assert.deepEqual([await refused.outcomes(), refused.sent.length], [['planned', 'started', 'failed'], 1], slow);
    refused.restart();
    await refused.looks(30);
    assert.deepEqual([refused.commands.length, refused.sent.length], [1, 1], slow);
  }

  // Closed before the look, and while it reads the jobs: the attempt is the next sf serve's.
  for (const reading of [false, true]) {
    const early = await world();
    await early.stops(1);
    early.minute = 6;
    const list = early.jobs.list.bind(early.jobs);
    const read = gate();
    early.jobs.list = async () => {
      await read.opened;
      return list();
    };
    const looking = reading ? early.look() : undefined;
    const closed = early.close();
    read.open();
    await Promise.all([closed, looking, early.look()]);
    assert.deepEqual([early.commands, await early.outcomes(), early.sent], [[], ['planned'], []]);
    early.restart();
    await early.look();
    assert.deepEqual([early.commands.length, await early.outcomes()], [1, ['planned', 'started']]);
  }

  // A command that does not answer holds the shutdown for some seconds only; the next sf serve settles it.
  const silent = await world();
  silent.answer = () => new Promise(() => undefined);
  silent.restart(120_000);
  await silent.stops(1);
  silent.minute = 6;
  void silent.look();
  await until('the command', () => Promise.resolve(silent.commands.length === 1));
  await silent.close();
  assert.deepEqual([await silent.outcomes(), silent.sent], [['planned', 'started'], []]);
  silent.restart(120_000);
  await silent.looks(8);
  assert.deepEqual([silent.commands.length, await silent.outcomes(), silent.sent.length], [1, ['planned', 'started', 'failed'], 1]);
});

test('the look: a refusal, an answer that leaves the job at its stop, no answer, and a started row older than two minutes each give failed and one notification; nothing once the job left the stop', async () => {
  for (const [what, answer, code] of [
    ['refused', () => Promise.reject(new FactoryError('job_busy', 'Busy.')), 'job_busy'],
    ['broken', () => Promise.reject(new Error('Broken.')), undefined],
    ['answered', () => Promise.resolve(), undefined],
    ['no answer', () => new Promise(() => undefined), undefined],
    ['the runner\'s own time limit', () => Promise.reject(new FactoryError('runner_timeout', 'No answer.')), undefined],
  ] as const) {
    const w = await world();
    w.answer = answer;
    await w.stops(1, 'session_failed', 'It broke.', ['kept']);
    await w.looks(6);
    assert.deepEqual((await w.rows()).at(-1), { ts: at(6), iteration: 1, type: 'technical_retry', stop: at(1), command: 'go_on', outcome: 'failed', at: at(6), ...(code === undefined ? {} : { code }) }, what);
    assert.deepEqual(w.sent, [{ code: 'session_failed', from: 'needs_human', lines: undefined }], what);
    await w.looks(30);
    assert.deepEqual([w.commands.length, (await w.outcomes()).length, w.sent.length], [1, 3, 1], what);
  }
  // Refused, but the job moved on meanwhile.
  const gone = await world();
  gone.answer = async () => {
    await gone.move('working');
    throw new FactoryError('not_resumable', 'Too late.');
  };
  await gone.stops(1);
  await gone.looks(6);
  assert.deepEqual([await gone.outcomes(), gone.sent], [['planned', 'started'], []]);

  // sf serve ended after started: the next one settles it once the two minutes are over.
  for (const left of [false, true]) {
    const w = await world();
    await w.stops(1);
    await w.jobs.appendEvent('app', 'T-1', { ts: at(6), iteration: 1, type: 'technical_retry', stop: at(1), command: 'go_on', outcome: 'started', at: at(6) });
    await w.jobs.write({ ...(await w.job()), updated_at: at(6.5) });
    w.restart(120_000);
    await w.looks(7.9);
    assert.deepEqual([await w.outcomes(), w.sent], [['planned', 'started'], []]);
    if (left) {
      await w.move('working');
    }
    await w.looks(8);
    await w.looks(9);
    assert.deepEqual([w.commands, (await w.rows()).slice(2).map((row) => [row.outcome, row.at]), w.sent.length], left ? [[], [], 0] : [[], [['failed', at(6)]], 1]);
  }
});

test('the words of each outcome, in the Stream, in sf watch and on the card, where a planned row whose time passed reads as started; no line at a stop off the list or for a row of an earlier stop', async () => {
  const w = await world();
  await w.stops(1);
  await w.jobs.write({ ...(await w.job()), turn_limit: { continued: 1, allowed: 1 } });
  const card = async (minute: number): Promise<string | undefined> => technicalRetryNote(w.jobs, await w.job(), new Date(START + minute * 60_000));
  const line = async (): Promise<string[]> => {
    const raw = JSON.stringify((await w.rows()).at(-1));
    const [watched] = formatEvent(raw);
    const [entry] = await lineEntries(raw, 0, streamContext(w.jobs, 'app', 'T-1'));
    assert.equal((entry as { who?: string }).who, 'factory');
    return [watched!.replace(/^\S+ \[1\] /, ''), (entry as unknown as { text: string }).text];
  };
  const PLANNED = 'The factory tries again by itself at 14:06.';
  const NOW = 'The factory tries again by itself now.';
  const HELPED_NOT = 'The factory tried again by itself at 14:06, but that did not help.';
  assert.deepEqual([await line(), await card(5.9), await card(6)], [[PLANNED, PLANNED], PLANNED, NOW]);
  await w.looks(6);
  assert.deepEqual(await line(), [NOW, NOW]);
  // At a later stop of the same phase: the attempt's time, not the stop's.
  await w.stops(50, 'turn_failed');
  assert.deepEqual([await line(), await card(51)], [[HELPED_NOT, HELPED_NOT], HELPED_NOT]);
  const refused = 'The factory tried again by itself at 14:06, but the command was refused (`job_busy`).';
  assert.equal(technicalRetryText({ outcome: 'failed', at: at(6), code: 'job_busy' }), refused);
  assert.equal(formatEvent(JSON.stringify({ ts: at(6), iteration: 1, type: 'technical_retry', stop: at(1), command: 'go_on', outcome: 'failed', at: at(6), code: 'job_busy' }))[0], `14:06:00 [1] ${refused}`);
  // Another stop: the row was not its own; a stop off the list shows none at all, and neither does a log that cannot be read.
  w.minute = 60;
  await w.move('needs_human', { code: 'session_failed', message: 'It broke.' });
  assert.equal(await card(61), undefined);
  await w.move('needs_human', { code: 'max_turns', message: 'Too long.' });
  assert.equal(await card(61), undefined);
  await rm(w.jobs.eventsPath('app', 'T-1'));
  await w.jobs.write({ ...(await w.job()), error: { code: 'session_failed', message: 'It broke.' } });
  assert.equal(await card(61), undefined);
  await mkdir(w.jobs.eventsPath('app', 'T-1'));
  assert.equal(await card(61), undefined);
});

test('Goals: the attempt\'s Say and decision do not count; a later Go on by the user does, also right after a refused attempt', async () => {
  const w = await world();
  const say = async (minute: number): Promise<void> => {
    await w.jobs.appendEvent('app', 'T-1', { ts: at(minute), iteration: 1, type: 'user_action', action: 'say' });
    await appendFile(join(w.jobs.dir('app', 'T-1'), 'decisions.jsonl'), `${JSON.stringify({ v: 1, id: `d${minute}`, ts: at(minute), iteration: 1, from: 'needs_human', to: 'working', action: 'say', decided_by: 'command', command: 'say', actor: 'user', settings: 's' })}\n`);
  };
  const facts = async () => {
    const dir = (await w.jobs.listAll()).find(({ name }) => name === 'T-1')!;
    const read = await new GoalsRecords(w.jobs).job({ ...dir, job: dir.job! });
    assert.deepEqual([read.events, read.malformed, Object.keys(read).filter((key) => /own|retrying/.test(key))], ['read', 0, []]);
    return [read.says, read.say_decisions];
  };
  w.answer = async () => {
    await w.move('working');
    await say(w.minute);
  };
  await w.stops(1);
  await w.looks(6);
  assert.deepEqual([w.commands.length, await facts()], [1, [[], []]]);
  await w.stops(10);
  w.minute = 12;
  await w.move('working');
  await say(12);
  assert.deepEqual(await facts(), [[at(12)], [at(12)]]);
  w.answer = () => Promise.reject(new FactoryError('job_busy', 'Busy.'));
  await w.stops(20);
  await w.looks(25);
  assert.equal((await w.rows()).at(-1)?.code, 'job_busy');
  w.minute = 26;
  await w.move('working');
  await say(26);
  assert.deepEqual(await facts(), [[at(12), at(26)], [at(12), at(26)]]);
});

// ---------- Whole stops ----------

const T = 'R-1';
const DIES = { subtype: 'error_during_execution', errors: ['The connection was closed.'] };
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const PLANNED_LINE = /^The factory tries again by itself at \d\d:\d\d\.$/;
const FAILED_LINE = /^The factory tried again by itself at \d\d:\d\d, but that did not help\.$/;

// An ntfy server of the test's own: the titles of what sf serve and the runners send. The first drop
// sends get no answer and count as dropped: their sender tries again some seconds later.
async function ntfy(drop = 0): Promise<{ url: string; titles: string[]; dropped: string[]; server: Server }> {
  const titles: string[] = [];
  const dropped: string[] = [];
  const server = createServer((req, res) => {
    if (dropped.length < drop) {
      dropped.push(String(req.headers.title));
      req.destroy();
      return;
    }
    titles.push(String(req.headers.title));
    req.resume().on('end', () => res.writeHead(200).end('{}'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/t`, titles, dropped, server };
}

// A started job in workspace app with fake Claude Code turns.
async function started(name: string, turns: unknown[], url: string): Promise<{ env: Env; jobs: JobStore; served: Served }> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_NTFY_URL: url, TZ: 'UTC' });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, T, 'Greet the reader');
  await script(env, turns);
  await reviewScript(env, [CLEAN]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: T });
  return { env, jobs, served };
}

const get = async (env: Env, served: Served, path: string): Promise<any> => {
  const response = await fetch(new URL(path, await dashboardUrlOf(env, served.output)));
  assert.equal(response.status, 200, path);
  return response.json();
};
const cardLine = async (env: Env, served: Served): Promise<string | null> => (await get(env, served, 'api/jobs')).jobs.find((job: { ticket: string }) => job.ticket === T).turn_limit;
const retries = async (env: Env): Promise<Array<Record<string, unknown>>> => (await eventsOf(env, T)).filter((event) => event.type === 'technical_retry');

// The job's last stop and its rows, minutes back, as if the time had passed; sf serve must be down.
async function longAgo(env: Env, jobs: JobStore, minutes: number): Promise<void> {
  const back = (time: unknown): string => new Date(Date.parse(String(time)) - minutes * 60_000).toISOString();
  const events = await eventsOf(env, T);
  const last = events.findLastIndex((event) => event.state !== undefined);
  const moved = events.map((event, index) => (index === last ? { ...event, ts: back(event.ts) } : event.type === 'technical_retry' && event.stop === events[last]!.ts ? { ...event, ts: back(event.ts), stop: back(event.stop), at: back(event.at) } : event));
  await writeFile(jobs.eventsPath('app', T), moved.map((event) => `${JSON.stringify(event)}\n`).join(''));
  const job = (await jobs.read('app', T))!;
  await jobs.write({ ...job, updated_at: back(job.updated_at) });
}

test('a first turn that dies: planned, shown, not notified; sf serve started again after the five minutes sends Go on once by itself, the run reaches review', { timeout: 240_000 }, async () => {
  const sent = await ntfy();
  const { env, jobs, served } = await started('retry-helps', [DIES, { write: { 'README.md': 'hello reader\n' }, text: 'Report' }, {}], sent.url);
  let now = served;
  try {
    await waitFor(served, T, 'needs_human');
    await until('the runner to end', async () => !(await exists(lockPath(jobs.dir('app', T)))));
    const stopped = (await eventsOf(env, T)).findLast((event) => event.state !== undefined)!;
    assert.deepEqual((await retries(env)).map(({ stop: of, command, outcome, at: due }) => [of, command, outcome, due]), [[stopped.ts, 'go_on', 'planned', new Date(Date.parse(String(stopped.ts)) + RETRY_AFTER_MS).toISOString()]]);
    assert.equal(sent.titles.length, 0);
    // In place of the turn limit's own line.
    await jobs.write({ ...(await jobs.read('app', T))!, turn_limit: { continued: 1, allowed: 1 } });
    assert.match((await cardLine(env, served))!, PLANNED_LINE);
    assert.equal((await get(env, served, `api/jobs/app/${T}/stream`)).entries.filter((entry: { text?: string }) => PLANNED_LINE.test(entry.text ?? '')).length, 1);
    assert.match((await runCli(env, ['watch', 'app', T, '--once'])).stdout, /^\d\d:\d\d:\d\d \[\d\] The factory tries again by itself at \d\d:\d\d\.$/m);
    await stop(served);
    await longAgo(env, jobs, 6);
    now = await serve(env);
    await until('the review', async () => (await reviewLog(env).catch(() => [])).length === 1);
    const events = await eventsOf(env, T);
    const own = events.filter(({ prompt }) => typeof prompt === 'string' && prompt.includes(GO_ON_MESSAGE));
    assert.equal(own.length, 1);
    assert.deepEqual((await retries(env)).map((row) => row.outcome), ['planned', 'started']);
    assert.equal((await fakeLog(env)).length >= 2, true);
    const job = (await jobs.read('app', T))!;
    assert.deepEqual([job.engine, job.workflow_superseded, job.iteration], ['workflow', undefined, 1]);
    assert.ok(events.some((event) => (event.state as { to?: string } | undefined)?.to === 'awaiting_review'));
    assert.deepEqual(sent.titles.filter((title) => title.includes('needs_human')), []);
  } finally {
    await stop(now);
    sent.server.close();
  }
});

test('a second turn that dies too: one notification, the failure sentence on the card in place of the turn limit\'s and in the Stream, no third turn', { timeout: 240_000 }, async () => {
  const sent = await ntfy();
  const { env, jobs, served } = await started('retry-helps-not', [DIES, DIES], sent.url);
  let now = served;
  try {
    await waitFor(served, T, 'needs_human');
    await until('the runner to end', async () => !(await exists(lockPath(jobs.dir('app', T)))));
    await stop(served);
    await longAgo(env, jobs, 6);
    now = await serve(env);
    await until('the failed row', async () => (await retries(env)).at(-1)?.outcome === 'failed');
    await until('the notification', () => Promise.resolve(sent.titles.length > 0));
    await until('the runner to end', async () => !(await exists(lockPath(jobs.dir('app', T)))));
    const rows = await retries(env);
    assert.deepEqual([rows.map((row) => row.outcome), rows[2]!.at], [['planned', 'started', 'failed'], rows[1]!.at]);
    assert.notEqual(rows[2]!.stop, rows[1]!.stop);
    await jobs.write({ ...(await jobs.read('app', T))!, turn_limit: { continued: 1, allowed: 1 } });
    assert.match((await cardLine(env, now))!, FAILED_LINE);
    assert.match((await get(env, now, `api/jobs/app/${T}`)).job.turn_limit, FAILED_LINE);
    assert.equal((await get(env, now, `api/jobs/app/${T}/stream`)).entries.filter((entry: { text?: string }) => FAILED_LINE.test(entry.text ?? '')).length, 1);
    // Another sf serve, long after: nothing more is due.
    await stop(now);
    await longAgo(env, jobs, 60);
    now = await serve(env);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual([(await fakeLog(env)).length, sent.titles, (await retries(env)).length, (await jobs.read('app', T))!.state], [2, [`${T}: needs_human`], 3, 'needs_human']);
  } finally {
    await stop(now);
    sent.server.close();
  }
});

test('SIGTERM while sf serve tells of an attempt that did not help: it ends once the notification is sent, and the next sf serve sends no other', { timeout: 240_000 }, async () => {
  const sent = await ntfy(1);
  const { env, jobs, served } = await started('retry-told-at-stop', [DIES], sent.url);
  let now = served;
  try {
    await waitFor(served, T, 'needs_human');
    await until('the runner to end', async () => !(await exists(lockPath(jobs.dir('app', T)))));
    await stop(served);
    // The attempt started three minutes ago and its command's answer never came.
    await longAgo(env, jobs, 8);
    const [planned] = await retries(env);
    await jobs.appendEvent('app', T, { ...planned, ts: planned!.at, outcome: 'started' } as unknown as EventRecord);
    now = await serve(env);
    await until('the first send, which gets no answer', () => Promise.resolve(sent.dropped.length === 1));
    assert.deepEqual([(await retries(env)).map((row) => row.outcome), sent.titles], [['planned', 'started', 'failed'], []]);
    await stop(now);
    assert.deepEqual([now.child.exitCode, sent.titles], [0, [`${T}: needs_human`]]);
    now = await serve(env);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual([(await fakeLog(env)).length, sent.titles.length, (await retries(env)).length], [1, 1, 3]);
  } finally {
    await stop(now);
    sent.server.close();
  }
});
