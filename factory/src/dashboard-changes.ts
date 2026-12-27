// The dashboard's server-sent events. Jobs, workspaces and tickets build independently
// so a slow payload cannot block the others. Each kind queues changes behind its current
// build and numbers its payloads so a stream cannot receive an older one after a newer one.
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Change, type ChangeFeed, type DashboardContext, jobKey, type Marked, mergeChange, type Stream, type TicketKey } from './dashboard-context.js';
import { jobDetail, jobsPayload, ticketsPayload, withPreview, workspacesPayload } from './dashboard-payloads.js';
import { FactoryError } from './errors.js';
import { lineEntries, streamContext } from './job-stream.js';
import { describeEvent, followLines } from './watch.js';

export const MAX_STREAMS = 8;
const KEEP_ALIVE_MS = 15_000;
export const RETRY_MS = 3_000;
export const LOAD_ERROR_EVENT = 'dashboard-load-error';
// Command steps write their records before emitting completion events so detail can read them.
export const DETAIL_EVENTS: ReadonlySet<string> = new Set([
  'tests', 'tests_reused', 'e2e', 'merge_checked', 'dashboard_screenshots', 'visual_capture', 'visual_unsaved', 'visual_judgement', 'visual_confirmed', 'gate_level', 'tests_waiting', 'tests_started', 'e2e_waiting',
  'e2e_started', 'e2e_progress', 'prompt', 'auto_land',
]);

// The coordinator event carries no state. It tells the dashboard to read api/coordinator again.
export type FeedChange = Change & { coordinator?: true };
export interface DashboardFeed extends ChangeFeed {
  changed(change: FeedChange): void;
  jobsNow(): Promise<JobsPayload>;
}

type JobsPayload = Awaited<ReturnType<typeof jobsPayload>>;
type PayloadKind = 'jobs' | 'workspaces' | 'tickets';
const KINDS: readonly PayloadKind[] = ['jobs', 'workspaces', 'tickets'];
// Tickets use 'all' for a full refresh. Other payload kinds use undefined.
type Keys = 'all' | Map<string, TicketKey> | undefined;

interface Build {
  seq: number;
  to: 'all' | Set<Stream>;
  keys: Keys;
  data: Promise<unknown>;
}

interface KindState {
  seq: number;
  latest: { seq: number; data: unknown } | undefined;
  building: Build | undefined;
  pending: { keys: Keys } | undefined;
  retry: NodeJS.Timeout | undefined;
}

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

  // Omit changed on the first tickets event so the page can refresh any open ticket.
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

  const targets = (build: Build): Stream[] => [...streams].filter((stream) => build.to === 'all' || build.to.has(stream));

  // Retire the build and handle the pending change in the same turn so a new stream
  // cannot join an ended build. Drop a stale snapshot if there are no streams to refresh.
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

  function mark(kind: PayloadKind, keys: Keys): void {
    const state = states[kind];
    if (state.building !== undefined) {
      state.pending = { keys: state.pending === undefined ? keys : unionKeys(state.pending.keys, keys) };
    } else {
      start(kind, 'all', keys);
    }
  }

  // Give a new stream the last tickets snapshot while it waits for an in-flight refresh.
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

  // Bypass an in-flight jobs build when a change is marked or pending so a read after
  // a write can see the change.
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
    if (health !== undefined) {
      send(stream, 'health', health.list());
    }
    want(stream, 'jobs');
    send(stream, 'coordinator', {});
    want(stream, 'workspaces');
    want(stream, 'tickets');
    if (key === undefined) {
      return;
    }
    // Count complete log lines before reading detail so events written during that read
    // can trigger another refresh.
    const known = await readFile(jobs.eventsPath(...key), 'utf8').then((text) => text.split('\n').length - 1, () => 0);
    const job = await jobs.read(...key);
    if (job !== undefined) {
      send(stream, 'job', withPreview(await jobDetail(jobs, job, gateOn, actions, setup), preview?.statusFor(job), stream.remote));
    }
    const start = Number(from);
    const [workspaceName, ticketName] = key;
    // Build entries on one promise chain to preserve log order.
    let entries: Promise<void> = Promise.resolve();
    let detailQueued = false;
    try {
      await followLines(jobs.eventsPath(...key), true, (raw, line) => {
        const event = line >= start ? describeEvent(raw) : undefined;
        if (event !== undefined && event.lines.length > 0) {
          send(stream, 'event', { line, ts: event.ts, iteration: event.iteration, type: event.type, text: event.lines.join('\n') });
        }
        // Coalesce refreshes until the queued detail read starts.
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
      // A missing events.jsonl leaves the stream open for state changes.
      if (!(error instanceof FactoryError)) {
        throw error;
      }
    }
  }

  // Merge changes within one tick and serialize the detail reads across flushes.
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
      // Invalidate cached payloads even with no listeners. Queue a rebuild behind an in-flight
      // build in case a stream joins before it finishes.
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

  // Keep preview URLs and ports off the remote streams without changing the shared detail.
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

  async function jobChanged(key: TicketKey): Promise<void> {
    const job = await jobs.read(...key);
    changed(job !== undefined ? { jobs: true, job: key, workspaces: true, tickets: [key] } : { jobs: true, workspaces: true, tickets: 'all' });
  }

  return { openStream, changed, jobChanged, jobsNow };
}
