// The dashboard capture's two sandboxed children (src/dashboard-capture-host.ts runs both) and the
// protocol between them.
//
// The fixture worker (runFixtureWorker): the only importer of the fixture module compiled from the
// reviewed worktree (its src/dashboard-fixtures.ts). It checks the module's exports, writes their
// metadata (the page mapping and the pages with their readiness checks) as its first line, then
// answers each request of its stdin, one JSON line each on its stdout.
//
// The driver (runWorker): a token-free HTTP server on 127.0.0.1 (a port of its own) that answers GET
// and HEAD only, with the compiled dashboard scripts (those dashboard.html loads, from --root), the
// static files (dashboard.html, app.css, favicon.svg, from --static) and the fixture worker's replies
// (asked through the host: requests on fd 3, answers on fd 4), and Chrome in the same network
// namespace, driven over the DevTools protocol on its own pipe (--remote-debugging-pipe). It reads
// the changed paths on its stdin, waits for the fixture's metadata, selects the pages before Chrome
// starts (an empty selection fails), then draws each page at 1280×900, scale 1, in the light and
// then the dark colour scheme (emulated media, no data-theme), a fresh tab each, screenshotted once
// the fixture's readiness check of the page holds and its fonts are loaded. A page whose whole
// capture (its tab made and closed included) does not end within PAGE_TIMEOUT_MS, or that logs an
// uncaught error or a console error, fails the capture; so does any failure of the fixture worker,
// which aborts every pending HTTP answer. The answer is one JSON line on stdout: the pages in order
// and their screenshots in base64, or the reason there are none; nothing else is written there.
// Chrome is killed and its profile removed however the driver ends.
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PAGE_TIMEOUT_MS, type PageReadiness, type Readiness, THEMES } from './dashboard-fixtures.js';
import { dashboardHashes, LEGACY_MAPPING } from './dashboard-screenshots.js';

// ---------- The protocol ----------

// The most bytes of one line (its newline included), and of all lines one way, and how long the
// fixture worker may take for its metadata or for each reply.
export const MAX_LINE_BYTES = 1024 * 1024;
export const MAX_DIRECTION_BYTES = 12 * 1024 * 1024;
export const FIXTURE_TIMEOUT_MS = 5_000;

// A page's URL hash: # and one or more fragments split by /, each nonempty and without whitespace.
const HASH = /^#[^\s/]+(?:\/[^\s/]+)*$/u;
const READINESS_KEYS = new Set(['selector', 'text', 'min', 'value']);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
export const isHash = (value: unknown): value is string => typeof value === 'string' && HASH.test(value);
const isHashList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isHash);
// A single-line, nonempty name or header value: no control character.
const isLine = (value: unknown): value is string => typeof value === 'string' && value !== '' && !/[\u0000-\u001f\u007f]/u.test(value);

// A readiness check: a nonempty selector; text a string, min a positive integer and value true, each
// when given; no other field.
function isReadiness(value: unknown): value is Readiness {
  return isRecord(value) && Object.keys(value).every((key) => READINESS_KEYS.has(key)) && typeof value.selector === 'string' && value.selector !== ''
    && (value.text === undefined || typeof value.text === 'string') && (value.min === undefined || (Number.isInteger(value.min) && (value.min as number) > 0))
    && (value.value === undefined || value.value === true);
}

const isPageReadiness = (value: unknown): value is PageReadiness => isReadiness(value) || (Array.isArray(value) && value.length > 0 && value.every(isReadiness));
const isWebPages = (value: unknown): value is Record<string, string[]> => isRecord(value) && Object.values(value).every(isHashList);

// The data side of a capture: which pages a changed file shows, and each page with its readiness.
export interface FixtureMapping {
  WEB_PAGES: Readonly<Record<string, readonly string[]>>;
  SHARED: readonly string[];
  PAGES: ReadonlyMap<string, PageReadiness>;
}

