// A raw HTTP client of the Dashboard for tests: one request with full control of method, headers
// and body (fetchRaw), an action POST as the page sends it (act), a server-sent event stream
// (openStream), a fake DashboardActions that records every call (fakeActions), a fake
// DashboardSetup with settable workspaces, tickets and Task files that records every change
// (fakeSetup), a job of commands that left files, as the engine writes it (commandJob), with a sound
// for them (wav), and the server's rules on a test's own job and detail payloads (served,
// servedDetail).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { get, request, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { ChainRow } from '../../src/chains.js';
import type { TicketOwner } from '../../src/conversation.js';
import type { DashboardActions, DashboardSetup } from '../../src/dashboard.js';
import { withoutSimplify, withPageLabels } from '../../src/dashboard-payloads.js';
import { FactoryError } from '../../src/errors.js';
import type { MrInput } from '../../src/execution.js';
import { recordOwnStep } from '../../src/execution/review-result-hooks.js';
import type { Job, JobStore } from '../../src/jobs.js';
import type { LedgerEntry } from '../../src/ledger.js';
import { fileNames } from '../../src/own-files.js';
import { type OwnStepOutcome, ownStepEvent } from '../../src/own-step-result.js';
import { Redactor } from '../../src/redact.js';
import { type JobFacts, jobActions, settleEntries, stopFields } from '../../src/stops.js';
import { type StopBatch, stopFindings } from '../../src/stop-findings.js';
import type { AddWorkspaceOptions, ArchivedRow, JobDependencies, TicketInput, TicketRow, WorkspaceRow } from '../../src/setup.js';
import { type WorkspaceEdit, workspaceColor } from '../../src/registry.js';
import { taskSha256 } from '../../src/task-file.js';
import { buildWorkflow, validateEffectiveWorkflow } from '../../src/workflow.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { type WorkflowSnapshotV1, workflowSnapshotDigest, writeWorkflowSnapshot } from '../../src/workflow-snapshot.js';

export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; media-src 'self'; frame-ancestors 'none'";

export interface Reply {
  status: number;
  headers: IncomingMessage['headers'];
  body: string;
  // The body's bytes as they came (an image, SF-064).
  raw: Buffer;
}

export interface RawOptions {
  method?: string;
  host?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  // Sends the body in chunks of this size, without Content-Length (chunked transfer).
  chunk?: number;
}

export function fetchRaw(url: URL | string, options: RawOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const headers: Record<string, string> = { ...(options.host !== undefined ? { host: options.host } : {}), ...(options.headers ?? {}) };
    const data = options.body === undefined ? undefined : Buffer.from(options.body);
    if (data !== undefined && options.chunk === undefined) {
      headers['content-length'] = String(data.length);
    }
    let settled = false;
    const req = request(target, { method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        settled = true;
        const raw = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw.toString('utf8'), raw });
      });
    });
    // A server that answers (413) before the body is complete resets the connection while the
    // client still writes; the answer counts, the write error does not.
    req.on('error', (error) => {
      if (!settled) {
        reject(error);
      }
    });
    if (data !== undefined && options.chunk !== undefined) {
      for (let offset = 0; offset < data.length; offset += options.chunk) {
        req.write(data.subarray(offset, offset + options.chunk));
      }
      req.end();
    } else {
      req.end(data);
    }
  });
}

// POST api/jobs/<key>/<action> as the page does: the exact Origin, JSON, a JSON body.
export function act(base: URL, path: string, body: unknown, overrides: RawOptions = {}): Promise<Reply> {
  const origin = `http://${base.hostname}:${base.port}`;
  return fetchRaw(new URL(path, base), {
    method: 'POST',
    ...overrides,
    headers: { origin, 'content-type': 'application/json', ...(overrides.headers ?? {}) },
    body: overrides.body ?? JSON.stringify(body),
  });
}

export interface SseEvent {
  event: string;
  data: any;
}

