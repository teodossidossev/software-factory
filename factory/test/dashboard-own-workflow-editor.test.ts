// The dashboard's four POST routes for a workspace's own workflow (src/dashboard-own-workflow-editor.ts),
// through startDashboard: who may send them on each listener, POST as their only method, their exact
// paths and bodies, the bounds of the request, of the text and of the ID, what each refusal answers,
// and the envelope of a check, of a save, of a deletion and of its Undo. A refused request changes no
// file, and an unexpected failure gives away neither the text nor a path.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mock, test } from 'node:test';
import type { Config } from '../src/config.js';
import { startDashboard } from '../src/dashboard.js';
import { saveRegistry } from '../src/registry.js';
import { markerPath } from '../src/update.js';
import { act, fakeActions, fetchRaw, type RawOptions, type Reply } from './support/dashboard-client.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { newEnv, newRepo } from './support/harness.js';

const CONFIG: Config = {
  stateDir: '', checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: 'claude',
  sandbox: undefined, model: undefined, worktreeRoot: '', maxJobs: 3, sensitivePaths: [],
  review: true, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
};
const HOST = 'pc.tail1234.ts.net';
const REMOTE = `https://${HOST}`;
const LOGIN = { 'tailscale-user-login': 'alice@github' };
const SAVE = 'api/workspaces/app/workflow-file';
const VALIDATE = `${SAVE}/validate`;
const DELETE = `${SAVE}/delete`;
const RESTORE = `${SAVE}/restore`;

const lookOf = (id: string): string => `schema_version: 1
id: ${id}
flow:
  id: job
  kind: sequential
  children:
    - {id: first, action: skill, skills: [tdd]}
`;
const LOOK = lookOf('look');
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const answered = ({ status, body }: Reply): [number, any] => [status, JSON.parse(body)];
const refused = (reply: Reply): [number, string] => [reply.status, JSON.parse(reply.body).error.code];

// A settings folder with app registered, and a dashboard on both listeners with the editor on it.
async function editor(name: string) {
  const env = await newEnv(name);
  await saveRegistry({ workspaces: { app: { read_checkout: await newRepo(env, `${name}-repo`, false) } } }, env.config);
  const store = await fixture(`${name}-state`);
  const actions = fakeActions();
  const dashboard = await startDashboard(0, store.state, store.jobs, actions, undefined, {
    workflowEditor: { config: CONFIG, configRoot: env.config }, remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 0,
  });
  const token = dashboard.url.pathname.split('/')[2]!;
  const remote = new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`);
  const cookie = (side: 'local' | 'remote'): string => createHmac('sha256', token).update(`dashboard-cookie:${side}`).digest('hex');
  const file = join(env.config, 'workflows', 'app', 'look.yaml');
  return {
    root: env.config, state: store.state, actions, dashboard, file, base: dashboard.url, remote,
    localCookie: { cookie: `sf_dashboard_${dashboard.url.port}=${cookie('local')}` }, remoteCookie: { cookie: `__Host-sf_dashboard=${cookie('remote')}` },
    near: (path: string, body: unknown, options: RawOptions = {}) => act(dashboard.url, path, body, options),
    far: (path: string, body: unknown, headers: Record<string, string> = {}, options: RawOptions = {}) => act(remote, path, body, { host: HOST, ...options, headers: { ...LOGIN, origin: REMOTE, ...headers } }),
    saved: () => readFile(file, 'utf8').catch(() => null),
  };
}

test('a check and a save on both listeners, with the token and with the listener\'s cookie: the reply of a check, the digest and the same projection from the save, the first fault with its place, and no job started', async () => {
  const at = await editor('own-routes');
  try {
    let digest: string | null = null;
    for (const [name, send] of [
      ['local token', (path: string, body: unknown) => at.near(path, body)], ['local cookie', (path: string, body: unknown) => at.near(`/${path}`, body, { headers: at.localCookie })],
      ['remote token', (path: string, body: unknown) => at.far(path, body)], ['remote cookie', (path: string, body: unknown) => at.far(`/${path}`, body, at.remoteCookie)],
    ] as const) {
      const before = await at.saved();
      const content = `${LOOK}# ${name}\n`;
      const [status, checked] = answered(await send(VALIDATE, { id: 'look', content }));
      assert.deepEqual([status, checked.ok, Object.keys(checked.result), checked.result.valid], [200, true, ['valid', 'projection'], true], name);
      assert.deepEqual([checked.result.projection.template_id, checked.result.projection.own_file], ['look', 'workflows/app/look.yaml'], name);
      assert.equal(await at.saved(), before, `${name}: a check writes nothing`);
      assert.deepEqual(answered(await send(SAVE, { id: 'look', content, sha256: digest })), [200, { ok: true, result: { sha256: sha(content), projection: checked.result.projection } }], name);
      assert.equal(await at.saved(), content, name);
      digest = sha(content);

      const wrong = LOOK.replace('[tdd]', '[missing]');
      const message = 'Skill 1 is not installed (sf skills lists the installed ones).';
      assert.deepEqual(answered(await send(VALIDATE, { id: 'look', content: wrong })), [200, { ok: true, result: { valid: false, diagnostic: { code: 'workflow_file_invalid', file: 'workflows/app/look.yaml', line: 7, column: 43, message } } }], name);
      assert.deepEqual(answered(await send(SAVE, { id: 'look', content: wrong, sha256: digest })), [400, { ok: false, error: { code: 'workflow_file_invalid', message: `workflows/app/look.yaml:7:43: ${message}` } }], name);
      assert.equal(await at.saved(), content, name);
    }
    assert.deepEqual(at.actions.calls, []);
  } finally {
    await at.dashboard.close();
  }
});

