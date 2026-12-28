// The dashboard's compressed answers (src/dashboard-response.ts), over HTTP against startDashboard on
// both of its listeners: the same bytes and headers with gzip and without, the size and the
// Accept-Encoding that allow it, the answers that stay plain, and a compressor that the test counts,
// holds or fails. The files of a step are in dashboard-review-results.test.ts.
import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { get as httpGet, request, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { gunzipSync, gzip } from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { type RunningDashboard, startDashboard } from '../src/dashboard.js';
import type { Compress } from '../src/dashboard-response.js';
import { FactoryError } from '../src/errors.js';
import { PROTOTYPE_FRAME_CSP } from '../src/prototypes.js';
import { saveRegistry } from '../src/registry.js';
import { putVision, VISION_PAGE_CSP } from '../src/vision.js';
import { act, CSP, type FakeActions, fakeActions, type FakeSetup, fakeSetup, fetchRaw, openStream, type RawOptions, type Reply, workspaceRow } from './support/dashboard-client.js';
import { type Fixture, fixture } from './support/dashboard-state.js';
import { temp } from './support/harness.js';

const REMOTE = 'https://pc.tail1234.ts.net';
const GZIP = { 'accept-encoding': 'gzip' };
const TASK = 'api/tickets/app/T-1/task';
// More than 1,024 bytes, in fewer characters.
const LONG = 'Дълъг текст. '.repeat(80);
// Not UTF-8 at its end.
const BROKEN = Buffer.concat([Buffer.from(`flow: [ # ${'x'.repeat(2000)}`), Buffer.from([0xff, 0xfe])]);
const realGzip: Compress = promisify(gzip);

interface Served {
  dashboard: RunningDashboard;
  actions: FakeActions;
  setup: FakeSetup;
  store: Fixture;
  // Both listeners, each with what a request to it needs.
  sides: Array<{ name: string; url: (path: string) => URL; get: (path: string, headers?: Record<string, string>, options?: RawOptions) => Promise<Reply>; post: (path: string, body: unknown, headers?: Record<string, string>) => Promise<Reply> }>;
}

async function withServed(t: TestContext, name: string, compress: Compress | undefined, work: (served: Served) => Promise<void>): Promise<void> {
  const store = await fixture(name);
  const [prototypes, configRoot] = [join(store.state, 'prototypes'), join(temp, `${name}-config`)];
  await mkdir(join(prototypes, 'app', 'T-1'), { recursive: true });
  await writeFile(join(prototypes, 'app', 'T-1', 'look.html'), `<!doctype html><p>${LONG}</p>\n`);
  await mkdir(join(configRoot, 'workflows', 'app'), { recursive: true });
  await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo') } } }, configRoot);
  await writeFile(join(configRoot, 'workflows', 'app.yaml'), `# ${LONG}\nschema_version: 1\nextends: classic\n`);
  await writeFile(join(configRoot, 'workflows', 'app', 'notes.yaml'), `# ${LONG}\r\nflow: [`);
  await writeFile(join(configRoot, 'workflows', 'app', 'broken.yaml'), BROKEN);
  const [actions, setup] = [fakeActions(), fakeSetup([workspaceRow('app')])];
  setup.texts.set('app/T-1', LONG);
  const dashboard = await startDashboard(0, store.state, store.jobs, actions, setup, {
    prototypes, workflowEditor: { config: loadConfig({ HOME: temp, SF_STATE_DIR: store.state }), configRoot },
    remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 0, ...(compress === undefined ? {} : { compress }),
  });
  const side = (label: string, base: URL, extra: Record<string, string>, origin: string): Served['sides'][number] => ({
    name: label,
    url: (path) => new URL(path, base),
    get: (path, headers = {}, options = {}) => fetchRaw(new URL(path, base), { ...options, headers: { ...extra, ...headers } }),
    post: (path, body, headers = {}) => act(base, path, body, { headers: { ...extra, origin, ...headers } }),
  });
  const far = new URL(dashboard.url.pathname, `http://127.0.0.1:${dashboard.remotePort}`);
  let open = true;
  const close = dashboard.close.bind(dashboard);
  dashboard.close = async () => {
    open = false;
    await close();
  };
  t.after(() => (open ? close() : undefined));
  await work({ dashboard, actions, setup, store, sides: [
    side('local', dashboard.url, {}, dashboard.url.origin), side('remote', far, { host: new URL(REMOTE).host, 'tailscale-user-login': 'alice@github' }, REMOTE),
  ] });
}

// What both forms of an answer have in common. The date moves, and only a body of a known length has
// no transfer encoding.
function lasting({ headers }: Reply): Record<string, unknown> {
  const { date: _date, 'content-encoding': _coding, 'transfer-encoding': _transfer, ...rest } = headers;
  return rest;
}

function assertPlain(reply: Reply, bytes: Buffer | string, vary: string | undefined, what: string): void {
  assert.deepEqual([reply.status, reply.headers['content-encoding'], reply.headers.vary], [200, undefined, vary], what);
  assert.ok(reply.raw.equals(Buffer.from(bytes)), what);
}

function assertPacked(reply: Reply, bytes: Buffer | string, what: string): void {
  assert.deepEqual([reply.status, reply.headers['content-encoding'], reply.headers.vary], [200, 'gzip', 'Accept-Encoding'], what);
  assert.ok(gunzipSync(reply.raw).equals(Buffer.from(bytes)), what);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timed out');
    await sleep(5);
  }
}

