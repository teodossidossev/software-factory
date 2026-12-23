// The Dashboard's live stream after a change: the calls of one tick are merged,
// each changed kind is built once for every stream and sent on its own as its build ends (tickets
// naming the tickets it is about; none on 'all' and on a stream's first event), a change that
// arrives while its kind builds is sent by the next build of that kind, a new stream gets the last
// built tickets at once and the fresh ones after, a failed build is reported and built again, and
// GET api/jobs shares the jobs build that runs. Then the startup budget of the real payloads.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RETRY_MS } from '../src/dashboard-changes.js';
import { Landings } from '../src/dashboard-landings.js';
import { jobsPayload, ticketsPayload, ToolCallCounter } from '../src/dashboard-payloads.js';
import { type Job, JobStore } from '../src/jobs.js';
import { fakeActions, fakeSetup, fetchRaw, openStream, type SseEvent, type Stream, ticketRow, workspaceRow } from './support/dashboard-client.js';
import { withDashboard } from './support/dashboard-state.js';
import { coldest, startupFixture, startupReaders, timed } from './support/dashboard-startup-fixture.js';

const PAGE_EVENTS = new Set(['jobs', 'job', 'workspaces', 'tickets']);

// The page events (not the job's own lines) received since index `from`, after the stream has
// been quiet for a while.
async function settled(stream: Stream, from: number): Promise<SseEvent[]> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return stream.events.slice(from).filter((item) => PAGE_EVENTS.has(item.event));
}

// A stream that has had its first events: jobs, workspaces, tickets and, with a job, its detail.
async function opened(url: URL, job: boolean): Promise<Stream> {
  const stream = await openStream(url);
  await stream.opened();
  if (job) {
    await stream.next('job');
  }
  return stream;
}

// A gate a test opens: work that waits on it is held until then.
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

const kinds = (events: SseEvent[]): string[] => events.map((item) => item.event).sort();
const names = (stream: Stream, event: string): any[] => stream.events.filter((item) => item.event === event).map((item) => item.data);

test('dashboard stream: three state changes in one tick send one jobs event, one job event, one workspaces event and one tickets event naming the three tickets; the first tickets event names none', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  await withDashboard('dash-stream-coalesce', fakeActions(), async (dashboard, { jobs, job }) => {
    const other: Job = { ...job, ticket: 'T-2', branch: 'T-2-x', state: 'working' };
    await jobs.write(other);
    const stream = await opened(new URL('api/stream?job=app/T-1', dashboard.url), true);
    assert.equal('changed' in stream.events.find((item) => item.event === 'tickets')!.data, false);
    const from = stream.events.length;
    const ready: Job = { ...job, state: 'ready_for_human_review' };
    await jobs.write(ready);
    const failed = (await jobs.read('app', 'T-0'))!;
    dashboard.onStateChange(ready, 'awaiting_review');
    dashboard.onStateChange(other, 'starting');
    dashboard.onStateChange(failed, 'working');
    const events = await settled(stream, from);
    assert.deepEqual(kinds(events), ['job', 'jobs', 'tickets', 'workspaces']);
    const of = (event: string): any => events.find((item) => item.event === event)!.data;
    assert.equal(of('jobs').jobs.find((entry: Job) => entry.ticket === 'T-1').state, 'ready_for_human_review');
    assert.equal(of('job').job.state, 'ready_for_human_review');
    assert.deepEqual(of('tickets').changed, [{ workspace: 'app', ticket: 'T-1' }, { workspace: 'app', ticket: 'T-2' }, { workspace: 'app', ticket: 'T-0' }]);
    assert.deepEqual(of('tickets').tickets.map((row: { ticket: string }) => row.ticket), ['T-5']);
    stream.close();
  }, setup);
});