test('a request without the right login, Origin, token or cookie is refused before anything is read, and so is one while the factory updates, one of another media type and one that is no UTF-8 JSON', async () => {
  const at = await editor('own-guards');
  const errors = mock.method(console, 'error', () => undefined);
  try {
    const all = [[SAVE, { id: 'look', content: LOOK, sha256: null }], [VALIDATE, { id: 'look', content: LOOK }], [DELETE, { id: 'look' }], [RESTORE, { id: 'look', sha256: sha(LOOK) }]] as const;
    for (const [path, body] of all) {
      assert.deepEqual(refused(await at.near(path, body, { headers: { origin: 'http://localhost:3000' } })), [403, 'invalid_origin']);
      const bare = { method: 'POST', body: JSON.stringify(body) };
      assert.deepEqual(refused(await fetchRaw(new URL(path, at.base), { ...bare, headers: { 'content-type': 'application/json' } })), [403, 'invalid_origin']);
      for (const [name, reply, status] of [
        ['remote, foreign Origin', await at.far(path, body, { origin: 'https://evil.example' }), 403],
        ['remote, the local Origin', await at.far(path, body, { origin: `http://127.0.0.1:${at.base.port}` }), 403],
        ['remote, no Origin', await fetchRaw(new URL(path, at.remote), { ...bare, host: HOST, headers: { ...LOGIN, 'content-type': 'application/json' } }), 403],
        ['remote, no login', await act(at.remote, path, body, { host: HOST, headers: { origin: REMOTE } }), 403],
        ['remote, another login', await at.far(path, body, { 'tailscale-user-login': 'mallory@github' }), 403],
        ['remote, no cookie', await at.far(`/${path}`, body), 404],
        ['remote, the local cookie', await at.far(`/${path}`, body, at.localCookie), 404],
        ['local, no cookie', await at.near(`/${path}`, body), 404],
        ['local, the remote cookie', await at.near(`/${path}`, body, { headers: at.remoteCookie }), 404],
        ['local, another token', await at.near(`/d/wrong/${path}`, body), 404],
      ] as const) {
        assert.deepEqual([reply.status, reply.body], [status, ''], `${name} ${path}`);
      }
      await writeFile(markerPath(at.state), '{}');
      assert.deepEqual([refused(await at.near(path, body)), refused(await at.far(path, body))], [[409, 'update_in_progress'], [409, 'update_in_progress']]);
      await rm(markerPath(at.state));
      assert.deepEqual(refused(await at.near(path, body, { headers: { 'content-type': 'text/plain' } })), [415, 'unsupported_media_type']);
      const [head, tail] = JSON.stringify({ ...body, content: 'cut' }).split('cut') as [string, string];
      for (const raw of ['{"id":', Buffer.concat([Buffer.from(head), Buffer.from([0xc3, 0x28]), Buffer.from(tail)])]) {
        assert.deepEqual(refused(await at.near(path, undefined, { body: raw })), [400, 'invalid_json']);
      }
    }
    assert.deepEqual(await readdir(at.root), ['workspaces.json']);
  } finally {
    errors.mock.restore();
    await at.dashboard.close();
  }
});

