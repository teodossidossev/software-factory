// A fake Chrome for the dashboard capture's tests (src/dashboard-capture.ts drives it): run as
// `node fake-chrome.js fake-chrome <chrome's arguments>` by the wrapper writeFakeChrome makes, it
// answers the DevTools protocol on its pipe (commands on fd 3, answers on fd 4, each JSON ended by a
// NUL) as Chrome would for the calls the capture makes: a tab and its session, every readiness check
// true, and a 1×1 PNG for each screenshot. Its mode, fixed in the wrapper: ok; error, an uncaught
// error after each navigation; hang, no answer to a screenshot (the page's time runs out, or the
// runner is killed meanwhile); stall, no answer to the tab's attach (the page's setup never ends).
// Each command's method goes, one per line, to the log beside the wrapper.
import { appendFileSync, createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type FakeChromeMode = 'ok' | 'error' | 'hang' | 'stall';

// A 1×1 PNG.
export const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// The wrapper of a fake Chrome of mode in a folder of its own under dir: its absolute path (what
// SF_DASHBOARD_CHROME names), its log, and setMode, which changes the mode of its next launches.
export async function writeFakeChrome(dir: string, mode: FakeChromeMode): Promise<{ path: string; log: string; setMode: (next: FakeChromeMode) => Promise<void> }> {
  const folder = join(dir, `fake-chrome-${mode}`);
  await mkdir(folder, { recursive: true });
  const path = join(folder, 'chrome');
  const log = join(folder, 'calls.log');
  const modeFile = join(folder, 'mode');
  const script = fileURLToPath(import.meta.url);
  await writeFile(modeFile, mode);
  await writeFile(path, `#!/bin/sh\nFAKE_CHROME_MODE=$(cat '${modeFile}') FAKE_CHROME_LOG='${log}' exec '${process.execPath}' '${script}' fake-chrome "$@"\n`);
  await chmod(path, 0o755);
  return { path, log, setMode: (next) => writeFile(modeFile, next) };
}

// The fake itself.
function serve(mode: string, log: string | undefined): void {
  const input = createReadStream('', { fd: 3, encoding: 'utf8' });
  const output = createWriteStream('', { fd: 4 });
  let buffer = '';
  let count = 0;
  const send = (message: Record<string, unknown>): void => void output.write(`${JSON.stringify(message)}\0`);
  input.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
      const { id, method, sessionId } = JSON.parse(buffer.slice(0, end)) as { id: number; method: string; sessionId?: string };
      buffer = buffer.slice(end + 1);
      if (log !== undefined) {
        appendFileSync(log, `${method}\n`);
      }
      const reply = (result: Record<string, unknown>): void => send({ id, result, ...(sessionId !== undefined ? { sessionId } : {}) });
      count += 1;
      if (method === 'Target.createTarget') {
        reply({ targetId: `target-${count}` });
      } else if (method === 'Target.attachToTarget') {
        if (mode !== 'stall') {
          reply({ sessionId: `session-${count}` });
        }
      } else if (method === 'Page.navigate') {
        reply({ frameId: 'frame' });
        if (mode === 'error') {
          send({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: fixture boom' } } }, sessionId });
        }
      } else if (method === 'Runtime.evaluate') {
        reply({ result: { type: 'boolean', value: true } });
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

if (process.argv[2] === 'fake-chrome') {
  serve(process.env.FAKE_CHROME_MODE ?? 'ok', process.env.FAKE_CHROME_LOG);
}