test('dashboard stream: refreshSetup sends workspaces and one tickets event without changed; with a state change in the same tick, every ticket wins', async () => {
  await withDashboard('dash-stream-setup', fakeActions(), async (dashboard, { job }) => {
    const stream = await opened(new URL('api/stream', dashboard.url), false);
    let from = stream.events.length;
    dashboard.refreshSetup();
    let events = await settled(stream, from);
    assert.deepEqual(kinds(events), ['tickets', 'workspaces']);
    assert.equal('changed' in events.find((item) => item.event === 'tickets')!.data, false);

    from = stream.events.length;
    dashboard.onStateChange(job, 'working');
    dashboard.refreshSetup();
    events = await settled(stream, from);
    assert.deepEqual(kinds(events), ['jobs', 'tickets', 'workspaces']);
    assert.equal('changed' in events.find((item) => item.event === 'tickets')!.data, false);
    stream.close();
  }, fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]));
});

test('dashboard stream: a change that arrives while its kind builds is sent by that kind\'s next build, after it; the other kinds go on meanwhile', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  const read = setup.workspaces.bind(setup);
  let held: ReturnType<typeof gate> | undefined;
  let building: (() => void) | undefined;
  setup.workspaces = async () => {
    building?.();
    await held?.wait;
    return read();
  };
  await withDashboard('dash-stream-during', fakeActions(), async (dashboard, { job }) => {
    const stream = await opened(new URL('api/stream?job=app/T-1', dashboard.url), true);
    const from = stream.events.length;
    held = gate();
    const started = new Promise<void>((resolve) => (building = resolve));
    dashboard.refreshSetup();
    await started;
    building = undefined;
    const release = held;
    held = undefined;
    // The workspaces build is held: the state change's workspaces wait for it, its jobs, job and tickets do not.
    dashboard.onStateChange(job, 'working');
    let events = await settled(stream, from);
    assert.deepEqual(kinds(events), ['job', 'jobs', 'tickets', 'tickets']);
    assert.equal('changed' in events.find((item) => item.event === 'tickets')!.data, false);
    assert.deepEqual(events.filter((item) => item.event === 'tickets')[1]!.data.changed, [{ workspace: 'app', ticket: 'T-1' }]);
    release.open();
    events = await settled(stream, from);
    assert.deepEqual(events.slice(-2).map((item) => item.event), ['workspaces', 'workspaces']);
    stream.close();
  }, setup);
});

test('dashboard stream: on a cold connect the jobs arrive while the tickets build is still held', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  const read = setup.tickets.bind(setup);
  const held = gate();
  setup.tickets = async (reads) => {
    await held.wait;
    return read(reads);
  };
  await withDashboard('dash-stream-cold', fakeActions(), async (dashboard) => {
    const stream = await openStream(new URL('api/stream', dashboard.url));
    await stream.seen('jobs');
    await stream.seen('workspaces');
    assert.equal(names(stream, 'tickets').length, 0);
    held.open();
    await stream.seen('tickets');
    const order = stream.events.map((item) => item.event);
    assert.ok(order.indexOf('jobs') < order.indexOf('tickets'));
    stream.close();
  }, setup);
});

test('dashboard stream: after a change the jobs arrive while that change\'s tickets build is still held, and the tickets follow with changed', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  const read = setup.tickets.bind(setup);
  let held: ReturnType<typeof gate> | undefined;
  setup.tickets = async (reads) => {
    await held?.wait;
    return read(reads);
  };
  await withDashboard('dash-stream-flush', fakeActions(), async (dashboard, { jobs, job }) => {
    const stream = await opened(new URL('api/stream', dashboard.url), false);
    const from = stream.events.length;
    held = gate();
    const working: Job = { ...job, state: 'working' };
    await jobs.write(working);
    dashboard.onStateChange(working, 'awaiting_review');
    const jobsEvent = await stream.next('jobs', (data) => data.jobs.some((entry: Job) => entry.ticket === 'T-1' && entry.state === 'working'));
    assert.equal(jobsEvent.remote, false);
    assert.equal(stream.events.slice(from).some((item) => item.event === 'tickets'), false);
    held.open();
    assert.deepEqual((await stream.next('tickets')).changed, [{ workspace: 'app', ticket: 'T-1' }]);
    stream.close();
  }, setup);
});

