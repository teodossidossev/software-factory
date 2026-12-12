// The reads of a project's merge requests (src/forge-comments.ts) against the fake GitHub and the
// fake GitLab of test/support/fake-forge.ts: the open merge requests of both hosts, newest first and
// at most 50; GitLab's discussions (system notes left out, diff and general notes, resolved, two
// pages); GitHub's review comments grouped by in_reply_to_id, conversation comments and review
// bodies as threads of their own; GET only; a missing token; the token only to its own host. The
// snapshot read of both hosts' root comments: roots, replies, orphans and loops, pending reviews and
// drafts, approval bodies, bots, pagination and malformed pages; the status's author id; one signal
// ending a stalled request and a stalled body.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { forgeFor, forgeSettings } from '../src/forge.js';
import { startFakeForge } from './support/fake-forge.js';

const GH_TOKEN = 'fake-github-token-TESTTOKEN';
const GL_TOKEN = 'fake-gitlab-token-TESTTOKEN';

async function refusal(work: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    return { code: error.code, message: error.message };
  }
  assert.fail('expected a refusal');
}

// The day of the month as a time, so a larger n is newer.
const at = (n: number): string => `2026-11-${String(n).padStart(2, '0')}T10:00:00Z`;
const minute = (n: number): string => `2026-11-05T10:${String(n).padStart(2, '0')}:00Z`;