export interface Stream {
  status: number;
  headers: IncomingMessage['headers'];
  events: SseEvent[];
  // The next event of that name (matching) after the ones of that name already taken or passed over:
  // the kinds are sent each as its build ends, so events of other names, before or after, do not count.
  next(event: string, match?: (data: any) => boolean): Promise<any>;
  // An event of that name received at any time, taken or not, without taking it: for an event whose
  // order against the others is not fixed (a state line of events.jsonl, read by the follower,
  // may come before or after the jobs refresh of the same transition).
  seen(event: string, match?: (data: any) => boolean): Promise<any>;
  // The connect's first jobs, workspaces and tickets events, in whatever order their builds ended, taken.
  opened(): Promise<void>;
  close(): void;
}

export function openStream(url: URL): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = get(url, (res) => {
      const events: SseEvent[] = [];
      // Per event name: the index after the last event of that name taken or passed over.
      const taken = new Map<string, number>();
      let wake: (() => void) | undefined;
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const name = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (name !== undefined && data !== undefined) {
            events.push({ event: name, data: JSON.parse(data) });
            wake?.();
          }
        }
      });
      res.on('error', () => undefined);
      const stream: Stream = {
        status: res.statusCode ?? 0,
        headers: res.headers,
        events,
        async next(event, match = () => true) {
          const deadline = Date.now() + 10_000;
          for (;;) {
            for (let index = taken.get(event) ?? 0; index < events.length; index += 1) {
              const candidate = events[index]!;
              if (candidate.event === event) {
                taken.set(event, index + 1);
                if (match(candidate.data)) {
                  return candidate.data;
                }
              }
            }
            if (Date.now() > deadline) {
              assert.fail(`no ${event} event; got ${JSON.stringify(events.map((item) => item.event))}`);
            }
            await new Promise<void>((done) => {
              wake = done;
              setTimeout(done, 100);
            });
          }
        },
        async seen(event, match = () => true) {
          const deadline = Date.now() + 10_000;
          for (;;) {
            const found = events.find((candidate) => candidate.event === event && match(candidate.data));
            if (found !== undefined) {
              return found.data;
            }
            if (Date.now() > deadline) {
              assert.fail(`no ${event} event; got ${JSON.stringify(events.map((item) => item.event))}`);
            }
            await new Promise<void>((done) => {
              wake = done;
              setTimeout(done, 100);
            });
          }
        },
        async opened() {
          for (const event of ['jobs', 'workspaces', 'tickets']) {
            await stream.next(event);
          }
        },
        close() {
          req.destroy();
        },
      };
      resolve(stream);
    });
    req.once('error', reject);
  });
}

// A push's approval as a request carries it (the run, the commit).
type Approved = { run?: string; commit: string };
export type Call =['start', string, string] | ['answerStep', string, string, string, string, string] |['approve', string, string] | ['approve', string, string, Approved] | ['abort', string, string, boolean] | ['say', string, string, string] | ['retryReview', string, string] | ['retryMr', string, string] | ['acceptGate', string, string] | ['settle', string, string, string, string, string] | ['archiveFinished', string, string]
  | ['createMergeRequest', string, string] | ['createMergeRequest', string, string, Approved] | ['mergeMergeRequest', string, string] | ['mergeRequestStatus', string, string]
  | ['pause', string, string] | ['resumePaused', string, string, string] | ['restart', string, string, boolean]
  | ['handover', string, string] | ['takeback', string, string] | ['handedDone', string, string] | ['markMerged', string, string] | ['checkHandedOver', string, string, number]
  | ['mergeRequestView', string, string] | ['saveMr', string, string, MrInput] | ['resetMr', string, string]
  // The last review's comments (SF-309-3).
  | ['sendLastReview', string, string, number, string[], string[]] | ['dismissLastReview', string, string, number, string[]]
  // The stop card's batch of a stop's findings.
  | ['settleBatch', string, string, StopBatch]
  // The paired screenshots' Confirm screenshots (SF-397).
  | ['confirmScreenshots', string, string, string, string]
  // A decision batch's Yes or No (decide), with the authority the dashboard gave it (undefined: none).
  | ['confirmDecisionBatch', string, string, string, string, unknown];