test('the dashboard\'s texts with gzip and without, on both listeners: the unpacked bytes are the plain ones, and status, type, security, cache and cookie headers and Vary are the same', async (t) => {
  // Stats and Goals say when they were made.
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-02T10:00:00.000Z') });
  t.after(() => mock.timers.reset());
  await withServed(t, 'response-both', undefined, async ({ actions, store: { state, jobs }, sides }) => {
    const [visionConfig, vision] = [join(temp, 'response-vision-config'), join(temp, 'response-vision')];
    await mkdir(vision, { recursive: true });
    await writeFile(join(vision, 'VISION.md'), `# App\n\nV1 (observed) ${LONG}\n`);
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app' } } }, visionConfig);
    await putVision({ stateDir: state, configDir: visionConfig }, 'app', 'en', vision);
    await jobs.writeMrText('app', 'T-1', `# Title\n\n${LONG}`);
    // A patch can carry bytes that are not UTF-8.
    await jobs.writeIteration('app', 'T-1', { report: LONG, patch: Buffer.concat([Buffer.from(LONG), Buffer.from([0xe9, 0x0a])]), meta: await jobs.readMeta('app', 'T-1', 1) });
    const answer = actions.answer;
    const refusal = new FactoryError('invalid_state', LONG);
    actions.mrView = refusal;
    const reads: Array<[path: string, type: string, more?: { status?: number; csp?: string; headers?: Record<string, string> }]> = [
      ['', 'text/html; charset=utf-8'], ['app.css', 'text/css; charset=utf-8'], ['core.js', 'text/javascript; charset=utf-8'], ['docs/guide/worklog.md', 'text/plain; charset=utf-8'],
      ['api/stats?days=7', 'application/json; charset=utf-8'], ['api/goals', 'application/json; charset=utf-8'], ['api/workspaces/app/workflow-overlay', 'application/json; charset=utf-8'],
      ['api/jobs/app/T-1/mr-view', 'application/json; charset=utf-8', { status: 409 }],
      [TASK, 'text/markdown; charset=utf-8'], ['api/jobs/app/T-1/mr', 'text/markdown; charset=utf-8'], ['api/jobs/app/T-1/iterations/1/report', 'text/markdown; charset=utf-8'], ['api/jobs/app/T-1/iterations/1/patch', 'text/x-diff; charset=utf-8'],
      ['vision/app', 'text/html; charset=utf-8', { csp: VISION_PAGE_CSP }], ['prototype-frames/app/T-1/look.html', 'text/html; charset=utf-8', { csp: PROTOTYPE_FRAME_CSP, headers: { 'sec-fetch-dest': 'iframe' } }],
      ['api/workflow-export?workspace=app&id=notes', 'application/yaml'],
    ];
    const compare = (plain: Reply, packed: Reply, status: number, type: string, csp: string, what: string): void => {
      assert.deepEqual([plain.status, packed.status, plain.headers['content-encoding'], packed.headers['content-encoding']], [status, status, undefined, 'gzip'], what);
      assert.ok(plain.raw.length >= 1024 && packed.raw.length < plain.raw.length, what);
      assert.ok(gunzipSync(packed.raw).equals(plain.raw), what);
      assert.deepEqual(lasting(packed), lasting(plain), what);
      const { headers } = packed;
      assert.deepEqual([headers['content-type'], headers.vary, headers['cache-control'], headers['x-content-type-options'], headers['content-security-policy'], headers['x-frame-options'], headers['referrer-policy']],
        [type, 'Accept-Encoding', 'no-store', 'nosniff', csp, 'DENY', 'no-referrer'], what);
    };
    for (const { name, get, post } of sides) {
      for (const [path, type, { status = 200, csp = CSP, headers = {} } = {}] of reads) {
        const [plain, packed] = [await get(path, headers), await get(path, { ...headers, ...GZIP })];
        compare(plain, packed, status, type, csp, `${name} ${path}`);
        assert.equal(packed.headers['set-cookie']?.length, path === '' ? 1 : undefined, `${name} ${path}`);
        assert.equal(packed.headers['content-disposition'], path.startsWith('api/workflow-export') ? 'attachment; filename="notes.yaml"' : undefined);
      }
      for (const [value, status] of [[{ state: 'working', branch: LONG }, 200], [refusal, 409]] as const) {
        actions.answer = value;
        const say = (headers: Record<string, string>) => post('api/jobs/app/T-1/say', { message: 'hi' }, headers);
        compare(await say({}), await say(GZIP), status, 'application/json; charset=utf-8', CSP, `${name} say ${status}`);
      }
      actions.answer = answer;
    }
  });
});