test('openRequests on GitHub and GitLab: each host\'s fields mapped, newest update first, at most 50, GET only', async () => {
  const github = await startFakeForge('github', 'acme/app');
  const gitlab = await startFakeForge('gitlab', 'group/app');
  try {
    // 60 answered (more than a host gives), in no order: the 50 newest are kept, newest first.
    const repo = { full_name: 'acme/app' };
    github.lists['/repos/acme/app/pulls'] = Array.from({ length: 28 }, (_, i): unknown => ({
      number: i + 1, title: `PR ${i + 1}`, user: { login: `dev${i + 1}` }, head: { ref: `feature-${i + 1}`, repo }, base: { ref: 'main', repo },
      html_url: `https://github.com/acme/app/pull/${i + 1}`, updated_at: at(i + 1), draft: i === 27, body: 'not read',
    })).concat(Array.from({ length: 32 }, (_, i): unknown => ({
      number: 100 + i, title: `Old ${i}`, user: null, head: { ref: `old-${i}`, repo }, base: { ref: 'main', repo },
      html_url: `https://github.com/acme/app/pull/${100 + i}`, updated_at: `2026-10-${String(i % 28 + 1).padStart(2, '0')}T10:00:00Z`, draft: false, body: '',
    })).reverse());
    const forge = forgeFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: github.url }));
    const requests = await forge.openRequests();
    assert.equal(requests.length, 50);
    assert.deepEqual(requests[0], {
      number: 28, title: 'PR 28', author: 'dev28', source: 'feature-28', target: 'main', url: 'https://github.com/acme/app/pull/28', updated_at: at(28), draft: true,
    });
    assert.deepEqual(requests[1]!.draft, false);
    assert.ok(requests.every((request, i) => i === 0 || requests[i - 1]!.updated_at >= request.updated_at));
    assert.equal(requests.at(-1)!.author, 'unknown');
    assert.deepEqual(github.requests.map((r) => `${r.method} ${r.path}`), ['GET /repos/acme/app/pulls?state=open&sort=updated&direction=desc&per_page=50']);

    gitlab.lists['/api/v4/projects/group%2Fapp/merge_requests'] = [
      { iid: 3, title: 'Older', author: { username: 'bob' }, source_branch: 'b', target_branch: 'develop', web_url: `${gitlab.url}/group/app/-/merge_requests/3`, updated_at: at(1), draft: false, source_project_id: 5, target_project_id: 5 },
      { iid: 7, title: 'Newer', author: { username: 'alice' }, source_branch: 'a', target_branch: 'main', web_url: `${gitlab.url}/group/app/-/merge_requests/7`, updated_at: at(9), work_in_progress: true, source_project_id: 5, target_project_id: 5 },
    ];
    const lab = forgeFor(`${gitlab.url}/group/app.git`, forgeSettings({ SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${gitlab.url}/api/v4` }));
    assert.deepEqual(await lab.openRequests(), [
      { number: 7, title: 'Newer', author: 'alice', source: 'a', target: 'main', url: `${gitlab.url}/group/app/-/merge_requests/7`, updated_at: at(9), draft: true },
      { number: 3, title: 'Older', author: 'bob', source: 'b', target: 'develop', url: `${gitlab.url}/group/app/-/merge_requests/3`, updated_at: at(1), draft: false },
    ]);
    assert.deepEqual(gitlab.requests.map((r) => `${r.method} ${r.path}`), ['GET /api/v4/projects/group%2Fapp/merge_requests?state=opened&order_by=updated_at&per_page=50']);

    // An entry without its number is the host's error; an HTTP error keeps the forge's message.
    gitlab.lists['/api/v4/projects/group%2Fapp/merge_requests'] = [{ title: 'No iid', web_url: 'x', source_project_id: 5, target_project_id: 5 }];
    assert.deepEqual(await refusal(lab.openRequests()), { code: 'mr_host_error', message: 'GitLab 127.0.0.1 answered without the merge request\'s number or URL.' });
    github.fail.push({ match: /^GET /, status: 404, body: { message: 'Not Found' } });
    assert.deepEqual(await refusal(forge.openRequests()), {
      code: 'mr_host_error', message: 'GitHub refused to list the pull requests: HTTP 404: Not Found (does SF_GITHUB_TOKEN have access to the repository?).',
    });
  } finally {
    await github.close();
    await gitlab.close();
  }
});

test('openRequests lists only same-project requests: a GitHub fork pull request, a GitLab cross-project merge request and one without the repository or project fields are left out', async () => {
  const github = await startFakeForge('github', 'acme/app');
  const gitlab = await startFakeForge('gitlab', 'group/app');
  try {
    const pull = (number: number, head: Record<string, unknown>, base: Record<string, unknown>): unknown => ({
      number, title: `PR ${number}`, user: { login: 'dev' }, head: { ref: 'release', ...head }, base: { ref: 'main', ...base },
      html_url: `https://github.com/acme/app/pull/${number}`, updated_at: at(number), draft: false,
    });
    const own = { repo: { full_name: 'acme/app' } };
    github.lists['/repos/acme/app/pulls'] = [
      pull(1, own, own),
      // A fork's pull request of a branch named like the project's.
      pull(2, { repo: { full_name: 'mallory/app' } }, own),
      // A fork that was deleted: head.repo is null.
      pull(3, { repo: null }, own),
      // Without the repository fields.
      pull(4, {}, {}),
      pull(5, own, {}),
    ];
    const hub = forgeFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: github.url }));
    assert.deepEqual((await hub.openRequests()).map((request) => request.number), [1]);

    const mr = (iid: number, ids: Record<string, unknown>): unknown => ({
      iid, title: `MR ${iid}`, author: { username: 'dev' }, source_branch: 'release', target_branch: 'main',
      web_url: `${gitlab.url}/group/app/-/merge_requests/${iid}`, updated_at: at(iid), draft: false, ...ids,
    });
    gitlab.lists['/api/v4/projects/group%2Fapp/merge_requests'] = [
      mr(1, { source_project_id: 5, target_project_id: 5 }),
      // A merge request from another project (a fork) into this one.
      mr(2, { source_project_id: 9, target_project_id: 5 }),
      // Without the project fields, or with one that is not a number.
      mr(3, {}),
      mr(4, { target_project_id: 5 }),
      mr(5, { source_project_id: '5', target_project_id: 5 }),
    ];
    const lab = forgeFor(`${gitlab.url}/group/app.git`, forgeSettings({ SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${gitlab.url}/api/v4` }));
    assert.deepEqual((await lab.openRequests()).map((request) => request.number), [1]);
  } finally {
    await github.close();
    await gitlab.close();
  }
});

test('threads on GitLab: system notes left out, a diff note\'s path and line, a general note, resolved from the first resolvable note, every page, oldest first', async () => {
  const fake = await startFakeForge('gitlab', 'group/sub/app');
  try {
    const note = (n: number, extra: Record<string, unknown> = {}) => ({
      id: n, body: `Note ${n}`, author: { username: `user${n}` }, created_at: minute(n), system: false, resolvable: false, ...extra,
    });
    const discussions: unknown[] = [
      // A diff discussion on the new side, resolved, with a reply and a system note.
      {
        id: 'd-diff', individual_note: false, notes: [
          note(2, { type: 'DiffNote', resolvable: true, resolved: true, position: { new_path: 'src/a.ts', new_line: 12, old_path: 'src/a.ts', old_line: 10 } }),
          note(3, { type: 'DiffNote', resolvable: true, resolved: true, position: { new_path: 'src/a.ts', new_line: 12 } }),
          note(4, { system: true, body: 'resolved all threads' }),
        ],
      },
      // A general comment, the oldest.
      { id: 'd-general', individual_note: true, notes: [note(1)] },
      // Only a system note: left out.
      { id: 'd-system', individual_note: true, notes: [note(5, { system: true, body: 'added 1 commit' })] },
      // A note on a removed line: the old side's path and line; open.
      { id: 'd-old', individual_note: false, notes: [note(6, { type: 'DiffNote', resolvable: true, resolved: false, position: { new_path: null, new_line: null, old_path: 'src/gone.ts', old_line: 4 } })] },
    ];
    // 101 more general notes: a second page.
    for (let n = 0; n < 101; n += 1) {
      discussions.push({ id: `bulk-${n}`, individual_note: true, notes: [{ id: 1000 + n, body: `Bulk ${n}`, author: { username: 'bot' }, created_at: `2026-11-06T${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}:00Z`, system: false }] });
    }
    fake.lists['/api/v4/projects/group%2Fsub%2Fapp/merge_requests/4/discussions'] = discussions;
    const forge = forgeFor(`${fake.url}/group/sub/app.git`, forgeSettings({ SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${fake.url}/api/v4` }));
    const threads = await forge.threads(4);
    assert.equal(threads.length, 3 + 101);
    assert.deepEqual(threads.slice(0, 3), [
      { id: 'd-general', resolved: null, path: null, line: null, comments: [{ author: 'user1', body: 'Note 1', created_at: minute(1), bot: false }] },
      {
        id: 'd-diff', resolved: true, path: 'src/a.ts', line: 12, comments: [
          { author: 'user2', body: 'Note 2', created_at: minute(2), bot: false }, { author: 'user3', body: 'Note 3', created_at: minute(3), bot: false },
        ],
      },
      { id: 'd-old', resolved: false, path: 'src/gone.ts', line: 4, comments: [{ author: 'user6', body: 'Note 6', created_at: minute(6), bot: false }] },
    ]);
    assert.equal(threads.at(-1)!.comments[0]!.body, 'Bulk 100');
    assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path}`), [
      'GET /api/v4/projects/group%2Fsub%2Fapp/merge_requests/4/discussions?per_page=100&page=1',
      'GET /api/v4/projects/group%2Fsub%2Fapp/merge_requests/4/discussions?per_page=100&page=2',
    ]);
  } finally {
    await fake.close();
  }
});

test('threads on GitLab: every page is read, past page 50, until a page holds fewer than 100 discussions', async () => {
  const fake = await startFakeForge('gitlab', 'group/app');
  try {
    // 5,050 discussions: 50 full pages and a 51st of 50.
    const start = Date.parse('2026-11-01T00:00:00Z');
    fake.lists['/api/v4/projects/group%2Fapp/merge_requests/8/discussions'] = Array.from({ length: 5050 }, (_, n) => ({
      id: `d${n}`, individual_note: true, notes: [{ id: n, body: `Note ${n}`, author: { username: 'bot' }, created_at: new Date(start + n * 1000).toISOString(), system: false }],
    }));
    const forge = forgeFor(`${fake.url}/group/app.git`, forgeSettings({ SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${fake.url}/api/v4` }));
    const threads = await forge.threads(8);
    assert.equal(threads.length, 5050);
    assert.deepEqual([threads[0]!.id, threads[5000]!.id, threads.at(-1)!.id], ['d0', 'd5000', 'd5049']);
    assert.equal(fake.requests.length, 51);
    assert.equal(fake.requests.at(-1)!.path, '/api/v4/projects/group%2Fapp/merge_requests/8/discussions?per_page=100&page=51');
  } finally {
    await fake.close();
  }
});