export interface FakeActions extends DashboardActions {
  calls: Call[];
  // What the next calls answer: a value, a FactoryError or any error to throw, or a function.
  answer: unknown;
  // What mergeRequestHost answers for every workspace; its calls are not recorded (every payload asks).
  mrHost: { host: 'github' | 'gitlab' | null; reason: string | null };
  // What mergeRequestView answers (SF-080): undefined, the view, or an error to throw.
  mrView: unknown;
}

// Records every call and answers with `answer` (thrown when it is an Error; awaited when it is a
// function returning a promise), so a test can see exactly what reached the Execution.
export function fakeActions(answer: unknown = { state: 'pushed', branch: 'T-1-demo' }): FakeActions {
  const fake: FakeActions = {
    calls: [],
    answer,
    start: (workspace, ticket) => reply(['start', workspace, ticket]),
    // A push's approval (the run and the commit the page showed) is recorded when the request carries one.
    approve: (workspace, ticket, _asIs, approved) => reply(approved === undefined ? ['approve', workspace, ticket] : ['approve', workspace, ticket, approved]),
    abort: (workspace, ticket, discard) => reply(['abort', workspace, ticket, discard]),
    say: (workspace, ticket, message) => reply(['say', workspace, ticket, message]),
    retryReview: (workspace, ticket) => reply(['retryReview', workspace, ticket]),
    retryMr: (workspace, ticket) => reply(['retryMr', workspace, ticket]),
    answerStep: (workspace, ticket, said, text, at) => reply(['answerStep', workspace, ticket, said, text, at ?? '']),
    acceptGate: (workspace, ticket) => reply(['acceptGate', workspace, ticket]),
    settle: ((workspace: string, ticket: string, first: string | StopBatch, decision?: string, note?: string) => (typeof first === 'string'
      ? reply(['settle', workspace, ticket, first, decision ?? '', note ?? '']) : reply(['settleBatch', workspace, ticket, first]))) as FakeActions['settle'],
    archiveFinished: (workspace, ticket) => reply(['archiveFinished', workspace, ticket]),
    createMergeRequest: (workspace, ticket, approved) => reply(approved === undefined ? ['createMergeRequest', workspace, ticket] : ['createMergeRequest', workspace, ticket, approved]),
    mergeMergeRequest: (workspace, ticket) => reply(['mergeMergeRequest', workspace, ticket]),
    mergeRequestStatus: (workspace, ticket) => reply(['mergeRequestStatus', workspace, ticket]),
    pause: (workspace, ticket) => reply(['pause', workspace, ticket]),
    resumePaused: (workspace, ticket, message) => reply(['resumePaused', workspace, ticket, message ?? '']),
    restart: (workspace, ticket, keepFiles) => reply(['restart', workspace, ticket, keepFiles ?? false]),
    handover: (workspace, ticket) => reply(['handover', workspace, ticket]),
    takeback: (workspace, ticket) => reply(['takeback', workspace, ticket]),
    handedDone: (workspace, ticket) => reply(['handedDone', workspace, ticket]),
    markMerged: (workspace, ticket) => reply(['markMerged', workspace, ticket]),
    // The job detail's push check (SF-073): recorded, and answered with the job unchanged.
    checkHandedOver: async (workspace, ticket, minIntervalMs) => {
      fake.calls.push(['checkHandedOver', workspace, ticket, minIntervalMs ?? 0]);
      return { state: 'handed_over', branch: '' };
    },
    mrHost: { host: 'github', reason: null },
    mergeRequestHost: async () => fake.mrHost,
    // The Merge request screen (SF-080): the view's reads are recorded and answered with mrView.
    mrView: undefined,
    mergeRequestView: async (workspace, ticket) => {
      fake.calls.push(['mergeRequestView', workspace, ticket]);
      if (fake.mrView instanceof Error) {
        throw fake.mrView;
      }
      return fake.mrView as Awaited<ReturnType<DashboardActions['mergeRequestView']>>;
    },
    saveMr: (workspace, ticket, input) => reply(['saveMr', workspace, ticket, input]),
    resetMr: (workspace, ticket) => reply(['resetMr', workspace, ticket]),
    sendLastReview: (workspace, ticket, iteration, ids, shownIds) => reply(['sendLastReview', workspace, ticket, iteration, ids, shownIds]),
    dismissLastReview: (workspace, ticket, iteration, ids) => reply(['dismissLastReview', workspace, ticket, iteration, ids]),
    confirmScreenshots: (workspace, ticket, sha256, actor) => reply(['confirmScreenshots', workspace, ticket, sha256, actor]),
    confirmDecisionBatch: (workspace, ticket, batch, answer, authority) => reply(['confirmDecisionBatch', workspace, ticket, batch, answer, authority]),
  };
  async function reply(call: Call): Promise<any> {
    fake.calls.push(call);
    const value = typeof fake.answer === 'function' ? await (fake.answer as () => unknown)() : fake.answer;
    if (value instanceof Error || value instanceof FactoryError) {
      throw value;
    }
    return value;
  }
  return fake;
}