test('a text of 1,024 bytes is compressed and one of 1,023 is not, counted in bytes; Accept-Encoding allows gzip only by a header that is valid as a whole', async (t) => {
  await withServed(t, 'response-limits', undefined, async ({ setup, sides: [local] }) => {
    const [small, exact] = [`${'д'.repeat(511)}a`, 'д'.repeat(512)];
    setup.texts.set('app/T-1', small);
    assertPlain(await local!.get(TASK, GZIP), small, undefined, '1,023 bytes');
    setup.texts.set('app/T-1', exact);
    assertPacked(await local!.get(TASK, GZIP), exact, '1,024 bytes');
    for (const header of [
      'gzip', 'GZIP;q=0.5', '*', 'gzip;q=0.001', 'gzip;Q=1.000', 'gzip;q=1.', 'gzip ; q=0.5', 'gzip\t;\tq=0.5', 'br , gzip', 'br;q=0,gzip', 'identity;q=0, *;q=0.1', 'zstd, br;q=0.9, gzip;q=0.8, *;q=0',
    ]) {
      assertPacked(await local!.get(TASK, { 'accept-encoding': header }), exact, header);
    }
    for (const header of [
      '', 'identity', 'x-gzip', 'gzip;q=0', 'gzip;q=0.000', '*;q=0', '*, gzip;q=0', 'gzip;q=0, *', 'gzip;q=1, gzip;q=0.5', 'gzip, GZIP', '*, gzip, *', 'gzip;q=0;q=1', 'gzip;q=1;q=1', 'gzip;q=1.5', 'gzip;q=1.001', 'gzip;q=0.1234', 'gzip;q=.5', 'gzip;q=-1',
      'br;q=high, gzip', 'gzip;q = 0.5', 'gzip;q= 0.5', 'gzip;q=', 'gzip;', 'gzip;level=1', 'gzip,', 'gzip,,br', 'gzip br',
    ]) {
      assertPlain(await local!.get(TASK, { 'accept-encoding': header }), exact, 'Accept-Encoding', header);
    }
    assertPlain(await local!.get(TASK), exact, 'Accept-Encoding', 'no header');
  });
});

