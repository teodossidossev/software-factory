// The top bar's health dot in web/health.ts (SF-153, SF-160, SF-421), run under node:vm against the
// fake page of test/support/fake-dom.ts: grey with "Checking…" beside it until the first check has
// run; then green only when every check that is not off passes, and red, without words beside it,
// for down, recovering or warning, or for a stream lost for more than 30 s once checks arrived; its
// title "<words>. Click for the details." and its accessible label the words. The popover a click
// opens: "Checking…" before the first check, then "N of M checks down · checked <age>", the failing
// checks first with their detail and since, then the passing ones one line each, read again from
// api/health; Escape and a click outside close it. The scripts' order: header.js, zen.js, board.js;
// health.js before main.js. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DASHBOARD_SCRIPTS } from '../src/dashboard.js';
import { loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';

type Status = 'ok' | 'recovering' | 'down' | 'off' | 'warning';
const check = (id: string, label: string, status: Status, detail = `${label} detail`) => ({ id, label, status, detail, since: '2026-11-09T08:00:00.000Z' });
const ALL_OK = [check('mcp', 'MCP endpoint', 'ok'), check('tunnel', 'ChatGPT tunnel', 'off', 'no tunnel profile'), check('jobs', 'Jobs', 'ok')];

// The board with its stream open; api/health answers health (none: the test answers).
async function openPage(health?: unknown, jobsAnswer = true): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return jobsAnswer ? { jobs: [] } : undefined;
    }
    return path === 'api/health' ? health : undefined;
  });
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  return page;
}

function dot(page: Page): { colour: string; words: string; title: string; label: string | null } {
  const node = page.$('health-light');
  return { colour: node.className, words: page.$('health-words').textContent, title: (node as unknown as { title: string }).title, label: node.getAttribute('aria-label') };
}

// The dot as words say it: its title and label from them.
const said = (colour: string, words: string, short = ''): ReturnType<typeof dot> => ({ colour: `hlight ${colour}`, words: short, title: `${words}${words.endsWith('…') ? '' : '.'} Click for the details.`, label: words });

test('the dot is grey with "Checking…" before any check; red for down, recovering and warning; green only when every check that is not off is ok; its title and label say it in words', async () => {
  const page = await openPage();
  assert.deepEqual(dot(page), said('unknown', 'Factory health: checking…', 'Checking…'));
  assert.equal(page.document.querySelectorAll('#health-run').length, 0, 'no running count beside the dot');
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  assert.equal(dot(page).colour, 'hlight unknown', 'an open stream without checks stays grey');
  // An empty list is no check yet.
  stream.emit('health', []);
  assert.deepEqual(dot(page), said('unknown', 'Factory health: checking…', 'Checking…'));
  stream.emit('health', [check('mcp', 'MCP endpoint', 'down'), check('tunnel', 'ChatGPT tunnel', 'recovering'), check('disk', 'Disk space', 'down')]);
  assert.deepEqual(dot(page), said('red', 'Factory health: down: MCP endpoint, Disk space; recovering: ChatGPT tunnel'));
  stream.emit('health', [check('mcp', 'MCP endpoint', 'ok'), check('tunnel', 'ChatGPT tunnel', 'recovering')]);
  assert.deepEqual(dot(page), said('red', 'Factory health: recovering: ChatGPT tunnel'));
  stream.emit('health', [check('mcp', 'MCP endpoint', 'ok'), check('classic-engine', 'Classic engine', 'warning')]);
  assert.deepEqual(dot(page), said('red', 'Factory health: warning: Classic engine'));
  stream.emit('health', ALL_OK);
  assert.deepEqual(dot(page), said('green', 'Factory health: every check passes'));
  // Off alone is not configured, never red.
  stream.emit('health', [check('tunnel', 'ChatGPT tunnel', 'off')]);
  assert.equal(dot(page).colour, 'hlight green');
});