export type SetupCall = ['saveTask', string, string, string, string] | ['addWorkspace', string, string] | ['addWorkspace', string, string, AddWorkspaceOptions] | ['removeWorkspace', string] | ['createTicket', TicketInput]
  // The Workspaces dialog's Edit and the Morning digest section (SF-103).
  | ['editWorkspace', string, Omit<WorkspaceEdit, 'read_checkout'> & { path?: string }] | ['saveDigestSettings', { times?: string[]; weekdays_only?: boolean; language?: string }]
  | ['archiveTicket', string, string] | ['restoreTicket', string, string] | ['deleteArchivedTicket', string, string] | ['setTicketOwner', string, string, TicketOwner]
  // A ticket's planning chat link (SF-208).
  | ['setPlanningChat', string, string, string | null]
  // A ticket's images (SF-064): the upload's bytes as hex and its name (null without one).
  | ['addAttachment', string, string, string, string | null] | ['removeAttachment', string, string, string]
  // Approve plan: the revision's sha256 as the page sent it; with points (SF-379), the proposal id too.
  | ['approvePlan', string, string, string | undefined] | ['approvePlan', string, string, string | undefined, string]
  // Refresh of a Jira plan: the sha256 the page sent.
  | ['refreshPlan', string, string, string | undefined];

export interface FakeSetup extends DashboardSetup {
  rows: { workspaces: WorkspaceRow[]; tickets: TicketRow[]; archived: ArchivedRow[]; jobDependencies: JobDependencies[]; chains: ChainRow[] };
  // The Task files taskText reads, by "<ws>/<ticket>" (archived: "<ws>/archive/<ticket>"); a
  // missing one is task_not_found. taskTitle reads the title of the active one.
  texts: Map<string, string>;
  // The taskText calls, in order: "<ws>/<ticket>" or "<ws>/archive/<ticket>".
  reads: string[];
  // The modification time taskFile answers (SF-081).
  mtime: string;
  calls: SetupCall[];
  // The workspaces payload's settings (SF-103).
  settings: Awaited<ReturnType<DashboardSetup['workspaceSettings']>>;
  // What the next change answers: a value, an error to throw, or a function.
  answer: unknown;
  // Why the search cannot read the archive, null while it can. The live listing never fails.
  archiveFailure: Error | null;
  // The images readAttachment serves (SF-064), by "<ws>/<ticket>/<name>"; a missing one is
  // attachment_missing.
  images: Map<string, { type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: Buffer }>;
  // The planning chat links planningOf reads (SF-208), by "<ws>/<ticket>"; else the listed row's.
  chats: Map<string, string>;
}

export function workspaceRow(name: string, path = `/srv/${name}`, liveJobs = 0, handoff: WorkspaceRow['handoff'] = null): WorkspaceRow {
  return {
    name, path, liveJobs, problem: null, handoff, color: workspaceColor(name), app: name, description: null, derived_description: null, digest: { track: false, my_work: false },
    planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null,
  };
}