// The fixture worker's first message read: its mapping, or why it is not one.
export function readMetadata(value: unknown): FixtureMapping | string {
  if (!isRecord(value) || value.type !== 'metadata' || value.id !== 0 || !exactKeys(value, ['type', 'id', 'WEB_PAGES', 'SHARED', 'PAGES'])) {
    return 'its first message is not its metadata';
  }
  if (!isWebPages(value.WEB_PAGES)) {
    return 'its metadata\'s WEB_PAGES is not a record of file names to lists of page hashes';
  }
  if (!isHashList(value.SHARED)) {
    return 'its metadata\'s SHARED is not a list of page hashes';
  }
  const pairs = value.PAGES;
  if (!Array.isArray(pairs) || !pairs.every((pair) => Array.isArray(pair) && pair.length === 2 && isHash(pair[0]) && isPageReadiness(pair[1]))) {
    return 'its metadata\'s PAGES is not a list of page hashes with their readiness checks';
  }
  const pages = new Map(pairs as Array<[string, PageReadiness]>);
  if (pages.size !== pairs.length) {
    return 'its metadata\'s PAGES names a page twice';
  }
  return { WEB_PAGES: value.WEB_PAGES, SHARED: value.SHARED, PAGES: pages };
}

// A request to the fixture worker: a reply to a GET (the URL's pathname and search string), or the
// change feed's events on connect for a job (or none).
export type FixtureRequest = { type: 'reply'; id: number; path: string; query: string } | { type: 'stream'; id: number; job: string | null };

// A request read, its id above last; or why it is not one.
export function readRequest(value: unknown, last: number): FixtureRequest | string {
  if (!isRecord(value) || !Number.isSafeInteger(value.id) || (value.id as number) <= last) {
    return 'a request without an id above the last one';
  }
  if (value.type === 'reply' && exactKeys(value, ['type', 'id', 'path', 'query']) && typeof value.path === 'string' && typeof value.query === 'string') {
    return { type: 'reply', id: value.id as number, path: value.path, query: value.query };
  }
  if (value.type === 'stream' && exactKeys(value, ['type', 'id', 'job']) && (value.job === null || typeof value.job === 'string')) {
    return { type: 'stream', id: value.id as number, job: value.job };
  }
  return 'a request that is neither a reply nor a stream request';
}

// What a request names, for a reason: its path and query, or the change feed.
export const requestLabel = (request: FixtureRequest): string => (request.type === 'reply' ? `${request.path}${request.query}` : 'the change feed');

// A reply as it travels: JSON (body any JSON value) or text with its content type.
export type WireReply = { kind: 'json'; body: unknown } | { kind: 'text'; body: string; contentType: string };
// One event of the change feed: a single-line name and JSON data.
export interface WireEvent {
  event: string;
  data: unknown;
}
export type FixtureResponse = { type: 'reply'; id: number; reply: WireReply | null } | { type: 'stream'; id: number; events: WireEvent[] } | { type: 'error'; id: number; message: string };

// A reply as given: JSON with a body, or text with a single-line content type; or why not.
function isWireReply(value: unknown): value is WireReply {
  return isRecord(value) && ((value.kind === 'json' && exactKeys(value, ['kind', 'body']))
    || (value.kind === 'text' && exactKeys(value, ['kind', 'body', 'contentType']) && typeof value.body === 'string' && isLine(value.contentType)));
}

const isWireEvent = (value: unknown): value is WireEvent => isRecord(value) && exactKeys(value, ['event', 'data']) && isLine(value.event);

// The fixture worker's answer to request read: of its type and id, or an error of its id; or why not.
export function readResponse(value: unknown, request: FixtureRequest): FixtureResponse | string {
  if (!isRecord(value) || value.id !== request.id) {
    return `an answer that is not to ${requestLabel(request)}`;
  }
  if (value.type === 'error' && exactKeys(value, ['type', 'id', 'message']) && typeof value.message === 'string') {
    return { type: 'error', id: request.id, message: value.message };
  }
  if (request.type === 'reply' && value.type === 'reply' && exactKeys(value, ['type', 'id', 'reply']) && (value.reply === null || isWireReply(value.reply))) {
    return { type: 'reply', id: request.id, reply: value.reply };
  }
  if (request.type === 'stream' && value.type === 'stream' && exactKeys(value, ['type', 'id', 'events']) && Array.isArray(value.events) && value.events.every(isWireEvent)) {
    return { type: 'stream', id: request.id, events: value.events };
  }
  return `an answer to ${requestLabel(request)} that is not a ${request.type === 'reply' ? 'reply' : 'list of events'}`;
}