test('threads on GitHub: review comments grouped by in_reply_to_id with their path and line, a conversation comment and a review body as threads of their own, empty and pending reviews left out', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const user = (login: string) => ({ login });
    fake.lists['/repos/acme/app/pulls/9/comments'] = [
      { id: 11, path: 'src/b.ts', line: 30, original_line: 28, body: 'Rename this.', user: user('alice'), created_at: minute(3) },
      { id: 12, in_reply_to_id: 11, path: 'src/b.ts', line: 30, body: 'Done.', user: user('bob'), created_at: minute(5) },
      // An outdated comment: its line is gone, the original line stays.
      { id: 13, path: 'src/c.ts', line: null, original_line: 7, body: 'Why?', user: user('carol'), created_at: minute(4) },
      { id: 14, in_reply_to_id: 11, path: 'src/b.ts', line: 30, body: '**Thanks**\n```ts\nx\n```', user: user('alice'), created_at: minute(6) },
    ];
    fake.lists['/repos/acme/app/issues/9/comments'] = [{ id: 21, body: 'Looks good overall.', user: user('dave'), created_at: minute(1) }];
    fake.lists['/repos/acme/app/pulls/9/reviews'] = [
      { id: 31, body: 'Please fix the naming.', user: user('alice'), state: 'CHANGES_REQUESTED', submitted_at: minute(2) },
      { id: 32, body: '', user: user('bob'), state: 'APPROVED', submitted_at: minute(7) },
      { id: 33, body: 'My draft, not submitted.', user: user('erin'), state: 'PENDING' },
    ];
    const forge = forgeFor('https://github.com/acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: fake.url }));
    assert.deepEqual(await forge.threads(9), [
      { id: 'issue-comment-21', resolved: null, path: null, line: null, comments: [{ author: 'dave', body: 'Looks good overall.', created_at: minute(1), bot: false }] },
      { id: 'review-31', resolved: null, path: null, line: null, comments: [{ author: 'alice', body: 'Please fix the naming.', created_at: minute(2), bot: false }] },
      {
        id: 'comment-11', resolved: null, path: 'src/b.ts', line: 30, comments: [
          { author: 'alice', body: 'Rename this.', created_at: minute(3), bot: false },
          { author: 'bob', body: 'Done.', created_at: minute(5), bot: false },
          { author: 'alice', body: '**Thanks**\n```ts\nx\n```', created_at: minute(6), bot: false },
        ],
      },
      { id: 'comment-13', resolved: null, path: 'src/c.ts', line: 7, comments: [{ author: 'carol', body: 'Why?', created_at: minute(4), bot: false }] },
    ]);
    assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path}`), [
      'GET /repos/acme/app/pulls/9/comments?per_page=100&page=1',
      'GET /repos/acme/app/issues/9/comments?per_page=100&page=1',
      'GET /repos/acme/app/pulls/9/reviews?per_page=100&page=1',
    ]);
  } finally {
    await fake.close();
  }
});

test('bot (SF-209) on GitHub and GitLab: a Bot user type, a [bot] login, a bot word or sonar in the name, GitLab\'s author.bot, a SonarQube body by a human; abbott is no bot', async () => {
  const github = await startFakeForge('github', 'acme/app');
  const gitlab = await startFakeForge('gitlab', 'group/app');
  const SONAR_BODY = '## Quality Gate failed\nFailed conditions: see SonarQube.';
  try {
    github.lists['/repos/acme/app/pulls/9/comments'] = [];
    github.lists['/repos/acme/app/issues/9/comments'] = [
      { id: 1, body: 'Deployed.', user: { login: 'deployer', type: 'Bot' }, created_at: minute(1) },
      { id: 2, body: 'Analysis done.', user: { login: 'sonarcloud[bot]', type: 'Bot' }, created_at: minute(2) },
      { id: 3, body: 'Pinged.', user: { login: 'project_12_bot_x', type: 'User' }, created_at: minute(3) },
      { id: 4, body: 'Scan.', user: { login: 'sonarqube', type: 'User' }, created_at: minute(4) },
      { id: 5, body: 'Looks fine.', user: { login: 'abbott', type: 'User' }, created_at: minute(5) },
      { id: 6, body: SONAR_BODY, user: { login: 'carol', type: 'User' }, created_at: minute(6) },
      // A human who says "quality gate passed" without naming SonarQube: a person's comment.
      { id: 7, body: 'The quality gate passed for me.', user: { login: 'dave', type: 'User' }, created_at: minute(7) },
      { id: 8, body: 'CI is green.', user: { login: 'ci-bot' }, created_at: minute(8) },
    ];
    github.lists['/repos/acme/app/pulls/9/reviews'] = [];
    const hub = forgeFor('https://github.com/acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: github.url }));
    assert.deepEqual((await hub.threads(9)).map((thread) => [thread.comments[0]!.author, thread.comments[0]!.bot]), [
      ['deployer', true], ['sonarcloud[bot]', true], ['project_12_bot_x', true], ['sonarqube', true], ['abbott', false], ['carol', true], ['dave', false], ['ci-bot', true],
    ]);

    const note = (n: number, author: Record<string, unknown>, body = `Note ${n}`) => ({ id: n, individual_note: true, notes: [{ id: n, body, author, created_at: minute(n), system: false }] });
    gitlab.lists['/api/v4/projects/group%2Fapp/merge_requests/4/discussions'] = [
      note(1, { username: 'project_12_bot_ab12' }),
      note(2, { username: 'renovate', bot: true }),
      note(3, { username: 'sonarqube' }),
      note(4, { username: 'abbott', bot: false }),
      note(5, { username: 'carol' }, SONAR_BODY),
      note(6, { username: 'erin' }),
    ];
    const lab = forgeFor(`${gitlab.url}/group/app.git`, forgeSettings({ SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${gitlab.url}/api/v4` }));
    assert.deepEqual((await lab.threads(4)).map((thread) => [thread.comments[0]!.author, thread.comments[0]!.bot]), [
      ['project_12_bot_ab12', true], ['renovate', true], ['sonarqube', true], ['abbott', false], ['carol', true], ['erin', false],
    ]);
  } finally {
    await github.close();
    await gitlab.close();
  }
});