test('the four exact paths take POST alone: another method is a 405 that names it; a query, a longer path and a dashboard without the editor are an empty 404', async () => {
  const at = await editor('own-paths');
  const body = { id: 'look', content: LOOK, sha256: null };
  try {
    const send = [(path: string, method: string) => at.near(path, body, { method }), (path: string, method: string) => at.far(path, body, {}, { method })];
    for (const call of send) {
      for (const path of [SAVE, VALIDATE, DELETE, RESTORE]) {
        for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
          const reply = await call(path, method);
          assert.deepEqual([reply.status, reply.body, reply.headers.allow, reply.headers['cache-control']], [405, '', 'POST', 'no-store'], `${method} ${path}`);
        }
      }
      for (const path of [`${SAVE}?x=1`, `${SAVE}?x`,`${VALIDATE}?workspace=app`, `${SAVE}/x`, `${SAVE}/`, `${VALIDATE}/x`, `${VALIDATE}/`, `${DELETE}?x`, `${DELETE}/look`, `${RESTORE}?id=look`, `${RESTORE}/`]) {
        for (const method of ['POST', 'GET', 'PUT']) {
          const reply = await call(path, method);
          assert.deepEqual([reply.status, reply.body, reply.headers.allow], [404, '', undefined], `${method} ${path}`);
        }
      }
    }
    assert.deepEqual(await readdir(at.root), ['workspaces.json']);
  } finally {
    await at.dashboard.close();
  }
  await withDashboard('own-routes-off', fakeActions(), async (off) => {
    for (const path of [SAVE, VALIDATE, DELETE, RESTORE]) {
      for (const method of ['POST', 'GET']) {
        const reply = await act(off.url, path, body, { method });
        assert.deepEqual([reply.status, reply.body], [404, ''], `${method} ${path}`);
      }
    }
  });
});