test('dashboard stream: a stream that connects during a tickets refresh gets the last built tickets at once without changed, then the fresh ones; one build serves both streams and nothing older follows', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5', 'Old title')]);
  const read = setup.tickets.bind(setup);
  let held: ReturnType<typeof gate> | undefined;
  let builds = 0;
  setup.tickets = async (reads) => {
    builds += 1;
    await held?.wait;
    return read(reads);
  };
  await withDashboard('dash-stream-cached', fakeActions(), async (dashboard) => {
    const first = await opened(new URL('api/stream', dashboard.url), false);
    held = gate();
    builds = 0;
    dashboard.refreshSetup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(builds, 1);
    const second = await openStream(new URL('api/stream', dashboard.url));
    const cached = await second.next('tickets');
    assert.equal(cached.tickets[0].title, 'Old title');
    assert.equal('changed' in cached, false);
    // The second stream joined the refresh that runs: no build of its own.
    assert.equal(builds, 1);
    setup.rows.tickets = [ticketRow('app', 'T-5', 'Fresh title')];
    held.open();
    const fresh = await second.next('tickets');
    assert.equal(fresh.tickets[0].title, 'Fresh title');
    assert.equal('changed' in fresh, false);
    assert.equal((await first.next('tickets', (data) => data.tickets[0].title === 'Fresh title')).tickets.length, 1);
    await settled(second, 0);
    assert.deepEqual(names(second, 'tickets').map((data) => data.tickets[0].title), ['Old title', 'Fresh title']);
    assert.deepEqual(names(first, 'tickets').map((data) => data.tickets[0].title), ['Old title', 'Fresh title']);
    assert.equal(builds, 1);
    first.close();
    second.close();
  }, setup);
});

test('dashboard stream: a change that arrives with no stream open while a tickets build runs waits behind it: a stream that joins that build gets a fresh build after it', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5', 'Old title')]);
  const read = setup.tickets.bind(setup);
  let held: ReturnType<typeof gate> | undefined;
  let builds = 0;
  // Each build reads its rows first, then waits: a held build answers what it read before the change.
  setup.tickets = async (reads) => {
    builds += 1;
    const rows = await read(reads);
    await held?.wait;
    return rows;
  };
  await withDashboard('dash-stream-closed-change', fakeActions(), async (dashboard) => {
    const gone = held = gate();
    const first = await openStream(new URL('api/stream', dashboard.url));
    await first.seen('jobs');
    assert.equal(builds, 1);
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // No stream is open: the change reaches no page, and the build that runs read before it.
    setup.rows.tickets = [ticketRow('app', 'T-5', 'Fresh title')];
    dashboard.refreshSetup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await openStream(new URL('api/stream', dashboard.url));
    await second.seen('jobs');
    // It joined the build that runs: none of its own.
    assert.equal(builds, 1);
    held = undefined;
    gone.open();
    const fresh = await second.next('tickets', (data) => data.tickets[0].title === 'Fresh title');
    assert.equal(fresh.tickets.length, 1);
    await settled(second, 0);
    assert.equal(names(second, 'tickets').at(-1).tickets[0].title, 'Fresh title');
    assert.equal(builds, 2);
    second.close();
  }, setup);
});