test('the reads: a missing token is the forge\'s refusal with nothing sent; the token only in the Authorization header of its own host', async () => {
  for (const origin of ['git@github.com:acme/app.git', 'https://gitlab.com/group/app.git']) {
    const refused = (() => {
      try {
        forgeFor(origin, forgeSettings({}));
      } catch (error) {
        return error as FactoryError;
      }
      return undefined;
    })();
    assert.equal(refused?.code, 'mr_token_missing', origin);
    assert.match(refused!.message, /^Merge requests are off for this workspace: SF_(GITHUB|GITLAB)_TOKEN is not set in the environment file\.$/);
  }
  const github = await startFakeForge('github', 'acme/app');
  const gitlab = await startFakeForge('gitlab', 'group/app');
  try {
    // Both tokens set: each host gets its own, never the other's.
    for (const path of ['/repos/acme/app/pulls/1/comments', '/repos/acme/app/issues/1/comments', '/repos/acme/app/pulls/1/reviews']) {
      github.lists[path] = [];
    }
    gitlab.lists['/api/v4/projects/group%2Fapp/merge_requests/1/discussions'] = [];
    const settings = forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: github.url, SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${gitlab.url}/api/v4` });
    const hub = forgeFor('https://github.com/acme/app', settings);
    const lab = forgeFor(`${gitlab.url}/group/app.git`, settings);
    await hub.openRequests();
    await hub.threads(1);
    await lab.openRequests();
    await lab.threads(1);
    for (const [fake, token] of [[github, GH_TOKEN], [gitlab, GL_TOKEN]] as const) {
      assert.ok(fake.requests.length > 0);
      for (const request of fake.requests) {
        assert.equal(request.method, 'GET');
        assert.equal(request.headers.authorization, `Bearer ${token}`);
        assert.equal(request.body, undefined);
        const { authorization: _auth, ...others } = request.headers;
        assert.doesNotMatch(JSON.stringify([request.path, others]), /TESTTOKEN/);
      }
    }
    // A redirect is not followed: the token goes nowhere else.
    github.fail.push({ match: /^GET /, status: 302, body: {} });
    assert.equal((await refusal(hub.threads(1))).code, 'mr_host_error');
  } finally {
    await github.close();
    await gitlab.close();
  }
});

// A GitHub user and a GitLab author as the hosts send them.
const ghUser = (id: number, login = `dev${id}`, type = 'User'): Record<string, unknown> => ({ id, login, type });
const glAuthor = (id: number, username = `dev${id}`, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, username, ...extra });

test('snapshot on GitHub: diff roots (replies followed over pages), conversation comments and submitted review bodies, an approval\'s body too; pending reviews with their inline comments, approvals alone and replies left out; bots flagged; text-free; the default threads unchanged', async () => {
  const github = await startFakeForge('github', 'acme/app');
  try {
    const diff = '/repos/acme/app/pulls/4/comments';
    github.lists[diff] = [
      { id: 1, pull_request_review_id: 902, user: ghUser(11, 'alice'), created_at: minute(1), body: 'Rename it.', path: 'a.ts', line: 3 },
      { id: 2, in_reply_to_id: 1, user: ghUser(12), created_at: minute(2), body: 'Done.' },
      { id: 3, in_reply_to_id: 2, user: ghUser(11, 'alice'), created_at: minute(3), body: 'Thanks.' },
      { id: 4, pull_request_review_id: 900, user: ghUser(13), created_at: minute(4), body: 'Pending inline.' },
      // A comment of no review (null): published.
      { id: 5, pull_request_review_id: null, user: ghUser(14, 'sonar-ci[bot]', 'Bot'), created_at: minute(5), body: 'Quality gate.' },
      { id: 6, pull_request_review_id: 901, user: ghUser(15), created_at: minute(6), body: 'Submitted inline.' },
      // 100 more replies: the list goes on to a second page.
      ...Array.from({ length: 100 }, (_, i): unknown => ({ id: 1000 + i, in_reply_to_id: 1, user: ghUser(16), created_at: minute(7), body: `Reply ${i}` })),
      { id: 7, pull_request_review_id: '903', user: ghUser(17), created_at: minute(8), body: 'On page two.' },
    ];
    github.lists['/repos/acme/app/issues/4/comments'] = [
      { id: 20, user: ghUser(21, 'carol'), created_at: minute(9), body: 'Why?' },
      { id: 21, user: ghUser(22, 'renovate', 'Bot'), created_at: minute(10), body: 'Bump.' },
    ];
    github.lists['/repos/acme/app/pulls/4/reviews'] = [
      { id: 30, state: 'APPROVED', user: ghUser(31), submitted_at: minute(11), body: 'LGTM, one nit.' },
      { id: 31, state: 'APPROVED', user: ghUser(32), submitted_at: minute(12), body: '' },
      { id: 900, state: 'PENDING', user: ghUser(13), body: 'A draft.' },
      { id: 901, state: 'COMMENTED', user: ghUser(15), submitted_at: minute(13), body: null },
      { id: 32, state: 'CHANGES_REQUESTED', user: ghUser(33), submitted_at: minute(14), body: 'Please split.' },
      { id: 902, state: 'COMMENTED', user: ghUser(11, 'alice'), submitted_at: minute(1), body: '' },
      { id: 903, state: 'COMMENTED', user: ghUser(17), submitted_at: minute(8), body: '' },
    ];
    const forge = forgeFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: github.url }));
    const roots = await forge.threads(4, { snapshot: true });
    assert.deepEqual(roots.sort((a, b) => a.id.localeCompare(b.id)), [
      { id: 'conversation-20', author_id: '21', created_at: minute(9), bot: false },
      { id: 'conversation-21', author_id: '22', created_at: minute(10), bot: true },
      { id: 'diff-1', author_id: '11', created_at: minute(1), bot: false },
      { id: 'diff-5', author_id: '14', created_at: minute(5), bot: true },
      { id: 'diff-6', author_id: '15', created_at: minute(6), bot: false },
      { id: 'diff-7', author_id: '17', created_at: minute(8), bot: false },
      { id: 'review-30', author_id: '31', created_at: minute(11), bot: false },
      { id: 'review-32', author_id: '33', created_at: minute(14), bot: false },
    ]);
    assert.doesNotMatch(JSON.stringify(roots), /Rename|alice|carol|LGTM|split/);
    assert.ok(github.requests.some((request) => request.path === `${diff}?per_page=100&page=2`));
    assert.ok(github.requests.every((request) => request.method === 'GET'));
    // The default read still gives the review threads with their comments.
    const threads = await forge.threads(4);
    assert.equal(threads.find((thread) => thread.id === 'comment-1')!.comments.length, 103);
    assert.equal(threads.find((thread) => thread.id === 'comment-1')!.comments[0]!.body, 'Rename it.');
  } finally {
    await github.close();
  }
});

test('snapshot on GitHub refuses an orphan reply, a reply loop, a malformed page, a root without its author\'s id or a type GitHub names, and a review of a state GitHub does not name: mr_host_error', async () => {
  const github = await startFakeForge('github', 'acme/app');
  try {
    const forge = forgeFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: github.url }));
    const lists = (diff: unknown[], issues: unknown[] = [], reviews: unknown[] = []): void => {
      github.lists['/repos/acme/app/pulls/4/comments'] = diff;
      github.lists['/repos/acme/app/issues/4/comments'] = issues;
      github.lists['/repos/acme/app/pulls/4/reviews'] = reviews;
    };
    const read = (): Promise<unknown> => forge.threads(4, { snapshot: true });
    lists([{ id: 2, in_reply_to_id: 999, user: ghUser(1), created_at: minute(1), body: 'x' }]);
    assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with a reply to a comment it does not list.' });
    lists([{ id: 2, in_reply_to_id: 3, user: ghUser(1), created_at: minute(1), body: 'x' }, { id: 3, in_reply_to_id: 2, user: ghUser(1), created_at: minute(1), body: 'y' }]);
    assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with replies that answer each other in a loop.' });
    lists([]);
    github.fail.push({ match: /^GET \/repos\/acme\/app\/issues\/4\/comments$/, status: 200, body: { message: 'not a list' } });
    assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered a page that is not a list of entries when asked to read the comments of pull request #4.' });
    github.fail.push({ match: /^GET \/repos\/acme\/app\/pulls\/4\/reviews$/, status: 200, body: [{ id: 1, state: 'COMMENTED', user: ghUser(1), submitted_at: minute(1), body: 'x' }, 'text'] });
    assert.equal((await refusal(read())).code, 'mr_host_error');
    for (const user of [{ login: 'a', type: 'User' }, { id: 1, type: 'User' }, null]) {
      lists([], [{ id: 5, user, created_at: minute(1), body: 'x' }]);
      assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 without the id, author, time or body of a comment.' }, JSON.stringify(user));
    }
    // An account type missing, malformed or not one GitHub names: whether a bot wrote it cannot be
    // told, on a conversation comment, a diff root and a review body alike.
    const untold = { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with a comment whose author it does not tell a bot or not.' };
    for (const type of [undefined, null, '', 'bot', 'Robot', 'user', 1, true, {}, ['Bot']]) {
      const user = { id: 1, login: 'a', ...(type === undefined ? {} : { type }) };
      lists([], [{ id: 5, user, created_at: minute(1), body: 'x' }]);
      assert.deepEqual(await refusal(read()), untold, `conversation ${JSON.stringify(type)}`);
      lists([{ id: 2, pull_request_review_id: null, user, created_at: minute(1), body: 'x' }]);
      assert.deepEqual(await refusal(read()), untold, `diff ${JSON.stringify(type)}`);
      lists([], [], [{ id: 6, state: 'COMMENTED', user, submitted_at: minute(1), body: 'x' }]);
      assert.deepEqual(await refusal(read()), untold, `review ${JSON.stringify(type)}`);
    }
    // Each account type GitHub names: Bot is a bot, User, Organization and Mannequin are not.
    lists([], ['User', 'Organization', 'Mannequin', 'Bot'].map((type, i) => ({ id: 5 + i, user: ghUser(1 + i, `acct${i}`, type), created_at: minute(1), body: 'x' })));
    assert.deepEqual((await read() as Array<{ bot: boolean }>).map((root) => root.bot), [false, false, false, true]);
    lists([], [], [{ id: 5, user: ghUser(1), body: 'x' }]);
    assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with a review without its id or state.' });
    lists([], [], [{ id: 5, state: null, user: ghUser(1), body: 'x' }]);
    assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with a review without its id or state.' });
    // A review state that is neither PENDING nor a submitted one's: whether it was published cannot
    // be told, so its body and its inline comments are not counted, and the read fails.
    for (const state of ['', 'pending', 'SUBMITTED', 'DRAFT', 1, true, {}, ['APPROVED']]) {
      lists([{ id: 2, pull_request_review_id: 7, user: ghUser(1), created_at: minute(1), body: 'x' }], [], [{ id: 7, state, user: ghUser(1), submitted_at: minute(1), body: '' }]);
      assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with a review of a state it does not name.' }, JSON.stringify(state));
    }
    // Each submitted state GitHub names counts its body; a dismissed review was submitted too.
    lists([], [], ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'].map((state, i) => ({ id: 60 + i, state, user: ghUser(1), submitted_at: minute(1 + i), body: 'x' })));
    assert.deepEqual((await read() as Array<{ id: string }>).map((root) => root.id), ['review-60', 'review-61', 'review-62', 'review-63']);
    // A diff root whose review cannot be told published or pending: a missing or malformed review
    // id, or one of a review the list does not hold (a pending review's comment would count).
    const reviewed = [{ id: 40, state: 'COMMENTED', user: ghUser(1), submitted_at: minute(1), body: '' }];
    for (const review of [undefined, '', true, {}, [40]]) {
      lists([{ id: 2, ...(review === undefined ? {} : { pull_request_review_id: review }), user: ghUser(1), created_at: minute(1), body: 'x' }], [], reviewed);
      assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with a review comment without its review id.' }, JSON.stringify(review));
    }
    lists([{ id: 2, pull_request_review_id: 41, user: ghUser(1), created_at: minute(1), body: 'x' }], [], reviewed);
    assert.deepEqual(await refusal(read()), { code: 'mr_host_error', message: 'GitHub answered the comments of pull request #4 with a review comment of a review it does not list.' });
    // A reply is no root: its review is not looked at.
    lists([{ id: 2, pull_request_review_id: 40, user: ghUser(1), created_at: minute(1), body: 'x' }, { id: 3, in_reply_to_id: 2, user: ghUser(2), created_at: minute(2), body: 'y' }], [], reviewed);
    assert.deepEqual(await read(), [{ id: 'diff-2', author_id: '1', created_at: minute(1), bot: false }]);
    lists([], [{ id: 5, user: ghUser(1), created_at: 'yesterday', body: 'x' }]);
    assert.equal((await refusal(read())).code, 'mr_host_error');
    // Empty lists read completely: no roots.
    lists([]);
    assert.deepEqual(await read(), []);
  } finally {
    await github.close();
  }
});

test('snapshot on GitLab: each published discussion\'s first raw note over pages, system notes (approvals) and draft notes left out, bots flagged, replies not roots; malformed discussions, notes and pages refused', async () => {
  const gitlab = await startFakeForge('gitlab', 'group/app');
  try {
    const path = '/api/v4/projects/group%2Fapp/merge_requests/9/discussions';
    const note = (id: number, author: Record<string, unknown>, at: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, author, created_at: at, body: `Note ${id}`, system: false, ...extra });
    gitlab.lists[path] = [
      { id: 'd1', notes: [note(101, glAuthor(21, 'bob'), minute(1)), note(102, glAuthor(22), minute(2))] },
      { id: 'd2', notes: [note(103, glAuthor(23), minute(3), { system: true, body: 'approved this merge request' })] },
      { id: 'd3', notes: [note(104, glAuthor(24, 'gitlab-bot', { bot: true }), minute(4))] },
      { id: 'd4', notes: [note(105, glAuthor(25), minute(5), { draft: true })] },
      // A system note first, a human reply after: the discussion's root is the system note.
      { id: 'd5', notes: [note(106, glAuthor(26), minute(6), { system: true }), note(107, glAuthor(27), minute(7))] },
      ...Array.from({ length: 100 }, (_, i): unknown => ({ id: `s${i}`, notes: [note(2000 + i, glAuthor(28), minute(8), { system: true })] })),
      { id: 'd6', notes: [note(108, glAuthor(29), minute(9), { position: { new_path: 'a.ts', new_line: 1 } })] },
    ];
    const forge = forgeFor(`${gitlab.url}/group/app.git`, forgeSettings({ SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${gitlab.url}/api/v4` }));
    assert.deepEqual(await forge.threads(9, { snapshot: true }), [
      { id: '101', author_id: '21', created_at: minute(1), bot: false },
      { id: '104', author_id: '24', created_at: minute(4), bot: true },
      { id: '108', author_id: '29', created_at: minute(9), bot: false },
    ]);
    assert.ok(gitlab.requests.some((request) => request.path.endsWith('discussions?per_page=100&page=2')));

    const refused = async (discussions: unknown): Promise<{ code: string; message: string }> => {
      gitlab.fail.push({ match: /discussions$/, status: 200, body: discussions });
      return refusal(forge.threads(9, { snapshot: true }));
    };
    assert.deepEqual(await refused([{ id: 'x', notes: [] }]), { code: 'mr_host_error', message: 'GitLab 127.0.0.1 answered the discussions of merge request !9 with a discussion without its first note.' });
    assert.equal((await refused([{ id: 'x' }])).code, 'mr_host_error');
    assert.equal((await refused([{ id: 'x', notes: [{ id: 1, author: glAuthor(1), created_at: minute(1), body: 'x' }] }])).code, 'mr_host_error');
    assert.deepEqual(await refused([{ id: 'x', notes: [{ id: 1, author: { username: 'a' }, created_at: minute(1), body: 'x', system: false }] }]), {
      code: 'mr_host_error', message: 'GitLab 127.0.0.1 answered the discussions of merge request !9 without the id, author, time or body of a comment.',
    });
    // An author.bot that is there but no boolean: no classification, refused.
    for (const bot of ['true', 1, null, {}]) {
      assert.deepEqual(await refused([{ id: 'x', notes: [note(1, glAuthor(1, 'alice', { bot }), minute(1))] }]), {
        code: 'mr_host_error', message: 'GitLab 127.0.0.1 answered the discussions of merge request !9 with a comment whose author it does not tell a bot or not.',
      }, JSON.stringify(bot));
    }
    // Without author.bot (GitLab's UserBasic often omits it), the name rules decide.
    gitlab.fail.push({ match: /discussions$/, status: 200, body: [{ id: 'x', notes: [note(1, { id: 1, username: 'alice' }, minute(1))] }, { id: 'y', notes: [note(2, { id: 2, username: 'project_7_bot_1a2b' }, minute(2))] }] });
    assert.deepEqual(await forge.threads(9, { snapshot: true }), [{ id: '1', author_id: '1', created_at: minute(1), bot: false }, { id: '2', author_id: '2', created_at: minute(2), bot: true }]);
    // A draft that is there but no boolean: not told published or not, refused, on a system note
    // too; draft false, or no draft at all, is a published note.
    for (const draft of ['true', 'false', '', 1, 0, null, {}, [true]]) {
      for (const system of [false, true]) {
        assert.deepEqual(await refused([{ id: 'x', notes: [note(1, glAuthor(1), minute(1), { draft, system })] }]), {
          code: 'mr_host_error', message: 'GitLab 127.0.0.1 answered the discussions of merge request !9 with a note it does not tell a draft or not.',
        }, JSON.stringify({ draft, system }));
      }
    }
    gitlab.fail.push({ match: /discussions$/, status: 200, body: [{ id: 'x', notes: [note(1, glAuthor(1), minute(1), { draft: false })] }, { id: 'y', notes: [note(2, glAuthor(2), minute(2))] }] });
    assert.deepEqual(await forge.threads(9, { snapshot: true }), [{ id: '1', author_id: '1', created_at: minute(1), bot: false }, { id: '2', author_id: '2', created_at: minute(2), bot: false }]);
    assert.equal((await refused({ discussions: [] })).code, 'mr_host_error');
    assert.equal((await refused([null])).code, 'mr_host_error');
    gitlab.lists[path] = [];
    assert.deepEqual(await forge.threads(9, { snapshot: true }), []);
  } finally {
    await gitlab.close();
  }
});