// Reads JSON lines off stream, each to onLine: UTF-8, each line at most MAX_LINE_BYTES and all of
// them at most MAX_DIRECTION_BYTES (newlines included), checked as the bytes come. The first line
// that breaks a rule goes to onIssue (what it held), and nothing more is read.
export function jsonLines(stream: Readable, onLine: (value: unknown) => void, onIssue: (issue: string) => void): void {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Buffer[] = [];
  let pending = 0;
  let total = 0;
  let failed = false;
  const fail = (issue: string): void => {
    failed = true;
    stream.off('data', onData);
    onIssue(issue);
  };
  function onData(chunk: Buffer): void {
    total += chunk.length;
    if (total > MAX_DIRECTION_BYTES) {
      fail(`more than ${MAX_DIRECTION_BYTES / 1024 / 1024} MiB`);
      return;
    }
    let start = 0;
    for (let end = chunk.indexOf(0x0a, start); end >= 0 && !failed; end = chunk.indexOf(0x0a, start)) {
      if (pending + end - start + 1 > MAX_LINE_BYTES) {
        fail(`a line over ${MAX_LINE_BYTES / 1024 / 1024} MiB`);
        return;
      }
      const line = Buffer.concat([...parts, chunk.subarray(start, end)]);
      parts = [];
      pending = 0;
      start = end + 1;
      let value: unknown;
      try {
        value = JSON.parse(decoder.decode(line));
      } catch { // not UTF-8 or not JSON: the issue says so
        fail('a line that is not JSON in UTF-8');
        return;
      }
      onLine(value);
    }
    if (!failed && start < chunk.length) {
      pending += chunk.length - start;
      parts.push(chunk.subarray(start));
      if (pending + 1 > MAX_LINE_BYTES) {
        fail(`a line over ${MAX_LINE_BYTES / 1024 / 1024} MiB`);
      }
    }
  }
  stream.on('data', onData);
}

// ---------- The driver's side of the protocol ----------

// The fixture worker as the driver asks it (through the host): its metadata, then one request at a
// time. Any failure (its answers ended, an invalid or unexpected message, an error answer) fails it
// for good: every call pending or later rejects with the reason, and so does failed.
class FixtureClient {
  readonly metadata: Promise<FixtureMapping>;
  readonly failed: Promise<never>;
  readonly #out: Writable;
  #next = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #waiting: { request: FixtureRequest; resolve: (response: FixtureResponse) => void } | undefined;
  #reason: string | undefined;
  #rejectFailed!: (error: Error) => void;
  #meta!: { resolve: (mapping: FixtureMapping) => void; reject: (error: Error) => void; done: boolean };

