// Who sent a request on a job (src/acted.ts): the sender an sf command names (requestSender), the
// one acted event an accepted request leaves (recordActed) and those that leave none, the set of
// commands checked against the command and route tables, the socket handler and the dashboard with
// stand-in actions, then end to end through a real sf serve; and the readers of the log and the
// redactor, which show nothing of it.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ACTED_COMMANDS, recordActed } from '../src/acted.js';
import { COMMAND_LIST, socketName } from '../src/commands.js';
import { POST_ROUTES, type PostRoute } from '../src/dashboard-routes.js';
import { FactoryError } from '../src/errors.js';
import { socketHandler, type SocketHandlerOptions } from '../src/ipc-handlers.js';
import { type IpcRequest, requestSender } from '../src/ipc.js';
import { lineEntries, streamContext } from '../src/job-stream.js';
import { type Job, JobStore, now } from '../src/jobs.js';
import { Redactor } from '../src/redact.js';
import { describeEvent } from '../src/watch.js';
import { act, fakeActions, fakeSetup, ticketRow, workspaceRow } from './support/dashboard-client.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { type Env, newEnv, newRepo, putTask, runCli, script, serve, stop, turnsStarted, waitFor } from './support/harness.js';

type Acted = { ts: string; iteration: number; type: 'acted'; command: string; by: string };

// The acted events of a job's log, in its order; name: the job's folder, an archived one's too.
async function actedOf(state: string, name: string): Promise<Acted[]> {
  const text = await readFile(join(state, 'jobs', 'app', name, 'events.jsonl'), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line) as Acted).filter((record) => record.type === 'acted');
}
const pairs = (events: Acted[]): Array<[string, string]> => events.map(({ command, by }) => [command, by]);

// What work wrote to stderr through console.error, one entry per call.
async function stderrOf(work: () => Promise<void>): Promise<string[]> {
  const spy = mock.method(console, 'error', () => undefined);
  try {
    await work();
    return spy.mock.calls.map((call) => call.arguments.map(String).join(' '));
  } finally {
    spy.mock.restore();
  }
}

test('requestSender: SF_ACTOR decides; unset or empty, the chat in a shell of Claude Code, else the user; any other value is refused', () => {
  assert.equal(requestSender({}), 'user');
  assert.equal(requestSender({ CLAUDECODE: '' }), 'user');
  assert.equal(requestSender({ CLAUDECODE: '1' }), 'chat');
  assert.equal(requestSender({ CLAUDECODE: '1', SF_ACTOR: '' }), 'chat');
  assert.equal(requestSender({ CLAUDECODE: '1', SF_ACTOR: 'user' }), 'user');
  assert.equal(requestSender({ SF_ACTOR: 'chat' }), 'chat');
  for (const value of ['factory', 'Chat', ' ']) {
    assert.throws(() => requestSender({ SF_ACTOR: value, CLAUDECODE: '1' }),
      (error: unknown) => error instanceof FactoryError && error.code === 'invalid_config' && error.message === `SF_ACTOR must be chat or user, got "${value}".`, value);
  }
});

test('recordActed: an accepted request adds one line with the time it came in and the iteration of the job that stands then; the lines before it keep their bytes', async () => {
  const { state, jobs, job } = await fixture('acted-accepted');
  const before = await readFile(jobs.eventsPath('app', 'T-1'), 'utf8');
  const answer = { state: 'working' };
  let started = '';
  let ended = '';
  const result = await recordActed(jobs, { workspace: 'app', ticket: 'T-1', command: 'pause', by: 'chat' }, async () => {
    started = now();
    await jobs.write({ ...job, iteration: 2 });
    await sleep(20);
    ended = now();
    return answer;
  });
  assert.equal(result, answer);
  const after = await readFile(jobs.eventsPath('app', 'T-1'), 'utf8');
  assert.ok(after.startsWith(before));
  const added = after.slice(before.length);
  assert.match(added, /^[^\n]+\n$/);
  const event = JSON.parse(added) as Acted;
  assert.deepEqual(event, { ts: event.ts, iteration: 2, type: 'acted', command: 'pause', by: 'chat' });
  assert.ok(event.ts <= started && event.ts < ended, `${event.ts} is not before ${started} and ${ended}`);
  assert.equal((await actedOf(state, 'T-1')).length, 1);
});