test('a Classic engine warning: the dot red; the popover shows it with the proof\'s time and source, an ok one shows them on its line', async () => {
  const proof = 'last classic proof 2026-12-11T09:00:00.000Z (sf smoke), older than 24 hours';
  const warned = [check('mcp', 'MCP endpoint', 'ok', 'answers'), check('classic-engine', 'Classic engine', 'warning', proof)];
  // What api/health answers: the warning, then a fresh proof.
  const answer = [...warned];
  const page = await openPage(answer);
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('health', warned);
  assert.deepEqual([dot(page).colour, dot(page).words, dot(page).label], ['hlight red', '', 'Factory health: warning: Classic engine']);
  page.$('health-light').click();
  await page.flush();
  const rows = page.$('health-list').querySelectorAll('li');
  assert.deepEqual(rows.map((row) => row.className), ['hrow warning', 'hline ok']);
  assert.ok(rows[0]!.textContent.startsWith(`Classic enginewarning${proof}since `), rows[0]!.textContent);
  assert.match(page.$('health-head').textContent, /^0 of 2 checks down · /);
  const fresh = [check('classic-engine', 'Classic engine', 'ok', 'last classic proof 2026-12-13T09:00:00.000Z (job app/T-1)')];
  answer.splice(0, answer.length, ...fresh);
  page.$('health-light').click();
  page.$('health-light').click();
  await page.flush();
  assert.deepEqual([dot(page).colour, dot(page).words], ['hlight green', '']);
  assert.equal(page.$('health-list').querySelectorAll('li')[0]!.textContent, 'Classic enginelast classic proof 2026-12-13T09:00:00.000Z (job app/T-1)');
});

test('a stream lost for more than 30 s after checks arrived turns the dot red, "sf serve does not answer"; a shorter loss does not; a stream that answers again restores it', async () => {
  const page = await openPage();
  let stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('health', ALL_OK);
  assert.equal(page.$('health-light').dataset.stream, 'live');
  // A loss of one reconnect: the stream is back before 30 s.
  stream.emit('error');
  assert.equal(page.$('health-light').dataset.stream, 'down');
  page.tick(3000);
  stream = page.streams.at(-1)!;
  stream.emit('open');
  assert.equal(page.tick(30000), 0, 'the 30 s timer was cleared');
  assert.equal(dot(page).colour, 'hlight green');
  // A loss that lasts.
  stream.emit('error');
  assert.equal(dot(page).colour, 'hlight green');
  page.tick(30000);
  assert.deepEqual(dot(page), said('red', 'Factory health: sf serve does not answer'));
  page.tick(3000);
  stream = page.streams.at(-1)!;
  stream.emit('open');
  assert.deepEqual(dot(page), said('green', 'Factory health: every check passes'));
});

test('a stream lost before any check keeps the dot grey with "Checking…"; the first checks then colour it', async () => {
  const page = await openPage(undefined, false);
  page.requests.find((request) => request.path === 'api/jobs')!.fail();
  await page.flush();
  page.tick(30000);
  assert.deepEqual(dot(page), said('unknown', 'Factory health: checking…', 'Checking…'));
  // The read again answers; the stream, open from the start, brings the first checks, which colour the dot.
  page.tick(3000);
  page.requests.filter((request) => request.path === 'api/jobs').at(-1)!.respond(200, { jobs: [] });
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('health', [check('disk', 'Disk space', 'down')]);
  assert.deepEqual(dot(page), said('red', 'Factory health: down: Disk space'));
});

test('the stream opens beside the first read of api/jobs: its health checks colour the dot while that read is still pending, Checking… until the first non-empty list', async () => {
  const page = await openPage(undefined, false);
  const read = page.requests.find((request) => request.path === 'api/jobs')!;
  assert.equal(page.streams.at(-1)!.closed, false, 'the stream is open before api/jobs answers');
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('health', []);
  assert.deepEqual(dot(page), said('unknown', 'Factory health: checking…', 'Checking…'));
  stream.emit('health', ALL_OK);
  assert.deepEqual(dot(page), said('green', 'Factory health: every check passes'));
  read.respond(200, { jobs: [] });
  await page.flush();
  assert.deepEqual(dot(page), said('green', 'Factory health: every check passes'));
});