test('with gzip allowed these stay plain: a wrong token, HEAD, a text with Range, the small icon, a picture, a workflow that is not UTF-8, and the event stream, which delivers its events', async (t) => {
  await withServed(t, 'response-plain', undefined, async ({ dashboard, setup, sides }) => {
    const picture = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(4000)]);
    setup.images.set('app/T-1/1.png', { type: 'image/png', data: picture });
    for (const { name, url, get } of sides) {
      const wrong = await get(new URL(`/d/${'0'.repeat(64)}/app.css`, url('')).href, GZIP);
      assert.deepEqual([wrong.status, wrong.body, wrong.headers.vary, wrong.headers['content-encoding']], [404, '', undefined, undefined], name);
      const head = await get('app.css', GZIP, { method: 'HEAD' });
      assert.deepEqual([head.status, head.headers.allow, head.headers['content-encoding']], [405, 'GET', undefined], name);
      const ranged = await get(TASK, { ...GZIP, range: 'bytes=0-9' });
      assertPlain(ranged, LONG, 'Accept-Encoding', `${name} Range`);
      assert.equal(ranged.headers['content-range'], undefined);
      const icon = await get('favicon.svg', GZIP);
      assertPlain(icon, (await get('favicon.svg')).raw, undefined, `${name} icon`);
      assert.equal(icon.headers['content-type'], 'image/svg+xml; charset=utf-8');
      assertPlain(await get('api/tickets/app/T-1/attachments/1.png', GZIP), picture, undefined, `${name} picture`);
      const broken = await get('api/workflow-export?workspace=app&id=broken', GZIP);
      assertPlain(broken, BROKEN, undefined, `${name} export`);
      assert.deepEqual([broken.headers['content-type'], broken.headers['content-disposition']], ['application/yaml', 'attachment; filename="broken.yaml"']);
    }
    const stream = httpGet(sides[0]!.url('api/stream'), { headers: GZIP });
    t.after(() => stream.destroy());
    const [res] = await once(stream, 'response');
    assert.deepEqual([res.headers['content-type'], res.headers['content-encoding'], res.headers.vary], ['text/event-stream; charset=utf-8', undefined, undefined]);
    let text = '';
    res.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk;
    }).on('error', () => undefined);
    const told = (): number => text.split('event: coordinator\n').length - 1;
    await until(() => told() === 1);
    dashboard.coordinatorChanged();
    await until(() => told() === 2);
  });
});

test('the page\'s files are compressed once, at the start, for both listeners and every request', async (t) => {
  const bodies: Buffer[] = [];
  await withServed(t, 'response-once', (body) => {
    bodies.push(body);
    return realGzip(body);
  }, async ({ sides }) => {
    const atStart = bodies.length;
    const page = (await sides[0]!.get('')).raw;
    assert.equal(bodies.filter((body) => body.equals(page)).length, 1);
    for (const path of ['', 'app.css', 'main.js', 'docs/guide/worklog.md']) {
      for (const { name, get } of [...sides, ...sides]) {
        assertPacked(await get(path, GZIP), (await get(path)).raw, `${name} ${path}`);
      }
    }
    assert.equal(bodies.length, atStart);
    // Any other answer is compressed by the same compressor, for each request that allows it.
    await sides[0]!.get(TASK);
    assert.equal(bodies.length, atStart);
    await sides[0]!.get(TASK, GZIP);
    assert.deepEqual(bodies.slice(atStart).map(String), [LONG]);
  });
});

for (const [how, compress] of [
  ['rejects', () => Promise.reject(new Error('no memory'))],
  ['throws', () => { throw new Error('no memory'); }],
] as Array<[string, Compress]>) {
  test(`a compressor that ${how}: the dashboard starts and serves the page's files plain without another try, and any other answer goes out plain with its headers`, async (t) => {
    let tries = 0;
    await withServed(t, `response-fails-${how}`, (body) => {
      tries += 1;
      return compress(body);
    }, async ({ actions, sides }) => {
      const atStart = tries;
      assert.ok(atStart > 0);
      for (const { name, get } of [...sides, ...sides]) {
        const reply = await get('app.css', GZIP);
        assertPlain(reply, (await get('app.css')).raw, 'Accept-Encoding', name);
        assert.equal(reply.headers['content-type'], 'text/css; charset=utf-8');
      }
      assert.equal(tries, atStart);
      for (const { name, get, post } of sides) {
        const task = await get(TASK, GZIP);
        assertPlain(task, LONG, 'Accept-Encoding', name);
        assert.deepEqual(lasting(task), lasting(await get(TASK)), name);
        actions.answer = { state: 'working', branch: LONG };
        assertPlain(await post('api/jobs/app/T-1/say', { message: 'hi' }, GZIP), JSON.stringify({ ok: true, result: actions.answer }), 'Accept-Encoding', name);
      }
      assert.equal(tries, atStart + 4);
    });
  });
}

