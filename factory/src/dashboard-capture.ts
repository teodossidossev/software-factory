// The dashboard capture's worker (src/dashboard-screenshots.ts runs it in its sandbox): a token-free
// HTTP server on 127.0.0.1 (a port of its own) that answers GET and HEAD only, with the compiled
// dashboard scripts (those dashboard.html loads, from --root), the static files (dashboard.html,
// app.css, favicon.svg, from --static) and the fixture replies (src/dashboard-fixtures.ts), and Chrome in the
// same network namespace, driven over the DevTools protocol on its own pipe (--remote-debugging-pipe):
// each page at 1280×900, scale 1, in the light and then the dark colour scheme (emulated media, no
// data-theme), a fresh tab each, screenshotted once its readiness check (PAGES) holds and its fonts
// are loaded. A page whose whole capture (its tab made and closed included) does not end within
// PAGE_TIMEOUT_MS, or that logs an uncaught error or a console error, fails the capture. The answer is one JSON line on stdout: the screenshots in
// base64, or the reason there are none; nothing else is written there. Chrome is killed and its
// profile removed however the worker ends.
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fixtureReply, PAGE_TIMEOUT_MS, type PageReadiness, PAGES, type Readiness, streamEvents, THEMES } from './dashboard-fixtures.js';

// The static files served, by their path, with their types.
const STATIC_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  '/': { file: 'dashboard.html', type: 'text/html; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml; charset=utf-8' },
};
const VIEWPORT = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };

// The worker's options, from its command line.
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

// The server (the file's header), with the scripts dashboard.html loads. Every open event stream is
// closed with it.
function fixtureServer(options: WorkerOptions, scripts: ReadonlySet<string>): Server {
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
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      for (const { event, data } of streamEvents(url.searchParams.get('job'))) {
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
    const reply = url.pathname.startsWith('/api/') ? fixtureReply(url.pathname, url.searchParams) : undefined;
    if (reply === undefined) {
      console.error(`fixture server: no reply for ${url.pathname}`);
      send(res, 404, 'text/plain; charset=utf-8', '', head);
      return;
    }
    // A text reply (the Report) as text, as the real route sends it; any other as JSON.
    if (typeof reply === 'string') {
      send(res, 200, 'text/plain; charset=utf-8', reply, head);
      return;
    }
    send(res, 200, 'application/json; charset=utf-8', JSON.stringify(reply), head);
  };
  const server = createServer((req, res) => {
    handle(req, res).catch(() => send(res, 500, 'text/plain; charset=utf-8', '', false));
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

// The page's check of a readiness (PAGES), true once any of its checks holds: an element of its
// selector that is visible (a box, not hidden) and has content (text, a value, or graphics), at least
// min of them, holding text when given.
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
// ready, its fonts, its screenshot and its tab closed): its screenshot (PNG, base64), or the reason
// it failed (the time limit, naming the protocol command it waited on; the page's first error).
async function capturePage(cdp: Cdp, origin: string, shot: number, hash: string, theme: string): Promise<string> {
  const label = `${hash} [${theme}]`;
  const waiting = { on: 'Target.createTarget' };
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the page ${label} did not finish within ${PAGE_TIMEOUT_MS / 1000} s (waiting on ${waiting.on})`)), PAGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([pageShot(cdp, origin, shot, hash, label, theme, Date.now() + PAGE_TIMEOUT_MS, waiting), expired]);
  } finally {
    clearTimeout(timer);
  }
}

// capturePage's work, the protocol command it waits on kept in waiting.on.
async function pageShot(cdp: Cdp, origin: string, shot: number, hash: string, label: string, theme: string, deadline: number, waiting: { on: string }): Promise<string> {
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
    await call('Emulation.setEmulatedMedia', { media: 'screen', features: [{ name: 'prefers-color-scheme', value: theme }] });
    await call('Page.navigate', { url: `${origin}/?shot=${shot}${hash}` });
    const check = readinessScript(PAGES.get(hash)!);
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

// The pages the worker's stdin names: {"hashes": [...]}, each one PAGES knows.
async function readHashes(input: Readable): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(chunk as Buffer);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { hashes?: unknown };
  const hashes = Array.isArray(parsed.hashes) ? parsed.hashes : [];
  if (hashes.length === 0 || hashes.some((hash) => typeof hash !== 'string' || !PAGES.has(hash))) {
    throw new Error('the worker was given no pages, or a page it does not know');
  }
  return hashes as string[];
}

// The worker (the file's header): its exit code; the answer on stdout.
export async function runWorker(argv: readonly string[]): Promise<number> {
  let server: Server | undefined;
  let chrome: ChildProcess | undefined;
  let profile: string | undefined;
  const answer = (value: unknown): void => void process.stdout.write(`${JSON.stringify(value)}\n`);
  try {
    const options = parseOptions(argv);
    const hashes = await readHashes(process.stdin);
    server = fixtureServer(options, pageScripts((await regularFile(join(options.static, STATIC_FILES['/']!.file)))?.toString('utf8') ?? ''));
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
        shots.push({ label: `${hash} [${theme}]`, png: await Promise.race([capturePage(cdp, `http://127.0.0.1:${port}`, shots.length + 1, hash, theme), exited]) });
      }
    }
    answer({ shots });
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
    if (profile !== undefined) {
      await rm(profile, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
