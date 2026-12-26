// The reads of a workspace's merge requests through `sf serve`: sf mr list and sf mr comments,
// against the fake GitLab of test/support/fake-forge.ts. Nothing but GETs reaches the host, and no
// comment body reaches the log. The dashboard's retired Merge requests page routes
// (api/workspaces/<ws>/merge-requests, .../<number>/threads, .../<number>/overview and the POST
// .../<number>/job) are no routes: an empty 404 on GET, an empty 405 with Allow: GET on POST, no host
// read, no ticket.
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { act, fakeActions, fetchRaw } from './support/dashboard-client.js';
import { withDashboard } from './support/dashboard-state.js';
import { startFakeForge } from './support/fake-forge.js';
import { git, newEnv, newRepo, runCli, serve, stop } from './support/harness.js';

const GL_TOKEN = 'fake-gitlab-token-READSSECRET';
const BODY = 'Please rename SECRETBODY here.';

// The retired reads of the Merge requests page, and its retired POST.
const RETIRED_READS = ['api/workspaces/app/merge-requests', 'api/workspaces/app/merge-requests/4/threads', 'api/workspaces/app/merge-requests/4/overview'];
const RETIRED_POST = 'api/workspaces/app/merge-requests/4/job';

test('sf mr list and sf mr comments print the host\'s merge requests and threads; the retired dashboard routes read nothing on the host; GET only, bodies never logged', async () => {
  const fake = await startFakeForge('gitlab', 'group/app');
  const env = await newEnv('mr-reads');
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'secrets.env'), `SF_GITLAB_TOKEN=${GL_TOKEN}\nSF_GITLAB_URL=${fake.url}/api/v4\n`);
  const repo = await newRepo(env, 'mr-reads-repo', false);
  git(repo, 'remote', 'add', 'origin', `${fake.url}/group/app.git`);
  fake.lists['/api/v4/projects/group%2Fapp/merge_requests'] = [
    { iid: 4, title: 'Add the export', author: { username: 'alice' }, source_branch: 'feature/export', target_branch: 'main', web_url: `${fake.url}/group/app/-/merge_requests/4`, updated_at: '2026-11-09T10:00:00Z', draft: false, source_project_id: 3, target_project_id: 3 },
    { iid: 2, title: 'Fix the login', author: { username: 'bob' }, source_branch: 'fix-login', target_branch: 'develop', web_url: `${fake.url}/group/app/-/merge_requests/2`, updated_at: '2026-11-08T10:00:00Z', draft: true, source_project_id: 3, target_project_id: 3 },
  ];
  fake.lists['/api/v4/projects/group%2Fapp/merge_requests/4/discussions'] = [
    { id: 'd1', individual_note: true, notes: [{ id: 1, body: 'Looks good.', author: { username: 'carol' }, created_at: '2026-11-09T09:00:00Z', system: false }] },
    {
      id: 'd2', individual_note: false, notes: [
        { id: 2, body: BODY, author: { username: 'carol' }, created_at: '2026-11-09T09:05:00Z', system: false, resolvable: true, resolved: false, position: { new_path: 'src/export.ts', new_line: 12 } },
        { id: 3, body: 'Done,\nrenamed.', author: { username: 'alice' }, created_at: '2026-11-09T09:10:00Z', system: false, resolvable: true, resolved: false },
      ],
    },
    { id: 'd3', individual_note: true, notes: [{ id: 4, body: 'changed this line', author: { username: 'alice' }, created_at: '2026-11-09T09:20:00Z', system: true }] },
  ];
  const served = await serve(env);
  let log = served.output;
  served.child.stdout!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  served.child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  try {
    const list = await runCli(env, ['mr', 'list', 'app']);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(list.stdout, '!4  feature/export → main  alice  Add the export\n!2  fix-login → develop  bob  Fix the login\n');

    const comments = await runCli(env, ['mr', 'comments', 'app', '4']);
    assert.equal(comments.code, 0, comments.stderr);
    assert.equal(comments.stdout, [
      'general',
      '  carol  2026-11-09T09:00:00Z',
      '    Looks good.',
      '',
      'src/export.ts:12  open',
      '  carol  2026-11-09T09:05:00Z',
      `    ${BODY}`,
      '  alice  2026-11-09T09:10:00Z',
      '    Done,',
      '    renamed.',
      '',
    ].join('\n'));

    // The retired routes: an empty 404 on GET, an empty 405 with Allow: GET on the former POST; the
    // host is not asked and no ticket is written.
    const sent = fake.requests.length;
    const tasks = async (): Promise<string[]> => (await readdir(join(repo, '.software-factory')).catch(() => [])).sort();
    const before = await tasks();
    for (const path of RETIRED_READS) {
      const reply = await fetchRaw(new URL(path, served.dashboard));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    const posted = await act(served.dashboard!, RETIRED_POST, { threads: ['d2'], instructions: 'Fix it.' });
    assert.deepEqual([posted.status, posted.body, posted.headers.allow], [405, '', 'GET']);
    assert.equal(fake.requests.length, sent);
    assert.deepEqual(await tasks(), before);

    // Merge request 0 is no number: refused before the host is asked.
    const zero = await runCli(env, ['mr', 'comments', 'app', '0']);
    assert.equal(zero.code, 1);
    assert.match(zero.stderr, /The merge request number must be a whole number from 1\./);
    assert.equal(fake.requests.length, sent);

    // The host's refusal: exit 1 with the forge's message.
    fake.fail.push({ match: /^GET /, status: 404, body: { message: '404 Project Not Found' } });
    const refused = await runCli(env, ['mr', 'list', 'app']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /GitLab 127\.0\.0\.1 refused to list the merge requests: HTTP 404: 404 Project Not Found/);

    assert.ok(fake.requests.length >= 3);
    assert.ok(fake.requests.every((r) => r.method === 'GET' && r.headers.authorization === `Bearer ${GL_TOKEN}`));
    assert.doesNotMatch(log, /SECRETBODY|READSSECRET/);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('the retired merge request routes with fake actions: every GET an empty 404, with a query or a bad name or number too; every POST an empty 405 with Allow: GET; no action called', async () => {
  const fake = fakeActions([]);
  await withDashboard('dash-mr-reads', fake, async (dashboard) => {
    const get = (path: string) => fetchRaw(new URL(path, dashboard.url));
    for (const path of [
      ...RETIRED_READS, 'api/workspaces/app/merge-requests?x=1', 'api/workspaces/bad%20name/merge-requests', 'api/workspaces/app/merge-requests/0/threads',
      'api/workspaces/app/merge-requests/x/overview', 'api/workspaces/app/merge-requests/12/overview?x=1', RETIRED_POST,
    ]) {
      const reply = await get(path);
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    for (const path of [...RETIRED_READS, RETIRED_POST, 'api/workspaces/app/merge-requests/0/job']) {
      const reply = await act(dashboard.url, path, { threads: ['t'], instructions: 'x' });
      assert.deepEqual([reply.status, reply.body, reply.headers.allow], [405, '', 'GET'], path);
    }
    assert.deepEqual(fake.calls, []);
  });
});