test('dashboard stream: a change with no stream open while a tickets build runs builds nothing after it; the next stream builds afresh', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5', 'Old title')]);
  const read = setup.tickets.bind(setup);
  let held: ReturnType<typeof gate> | undefined;
  let builds = 0;
  setup.tickets = async (reads) => {
    builds += 1;
    const rows = await read(reads);
    await held?.wait;
    return rows;
  };
  await withDashboard('dash-stream-closed-drop', fakeActions(), async (dashboard) => {
    const gone = held = gate();
    const first = await openStream(new URL('api/stream', dashboard.url));
    await first.seen('jobs');
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    setup.rows.tickets = [ticketRow('app', 'T-5', 'Fresh title')];
    dashboard.refreshSetup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    held = undefined;
    gone.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The outdated build ended for no page: no build after it, and its payload is not kept.
    assert.equal(builds, 1);
    const second = await openStream(new URL('api/stream', dashboard.url));
    const tickets = await second.next('tickets');
    assert.equal(tickets.tickets[0].title, 'Fresh title');
    await settled(second, 0);
    assert.deepEqual(names(second, 'tickets').map((data) => data.tickets[0].title), ['Fresh title']);
    assert.equal(builds, 2);
    second.close();
  }, setup);
});

test('dashboard stream: a failed tickets build is reported as dashboard-load-error with its kind, the jobs still arrive, and the tickets are built again RETRY_MS later', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  const read = setup.tickets.bind(setup);
  let calls = 0;
  setup.tickets = async (reads) => {
    calls += 1;
    if (calls === 1) {
      throw new Error('the Task folder could not be read');
    }
    return read(reads);
  };
  await withDashboard('dash-stream-failed', fakeActions(), async (dashboard) => {
    const stream = await openStream(new URL('api/stream', dashboard.url));
    assert.deepEqual(await stream.next('dashboard-load-error'), { kind: 'tickets' });
    await stream.seen('jobs');
    const failedAt = Date.now();
    const tickets = await stream.next('tickets');
    assert.ok(Date.now() - failedAt >= RETRY_MS - 200, 'the retry waits RETRY_MS');
    assert.deepEqual(tickets.tickets.map((row: { ticket: string }) => row.ticket), ['T-5']);
    assert.equal(calls, 2);
    stream.close();
  }, setup);
});

test('dashboard stream: GET api/jobs shares the jobs build a connect started; with none running it builds afresh', async () => {
  const actions = fakeActions();
  const host = actions.mergeRequestHost.bind(actions);
  let held: ReturnType<typeof gate> | undefined;
  let builds = 0;
  actions.mergeRequestHost = async (workspace) => {
    builds += 1;
    await held?.wait;
    return host(workspace);
  };
  await withDashboard('dash-stream-get', actions, async (dashboard) => {
    held = gate();
    const stream = await openStream(new URL('api/stream', dashboard.url));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const answer = fetchRaw(new URL('api/jobs', dashboard.url));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(builds, 1);
    held.open();
    const got = await answer;
    assert.equal(got.status, 200);
    assert.equal(JSON.parse(got.body).jobs.length, 2);
    await stream.seen('jobs');
    assert.equal(builds, 1);
    assert.equal((await fetchRaw(new URL('api/jobs', dashboard.url))).status, 200);
    assert.equal(builds, 2);
    stream.close();
  }, fakeSetup([workspaceRow('app')], []));
});

test('dashboard stream: GET api/jobs does not share a jobs build that a change waits behind: it builds its own beside it, and the change still gets its build after the running one', async () => {
  const actions = fakeActions();
  const host = actions.mergeRequestHost.bind(actions);
  let held: ReturnType<typeof gate> | undefined;
  let builds = 0;
  actions.mergeRequestHost = async (workspace) => {
    builds += 1;
    await held?.wait;
    return host(workspace);
  };
  await withDashboard('dash-stream-get-pending', actions, async (dashboard, { job }) => {
    held = gate();
    const stream = await openStream(new URL('api/stream', dashboard.url));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(builds, 1);
    // A change while the connect's build runs: it waits behind it.
    dashboard.onStateChange(job, 'working');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const answer = fetchRaw(new URL('api/jobs', dashboard.url));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(builds, 2, 'the read builds its own');
    held.open();
    assert.equal((await answer).status, 200);
    await stream.next('jobs');
    await stream.next('jobs');
    assert.equal(builds, 3, 'the change got its build after the connect\'s');
    stream.close();
  }, fakeSetup([workspaceRow('app')], []));
});

