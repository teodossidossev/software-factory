// A fake Chrome for the dashboard capture's tests (src/dashboard-capture.ts drives it): run as
// `node fake-chrome.js fake-chrome <chrome's arguments>` by the wrapper writeFakeChrome makes, it
// answers the DevTools protocol on its pipe (commands on fd 3, answers on fd 4, each JSON ended by a
// NUL) as Chrome would for the calls the capture makes: a tab and its session, every readiness check
// true, and a 1×1 PNG for each screenshot. Its mode, fixed in the wrapper: ok; error, an uncaught
// error after each navigation; hang, no answer to a screenshot (the page's time runs out, or the
// runner is killed meanwhile); stall, no answer to the tab's attach (the page's setup never ends).
// Each command's method goes, one per line, to the log beside the wrapper; so do, after it, each
// navigation's URL ("navigate <url>") and each evaluated expression ("evaluate <JSON string>").
// With setFetch, after each navigation the fake GETs those paths from the page's origin before it
// answers the next evaluation, and logs each answer: "fetch <JSON {path, status, type, body}>" (the
// body in base64; an event stream's read for a moment, then closed).
// Also seedFixturePackage: the capture's fixture package of this checkout, copied into a worktree.
import { appendFileSync, createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { chmod, cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_ROOT } from '../../src/package-root.js';

export type FakeChromeMode = 'ok' | 'error' | 'hang' | 'stall';

// A 1×1 PNG.
export const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// One fetch the fake logged.
export interface FakeFetch {
  path: string;
  status: number;
  type: string | null;
  body: string;
}

// The wrapper of a fake Chrome of mode in a folder of its own under dir: its absolute path (what
// SF_DASHBOARD_CHROME names), its log, setMode, which changes the mode of its next launches, and
// setFetch, which sets the paths its next launches GET after each navigation.
export async function writeFakeChrome(dir: string, mode: FakeChromeMode): Promise<{ path: string; log: string; setMode: (next: FakeChromeMode) => Promise<void>; setFetch: (paths: string[]) => Promise<void> }> {
  const folder = join(dir, `fake-chrome-${mode}`);
  await mkdir(folder, { recursive: true });
  const path = join(folder, 'chrome');
  const log = join(folder, 'calls.log');
  const modeFile = join(folder, 'mode');
  const fetchFile = join(folder, 'fetch.json');
  const script = fileURLToPath(import.meta.url);
  await writeFile(modeFile, mode);
  await writeFile(path, `#!/bin/sh\nFAKE_CHROME_MODE=$(cat '${modeFile}') FAKE_CHROME_LOG='${log}' FAKE_CHROME_FETCH='${fetchFile}' exec '${process.execPath}' '${script}' fake-chrome "$@"\n`);
  await chmod(path, 0o755);
  return { path, log, setMode: (next) => writeFile(modeFile, next), setFetch: (paths) => writeFile(fetchFile, JSON.stringify(paths)) };
}

// The fetches a fake's log holds, in order.
export function fetchesIn(text: string): FakeFetch[] {
  return text.split('\n').filter((line) => line.startsWith('fetch ')).map((line) => JSON.parse(line.slice('fetch '.length)) as FakeFetch);
}

// One GET of the page's origin, logged; an event stream read for 300 ms, then closed.
async function fetched(origin: string, path: string): Promise<FakeFetch> {
  const controller = new AbortController();
  const response = await fetch(`${origin}${path}`, { signal: controller.signal });
  const type = response.headers.get('content-type');
  if (type === 'text/event-stream') {
    const chunks: Uint8Array[] = [];
    const reader = response.body!.getReader();
    const until = Date.now() + 300;
    for (;;) {
      const next = await Promise.race([reader.read(), new Promise<undefined>((resolve) => setTimeout(resolve, Math.max(0, until - Date.now())))]);
      if (next === undefined || next.done) {
        break;
      }
      chunks.push(next.value);
    }
    controller.abort();
    return { path, status: response.status, type, body: Buffer.concat(chunks).toString('base64') };
  }
  return { path, status: response.status, type, body: Buffer.from(await response.arrayBuffer()).toString('base64') };
}

// The fake itself.
function serve(mode: string, log: string | undefined, fetchFile: string | undefined): void {
  const input = createReadStream('', { fd: 3, encoding: 'utf8' });
  const output = createWriteStream('', { fd: 4 });
  const paths = fetchFile !== undefined && existsSync(fetchFile) ? JSON.parse(readFileSync(fetchFile, 'utf8')) as string[] : [];
  let buffer = '';
  let count = 0;
  let fetching: Promise<void> = Promise.resolve();
  const record = (line: string): void => {
    if (log !== undefined) {
      appendFileSync(log, `${line}\n`);
    }
  };
  const send = (message: Record<string, unknown>): void => void output.write(`${JSON.stringify(message)}\0`);
  input.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
      const { id, method, sessionId, params } = JSON.parse(buffer.slice(0, end)) as { id: number; method: string; sessionId?: string; params?: { url?: string; expression?: string } };
      buffer = buffer.slice(end + 1);
      record(method);
      const reply = (result: Record<string, unknown>): void => send({ id, result, ...(sessionId !== undefined ? { sessionId } : {}) });
      count += 1;
      if (method === 'Target.createTarget') {
        reply({ targetId: `target-${count}` });
      } else if (method === 'Target.attachToTarget') {
        if (mode !== 'stall') {
          reply({ sessionId: `session-${count}` });
        }
      } else if (method === 'Page.navigate') {
        record(`navigate ${params?.url ?? ''}`);
        reply({ frameId: 'frame' });
        if (paths.length > 0 && params?.url !== undefined) {
          const origin = new URL(params.url).origin;
          fetching = (async () => {
            for (const path of paths) {
              record(`fetch ${JSON.stringify(await fetched(origin, path).catch((error: Error) => ({ path, status: 0, type: null, body: error.message })))}`);
            }
          })();
        }
        if (mode === 'error') {
          send({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: fixture boom' } } }, sessionId });
        }
      } else if (method === 'Runtime.evaluate') {
        record(`evaluate ${JSON.stringify(params?.expression ?? '')}`);
        void fetching.then(() => reply({ result: { type: 'boolean', value: true } }));
      } else if (method === 'Page.captureScreenshot') {
        if (mode !== 'hang') {
          reply({ data: ONE_PIXEL_PNG.toString('base64') });
        }
      } else {
        reply({});
      }
    }
  });
  input.on('end', () => process.exit(0));
}

// The capture's fixture package of this checkout (factory/src, web/types.d.ts, package.json and
// workflows), copied into the worktree or repository at dir (under its factory/), so a capture
// compiles and runs the fixtures from there.
export async function seedFixturePackage(dir: string): Promise<void> {
  const factory = fileURLToPath(PACKAGE_ROOT);
  const target = join(dir, 'factory');
  await mkdir(join(target, 'web'), { recursive: true });
  await cp(join(factory, 'src'), join(target, 'src'), { recursive: true });
  await cp(join(factory, 'workflows'), join(target, 'workflows'), { recursive: true });
  await cp(join(factory, 'web', 'types.d.ts'), join(target, 'web', 'types.d.ts'));
  await cp(join(factory, 'package.json'), join(target, 'package.json'));
}

if (process.argv[2] === 'fake-chrome') {
  serve(process.env.FAKE_CHROME_MODE ?? 'ok', process.env.FAKE_CHROME_LOG, process.env.FAKE_CHROME_FETCH);
}