export function ticketRow(workspace: string, ticket: string, title = `Ticket ${ticket}`, draft = true, job: TicketRow['job'] = null): TicketRow {
  return { workspace, ticket, title, base: 'main', draft, request: null, owner: 'chatgpt', planning_chat: null, job, lands_after: [], attachments: [] };
}

// Lists rows and records every change; the change answers with `answer` (thrown when it is an
// Error; awaited when it is a function) or, by default, with a plausible result.
export function fakeSetup(workspaces: WorkspaceRow[] = [], tickets: TicketRow[] = [], archived: ArchivedRow[] = []): FakeSetup {
  const fake: FakeSetup = {
    rows: { workspaces, tickets, archived, jobDependencies: [], chains: [] },
    texts: new Map(),
    reads: [],
    mtime: '2026-11-05T09:00:00.000Z',
    calls: [],
    settings: { handoff_default: 'checkout', digest: { times: ['08:00'], weekdays_only: true, language: 'English' } },
    answer: undefined,
    archiveFailure: null,
    images: new Map(),
    chats: new Map(),
    addAttachment: (workspace, ticket, data, name) => reply(['addAttachment', workspace, ticket, Buffer.from(data).toString('hex'), name ?? null], { name: name ?? '1.png', bytes: data.byteLength, type: 'image/png' }),
    removeAttachment: (workspace, ticket, name) => reply(['removeAttachment', workspace, ticket, name], { name }),
    readAttachment: async (workspace, ticket, name) => {
      const image = fake.images.get(`${workspace}/${ticket}/${name}`);
      if (image === undefined) {
        throw new FactoryError('attachment_missing', `.software-factory/${ticket}/${name} does not exist.`);
      }
      return { name, bytes: image.data.byteLength, type: image.type, data: image.data };
    },
    taskText: async (workspace, ticket, archived = false) => {
      const key = archived ? `${workspace}/archive/${ticket}` : `${workspace}/${ticket}`;
      fake.reads.push(key);
      const text = fake.texts.get(key);
      if (text === undefined) {
        throw new FactoryError('task_not_found', `No Task file for ${key}.`);
      }
      return text;
    },
    // The planned ticket page (SF-081): the text as taskText reads it, its sha256 and mtime.
    taskFile: async (workspace, ticket) => {
      const text = await fake.taskText(workspace, ticket);
      return { text, sha256: taskSha256(text), mtime: fake.mtime };
    },
    // Save (SF-081): recorded; by default the text is written over the active one, as the writer does.
    saveTask: async (workspace, ticket, content, sha256) => {
      const result = await reply(['saveTask', workspace, ticket, content, sha256], { path: `.software-factory/${ticket}.md`, status: 'replaced', bytes: Buffer.byteLength(content), sha256: taskSha256(content) });
      if (fake.answer === undefined) {
        fake.texts.set(`${workspace}/${ticket}`, content);
      }
      return result;
    },
    // Approve plan: recorded, the proposal id only when given; by default the sha256 given (else the active text's), now, recorded.
    approvePlan: async (workspace, ticket, sha256, proposalId) => reply(proposalId === undefined ? ['approvePlan', workspace, ticket, sha256] : ['approvePlan', workspace, ticket, sha256, proposalId], {
      sha256: sha256 ?? taskSha256(fake.texts.get(`${workspace}/${ticket}`) ?? ''), approved_at: new Date().toISOString(), recorded: true,
    }),
    // Refresh: recorded; by default unchanged, over the active text.
    refreshPlan: async (workspace, ticket, sha256) => reply(['refreshPlan', workspace, ticket, sha256], {
      changed: false, sha256: sha256 ?? taskSha256(fake.texts.get(`${workspace}/${ticket}`) ?? ''), jira_points: null,
    }),
    taskTitle: async (workspace, ticket) => /^title: (.*)$/m.exec(fake.texts.get(`${workspace}/${ticket}`) ?? '')?.[1] ?? null,
    workspaces: async () => fake.rows.workspaces,
    tickets: async () => fake.rows.tickets,
    jobDependencies: async () => fake.rows.jobDependencies,
    chains: async () => fake.rows.chains,
    archivedTickets: async () => fake.rows.archived,
    searchArchivedTickets: async (only) => {
      if (fake.archiveFailure !== null) {
        throw fake.archiveFailure;
      }
      return fake.rows.archived.filter((row) => only === null || row.workspace === only);
    },
    archiveTicket: (workspace, ticket) => reply(['archiveTicket', workspace, ticket], { workspace, ticket, path: `.software-factory/archive/${ticket}.md`, jobArchived: false }),
    restoreTicket: (workspace, ticket) => reply(['restoreTicket', workspace, ticket], { workspace, ticket, path: `.software-factory/${ticket}.md` }),
    deleteArchivedTicket: (workspace, ticket) => reply(['deleteArchivedTicket', workspace, ticket], { workspace, ticket, deleted: [`.software-factory/archive/${ticket}.md`], jobArchived: false }),
    // The ticket page's switch: by default the listed row (or a new one) with the new owner.
    setTicketOwner: (workspace, ticket, owner) => {
      const row = fake.rows.tickets.find((each) => each.workspace === workspace && each.ticket === ticket) ?? ticketRow(workspace, ticket);
      return reply(['setTicketOwner', workspace, ticket, owner], { ...row, owner });
    },
    // The planning chat link (SF-208): recorded; by default kept in chats and answered as Setup does.
    setPlanningChat: async (workspace, ticket, url) => {
      const result = await reply(['setPlanningChat', workspace, ticket, url], { workspace, ticket, planning_chat: url });
      if (fake.answer === undefined) {
        if (url === null) {
          fake.chats.delete(`${workspace}/${ticket}`);
        } else {
          fake.chats.set(`${workspace}/${ticket}`, url);
        }
      }
      return result;
    },
    planningOf: async (workspace, ticket) => {
      const row = fake.rows.tickets.find((each) => each.workspace === workspace && each.ticket === ticket);
      return { owner: row?.owner ?? 'chatgpt', planning_chat: fake.chats.get(`${workspace}/${ticket}`) ?? row?.planning_chat ?? null };
    },
    addWorkspace: (name, path, options = {}) => reply(
      Object.keys(options).length === 0 ? ['addWorkspace', name, path] : ['addWorkspace', name, path, options],
      { ...workspaceRow(name, path, 0, options.handoff ?? null), color: workspaceColor(name, options.color) },
    ),
    // As Setup.editWorkspace: the fields given over the listed row's, the others as listed.
    editWorkspace: (name, edit) => {
      const listed = fake.rows.workspaces.find((row) => row.name === name);
      return reply(['editWorkspace', name, edit], {
        ...workspaceRow(name, edit.path ?? listed?.path),
        description: edit.description === undefined ? (listed?.description ?? null) : edit.description === '' ? null : edit.description,
        app: edit.app === undefined ? (listed?.app ?? name) : edit.app === '' ? name : edit.app,
        digest: edit.digest ?? listed?.digest ?? { track: false, my_work: false },
      });
    },
    workspaceSettings: async () => fake.settings,
    // As Setup.handoffOf: the listed row's handoff, else the settings' handoff_default.
    handoffOf: async (name) => fake.rows.workspaces.find((row) => row.name === name)?.handoff ?? fake.settings.handoff_default,
    // As Setup.saveDigestSettings: the stub's settings with the keys given over them.
    saveDigestSettings: (input) => reply(['saveDigestSettings', input], { ...fake.settings.digest, ...input }),
    removeWorkspace: (name) => reply(['removeWorkspace', name], { removed: name }),
    createTicket: (input) => reply(['createTicket', input], { workspace: input.workspace, ticket: input.ticket, path: `.software-factory/${input.ticket}.md`, base: 'main' }),
    // No registry behind the fake: the delivery reads no workspace (its landing is off).
    deliveryWorkspace: async (name) => {
      throw new FactoryError('workspace_not_found', `Workspace "${name}" is not registered.`);
    },
    dependencyStates: async () => [],
  };
  async function reply(call: SetupCall, fallback: unknown): Promise<any> {
    fake.calls.push(call);
    const value = fake.answer === undefined ? fallback : typeof fake.answer === 'function' ? await (fake.answer as () => unknown)() : fake.answer;
    if (value instanceof Error || value instanceof FactoryError) {
      throw value;
    }
    return value;
  }
  return fake;
}

