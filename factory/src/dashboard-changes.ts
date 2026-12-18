// The dashboard's change feed: one server-sent event stream per open page (openStream), which
// gets the health checks, the jobs, the start screen's data and, for a page that follows a job,
// its detail (again after each command step's end) and the lines of its Stream; and what the open
// pages are told after a change (changed, jobChanged), merged within one tick. Its state lives in
// changeFeed's closure, one per dashboard; the open streams are the context's.
//
// The jobs, workspaces and tickets payloads are each built once for every open stream (a build),
// and each kind is delivered on its own as soon as its build ends: a slow tickets build never holds
// the jobs back, nor the health checks, the coordinator's event or a followed job's detail. Per kind
// at most one build runs; a change that arrives while it runs waits (pending), with no stream open
// too, and starts one more build right after it while a stream is open, its ticket keys unioned. A
// connect joins the build that runs, or starts one for itself; during a tickets refresh it gets the
// last completed tickets at once meanwhile (without changed). Builds are numbered per kind and a
// stream never gets an older one after a newer one. A build that fails is reported to the streams it
// was for (dashboard-load-error, with the kind) and its kind is built again RETRY_MS later while any
// stream is open. GET api/jobs (jobsNow) shares the jobs build that runs unless a change waits behind
// it, and otherwise builds its own.
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Change, type ChangeFeed, type DashboardContext, jobKey, type Marked, mergeChange, type Stream, type TicketKey } from './dashboard-context.js';
import { jobDetail, jobsPayload, ticketsPayload, withPreview, workspacesPayload } from './dashboard-payloads.js';
import { FactoryError } from './errors.js';
import { lineEntries, streamContext } from './job-stream.js';
import { describeEvent, followLines } from './watch.js';

// The open event streams at most; one more is answered 503. A comment every KEEP_ALIVE_MS keeps
// each open.
export const MAX_STREAMS = 8;
const KEEP_ALIVE_MS = 15_000;
// How long after a failed build its kind is built again, while a stream is open (the page's
// reconnect delay, RECONNECT_MS of web/core.ts, alike).
export const RETRY_MS = 3_000;
// The event of a failed build: { kind }, the payload that could not be built.
export const LOAD_ERROR_EVENT = 'dashboard-load-error';
// The events of a followed job after which its page gets the job's detail again: the end of a
// command step, whose result the detail shows (its sidecar is written before the event), the
// dashboard's capture among them, and the paired screenshots' capture (published, or its evidence
// not saved), their advisory verdicts and their confirmation (Paired screenshots and its Confirm screenshots); and what the
// job page's progress strip and header read of the detail without a state change: the gate level, a
// test or e2e run waiting or started, a Cypress spec of the e2e run (src/dashboard-preparation.ts),
// a prompt (the MR text's), the automatic landing's actions.
export const DETAIL_EVENTS: ReadonlySet<string> = new Set([
  'tests', 'tests_reused', 'e2e', 'merge_checked', 'dashboard_screenshots', 'visual_capture', 'visual_unsaved', 'visual_judgement', 'visual_confirmed', 'gate_level', 'tests_waiting', 'tests_started', 'e2e_waiting',
  'e2e_started', 'e2e_progress', 'prompt', 'auto_land',
]);

// A change with one more kind than Change's: coordinator, the coordinator's state changed (an sf
// coordinator write, or a request for a status that POST api/coordinator/request opened;
// src/coordinator.ts); every page gets a coordinator event, on which its Home reads GET
// api/coordinator again. The event carries no state of its own.
export type FeedChange = Change & { coordinator?: true };
// jobsNow: the jobs payload of the build that runs, else of a fresh one (GET api/jobs).
export interface DashboardFeed extends ChangeFeed {
  changed(change: FeedChange): void;
  jobsNow(): Promise<JobsPayload>;
}

type JobsPayload = Awaited<ReturnType<typeof jobsPayload>>;
// The payloads built for every stream.
type PayloadKind = 'jobs' | 'workspaces' | 'tickets';
const KINDS: readonly PayloadKind[] = ['jobs', 'workspaces', 'tickets'];
// The tickets a tickets build names (changed), 'all' for none; undefined for the other kinds.
type Keys = 'all' | Map<string, TicketKey> | undefined;

// One build of a kind: its number, the streams it is for ('all': every open stream; a connect's
// build: the streams that joined it) and the ticket keys of the changes it answers.
interface Build {
  seq: number;
  to: 'all' | Set<Stream>;
  keys: Keys;
  data: Promise<unknown>;
}