// A compressor that works for the page's files and then waits for the test, and the server's side of
// every request that comes meanwhile.
function holder(t: TestContext): { compress: Compress; hold: () => void; held: Array<{ release: () => void; fail: () => void }>; responses: ServerResponse[]; errors: () => number } {
  const held: Array<{ release: () => void; fail: () => void }> = [];
  const responses: ServerResponse[] = [];
  let holding = false;
  const started = (message: unknown): void => {
    if (holding) {
      responses.push((message as { response: ServerResponse }).response);
    }
  };
  subscribe('http.server.request.start', started);
  const logged = mock.method(console, 'error', () => undefined);
  t.after(() => {
    unsubscribe('http.server.request.start', started);
    logged.mock.restore();
  });
  return {
    compress: (body) => (holding ? new Promise((resolve, reject) => {
      held.push({ release: () => void realGzip(body).then(resolve, reject), fail: () => reject(new Error('no memory')) });
    }) : realGzip(body)),
    hold: () => {
      holding = true;
    },
    held, responses, errors: () => logged.mock.callCount(),
  };
}

test('while one answer is compressed, another request is answered', async (t) => {
  const { compress, hold, held } = holder(t);
  await withServed(t, 'response-meanwhile', compress, async ({ sides: [local] }) => {
    hold();
    let done = false;
    const waiting = local!.get(TASK, GZIP).finally(() => {
      done = true;
    });
    await until(() => held.length === 1);
    assertPacked(await local!.get('app.css', GZIP), (await local!.get('app.css')).raw, 'a file of the page');
    assertPlain(await local!.get(TASK), LONG, 'Accept-Encoding', 'the same text without gzip');
    assert.equal(done, false);
    held[0]!.release();
    assertPacked(await waiting, LONG, 'the held answer');
  });
});

test('a dashboard that closes does not wait for a compression, and its end or failure afterwards writes nothing and leaves no error', async (t) => {
  const { compress, hold, held, responses, errors } = holder(t);
  await withServed(t, 'response-closes', compress, async ({ dashboard, sides }) => {
    hold();
    const waiting = sides.map(({ get }) => assert.rejects(get(TASK, GZIP)));
    await until(() => held.length === 2);
    await dashboard.close();
    await Promise.all(waiting);
    await until(() => responses.every((res) => res.destroyed));
    held[0]!.release();
    held[1]!.fail();
    await sleep(100);
    assert.deepEqual(responses.map((res) => res.headersSent), [false, false]);
    assert.equal(errors(), 0);
  });
});

test('an action whose caller leaves while its answer is compressed has run once and is announced once, and nothing is written to the caller', async (t) => {
  const { compress, hold, held, responses, errors } = holder(t);
  await withServed(t, 'response-leaves', compress, async ({ actions, sides: [local] }) => {
    const stream = await openStream(local!.url('api/stream'));
    t.after(() => stream.close());
    await stream.opened();
    hold();
    actions.answer = { archived: LONG };
    const caller = request(local!.url('api/jobs/app/T-1/archive'), { method: 'POST', headers: { ...GZIP, origin: local!.url('').origin, 'content-type': 'application/json' } });
    caller.on('error', () => undefined);
    caller.end('{}');
    await until(() => held.length === 1);
    caller.destroy();
    await until(() => responses[0]!.destroyed);
    held[0]!.release();
    await stream.next('jobs');
    await sleep(200);
    assert.deepEqual(actions.calls, [['archiveFinished', 'app', 'T-1']]);
    assert.equal(stream.events.filter(({ event }) => event === 'jobs').length, 2, 'the first one and the action\'s');
    assert.deepEqual([responses.length, responses[0]!.headersSent, errors()], [1, false, 0]);
  });
});