// A visit of a command: running (launched, nothing saved), ended (its result saved, not bound yet),
// bound, completed, or interrupted with its result saved beside it.
export type VisitState = 'running' | 'ended' | 'bound' | 'completed' | 'interrupted';
export interface CommandVisit { visit: string; session: string; iteration: number; step: string }
export interface CommandJob {
  job: Job;
  dir: string;
  // Changes count after save().
  checkpoint: WorkflowCheckpointV1;
  save(): Promise<void>;
  // Adds a visit after the ones before it, its result and files written as the engine writes them, its
  // own_step event in the log and the checkpoint saved. Without files the command failed with code 3.
  visit(step: string, state: VisitState, files?: Readonly<Record<string, string | Buffer>>, iteration?: number): Promise<CommandVisit>;
}

// A job whose workflow is commands alone, each with the files that it names (none for a command
// without files), as the engine leaves it on disk before the first visit.
export async function commandJob(jobs: JobStore, from: Job, steps: Readonly<Record<string, readonly string[] | null>>): Promise<CommandJob> {
  const job: Job = { ...from, engine: 'workflow', state: 'running_step', iteration: 0 };
  await jobs.write(job);
  const template = buildWorkflow('drawing', JSON.stringify({
    schema_version: 1, id: 'drawing', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { sh: { kind: 'command', handler: 'command' } }, actions: { run: { executor: 'sh', handler: 'run' } }, commands: { go: { shell: 'true' } } },
    flow: {
      id: 'root', kind: 'sequential',
      children: Object.keys(steps).map((id) => ({ id, executor: 'sh', action: 'run', command: 'go', lock: null, ports: [] })),
    },
  })).workflow;
  // Only a workspace's own file can name the files of a step, so the frozen workflow gets them here.
  const workflow = validateEffectiveWorkflow({
    ...template, flow: { ...template.flow, children: template.flow.children.map((step) => ({ ...step, ...(steps[step.id] === null ? {} : { files: steps[step.id] }) })) },
  });
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  const dir = jobs.dir(job.workspace, job.ticket);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const checkpoint: WorkflowCheckpointV1 = {
    schema_version: 1, workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: digest, position: { stepId: Object.keys(steps)[0]!, attempt: null }, attempts: {}, results: {},
    counters: { iterations: 0, edgeUses: {} }, context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
    decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
  };
  const save = (): Promise<void> => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(checkpoint));
  await save();
  let made = 0;
  const visit: CommandJob['visit'] = async (step, state, files, iteration = 0) => {
    made += 1;
    const seconds = String(made).padStart(2, '0');
    const [id, session] = [`20261211T1015${seconds}000Z-000000${seconds}`, `20261211T1015${seconds}500Z-000001${seconds}`];
    const at = `2026-12-11T10:15:${seconds}.500Z`;
    // One visit is in place at a time.
    for (const before of Object.values(checkpoint.attempts).filter(({ disposition }) => disposition === 'active')) {
      before.disposition = 'completed';
    }
    checkpoint.attempts[id] = { stepId: step, startedAt: at, usageKeys: [], disposition: state === 'interrupted' || state === 'completed' ? state : 'active', artifacts: [], own_launch: { session, iteration } };
    checkpoint.position = { stepId: step, attempt: id };
    if (state !== 'running') {
      const collected = Object.entries(files ?? {}).map(([path, text]) => {
        const data = Buffer.from(text);
        return { path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), data };
      });
      const outcome: OwnStepOutcome = {
        usage: null, model: null, startedAt: at, endedAt: at,
        ...(files === undefined ? { ok: false, message: 'It ended with exit code 3.', command: { exitCode: 3, lines: '' } } : { ok: true, output: { summary: 'Done.', comments: [] }, costUsd: 0, command: { exitCode: 0, lines: 'Done.' } }),
      };
      const declared = steps[step] ?? undefined;
      const ref = await recordOwnStep(jobs, job, iteration, step, outcome, 'comments', { reviewModel: undefined }, false, {
        visit: id, session, routable: true, ...(declared === undefined ? {} : { declared }), ...(collected.length === 0 ? {} : { collected }),
      });
      assert.ok(ref !== undefined, 'the result of the visit is saved');
      await jobs.appendEvent(job.workspace, job.ticket, {
        ts: at, iteration, ...ownStepEvent(step, outcome, 'comments', ref, new Redactor({ cwd: '/wt' })), ...(collected.length === 0 ? {} : { files: fileNames(collected) }),
      });
      if (state === 'bound' || state === 'completed') {
        const sha256 = createHash('sha256').update(await readFile(join(dir, ref.path))).digest('hex');
        Object.assign(checkpoint.attempts[id]!, { adapterAttempt: session, resultRef: { attempt: session, path: ref.path, step: 'skill', iteration, sha256 } });
      }
      if (state === 'completed') {
        checkpoint.results[step] = { stepId: step, attempt: id, status: files === undefined ? 'fail' : 'pass', findings: [] };
      }
    }
    await save();
    return { visit: id, session, iteration, step };
  };
  return { job, dir, checkpoint, save, visit };
}