test('strict bodies: no other key, no wrong type, no NUL and no lone surrogate in the text, an ID of the pattern with at most 100 characters and a digest of 64 lowercase digits; a kept ID and a workspace that is not registered have codes of their own', async () => {
  const at = await editor('own-bodies');
  try {
    const good = { id: 'look', content: LOOK };
    const idShape = '<workflow ID, at most 100 characters>';
    const draftFaults: unknown[] = [
      null, [], 'look', {}, { id: 'look' }, { content: LOOK }, { ...good, extra: 1 }, { ...good, content: null }, { ...good, content: 1 }, { ...good, id: null }, { ...good, content: `${LOOK}# \0\n` },
      { ...good, content: `${LOOK}# \ud800\n` }, { ...good, content: `${LOOK}# \udfff\n` }, ...['', 'Look', '../look', 'look.yaml', 'look\n', '-look', 'a'.repeat(101)].map((id) => ({ ...good, id })),
    ];
    const withDigest = (body: unknown): unknown => (body !== null && typeof body === 'object' && !Array.isArray(body) ? { ...body, sha256: null } : body);
    const digestFaults = [good, ...['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 1].map((sha256) => ({ ...good, sha256 }))];
    for (const [path, bodies, message] of [
      [VALIDATE, [...draftFaults, { ...good, sha256: null }], `workflow-file-validate expects {"id": ${idShape}, "content": string}; no other keys, and the content must be well-formed text without a NUL.`],
      [SAVE, [...draftFaults.map(withDigest), ...digestFaults], `workflow-file expects {"id": ${idShape}, "content": string, "sha256": <64 lowercase hexadecimal digits> | null}; no other keys, and the content must be well-formed text without a NUL.`],
    ] as const) {
      for (const body of bodies) {
        assert.deepEqual(answered(await at.near(path, body)), [400, { ok: false, error: { code: 'invalid_body', message } }], `${path} ${JSON.stringify(body)}`);
      }
      for (const id of ['classic', 'shared']) {
        assert.deepEqual(answered(await at.near(path, path === SAVE ? { ...good, id, sha256: null } : { ...good, id })), [400, { ok: false, error: { code: 'workflow_id_unavailable', message: 'The factory uses this ID itself. Choose another.' } }], `${path} ${id}`);
      }
      for (const workspace of ['ghost', '_shared', 'App', 'constructor', 'a%2Fb']) {
        const reply = await at.near(path.replace('/app/', `/${workspace}/`), path === SAVE ? { ...good, sha256: null } : good);
        assert.deepEqual(answered(reply), [400, { ok: false, error: { code: 'workspace_invalid', message: 'The workspace is not a registered workspace.' } }], `${path} ${workspace}`);
      }
    }
    assert.deepEqual(await readdir(at.root), ['workspaces.json']);
    // A pair of surrogates is a character like any other.
    const pair = `${LOOK}# 𝄞\n`;
    assert.equal(answered(await at.near(SAVE, { ...good, content: pair, sha256: null }))[1].result.sha256, sha(pair));
  } finally {
    await at.dashboard.close();
  }
});

test('the bounds: 65,536 bytes of UTF-8 pass and the next is refused; the longest text with every byte escaped passes beside an ID of 100 characters; a request of 395,264 bytes is read and a longer one is not', async () => {
  const at = await editor('own-bounds');
  try {
    // 65,536 bytes, partly of two bytes each.
    const wide = `${LOOK}# ${'x'.repeat((65_534 - Buffer.byteLength(LOOK)) % 2)}${'é'.repeat(Math.floor((65_534 - Buffer.byteLength(LOOK)) / 2))}`;
    assert.equal(Buffer.byteLength(wide), 65_536);
    assert.equal(answered(await at.near(VALIDATE, { id: 'look', content: wide }))[1].result.valid, true);
    assert.equal(answered(await at.near(SAVE, { id: 'look', content: wide, sha256: null }))[1].result.sha256, sha(wide));
    const tooLarge = [413, { ok: false, error: { code: 'workflow_file_too_large', message: 'The workflow file must be at most 65536 bytes.' } }];
    assert.deepEqual(answered(await at.near(VALIDATE, { id: 'look', content: `${wide}x` })), tooLarge);
    assert.deepEqual(answered(await at.near(SAVE, { id: 'look', content: `${wide}x`, sha256: sha(wide) })), tooLarge);
    assert.equal(await at.saved(), wide);

    const id = 'a'.repeat(100);
    const long = lookOf(id).padEnd(65_535, '#').concat('\n');
    const escaped = [...long].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    assert.equal(escaped.length, 6 * 65_536);
    assert.equal(answered(await at.near(VALIDATE, undefined, { body: `{"id":"${id}","content":"${escaped}"}` }))[1].result.valid, true);
    const whole = `{"id":"${id}","content":"${escaped}","sha256":null}`;
    assert.equal(answered(await at.near(SAVE, undefined, { body: whole }))[1].result.sha256, sha(long));
    assert.equal(await readFile(join(dirname(at.file), `${id}.yaml`), 'utf8'), long);

    const next = whole.replace('null', `"${sha(long)}"`).padEnd(395_264, ' ');
    assert.equal(answered(await at.near(SAVE, undefined, { body: next }))[0], 200);
    for (const path of [SAVE, VALIDATE]) {
      assert.deepEqual(refused(await at.near(path, undefined, { body: `${next} ` })), [413, 'body_too_large'], path);
    }
    assert.deepEqual((await readdir(dirname(at.file))).sort(), [`${id}.yaml`, 'look.yaml'].sort());
  } finally {
    await at.dashboard.close();
  }
});

test('the refusals of what is saved: a conflict and an unsafe entry are a 409; a saved file over the limit does not matter to a check, is a conflict for a new one and a 413 for a replacement', async () => {
  const at = await editor('own-saved');
  try {
    const save = (sha256: string | null) => at.near(SAVE, { id: 'look', content: LOOK, sha256 });
    const conflict = [409, { ok: false, error: { code: 'workflow_file_conflict', message: 'The workflow file is not the one that was read, or a file has this name already. Load it again.' } }];
    assert.deepEqual(answered(await save(sha(LOOK))), conflict);
    await mkdir(dirname(at.file), { recursive: true });
    const theirs = `${LOOK}# theirs\n`;
    await writeFile(at.file, theirs);
    assert.deepEqual([answered(await save(null)), answered(await save(sha(LOOK)))], [conflict, conflict]);
    assert.equal(await at.saved(), theirs);

    const over = 'x'.repeat(65_537);
    await writeFile(at.file, over);
    assert.equal(answered(await at.near(VALIDATE, { id: 'look', content: LOOK }))[1].result.valid, true);
    assert.deepEqual([answered(await save(null)), refused(await save(sha(over)))], [conflict, [413, 'workflow_file_too_large']]);
    assert.equal(await at.saved(), over);

    await rm(at.file);
    await writeFile(join(at.root, 'elsewhere.yaml'), LOOK);
    await symlink(join(at.root, 'elsewhere.yaml'), at.file);
    for (const reply of [await at.near(VALIDATE, { id: 'look', content: LOOK }), await save(sha(LOOK)), await save(null)]) {
      assert.deepEqual(refused(reply), [409, 'workflow_file_unsafe']);
    }
    assert.equal(await readFile(join(at.root, 'elsewhere.yaml'), 'utf8'), LOOK);
  } finally {
    await at.dashboard.close();
  }
});

test('a deletion and its Undo on both listeners: the ID with the digest of the bytes, the file under its other name and back, and no job started', async () => {
  const at = await editor('own-delete');
  try {
    await mkdir(dirname(at.file), { recursive: true });
    await writeFile(at.file, LOOK);
    const done = [200, { ok: true, result: { id: 'look', sha256: sha(LOOK) } }];
    for (const [name, send] of [
      ['local token', (path: string, body: unknown) => at.near(path, body)], ['local cookie', (path: string, body: unknown) => at.near(`/${path}`, body, { headers: at.localCookie })],
      ['remote token', (path: string, body: unknown) => at.far(path, body)], ['remote cookie', (path: string, body: unknown) => at.far(`/${path}`, body, at.remoteCookie)],
    ] as const) {
      assert.deepEqual(answered(await send(DELETE, { id: 'look' })), done, name);
      assert.deepEqual([await readdir(dirname(at.file)), await readFile(`${at.file}.deleted`, 'utf8')], [['look.yaml.deleted'], LOOK], name);
      assert.deepEqual(answered(await send(RESTORE, { id: 'look', sha256: sha(LOOK) })), done, name);
      assert.deepEqual([await readdir(dirname(at.file)), await at.saved()], [['look.yaml'], LOOK], name);
    }
    assert.deepEqual(at.actions.calls, []);
  } finally {
    await at.dashboard.close();
  }
});

test('the bodies of a deletion and of its Undo are strict: the ID alone, and the ID with a digest; the ID has the rule of a save, and a kept ID and a workspace that is not registered have codes of their own', async () => {
  const at = await editor('own-delete-bodies');
  try {
    const idShape = '<workflow ID, at most 100 characters>';
    const sha256 = sha(LOOK);
    const ids = ['', 'Look', '../look', 'look.yaml', 'look\n', '-look', 'a'.repeat(101), null, 1, ['look']];
    for (const [path, good, faults, message] of [
      [DELETE, { id: 'look' }, [{ id: 'look', sha256 }, { id: 'look', sha256: null }, { id: 'look', content: LOOK }, ...ids.map((id) => ({ id }))], `workflow-file-delete expects {"id": ${idShape}}; no other keys, no null.`],
      [RESTORE, { id: 'look', sha256 }, [
        { id: 'look' }, { sha256 }, { id: 'look', sha256, content: LOOK }, ...[null, '', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 1].map((digest) => ({ id: 'look', sha256: digest })), ...ids.map((id) => ({ id, sha256 })),
      ], `workflow-file-restore expects {"id": ${idShape}, "sha256": <64 lowercase hexadecimal digits>}; no other keys, no null.`],
    ] as const) {
      for (const body of [null, [], 'look', {}, ...faults]) {
        assert.deepEqual(answered(await at.near(path, body)), [400, { ok: false, error: { code: 'invalid_body', message } }], `${path} ${JSON.stringify(body)}`);
      }
      for (const id of ['classic', 'shared']) {
        assert.deepEqual(answered(await at.near(path, { ...good, id })), [400, { ok: false, error: { code: 'workflow_id_unavailable', message: 'The factory uses this ID itself. Choose another.' } }], `${path} ${id}`);
      }
      for (const workspace of ['ghost', '_shared', 'App', 'constructor', 'a%2Fb']) {
        assert.deepEqual(refused(await at.near(path.replace('/app/', `/${workspace}/`), good)), [400, 'workspace_invalid'], `${path} ${workspace}`);
      }
    }
    assert.deepEqual(await readdir(at.root), ['workspaces.json']);
    const id = 'a'.repeat(100);
    await mkdir(dirname(at.file), { recursive: true });
    await writeFile(join(dirname(at.file), `${id}.yaml`), LOOK);
    assert.deepEqual(answered(await at.near(DELETE, { id })), [200, { ok: true, result: { id, sha256 } }]);
    assert.deepEqual(answered(await at.near(RESTORE, { id, sha256 })), [200, { ok: true, result: { id, sha256 } }]);
  } finally {
    await at.dashboard.close();
  }
});

test('the refusals of a deletion and of its Undo: a workflow that became the default between the question and the click, settings that cannot tell it, a conflict and an unsafe entry are a 409, a file over the limit is a 413; of two deletions one is a conflict', async () => {
  const at = await editor('own-delete-refused');
  try {
    const remove = () => at.near(DELETE, { id: 'look' });
    const restore = (sha256 = sha(LOOK)) => at.near(RESTORE, { id: 'look', sha256 });
    const conflict = [409, { ok: false, error: { code: 'workflow_file_conflict', message: 'The workflow file is not the one that was read, or a file has this name already. Load it again.' } }];
    assert.deepEqual([answered(await remove()), answered(await restore())], [conflict, conflict]);
    await mkdir(dirname(at.file), { recursive: true });
    await writeFile(at.file, LOOK);
    const settings = join(at.root, 'workflows', 'app.yaml');
    // The row had Delete when its question was opened. Another page makes it the default before the click.
    const listed = JSON.parse((await fetchRaw(new URL('api/workflow-list', at.base))).body).workspaces[0].rows.find((row: { id: string }) => row.id === 'look');
    assert.deepEqual([listed.source, listed.default], ['own', false]);
    assert.equal((await at.near('api/workspaces/app/workflow-overlay/default', { id: 'look', sha256: null })).status, 200);
    assert.deepEqual(answered(await remove()), [409, { ok: false, error: { code: 'workflow_is_default', message: 'This workflow is the default. Make another workflow the default first.' } }]);
    await writeFile(settings, 'extends: [');
    assert.deepEqual(answered(await remove()), [409, { ok: false, error: { code: 'workflow_default_unknown', message: 'The default cannot be told. Repair the workspace\'s settings first.' } }]);
    await rm(settings);
    assert.deepEqual([await readdir(dirname(at.file)), await at.saved()], [['look.yaml'], LOOK]);

    const both = await Promise.all([remove(), remove()]);
    assert.deepEqual(both.map(({ status }) => status).sort(), [200, 409]);
    assert.deepEqual(answered(both.find(({ status }) => status === 409)!), conflict);
    assert.deepEqual([answered(await restore(sha('other'))), await readdir(dirname(at.file))], [conflict, ['look.yaml.deleted']]);
    await writeFile(at.file, 'theirs');
    assert.deepEqual([answered(await restore()), await at.saved()], [conflict, 'theirs']);

    await writeFile(at.file, 'x'.repeat(65_537));
    assert.deepEqual(answered(await remove()), [413, { ok: false, error: { code: 'workflow_file_too_large', message: 'The workflow file must be at most 65536 bytes.' } }]);
    await rm(at.file);
    await symlink(`${at.file}.deleted`, at.file);
    assert.deepEqual([refused(await remove()), refused(await restore())], [[409, 'workflow_file_unsafe'], [409, 'workflow_file_conflict']]);
    await rm(at.file);
    await rm(`${at.file}.deleted`);
    await symlink(join(at.root, 'nowhere'), `${at.file}.deleted`);
    assert.deepEqual(refused(await restore()), [409, 'workflow_file_unsafe']);
  } finally {
    await at.dashboard.close();
  }
});

test('an unexpected failure is answered and logged in fixed words, without the text, the token or a path', async () => {
  const at = await editor('own-failure');
  const errors = mock.method(console, 'error', () => undefined);
  try {
    await writeFile(join(at.root, 'workspaces.json'), '{"SENTINEL');
    const content = `${LOOK}# SENTINEL\n`;
    for (const reply of [
      await at.near(VALIDATE, { id: 'look', content }), await at.near(SAVE, { id: 'look', content, sha256: null }), await at.near(DELETE, { id: 'look' }), await at.near(RESTORE, { id: 'look', sha256: sha(content) }),
    ]) {
      assert.deepEqual(answered(reply), [500, { ok: false, error: { code: 'internal_error', message: 'The request failed inside the factory.' } }]);
    }
    assert.deepEqual(errors.mock.calls.map((call) => call.arguments), ['check', 'save', 'deletion', 'restore'].map((what) => [`dashboard: the workflow file's ${what} failed inside the factory.`]));
  } finally {
    errors.mock.restore();
    await at.dashboard.close();
  }
});