test('recordActed: a refusal, an unknown sender, a command outside the set and a ticket without a job add nothing', async () => {
  const { state, jobs } = await fixture('acted-nothing');
  const before = await readFile(jobs.eventsPath('app', 'T-1'), 'utf8');
  const folders = await readdir(join(state, 'jobs', 'app'));
  const refusal = new FactoryError('invalid_state', 'The job is failed.');
  const lines = await stderrOf(async () => {
    await assert.rejects(recordActed(jobs, { workspace: 'app', ticket: 'T-1', command: 'pause', by: 'user' }, () => Promise.reject(refusal)), (error: unknown) => error === refusal);
    const accepted = async (ticket: string, command: string, by: unknown): Promise<void> => {
      assert.equal(await recordActed(jobs, { workspace: 'app', ticket, command, by }, async () => 'done'), 'done');
    };
    for (const by of [undefined, null, '', 'factory', 'Chat', ['user'], { by: 'user' }]) {
      await accepted('T-1', 'pause', by);
    }
    for (const command of ['reset', 'archive', 'mr-status', 'queue-add', 'no-such-command']) {
      await accepted('T-1', command, 'user');
    }
    await accepted('T-9', 'pause', 'user');
  });
  assert.deepEqual(lines, []);
  assert.equal(await readFile(jobs.eventsPath('app', 'T-1'), 'utf8'), before);
  assert.deepEqual(await readdir(join(state, 'jobs', 'app')), folders);
});

test('recordActed: a log that cannot be written, or a job that cannot be read, leaves the answer as it is and one line on stderr', async () => {
  const { jobs } = await fixture('acted-failed');
  await rm(jobs.eventsPath('app', 'T-1'));
  await mkdir(jobs.eventsPath('app', 'T-1'));
  await writeFile(join(jobs.dir('app', 'T-0'), 'job.json'), '{');
  for (const ticket of ['T-1', 'T-0']) {
    const lines = await stderrOf(async () => {
      assert.equal(await recordActed(jobs, { workspace: 'app', ticket, command: 'mr-merge', by: 'user' }, async () => 'merged'), 'merged');
    });
    assert.equal(lines.length, 1, ticket);
    assert.match(lines[0]!, new RegExp(`^app/${ticket}: the mr-merge request could not be recorded: [^\\n]+$`));
  }
});

// The commands and routes on a ticket that leave no event: the job's archives, the reads, the plan's
// and the queue's, and the tests' own.
const LEFT_OUT = new Set([
  'reset', 'archive', 'mr-status', 'decision-list', 'plan-approve', 'plan-refresh', 'queue-add', 'queue-remove', 'queue-move', 'queue-force',
  'check', 'fix', 'clean',
]);

test('ACTED_COMMANDS: every command that names a ticket and every job route of the dashboard is in it or left out by name, and it holds nothing else', () => {
  const commands = COMMAND_LIST.filter((command) => command.args[1] === '<ticket>' || command.args[0] === '<selector>').map(socketName);
  const routes = Object.entries<PostRoute>(POST_ROUTES).filter(([, route]) => route.kind === 'job').map(([name, route]) => route.command ?? name);
  const names = new Set([...commands, ...routes]);
  assert.deepEqual([...names].filter((name) => ACTED_COMMANDS.has(name) === LEFT_OUT.has(name)), [], 'in neither list, or in both');
  assert.deepEqual([...ACTED_COMMANDS, ...LEFT_OUT].filter((name) => !names.has(name)), [], 'no such command or route');
});