// A PCM WAV of silence, mono and 8 bits at 8 kHz, of so many seconds.
export function wav(seconds: number): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(seconds * rate, 0x80);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

// A job of a test's payload as the server sends it (SF-129): with its stop's canonical row
// (stop_code, stop_kind, stop_group), its actions and every action's availability, computed by
// src/stops.ts from the job and the facts (the ledger, the last iteration's review and gate; the
// Git host is the job's mr_host, a workflow step before the first change its early_step), as the payloads
// send them: without Simplify (withoutSimplify), then with the page's names of the merge request actions
// (withPageLabels), over whatever the job carried. A test that feeds its own actions and availability builds the job without it.
export function served<T extends object>(job: T, facts: Partial<JobFacts> = {}): T {
  const shape = job as Record<string, unknown>;
  const real = { mr: null, mr_conflict_turn: false, ...shape, error: shape.error ?? undefined, paused: shape.paused ?? undefined } as unknown as Job;
  const now = new Date();
  const host = shape.mr_host;
  const earlyStep = shape.early_step === true;
  return { ...job, ...stopFields(real, now), ...withPageLabels(withoutSimplify(jobActions(real, { ledger: [], review: undefined, mrHost: host === undefined ? null : (host as JobFacts['mrHost']), earlyStep, ...facts }, now))) };
}