// A kind's builds: the last number given, the last completed payload, the build that runs, the
// changes that wait for it to end (their keys), and the retry timer after a failure.
interface KindState {
  seq: number;
  latest: { seq: number; data: unknown } | undefined;
  building: Build | undefined;
  pending: { keys: Keys } | undefined;
  retry: NodeJS.Timeout | undefined;
}

// The keys of both: 'all' wins, else unioned.
function unionKeys(a: Keys, b: Keys): Keys {
  if (a === 'all' || b === 'all') {
    return 'all';
  }
  if (a === undefined || b === undefined) {
    return a ?? b;
  }
  return new Map([...a, ...b]);
}

export function changeFeed(ctx: DashboardContext): DashboardFeed {
  const { jobs, actions, setup, checks, queue, health, gateOn, toolCalls, streams, send, empty, preview } = ctx;
  const states = Object.fromEntries(KINDS.map((kind) => [kind, { seq: 0, latest: undefined, building: undefined, pending: undefined, retry: undefined }])) as Record<PayloadKind, KindState>;
  // The number of the last build of each kind each stream got.
  const seen = new WeakMap<Stream, Record<PayloadKind, number>>();
  const seenOf = (stream: Stream): Record<PayloadKind, number> => {
    let found = seen.get(stream);
    if (found === undefined) {
      found = { jobs: 0, workspaces: 0, tickets: 0 };
      seen.set(stream, found);
    }
    return found;
  };

  function payload(kind: PayloadKind): Promise<unknown> {
    switch (kind) {
      case 'jobs':
        return jobsPayload(jobs, setup, actions, toolCalls);
      case 'workspaces':
        return workspacesPayload(setup, ctx.stateDir);
      case 'tickets':
        return ticketsPayload(setup, checks, queue, ctx.planner);
    }
  }

  // A kind's payload sent to a stream unless it got that build or a newer one: jobs with the stream's
  // remote; tickets with changed (the build's keys) unless every ticket was marked or it is the
  // stream's first tickets event.
  function sendPayload(stream: Stream, kind: PayloadKind, seq: number, data: unknown, keys: Keys): void {
    const got = seenOf(stream);
    if (got[kind] >= seq) {
      return;
    }
    const first = got[kind] === 0;
    got[kind] = seq;
    const shown = data as Record<string, unknown>;
    if (kind === 'jobs') {
      send(stream, kind, { ...shown, remote: stream.remote });
    } else if (kind === 'tickets' && keys instanceof Map && !first) {
      send(stream, kind, { ...shown, changed: [...keys.values()].map(([workspace, ticket]) => ({ workspace, ticket })) });
    } else {
      send(stream, kind, shown);
    }
  }

  // The open streams a build is for.
  const targets = (build: Build): Stream[] => [...streams].filter((stream) => build.to === 'all' || build.to.has(stream));

  // Starts a build of a kind for to, answering the changes of keys. Its end, in one synchronous step (no
  // connect can join a build that has ended): the build stops running, it is delivered (or its failure
  // reported and the retry armed), then the pending build, if any, starts; with no stream open by then
  // none starts, and the build just ended is not kept as the last payload (a change came after it).
  function start(kind: PayloadKind, to: Build['to'], keys: Keys): Build {
    const state = states[kind];
    state.seq += 1;
    const build: Build = { seq: state.seq, to, keys, data: payload(kind) };
    state.building = build;
    const ended = (deliver: () => void): void => {
      if (state.building === build) {
        state.building = undefined;
      }
      try {
        deliver();
      } finally {
        const pending = state.pending;
        state.pending = undefined;
        if (pending !== undefined && streams.size > 0) {
          start(kind, 'all', pending.keys);
        } else if (pending !== undefined) {
          state.latest = undefined;
        }
      }
    };
    build.data.then((data) => ended(() => {
      if (state.latest === undefined || state.latest.seq < build.seq) {
        state.latest = { seq: build.seq, data };
      }
      for (const stream of targets(build)) {
        sendPayload(stream, kind, build.seq, data, build.keys);
      }
    }), (error: unknown) => ended(() => {
      console.error(error);
      for (const stream of targets(build)) {
        send(stream, LOAD_ERROR_EVENT, { kind });
      }
      if (state.retry === undefined) {
        state.retry = setTimeout(() => {
          state.retry = undefined;
          if (streams.size > 0) {
            mark(kind, build.keys ?? (kind === 'tickets' ? 'all' : undefined));
          }
        }, RETRY_MS);
        state.retry.unref();
      }
    })).catch((error: unknown) => console.error(error));
    return build;
  }

  // A change of a kind for every stream: a build now, or after the one that runs.
  function mark(kind: PayloadKind, keys: Keys): void {
    const state = states[kind];
    if (state.building !== undefined) {
      state.pending = { keys: state.pending === undefined ? keys : unionKeys(state.pending.keys, keys) };
    } else {
      start(kind, 'all', keys);
    }
  }

  // A new stream's kind: the build that runs, joined (during a tickets refresh, with the last completed
  // tickets at once meanwhile), or a build of its own.
  function want(stream: Stream, kind: PayloadKind): void {
    const state = states[kind];
    const building = state.building;
    if (building === undefined) {
      start(kind, new Set([stream]), kind === 'tickets' ? 'all' : undefined);
      return;
    }
    if (kind === 'tickets' && state.latest !== undefined) {
      sendPayload(stream, kind, state.latest.seq, state.latest.data, undefined);
    }
    if (building.to !== 'all') {
      building.to.add(stream);
    }
  }

  // GET api/jobs: the build that runs while no change of the jobs waits behind it (a page's startup
  // read shares its stream's); with a change waiting, a build of its own beside it, so a read after a
  // write never answers from before it; with none running, a fresh build (for no stream).
  function jobsNow(): Promise<JobsPayload> {
    const building = states.jobs.building;
    if (building !== undefined && (states.jobs.pending !== undefined || marked?.jobs === true)) {
      return jobsPayload(jobs, setup, actions, toolCalls);
    }
    return (building ?? start('jobs', new Set(), undefined)).data as Promise<JobsPayload>;
  }

  async function openStream(req: IncomingMessage, res: ServerResponse, query: URLSearchParams, remote: boolean): Promise<void> {
    const [workspace, ticket, ...more] = (query.get('job') ?? '').split('/');
    const from = query.get('from') ?? '0';
    let key: [string, string] | undefined;
    if (query.has('job')) {
      key = more.length === 0 ? jobKey(workspace, ticket) : undefined;
      if (key === undefined || (await jobs.read(...key)) === undefined) {
        empty(res, 404);
        return;
      }
    }
    if (!/^\d{1,9}$/.test(from)) {
      empty(res, 404);
      return;
    }
    if (req.socket.destroyed) {
      return;
    }
    if (streams.size >= MAX_STREAMS) {
      empty(res, 503);
      return;
    }
    const stream: Stream = { res, job: key, abort: new AbortController(), remote };
    streams.add(stream);
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), KEEP_ALIVE_MS);
    const end = (): void => {
      clearInterval(keepAlive);
      stream.abort.abort();
      streams.delete(stream);
    };
    req.once('close', end);
    res.once('close', end);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
    res.flushHeaders();
    // The health checks first: the light is right from the connect on.
    if (health !== undefined) {
      send(stream, 'health', health.list());
    }
    // The jobs, then the start screen's data, each as its build ends; later again after each change.
    want(stream, 'jobs');
    // The Home reads the coordinator's state once on every connect (a reconnect's too), then after each change.
    send(stream, 'coordinator', {});
    want(stream, 'workspaces');
    want(stream, 'tickets');
    if (key === undefined) {
      return;
    }
    // The complete lines of the log, counted before the detail is built: the detail shows them, so
    // only a later line's event sends it again.
    const known = await readFile(jobs.eventsPath(...key), 'utf8').then((text) => text.split('\n').length - 1, () => 0);
    const job = await jobs.read(...key);
    if (job !== undefined) {
      send(stream, 'job', withPreview(await jobDetail(jobs, job, gateOn, actions, setup), preview?.statusFor(job), stream.remote));
    }
    const start = Number(from);
    const [workspaceName, ticketName] = key;
    // The job's Stream: each line's entries, built asynchronously but sent strictly in
    // line order on one promise chain; the job's files are read fresh for each line.
    let entries: Promise<void> = Promise.resolve();
    // Whether a fresh detail of the job is queued on that chain and not yet built.
    let detailQueued = false;
    try {
      await followLines(jobs.eventsPath(...key), true, (raw, line) => {
        const event = line >= start ? describeEvent(raw) : undefined;
        if (event !== undefined && event.lines.length > 0) {
          send(stream, 'event', { line, ts: event.ts, iteration: event.iteration, type: event.type, text: event.lines.join('\n') });
        }
        // A line of DETAIL_EVENTS written after the connect (a command step's end: its result is written
        // before its event): the job's detail again, once for the lines read together.
        if (event !== undefined && line >= known && DETAIL_EVENTS.has(event.type) && !detailQueued) {
          detailQueued = true;
          entries = entries.then(async () => {
            detailQueued = false;
            const current = stream.abort.signal.aborted ? undefined : await jobs.read(...key);
            if (current !== undefined && !stream.abort.signal.aborted) {
              send(stream, 'job', withPreview(await jobDetail(jobs, current, gateOn, actions, setup), preview?.statusFor(current), stream.remote));
            }
          }).catch((error: unknown) => console.error(error));
        }
        if (line >= start) {
          entries = entries.then(async () => {
            if (stream.abort.signal.aborted) {
              return;
            }
            const built = await lineEntries(raw, line, streamContext(jobs, workspaceName, ticketName));
            if (built.length > 0) {
              send(stream, 'entries', { line, entries: built });
            }
          }).catch((error: unknown) => console.error(error));
        }
      }, stream.abort.signal);
    } catch (error) {
      // A job without events.jsonl yet has nothing to follow; the stream stays open for state changes.
      if (!(error instanceof FactoryError)) {
        throw error;
      }
    }
  }

  // What the open pages are told after a change: the kinds marked by the calls of changed within
  // one tick, merged (keys unioned, 'all' wins over keys), and handed on by one flush: each marked
  // kind to its builds (mark), the coordinator's event to every page, and the changed jobs' details,
  // built one flush after another, to the pages that follow them.
  let marked: Marked | undefined;
  let coordinatorMarked = false;
  let flushQueued = false;
  let details: Promise<void> = Promise.resolve();
  function changed(change: FeedChange): void {
    marked = mergeChange(marked, change);
    coordinatorMarked ||= change.coordinator === true;
    if (!flushQueued) {
      flushQueued = true;
      setImmediate(flush);
    }
  }
  function flush(): void {
    flushQueued = false;
    const change = marked;
    const coordinator = coordinatorMarked;
    marked = undefined;
    coordinatorMarked = false;
    if (change === undefined) {
      return;
    }
    if (streams.size === 0) {
      // Nothing is built for no page: the last payloads of the kinds changed are outdated, and no new
      // stream gets them meanwhile. A build that runs is outdated too: the change waits behind it
      // (pending), so a stream that joins it gets a fresh build after it.
      for (const kind of KINDS.filter((each) => (each === 'tickets' ? change.tickets !== undefined : change[each]))) {
        states[kind].latest = undefined;
        if (states[kind].building !== undefined) {
          mark(kind, kind === 'tickets' ? change.tickets : undefined);
        }
      }
      return;
    }
    if (change.jobs) {
      mark('jobs', undefined);
    }
    if (change.workspaces) {
      mark('workspaces', undefined);
    }
    if (change.tickets !== undefined) {
      mark('tickets', change.tickets);
    }
    if (coordinator) {
      for (const stream of streams) {
        send(stream, 'coordinator', {});
      }
    }
    const keys = [...change.job.values()];
    if (keys.length > 0) {
      details = details.then(() => sendDetails(keys)).catch((error: unknown) => console.error(error));
    }
  }

  // Each changed job's detail, built once, to the pages that follow it (one job event per job), its
  // preview projected for each page's port without changing the shared detail.
  async function sendDetails(keys: TicketKey[]): Promise<void> {
    for (const [workspace, ticket] of keys) {
      const followers = [...streams].filter((stream) => stream.job?.[0] === workspace && stream.job[1] === ticket);
      const job = followers.length > 0 ? await jobs.read(workspace, ticket) : undefined;
      if (job === undefined) {
        continue;
      }
      const detail = await jobDetail(jobs, job, gateOn, actions, setup);
      const view = preview?.statusFor(job);
      for (const stream of followers) {
        send(stream, 'job', withPreview(detail, view, stream.remote));
      }
    }
  }

  // A job's change: the jobs, the job, the setup data (a job that starts or ends changes the
  // tickets and the live counts), its ticket; a job that is gone changes every ticket (a page
  // following an archived job sees it gone from the list).
  async function jobChanged(key: TicketKey): Promise<void> {
    const job = await jobs.read(...key);
    changed(job !== undefined ? { jobs: true, job: key, workspaces: true, tickets: [key] } : { jobs: true, workspaces: true, tickets: 'all' });
  }

  return { openStream, changed, jobChanged, jobsNow };
}