test('the popover before any check says "Checking…", the list empty; the first checks fill it', async () => {
  const page = await openPage();
  const button = page.$('health-light');
  button.click();
  await page.flush();
  assert.equal(page.$('health-panel').hidden, false);
  assert.match(page.$('health-head').textContent, /^Checking…/);
  assert.equal(page.$('health-list').querySelectorAll('li').length, 0);
  // The read again: not answered yet, then an empty list, still checking.
  const read = page.requests.filter((request) => request.path === 'api/health').at(-1)!;
  read.respond(200, []);
  await page.flush();
  assert.match(page.$('health-head').textContent, /^Checking…/);
  assert.equal(dot(page).colour, 'hlight unknown');
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('health', ALL_OK);
  assert.match(page.$('health-head').textContent, /^0 of 3 checks down · checked /);
  assert.equal(page.$('health-list').querySelectorAll('li').length, 3);
});

test('a click opens the popover, read again from api/health: the count line, the failing checks first with detail and since, then the passing ones one line each; a second click, Escape and a click outside close it', async () => {
  const today = new Date().toISOString();
  const fresh = [
    check('mcp', 'MCP endpoint', 'ok', 'answers'),
    { ...check('disk', 'Disk space', 'down', 'refused the token at http://127.0.0.1:8787/mcp/<token>'), since: '2026-01-02T08:43:00.000Z' },
    check('tunnel', 'ChatGPT tunnel', 'off', 'no tunnel profile'),
    { ...check('sandboxes', 'Sandbox leftovers', 'recovering', 'reaping 2'), since: today },
  ];
  const page = await openPage(fresh);
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('health', ALL_OK);
  const button = page.$('health-light');
  const panel = page.$('health-panel');
  assert.equal(panel.hidden, true);
  button.click();
  await page.flush();
  assert.equal(panel.hidden, false);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.ok(page.requests.some((request) => request.path === 'api/health'));
  assert.match(page.$('health-head').textContent, /^1 of 4 checks down · checked \d+ s ago$/);
  const rows = page.$('health-list').querySelectorAll('li');
  assert.deepEqual(rows.map((row) => row.className), ['hrow down', 'hrow recovering', 'hline ok', 'hline off']);
  // Since: the date and time before today, the time alone today.
  assert.equal(rows[0]!.textContent, 'Disk spacedownrefused the token at http://127.0.0.1:8787/mcp/<token>since 2026-01-02 10:43');
  const clock = new Date(today).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Sofia' });
  assert.equal(rows[1]!.textContent, `Sandbox leftoversrecoveringreaping 2since ${clock}`);
  assert.equal(rows[2]!.textContent, 'MCP endpointanswers');
  assert.equal(rows[3]!.textContent, 'ChatGPT tunnelno tunnel profile');
  assert.equal(dot(page).colour, 'hlight red', 'the read checks are shown by the dot too');
  // The run queue is not in the popover: it is the board's Waiting header's.
  assert.equal(panel.querySelectorAll('#qctl').length, 0);
  assert.ok(page.$('qctl').closest('#col-waiting') !== null);
  button.click();
  assert.equal(panel.hidden, true);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  button.click();
  await page.flush();
  const escape = panel.dispatch('keydown', { key: 'Escape' });
  assert.deepEqual([panel.hidden, escape.defaultPrevented, page.document.activeElement], [true, true, button]);
  // A click inside keeps it open; a click outside closes it.
  button.click();
  await page.flush();
  page.$('health-list').click();
  assert.equal(panel.hidden, false);
  page.$('cols').click();
  assert.equal(panel.hidden, true);
});

test('the dot is in the top bar; header.js loads before zen.js before board.js, health.js before main.js, in dashboard.html as in DASHBOARD_SCRIPTS', async () => {
  const page = await openPage();
  assert.ok(page.$('health-light').closest('.topbar') !== null);
  assert.equal(page.document.querySelectorAll('#connection').length, 0);
  const scripts: Array<string | null> = page.document.querySelectorAll('script').map((node) => node.getAttribute('src'));
  assert.deepEqual(scripts, [...DASHBOARD_SCRIPTS] as Array<string | null>);
  assert.deepEqual(scripts.slice(-2), ['health.js', 'main.js']);
  const at = (name: string): number => scripts.indexOf(name);
  assert.ok(at('zen.js') > 0, 'zen.js is registered');
  assert.deepEqual([at('zen.js') - at('header.js'), at('board.js') - at('zen.js')], [1, 1]);
  assert.ok(at('health.js') < at('main.js'));
});