  constructor(out: Writable, input: Readable) {
    this.#out = out;
    this.metadata = new Promise((resolve, reject) => (this.#meta = { resolve, reject, done: false }));
    this.failed = new Promise((_, reject) => (this.#rejectFailed = reject));
    this.metadata.catch(() => undefined);
    this.failed.catch(() => undefined);
    out.on('error', () => this.#fail('the fixture worker\'s requests could not be sent'));
    input.on('error', () => this.#fail('the fixture worker\'s answers could not be read'));
    input.on('end', () => this.#fail('the fixture worker\'s answers ended'));
    jsonLines(input, (value) => this.#line(value), (issue) => this.#fail(`the fixture worker's answers held ${issue}`));
  }

  #line(value: unknown): void {
    if (this.#reason !== undefined) {
      return;
    }
    if (!this.#meta.done) {
      const mapping = readMetadata(value);
      if (typeof mapping === 'string') {
        this.#fail(`the fixture worker's ${mapping}`);
        return;
      }
      this.#meta.done = true;
      this.#meta.resolve(mapping);
      return;
    }
    const waiting = this.#waiting;
    if (waiting === undefined) {
      this.#fail('the fixture worker answered without a request');
      return;
    }
    const response = readResponse(value, waiting.request);
    if (typeof response === 'string' || response.type === 'error') {
      this.#fail(typeof response === 'string' ? `the fixture worker sent ${response}` : `the fixture worker failed answering ${requestLabel(waiting.request)}: ${response.message}`);
      return;
    }
    this.#waiting = undefined;
    waiting.resolve(response);
  }

  #fail(reason: string): void {
    if (this.#reason !== undefined) {
      return;
    }
    this.#reason = reason.slice(0, 500);
    const error = new Error(this.#reason);
    this.#meta.reject(error);
    this.#rejectFailed(error);
    this.#waiting = undefined;
  }

  // One request, after every earlier one is answered: its answer, or the client's failure.
  #call(request: { type: 'reply'; path: string; query: string } | { type: 'stream'; job: string | null }): Promise<FixtureResponse> {
    const run = async (): Promise<FixtureResponse> => {
      if (this.#reason !== undefined) {
        throw new Error(this.#reason);
      }
      const full = { ...request, id: ++this.#next } as FixtureRequest;
      const answered = new Promise<FixtureResponse>((resolve) => {
        this.#waiting = { request: full, resolve };
      });
      this.#out.write(`${JSON.stringify(full)}\n`);
      return Promise.race([answered, this.failed]);
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async reply(path: string, query: string): Promise<WireReply | null> {
    const response = await this.#call({ type: 'reply', path, query });
    return response.type === 'reply' ? response.reply : null;
  }

  async stream(job: string | null): Promise<WireEvent[]> {
    const response = await this.#call({ type: 'stream', job });
    return response.type === 'stream' ? response.events : [];
  }
}

// ---------- The driver ----------

// The static files served, by their path, with their types.
const STATIC_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  '/': { file: 'dashboard.html', type: 'text/html; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml; charset=utf-8' },
};
const VIEWPORT = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };

// The driver's options, from its command line.
interface WorkerOptions {
  root: string;
  static: string;
  chrome: string;
}

function parseOptions(argv: readonly string[]): WorkerOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const [name, value] = [argv[index]!, argv[index + 1]];
    if (!['--root', '--static', '--chrome'].includes(name) || value === undefined || values.has(name)) {
      throw new Error(`the worker's arguments are not --root, --static and --chrome, each once (${name})`);
    }
    values.set(name, value);
  }
  if (values.size !== 3) {
    throw new Error('the worker needs --root, --static and --chrome');
  }
  return { root: values.get('--root')!, static: values.get('--static')!, chrome: values.get('--chrome')! };
}

// A regular file's bytes, never through a link; undefined otherwise.
async function regularFile(path: string): Promise<Buffer | undefined> {
  const found = await lstat(path).catch(() => undefined);
  return found?.isFile() === true ? readFile(path) : undefined;
}

// The scripts a page loads: each <script src="<name>.js"> of its HTML, a plain name.
export function pageScripts(html: string): Set<string> {
  return new Set([...html.matchAll(/<script\s+src="([a-z][a-z0-9-]*\.js)"/gu)].map((match) => `/${match[1]!}`));
}

// The server (the file's header), with the scripts dashboard.html loads; every read of api/ goes to
// the fixture worker. An answer the fixture cannot give (it failed) is aborted, never a status.
// Every open event stream is closed with the server.
function fixtureServer(options: WorkerOptions, scripts: ReadonlySet<string>, fixtures: FixtureClient): Server {
  const streams = new Set<ServerResponse>();
  const send = (res: ServerResponse, status: number, type: string, body: Buffer | string, head: boolean): void => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(head ? undefined : body);
  };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const head = req.method === 'HEAD';
    if (req.method !== 'GET' && !head) {
      send(res, 405, 'text/plain; charset=utf-8', '', false);
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/stream') {
      const events = await fixtures.stream(url.searchParams.get('job'));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      for (const { event, data } of events) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return;
    }
    const known = Object.hasOwn(STATIC_FILES, url.pathname) ? STATIC_FILES[url.pathname]! : undefined;
    const file = known !== undefined ? await regularFile(join(options.static, known.file)) : scripts.has(url.pathname) ? await regularFile(join(options.root, url.pathname.slice(1))) : undefined;
    if (file !== undefined) {
      send(res, 200, known?.type ?? 'text/javascript; charset=utf-8', file, head);
      return;
    }
    const reply = url.pathname.startsWith('/api/') ? await fixtures.reply(url.pathname, url.search) : null;
    if (reply === null) {
      console.error(`fixture server: no reply for ${url.pathname}`);
      send(res, 404, 'text/plain; charset=utf-8', '', head);
      return;
    }
    if (reply.kind === 'text') {
      send(res, 200, reply.contentType, reply.body, head);
      return;
    }
    send(res, 200, 'application/json; charset=utf-8', JSON.stringify(reply.body), head);
  };
  const server = createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  server.on('close', () => streams.forEach((res) => res.destroy()));
  return server;
}

// The DevTools protocol over Chrome's pipe: JSON messages, each ended by a NUL.
class Cdp {
  #next = 1;
  readonly #pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  readonly #listeners = new Set<(message: { method: string; params: Record<string, unknown>; sessionId?: string }) => void>();
  readonly #write: Writable;
  #buffer = '';

  constructor(write: Writable, read: Readable) {
    this.#write = write;
    read.setEncoding('utf8');
    read.on('data', (chunk: string) => {
      this.#buffer += chunk;
      for (let end = this.#buffer.indexOf('\0'); end >= 0; end = this.#buffer.indexOf('\0')) {
        const message = JSON.parse(this.#buffer.slice(0, end)) as { id?: number; result?: Record<string, unknown>; error?: { message: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
        this.#buffer = this.#buffer.slice(end + 1);
        if (message.id !== undefined) {
          const waiting = this.#pending.get(message.id);
          this.#pending.delete(message.id);
          if (message.error !== undefined) {
            waiting?.reject(new Error(message.error.message));
          } else {
            waiting?.resolve(message.result ?? {});
          }
        } else if (message.method !== undefined) {
          this.#listeners.forEach((listener) => listener({ method: message.method!, params: message.params ?? {}, ...(message.sessionId !== undefined ? { sessionId: message.sessionId } : {}) }));
        }
      }
    });
    read.on('close', () => this.#pending.forEach((waiting) => waiting.reject(new Error('Chrome closed its DevTools pipe'))));
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#write.write(`${JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) })}\0`);
    });
  }

  on(listener: (message: { method: string; params: Record<string, unknown>; sessionId?: string }) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

// The page's check of a readiness (the fixture's PAGES), true once any of its checks holds: an
// element of its selector that is visible (a box, not hidden) and has content (text, a value, or
// graphics), at least min of them, holding text when given.
export function readinessScript(ready: PageReadiness): string {
  const checks: readonly Readiness[] = Array.isArray(ready) ? ready : [ready as Readiness];
  return `((checks) => {
    const visible = (el) => { const box = el.getBoundingClientRect(); const style = getComputedStyle(el);
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && el.closest('[hidden]') === null; };
    const words = (el) => (typeof el.innerText === 'string' ? el.innerText : el.textContent ?? '');
    const holds = (r) => {
      const content = (el) => r.value === true ? String(el.value ?? '').trim() !== ''
        : words(el).trim() !== '' || el.matches('svg, canvas, img') || el.querySelector('svg, canvas, img') !== null;
      const found = [...document.querySelectorAll(r.selector)].filter((el) => visible(el) && content(el) && (r.text === undefined || words(el).includes(r.text)));
      return found.length >= (r.min ?? 1);
    };
    return checks.some(holds);
  })(${JSON.stringify(checks)})`;
}

// What waits for the fonts and two frames after the page got ready.
const SETTLED = 'document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))';

// The text of a protocol event that fails a capture: an uncaught error, a console error or a log
// entry of level error; undefined for any other event.
function pageError(method: string, params: Record<string, unknown>): string | undefined {
  if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    return `uncaught ${details?.exception?.description ?? details?.text ?? 'error'}`;
  }
  if (method === 'Runtime.consoleAPICalled' && (params.type === 'error' || params.type === 'assert')) {
    const args = (params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
    return `console error: ${args.map((arg) => (typeof arg.value === 'string' ? arg.value : arg.description ?? String(arg.value))).join(' ')}`;
  }
  if (method === 'Log.entryAdded') {
    const entry = params.entry as { level?: string; text?: string; url?: string } | undefined;
    return entry?.level === 'error' ? `${entry.text ?? 'error'}${entry.url !== undefined ? ` (${entry.url})` : ''}` : undefined;
  }
  return undefined;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// One page in one theme within PAGE_TIMEOUT_MS, all of it (the tab made, the page set up, loaded and
// ready by its readiness, its fonts, its screenshot and its tab closed): its screenshot (PNG,
// base64), or the reason it failed (the time limit, naming the protocol command it waited on; the
// page's first error).
async function capturePage(cdp: Cdp, origin: string, shot: number, hash: string, theme: string, ready: PageReadiness): Promise<string> {
  const label = `${hash} [${theme}]`;
  const waiting = { on: 'Target.createTarget' };
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the page ${label} did not finish within ${PAGE_TIMEOUT_MS / 1000} s (waiting on ${waiting.on})`)), PAGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([pageShot(cdp, { origin, shot, hash, label, theme, ready }, Date.now() + PAGE_TIMEOUT_MS, waiting), expired]);
  } finally {
    clearTimeout(timer);
  }
}

// capturePage's work, the protocol command it waits on kept in waiting.on.
async function pageShot(cdp: Cdp, page: { origin: string; shot: number; hash: string; label: string; theme: string; ready: PageReadiness }, deadline: number, waiting: { on: string }): Promise<string> {
  const { label } = page;
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
    waiting.on = method;
    return cdp.send(method, params, sessionId);
  };
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' }) as { targetId: string };
  let stop = (): unknown => undefined;
  try {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId: string };
    let error: string | undefined;
    stop = cdp.on((message) => {
      if (message.sessionId === sessionId && error === undefined) {
        error = pageError(message.method, message.params);
      }
    });
    const call = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => send(method, params, sessionId);
    await Promise.all([call('Runtime.enable'), call('Log.enable'), call('Page.enable')]);
    await call('Emulation.setDeviceMetricsOverride', VIEWPORT);
    await call('Emulation.setEmulatedMedia', { media: 'screen', features: [{ name: 'prefers-color-scheme', value: page.theme }] });
    await call('Page.navigate', { url: `${page.origin}/?shot=${page.shot}${page.hash}` });
    const check = readinessScript(page.ready);
    for (;;) {
      if (error !== undefined) {
        throw new Error(`the page ${label} logged an error: ${error}`.slice(0, 500));
      }
      const { result } = await call('Runtime.evaluate', { expression: check, returnByValue: true }) as { result?: { value?: unknown } };
      if (result?.value === true) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`the page ${label} did not show its content within ${PAGE_TIMEOUT_MS / 1000} s`);
      }
      await delay(100);
    }
    await call('Runtime.evaluate', { expression: SETTLED, awaitPromise: true, timeout: Math.max(1, deadline - Date.now()) });
    const { data } = await call('Page.captureScreenshot', { format: 'png', fromSurface: true }) as { data: string };
    if (error !== undefined) {
      throw new Error(`the page ${label} logged an error: ${error}`.slice(0, 500));
    }
    // The tab closed within the page's time too: a close that never answers fails the page (its error does not).
    await send('Target.closeTarget', { targetId }).catch(() => undefined);
    return data;
  } catch (error) {
    // The tab closed on the way out (its answer not awaited: the page's own failure is the reason).
    void cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
    throw error;
  } finally {
    stop();
  }
}

// Chrome, headless, on its own profile, its DevTools on fds 3 and 4: no first run, no background
// network, no extensions, no proxy. Its own sandbox is off: the capture's bubblewrap is the boundary.
function launchChrome(chrome: string, profile: string): ChildProcess {
  const args = [
    '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--no-sandbox',
    '--disable-gpu', '--disable-dev-shm-usage', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--disable-default-apps', '--mute-audio', '--no-proxy-server', '--force-color-profile=srgb', '--window-size=1280,900', 'about:blank',
  ];
  return spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: true });
}

// The changed paths the driver's stdin names: {"paths": [...]}, each a string.
async function readPaths(input: Readable): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(chunk as Buffer);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { paths?: unknown };
  if (!Array.isArray(parsed.paths) || !parsed.paths.every((path) => typeof path === 'string')) {
    throw new Error('the worker was given no list of changed paths');
  }
  return parsed.paths as string[];
}

// The driver (the file's header): its exit code; the answer on stdout.
export async function runWorker(argv: readonly string[]): Promise<number> {
  let server: Server | undefined;
  let chrome: ChildProcess | undefined;
  let profile: string | undefined;
  let requests: Socket | undefined;
  let answers: Socket | undefined;
  const answer = (value: unknown): void => void process.stdout.write(`${JSON.stringify(value)}\n`);
  try {
    const options = parseOptions(argv);
    const paths = await readPaths(process.stdin);
    requests = new Socket({ fd: 3, readable: false, writable: true });
    answers = new Socket({ fd: 4, readable: true, writable: false });
    const fixtures = new FixtureClient(requests, answers);
    const mapping = await fixtures.metadata;
    const hashes = dashboardHashes(paths, mapping);
    if (hashes.length === 0) {
      throw new Error('the changed files show no page the fixture knows');
    }
    server = fixtureServer(options, pageScripts((await regularFile(join(options.static, STATIC_FILES['/']!.file)))?.toString('utf8') ?? ''), fixtures);
    await new Promise<void>((resolve, reject) => server!.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    profile = await mkdtemp(join(tmpdir(), 'chrome-'));
    chrome = launchChrome(options.chrome, profile);
    let stderr = '';
    chrome.stderr!.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString('utf8')).slice(-4096)));
    const exited = new Promise<never>((_, reject) => chrome!.once('exit', (code) => reject(new Error(`Chrome exited (${code}): ${stderr.trim().split('\n').at(-1) ?? ''}`.slice(0, 500)))));
    exited.catch(() => undefined);
    const cdp = new Cdp(chrome.stdio[3] as Writable, chrome.stdio[4] as Readable);
    const shots: Array<{ label: string; png: string }> = [];
    for (const hash of hashes) {
      for (const theme of THEMES) {
        shots.push({ label: `${hash} [${theme}]`, png: await Promise.race([capturePage(cdp, `http://127.0.0.1:${port}`, shots.length + 1, hash, theme, mapping.PAGES.get(hash)!), exited, fixtures.failed]) });
      }
    }
    answer({ hashes, shots });
    return 0;
  } catch (error) {
    answer({ error: (error as Error).message.slice(0, 500) });
    return 1;
  } finally {
    if (chrome?.pid !== undefined && chrome.exitCode === null) {
      try {
        process.kill(-chrome.pid, 'SIGKILL');
      } catch { // Chrome is gone already
      }
    }
    server?.close();
    server?.closeAllConnections();
    requests?.destroy();
    answers?.destroy();
    if (profile !== undefined) {
      await rm(profile, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// ---------- The fixture worker ----------

// The fixture module as its diagnostics name it.
const FIXTURE_MODULE = 'factory/src/dashboard-fixtures.ts';

// The fixture module's exports as checked: the mapping, the replies and events, and whether it is a
// legacy one (from before the mapping moved there: neither WEB_PAGES nor SHARED; its replies plain).
interface LoadedFixtures extends FixtureMapping {
  legacy: boolean;
  fixtureReply: (path: string, query: URLSearchParams) => unknown;
  streamEvents: (job: string | null) => unknown;
}

// The first line of an error's message, at most 300 characters.
const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300);

// The compiled fixture module at path, imported and checked: WEB_PAGES a record of file names to
// lists of page hashes, SHARED a list of page hashes (for a legacy module that has neither, both
// of the mapping from before Settings, src/dashboard-screenshots.ts LEGACY_MAPPING), PAGES a Map of page hashes to readiness checks in order, fixtureReply and
// streamEvents functions. Throws naming the module and the export that is missing or invalid.
async function loadFixtures(path: string): Promise<LoadedFixtures> {
  if (!isAbsolute(path)) {
    throw new Error(`the fixture module ${FIXTURE_MODULE} is not given by its absolute path`);
  }
  let exports: Record<string, unknown>;
  try {
    exports = await import(pathToFileURL(path).href) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`the fixture module ${FIXTURE_MODULE} could not be loaded: ${firstLine(error)}`);
  }
  const missing = (name: string): boolean => exports[name] === undefined;
  const check = (name: string, valid: (value: unknown) => boolean, what: string): void => {
    if (missing(name)) {
      throw new Error(`the fixture module ${FIXTURE_MODULE} has no export ${name}`);
    }
    if (!valid(exports[name])) {
      throw new Error(`the fixture module ${FIXTURE_MODULE} exports ${name}, but not as ${what}`);
    }
  };
  const legacy = missing('WEB_PAGES') && missing('SHARED');
  if (!legacy) {
    check('WEB_PAGES', isWebPages, 'a record of file names to lists of page hashes');
    check('SHARED', isHashList, 'a list of page hashes');
  }
  check('PAGES', (value) => value instanceof Map && [...value].every(([hash, ready]) => isHash(hash) && isPageReadiness(ready)), 'a Map of page hashes to their readiness checks');
  check('fixtureReply', (value) => typeof value === 'function', 'a function');
  check('streamEvents', (value) => typeof value === 'function', 'a function');
  return {
    legacy, WEB_PAGES: legacy ? LEGACY_MAPPING.WEB_PAGES : exports.WEB_PAGES as Record<string, string[]>, SHARED: legacy ? LEGACY_MAPPING.SHARED : exports.SHARED as string[],
    PAGES: exports.PAGES as Map<string, PageReadiness>, fixtureReply: exports.fixtureReply as LoadedFixtures['fixtureReply'], streamEvents: exports.streamEvents as LoadedFixtures['streamEvents'],
  };
}

// A reply of the module as it travels: none for undefined; a module of today's gives json or text
// replies only; a legacy module's string is plain text and any other value JSON. Throws for a reply
// it cannot send.
function wireReply(fixtures: LoadedFixtures, value: unknown, label: string): WireReply | null {
  if (value === undefined) {
    return null;
  }
  if (fixtures.legacy) {
    return typeof value === 'string' ? { kind: 'text', body: value, contentType: 'text/plain; charset=utf-8' } : { kind: 'json', body: value };
  }
  if (!isWireReply(value) || (value.kind === 'json' && value.body === undefined)) {
    throw new Error(`the reply to ${label} is not a json or text reply`);
  }
  return value.kind === 'json' ? { kind: 'json', body: value.body } : { kind: 'text', body: value.body, contentType: value.contentType };
}

// The answer to one request, from the module.
async function answerOf(fixtures: LoadedFixtures, request: FixtureRequest): Promise<FixtureResponse> {
  const label = requestLabel(request);
  if (request.type === 'reply') {
    return { type: 'reply', id: request.id, reply: wireReply(fixtures, await fixtures.fixtureReply(request.path, new URLSearchParams(request.query)), label) };
  }
  const events = await fixtures.streamEvents(request.job);
  if (!Array.isArray(events) || !events.every((each) => isRecord(each) && isLine(each.event) && each.data !== undefined)) {
    throw new Error('the change feed\'s events are not a list of single-line names with their data');
  }
  return { type: 'stream', id: request.id, events: events.map((each: { event: string; data: unknown }) => ({ event: each.event, data: each.data })) };
}

// The fixture worker (the file's header): the module at path checked, its metadata written (or the
// diagnostic as an error of id 0), then each request of input answered in order, until input ends.
// A request the module fails on is answered with an error of its id. Its exit code.
export async function runFixtureWorker(path: string, input: Readable = process.stdin, output: Writable = process.stdout): Promise<number> {
  // The protocol owns stdout: the module's own console output goes to stderr.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  const write = (message: unknown): Promise<void> => new Promise((resolve) => output.write(`${JSON.stringify(message)}\n`, () => resolve()));
  let fixtures: LoadedFixtures;
  try {
    fixtures = await loadFixtures(path);
  } catch (error) {
    await write({ type: 'error', id: 0, message: firstLine(error) });
    return 1;
  }
  await write({ type: 'metadata', id: 0, WEB_PAGES: fixtures.WEB_PAGES, SHARED: fixtures.SHARED, PAGES: [...fixtures.PAGES] });
  let last = 0;
  let chain = Promise.resolve();
  const answer = async (value: unknown): Promise<void> => {
    const request = readRequest(value, last);
    if (typeof request === 'string') {
      await write({ type: 'error', id: isRecord(value) && Number.isSafeInteger(value.id) ? value.id : 0, message: request });
      return;
    }
    last = request.id;
    let line: string;
    try {
      line = JSON.stringify(await answerOf(fixtures, request));
    } catch (error) {
      line = JSON.stringify({ type: 'error', id: request.id, message: firstLine(error) });
    }
    await new Promise<void>((resolve) => output.write(`${line}\n`, () => resolve()));
  };
  const code = await new Promise<number>((resolve) => {
    jsonLines(input, (value) => (chain = chain.then(() => answer(value))), () => resolve(1));
    input.on('end', () => void chain.then(() => resolve(0)));
    input.on('error', () => resolve(1));
  });
  await chain;
  return code;
}

// Run as `node dashboard-capture.js --fixture-server --root <compiled scripts> --static <static
// files> --chrome <browser>` (the driver), or `--fixture-worker <compiled fixture module>` (the
// fixture worker), each inside its sandbox (src/dashboard-capture-host.ts).
const entry = process.argv[1];
if ((process.argv[2] === '--fixture-server' || process.argv[2] === '--fixture-worker') && entry !== undefined && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  void (async () => {
    process.exitCode = process.argv[2] === '--fixture-worker' ? await runFixtureWorker(process.argv[3] ?? '') : await runWorker(process.argv.slice(3));
  })();
}