// A job detail of a test as the server sends it (SF-129): its job served with the detail's facts
// (its ledger, the review and gate of the job's last iteration), settle_ids, the entries the
// stop block offers to settle, and stop_findings, the stop card's offer (src/stop-findings.ts). A
// detail that already carries settle_ids or stop_findings keeps them.
export function servedDetail<T extends { job: object; iterations?: unknown[]; ledger?: unknown[] }>(detail: T): T {
  const job = detail.job as Record<string, unknown>;
  const ledger = (detail.ledger ?? []) as LedgerEntry[];
  const last = (detail.iterations ?? []).find((iteration) => (iteration as { number?: unknown }).number === job.iteration) as { review?: unknown; gate?: unknown } | undefined;
  const facts = { ledger, review: (last?.review ?? undefined) as JobFacts['review'], gate: (last?.gate ?? undefined) as JobFacts['gate'] };
  const real = { mr: null, mr_conflict_turn: false, ...job, error: job.error ?? undefined } as unknown as Job;
  const shown = served(detail.job, facts);
  const accept = (shown as { availability?: Record<string, string> }).availability?.accept ?? '';
  return {
    settle_ids: settleEntries(real, ledger, new Date()).map((entry) => entry.id),
    stop_findings: stopFindings(real, { ...facts, accept, saved_fix: false }, new Date()),
    ...detail,
    job: shown,
  };
}