// The startup budget of a payload build over a busy box's state (400 jobs, 25 queued tickets in
// lands_after chains, 400 checks), in CPU time of this process: the clock also counts what other
// processes take of a busy machine.
const BUILD_BUDGET_MS = 2000;
test('startup: the real jobs and tickets payloads over 400 jobs, 25 chained queued tickets and 400 checks are built within the budget, alone, side by side and warm', { timeout: 120_000 }, async () => {
  const fixture = await startupFixture('stream-startup');
  const { setup, checks, queue } = startupReaders(fixture);
  const { jobs } = fixture;
  const actions = fakeActions();
  const toolCalls = new ToolCallCounter();
  const jobsBuild = (): ReturnType<typeof jobsPayload> => jobsPayload(jobs, setup, actions, toolCalls, new Landings(jobs));
  const ticketsBuild = (): ReturnType<typeof ticketsPayload> => ticketsPayload(setup, checks, queue);
  // A cold build: a job store (its duration history), readers, tool counter and landings of its own.
  const jobsCold = await coldest(() => {
    const store = new JobStore(fixture.env.state);
    return jobsPayload(store, startupReaders({ ...fixture, jobs: store }).setup, actions, new ToolCallCounter(), new Landings(store));
  });
  const ticketsCold = await coldest(() => {
    const fresh = startupReaders(fixture);
    return ticketsPayload(fresh.setup, fresh.checks, fresh.queue);
  });
  // The shared readers warmed once, as the cold builds above warmed theirs.
  await jobsBuild();
  await ticketsBuild();
  const [jobsBeside, ticketsBeside] = await Promise.all([timed(jobsBuild), timed(ticketsBuild)]);
  const jobsWarm = await timed(jobsBuild);
  const ticketsWarm = await timed(ticketsBuild);
  console.log(`jobs payload, CPU time: cold ${jobsCold.cpuMs.toFixed(0)} ms, beside tickets ${jobsBeside.cpuMs.toFixed(0)} ms, warm ${jobsWarm.cpuMs.toFixed(0)} ms`);
  console.log(`tickets payload, CPU time: cold ${ticketsCold.cpuMs.toFixed(0)} ms, beside jobs ${ticketsBeside.cpuMs.toFixed(0)} ms, warm ${ticketsWarm.cpuMs.toFixed(0)} ms`);
  // Every job, in order, with its exact tool calls; the queued tickets in their places.
  assert.equal(jobsCold.value.jobs.length, 400);
  assert.deepEqual(jobsCold.value.jobs.slice(0, 3).map((row) => row.ticket), ['J-1', 'J-10', 'J-100']);
  assert.equal(jobsCold.value.jobs.find((row) => row.ticket === 'J-1')!.tool_calls, 2000);
  assert.equal(jobsCold.value.jobs.find((row) => row.ticket === 'J-200')!.tool_calls, 20);
  assert.deepEqual(jobsWarm.value.jobs.map((row) => [row.ticket, row.tool_calls, row.cost_usd]), jobsCold.value.jobs.map((row) => [row.ticket, row.tool_calls, row.cost_usd]));
  const queued = ticketsCold.value.tickets.filter((row) => row.queue_position !== null);
  assert.equal(queued.length, 25);
  assert.deepEqual(queued.find((row) => row.ticket === 'Q-2')!.lands_after.map((row) => [row.ticket, row.state]), [['Q-1', 'planned'], ['J-20', 'pushed'], ['J-21', 'merged']]);
  assert.equal(ticketsCold.value.queue!.running, 3);
  assert.deepEqual(ticketsWarm.value, ticketsCold.value);
  for (const [name, measured] of Object.entries({ jobsCold, ticketsCold, jobsBeside, ticketsBeside, jobsWarm, ticketsWarm })) {
    assert.ok(measured.cpuMs < BUILD_BUDGET_MS, `${name} took ${measured.cpuMs.toFixed(0)} ms of CPU time (${measured.ms.toFixed(0)} ms by the clock)`);
  }
});