test('the status gives its author\'s account id on both hosts (absent when the host sends none); one signal ends a stalled request and a stalled body read: mr_host_unreachable', async () => {
  const github = await startFakeForge('github', 'acme/app');
  const gitlab = await startFakeForge('gitlab', 'group/app');
  const { createServer } = await import('node:http');
  // A host that sends its headers and the start of a body, then nothing more.
  const slow = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"number": 1');
  });
  await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
  try {
    const base = { number: 1, branch: 'b', base: 'main', title: 't', body: '', state: 'merged' as const, draft: false, mergeable: false, mergeableState: 'clean', detailed: 'not_open', merge_commit: null };
    github.mrs.push({ ...base, author_id: 77 }, { ...base, number: 2 });
    gitlab.mrs.push({ ...base, author_id: 88 });
    const hub = forgeFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: github.url }));
    const lab = forgeFor(`${gitlab.url}/group/app.git`, forgeSettings({ SF_GITLAB_TOKEN: GL_TOKEN, SF_GITLAB_URL: `${gitlab.url}/api/v4` }));
    assert.equal((await hub.status(1)).author_id, '77');
    assert.equal('author_id' in (await hub.status(2)), false);
    assert.equal((await lab.status(1)).author_id, '88');

    const controller = new AbortController();
    const release = github.stall(/^GET \/repos\/acme\/app\/pulls\/4\/comments$/);
    github.lists['/repos/acme/app/pulls/4/comments'] = [];
    const read = hub.threads(4, { snapshot: true, signal: controller.signal });
    setTimeout(() => controller.abort(new DOMException('limit', 'TimeoutError')), 50);
    assert.deepEqual(await refusal(read), { code: 'mr_host_unreachable', message: 'GitHub did not answer: the read ran past its time limit.' });
    release();

    const stalled = forgeFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: `http://127.0.0.1:${(slow.address() as { port: number }).port}` }));
    const body = new AbortController();
    const status = stalled.status(1, { signal: body.signal });
    setTimeout(() => body.abort(), 100);
    assert.deepEqual(await refusal(status), { code: 'mr_host_unreachable', message: 'GitHub did not answer: the read ran past its time limit.' });
  } finally {
    slow.closeAllConnections();
    slow.close();
    await github.close();
    await gitlab.close();
  }
});