test('the socket handler: an accepted command with a sender leaves its event in the job it names, decide in its selector\'s; without a sender, refused, a read, Reset and Merged — archive none', async () => {
  const { state, jobs, job } = await fixture('acted-socket');
  for (const ticket of ['T-2', 'T-3']) {
    await jobs.write({ ...job, ticket } satisfies Job);
    await jobs.appendEvent('app', ticket, { ts: job.created_at, iteration: 0, state: { from: null, to: 'starting' } });
  }
  const done = async (): Promise<{ state: string }> => ({ state: 'done' });
  const execution = {
    pause: done, mergeRequestStatus: done, reset: done, handedDone: done,
    resumePaused: () => Promise.reject(new FactoryError('invalid_state', 'The job is working.')),
    confirmDecisionBatch: async () => ({ answer: 'yes', answered_at: job.created_at }),
    markMerged: async (workspace: string, ticket: string) => ({ archived: await jobs.archive(workspace, ticket) }),
  };
  const handler = socketHandler({ stateDir: state, testHooks: { socketCommands: false }, execution, onQueueChange: () => undefined, onCoordinatorChange: () => undefined } as unknown as SocketHandlerOptions);
  const send = (command: string, args: string[], by?: IpcRequest['by']): Promise<unknown> => handler({ command, args, ...(by === undefined ? {} : { by }) });

  const lines = await stderrOf(async () => {
    await send('pause', ['app', 'T-1']);
    assert.deepEqual(await actedOf(state, 'T-1'), []);
    await send('pause', ['app', 'T-1'], 'user');
    await assert.rejects(send('resume', ['app', 'T-1'], 'user'), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state');
    await send('mr-status', ['app', 'T-1'], 'user');
    await send('reset', ['app', 'T-1'], 'user');
    assert.deepEqual(pairs(await actedOf(state, 'T-1')), [['pause', 'user']]);

    await send('decide', [`app/T-2@${'a'.repeat(64)}`, 'yes'], 'chat');
    assert.deepEqual(pairs(await actedOf(state, 'T-2')), [['decide', 'chat']]);
    assert.deepEqual(pairs(await actedOf(state, 'T-1')), [['pause', 'user']]);

    await send('handed-done', ['app', 'T-3'], 'user');
    assert.deepEqual(pairs(await actedOf(state, 'T-3')), [['handed-done', 'user']]);
    const { archived } = await send('handed-done', ['app', 'T-3', '--merged'], 'user') as { archived: string };
    assert.deepEqual(pairs(await actedOf(state, archived)), [['handed-done', 'user']]);
    assert.deepEqual((await readdir(join(state, 'jobs', 'app'))).sort(), ['T-0', 'T-1', 'T-2', archived].sort());
  });
  assert.deepEqual(lines, []);
});

test('the dashboard: a job action and the Start of a ticket are the user\'s, a route without a command under its own name; a refusal, a read and Archive leave none', async () => {
  const actions = fakeActions({ state: 'done' });
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-1')]);
  await withDashboard('acted-dashboard', actions, async (dashboard, { state }) => {
    const url = new URL(dashboard.url);
    const post = async (path: string, status = 200): Promise<Array<[string, string]>> => {
      const reply = await act(url, path, {});
      assert.equal(reply.status, status, reply.body);
      return pairs(await actedOf(state, 'T-1'));
    };
    assert.deepEqual(await post('api/jobs/app/T-1/pause'), [['pause', 'user']]);
    assert.deepEqual(await post('api/jobs/app/T-1/mr-reset'), [['pause', 'user'], ['mr-reset', 'user']]);
    const all: Array<[string, string]> = [['pause', 'user'], ['mr-reset', 'user'], ['start', 'user']];
    assert.deepEqual(await post('api/tickets/app/T-1/start'), all);
    assert.deepEqual(await post('api/jobs/app/T-1/mr-status'), all);
    assert.deepEqual(await post('api/jobs/app/T-1/archive'), all);
    actions.answer = new FactoryError('invalid_state', 'The job is working.');
    assert.deepEqual(await post('api/jobs/app/T-1/resume', 409), all);
    // Each of them reached the Execution.
    assert.deepEqual(actions.calls.map(([name]) => name), ['pause', 'resetMr', 'start', 'mergeRequestStatus', 'archiveFinished', 'resumePaused']);
  }, setup);
});

test('Merged — archive leaves no event, from the socket and from the dashboard, when a new job of the ticket stands in the folder before it answers; handed-done itself leaves its own', async () => {
  // Merged — archive as the race leaves it: the old job archived and the ticket's next job started.
  const replaced = async (jobs: JobStore, workspace: string, ticket: string): Promise<{ archived: string }> => {
    const old = (await jobs.read(workspace, ticket))!;
    const archived = await jobs.archive(workspace, ticket);
    const created = now();
    await jobs.write({ ...old, state: 'starting', iteration: 0, created_at: created, updated_at: created });
    await jobs.appendEvent(workspace, ticket, { ts: created, iteration: 0, state: { from: null, to: 'starting' } });
    return { archived };
  };
  const checkLogs = async (state: string, archived: string): Promise<void> => {
    assert.deepEqual(pairs(await actedOf(state, archived)), [['handed-done', 'user']], 'the archived job keeps the event of its handed-done only');
    assert.deepEqual(await actedOf(state, 'T-1'), [], 'the new job has none');
  };

  const { state, jobs } = await fixture('acted-merged-socket');
  const execution = {
    handedDone: async () => ({ state: 'done' }),
    markMerged: (workspace: string, ticket: string) => replaced(jobs, workspace, ticket),
  };
  const handler = socketHandler({ stateDir: state, testHooks: { socketCommands: false }, execution, onQueueChange: () => undefined, onCoordinatorChange: () => undefined } as unknown as SocketHandlerOptions);
  await handler({ command: 'handed-done', args: ['app', 'T-1'], by: 'user' });
  const { archived } = await handler({ command: 'handed-done', args: ['app', 'T-1', '--merged'], by: 'user' }) as { archived: string };
  await checkLogs(state, archived);

  const actions = fakeActions({ state: 'done' });
  await withDashboard('acted-merged-dashboard', actions, async (dashboard, store) => {
    let old = '';
    actions.markMerged = async (workspace, ticket) => {
      old = (await replaced(store.jobs, workspace, ticket)).archived;
      return { state: 'pushed', branch: 'T-1-demo', archived: old };
    };
    const url = new URL(dashboard.url);
    const done = await act(url, 'api/jobs/app/T-1/handed-done', {});
    assert.equal(done.status, 200, done.body);
    const merged = await act(url, 'api/jobs/app/T-1/merged-archive', {});
    assert.equal(merged.status, 200, merged.body);
    await checkLogs(store.state, old);
  });
});

test('end to end: the shell that sends says who, never sf serve\'s own environment; the dashboard is the user\'s; Restart\'s event is in the new job\'s log only; a bad SF_ACTOR sends nothing', { timeout: 180_000 }, async () => {
  const env = await newEnv('acted-e2e', { SF_ACTOR: 'chat' });
  const shell = (extra: Record<string, string>): Env => ({ ...env, extra });
  const repo = await newRepo(env, 'acted-e2e-repo', false);
  await putTask(env, repo, 'A-1', 'Who asks');
  // Each turn waits for a file nobody makes: the job works until it is paused or sf serve stops.
  await script(env, [{ waitFile: 'never', write: { 'a.txt': 'a\n' } }, { waitFile: 'never', write: { 'b.txt': 'b\n' } }]);
  const served = await serve(env);
  try {
    const started = await runCli(shell({}), ['start', 'app', 'A-1']);
    assert.equal(started.code, 0, started.stderr);
    await waitFor(served, 'A-1', 'working');
    await turnsStarted(env, 1);
    assert.deepEqual(pairs(await actedOf(env.state, 'A-1')), [['start', 'user']]);

    const refused = await runCli(shell({ SF_ACTOR: 'user' }), ['resume', 'app', 'A-1']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /sf resume needs paused or waiting_limit; the job is working\./);
    const robot = await runCli(shell({ SF_ACTOR: 'robot' }), ['pause', 'app', 'A-1']);
    assert.equal(robot.code, 1);
    assert.match(robot.stderr, /SF_ACTOR must be chat or user, got "robot"\./);
    assert.equal((await new JobStore(env.state).read('app', 'A-1'))!.state, 'working');
    assert.deepEqual(pairs(await actedOf(env.state, 'A-1')), [['start', 'user']]);

    const paused = await act(served.dashboard!, 'api/jobs/app/A-1/pause', {});
    assert.equal(paused.status, 200, paused.body);
    const old: Array<[string, string]> = [['start', 'user'], ['pause', 'user']];
    assert.deepEqual(pairs(await actedOf(env.state, 'A-1')), old);

    const restarted = await runCli(shell({ CLAUDECODE: '1' }), ['restart', 'app', 'A-1']);
    assert.equal(restarted.code, 0, restarted.stderr);
    const archived = (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('A-1.'));
    assert.equal(archived.length, 1);
    assert.deepEqual(pairs(await actedOf(env.state, archived[0]!)), old);
    assert.deepEqual(pairs(await actedOf(env.state, 'A-1')), [['restart', 'chat']]);
    // The new job's turn started, then ended: no runner writes while the test's folder is removed.
    await turnsStarted(env, 2);
    const aborted = await runCli(shell({ SF_ACTOR: 'chat' }), ['abort', 'app', 'A-1']);
    assert.equal(aborted.code, 0, aborted.stderr);
    assert.deepEqual(pairs(await actedOf(env.state, 'A-1')), [['restart', 'chat'], ['abort', 'chat']]);
  } finally {
    await stop(served);
  }
});

test('the event gives no line in sf watch and no entry in the Stream; SF_ACTOR is no secret of the redactor', async () => {
  const raw = JSON.stringify({ ts: '2026-11-01T10:06:00.000Z', iteration: 1, type: 'acted', command: 'pause', by: 'user' });
  assert.deepEqual(describeEvent(raw)?.lines, []);
  const state = await mkdtemp(join(tmpdir(), 'sf-acted-stream-'));
  try {
    assert.deepEqual(await lineEntries(raw, 1, streamContext(new JobStore(state), 'app', 'T-1')), []);
    assert.equal(new Redactor({ cwd: state, env: { SF_ACTOR: 'user' }, home: '/home/alice' }).text('The user pauses it.'), 'The user pauses it.');
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});
