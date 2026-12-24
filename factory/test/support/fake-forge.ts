// A fake Git host on loopback for the merge request tests (SF-048): GitHub's pulls API under
// /repos/<owner>/<repo>/ and GitLab's merge requests API under /api/v4/projects/<id>/, with the
// merge requests in memory and their branches deleted through each host's DELETE. Every request
// is recorded (method, path, headers, body); a test can set what the next merge answers or make
// a route fail with a status, set the merge time a status GET and GitLab's merge PUT answer
// (statusTime, mergeReplyTime), and give a GET path a list of the host's own entries (lists),
// answered page by page (page, per_page). How far the branches are
// behind (behind) answers GitHub's compare and GitLab's diverged_commits_count, as the hosts document them.
// A merge request's author_id answers GitHub's user.id and GitLab's author.id; stall holds a
// request until the test releases it.
// GitHub's Actions (actions, for the tests on GitHub's machines, SF-541): the runs of a commit, a run's
// jobs, a job's log behind a redirect, and in the test's bare origin the branches of a prefix and the
// deletion of a temporary one.
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
  // When the request arrived (Date.now()).
  at: number;
}

export interface FakeMr {
  number: number;
  branch: string;
  base: string;
  title: string;
  body: string;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  // GitHub's mergeable and mergeable_state; GitLab's detailed_merge_status.
  mergeable: boolean | null;
  mergeableState: string;
  detailed: string;
  merge_commit: string | null;
  // When it was merged: set by the merge routes, or by a test to place a merge before or after a job.
  merged_at?: string;
  // GitLab's has_conflicts, and its head pipeline's status and web_url (default: success, no URL).
  conflicts?: boolean;
  pipeline?: { status: string; web_url?: string };
  // Its author's account id: GitHub's user.id, GitLab's author.id (left out when unset).
  author_id?: number | string;
}

export interface FakeRunJob {
  name: string;
  conclusion: string | null;
  // How each step ended; its name is the key.
  steps?: Record<string, string>;
  // Default: 8 min 2 s.
  ms?: number;
  log?: string;
  // Default: one of its own, and completed once it has a conclusion.
  id?: number;
  status?: string;
}

export interface FakeRun {
  id: number;
  commit: string;
  status: string;
  conclusion: string | null;
  jobs: FakeRunJob[];
  // The number of jobs the host says it has (default: those of jobs).
  total?: number;
  // Its page (default: the one on github.com).
  url?: string;
}

export interface FakeActions {
  // The test's bare origin, whose branches the host has.
  bare: string;
  // The run that a push of a temporary branch starts; undefined: none.
  start: (commit: string) => Omit<FakeRun, 'id' | 'commit'> | undefined;
  runs: FakeRun[];
  // The temporary branches the host saw pushed, in order, and the ones it deleted.
  pushed: Array<{ branch: string; commit: string }>;
  deleted: string[];
}

export interface FakeForge {
  url: string;
  // GitHub's Actions over the test's bare origin; undefined: none.
  actions?: FakeActions;
  requests: Recorded[];
  mrs: FakeMr[];
  // A status and body that the next request whose "METHOD path" matches answers instead; with
  // after, only once a request matching after ("METHOD path", without the query) came before it.
  fail: Array<{ match: RegExp; after?: RegExp; status: number; body: unknown }>;
  // Before the next request that matches (match and after as in fail) is answered, run is awaited:
  // a test changes the host or the job between a request and its answer. Each entry is used once.
  hold: Array<{ match: RegExp; after?: RegExp; run: () => Promise<void> }>;
  // GitHub's check runs of every head commit.
  checkRuns: Array<{ status: string; conclusion: string | null }>;
  // How many commits of the base every branch lacks: GitLab's diverged_commits_count (only when the
  // request asks with include_diverged_commits_count=true) and GitHub's compare behind_by.
  behind: number;
  // The entries a GET of the path answers (the path as the client sends it, without the query):
  // page (default 1) of per_page (default 30) of them.
  lists: Record<string, unknown[]>;
  // The branches deleted on the host, in order: a branch of a merge request in mrs is deleted once,
  // and a second deletion answers as the host does for a missing branch.
  deleted: string[];
  // The merged_at a GET of one merge request answers (both hosts), and the one GitLab's PUT .../merge
  // answers, independently: null answers the merge request's own time; an object without merged_at
  // leaves the field out, one with it answers that value as given (malformed ones too).
  statusTime: { merged_at?: unknown } | null;
  mergeReplyTime: { merged_at?: unknown } | null;
  // Stalls the next request that matches (as hold) until the returned release is called; the
  // request is recorded when it arrives.
  stall(match: RegExp): () => void;
  close(): Promise<void>;
}

// A host's reply with its merged_at as a test set it (FakeForge's statusTime and mergeReplyTime).
function withTime(data: Record<string, unknown>, time: { merged_at?: unknown } | null): Record<string, unknown> {
  if (time === null) {
    return data;
  }
  const { merged_at: _own, ...rest } = data;
  return Object.hasOwn(time, 'merged_at') ? { ...rest, merged_at: time.merged_at } : rest;
}

export const newActions = (bare: string, start: FakeActions['start']): FakeActions => ({ bare, start, runs: [], pushed: [], deleted: [] });

type Answer = { status: number; data?: unknown; location?: string; text?: string };

// GitHub's answer to a request about Actions, or about a branch of the test's bare origin; undefined
// for any other request.
function actionsAnswer(fake: FakeForge, base: string, method: string, url: URL): Answer | undefined {
  const { actions } = fake;
  if (actions === undefined) {
    return undefined;
  }
  const inBare = (...args: string[]): string => execFileSync('git', ['--git-dir', actions.bare, ...args], { encoding: 'utf8' }).trim();
  const refs = (prefix: string): Array<{ branch: string; commit: string }> => inBare('for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter((line) => line.startsWith(`refs/heads/${prefix}`))
    .map((line) => ({ branch: line.split(' ')[0]!.slice('refs/heads/'.length), commit: line.split(' ')[1]! }));
  // A branch the host has not seen yet is a push, which starts a run, also of a commit that has one.
  for (const { branch, commit } of refs('sf-tests/')) {
    const seen = actions.pushed.filter((each) => each.branch === branch).length > actions.deleted.filter((each) => each === branch).length;
    if (!seen) {
      actions.pushed.push({ branch, commit });
      const run = actions.start(commit);
      if (run !== undefined) {
        actions.runs.push({ id: Math.max(1000, ...actions.runs.map(({ id }) => id)) + 1, commit, ...run });
      }
    }
  }
  const { pathname: path } = url;
  const log = /^\/logs\/(\d+)$/u.exec(path);
  if (method === 'GET' && log !== null) {
    const found = actions.runs.flatMap(({ id, jobs }) => jobs.map((job, index) => ({ job, id: id * 1000 + index }))).find(({ id }) => id === Number(log[1]));
    return found?.job.log === undefined ? { status: 404, text: 'no such log' } : { status: 200, text: found.job.log };
  }
  if (!path.startsWith(`${base}/`)) {
    return undefined;
  }
  const rest = path.slice(base.length);
  if (method === 'GET' && rest === '/actions/workflows/whole-test.yml/runs') {
    const runs = url.searchParams.get('event') === 'push' ? actions.runs.filter(({ commit }) => commit === url.searchParams.get('head_sha')).reverse() : [];
    return { status: 200, data: {
      total_count: runs.length,
      workflow_runs: runs.map(({ id, commit, status, conclusion, url: page }) => ({ id, name: 'Whole test', head_sha: commit, event: 'push', status, conclusion, html_url: page ?? `https://github.com${base.slice('/repos'.length)}/actions/runs/${id}` })),
    } };
  }
  const jobs = /^\/actions\/runs\/(\d+)\/jobs$/u.exec(rest);
  const run = jobs === null ? undefined : actions.runs.find(({ id }) => id === Number(jobs[1]));
  if (method === 'GET' && run !== undefined) {
    const from = Date.parse('2026-12-24T10:00:00Z');
    return { status: 200, data: { total_count: run.total ?? run.jobs.length, jobs: run.jobs.map((job, index) => ({
      id: job.id ?? run.id * 1000 + index, name: job.name, status: job.status ?? (job.conclusion === null ? 'in_progress' : 'completed'), conclusion: job.conclusion,
      started_at: '2026-12-24T10:00:00Z', completed_at: job.conclusion === null ? null : new Date(from + (job.ms ?? 482_000)).toISOString(),
      steps: Object.entries(job.steps ?? {}).map(([name, conclusion], number) => ({ name, number: number + 1, status: 'completed', conclusion })),
    })) } };
  }
  const logs = /^\/actions\/jobs\/(\d+)\/logs$/u.exec(rest);
  if (method === 'GET' && logs !== null) {
    return { status: 302, location: `${fake.url}/logs/${logs[1]}?sig=signature` };
  }
  if (method === 'GET' && rest.startsWith('/git/matching-refs/heads/')) {
    return { status: 200, data: refs(decodeURIComponent(rest.slice('/git/matching-refs/heads/'.length))).map(({ branch, commit }) => ({ ref: `refs/heads/${branch}`, object: { sha: commit, type: 'commit' } })) };
  }
  const branch = method === 'DELETE' && rest.startsWith('/git/refs/heads/sf-tests/') ? decodeURIComponent(rest.slice('/git/refs/heads/'.length)) : undefined;
  if (branch !== undefined) {
    if (!refs(branch).some((each) => each.branch === branch)) {
      return { status: 422, data: { message: 'Reference does not exist' } };
    }
    inBare('update-ref', '-d', `refs/heads/${branch}`);
    actions.deleted.push(branch);
    return { status: 204 };
  }
  return undefined;
}

const MERGE_SHA = 'c'.repeat(40);
const HEAD_SHA = 'd'.repeat(40);

export async function startFakeForge(kind: 'github' | 'gitlab', repoPath: string): Promise<FakeForge> {
  const fake: FakeForge = {
    url: '', requests: [], mrs: [], fail: [], hold: [], checkRuns: [], behind: 0, lists: {}, deleted: [], statusTime: null, mergeReplyTime: null, close: async () => undefined,
    stall: (match) => {
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      fake.hold.push({ match, run: () => released });
      return () => release();
    },
  };
  const github = `/repos/${repoPath}`;
  const gitlab = `/api/v4/projects/${encodeURIComponent(repoPath)}`;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (raw += chunk));
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      // GitLab's project id stays encoded, as the client sends it.
      const path = (req.url ?? '/').split('?')[0]!;
      let body: unknown = raw;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        // Kept as text.
      }
      const earlier = fake.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`);
      fake.requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body, at: Date.now() });
      const send = (status: number, data: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      };
      // An entry with after applies once a request matching after came before this one.
      const applies = (entry: { match: RegExp; after?: RegExp }): boolean => entry.match.test(`${req.method} ${path}`) && (entry.after === undefined || earlier.some((key) => entry.after!.test(key)));
      const held = fake.hold.findIndex(applies);
      if (held >= 0) {
        const [entry] = fake.hold.splice(held, 1);
        await entry!.run();
      }
      const failure = fake.fail.findIndex(applies);
      if (failure >= 0) {
        const [entry] = fake.fail.splice(failure, 1);
        send(entry!.status, entry!.body);
        return;
      }
      if (req.method === 'GET' && Object.hasOwn(fake.lists, path)) {
        const size = Number(url.searchParams.get('per_page') ?? 30);
        const page = Number(url.searchParams.get('page') ?? 1);
        send(200, fake.lists[path]!.slice((page - 1) * size, page * size));
        return;
      }
      const answer = kind === 'github' ? actionsAnswer(fake, github, req.method ?? '', url) : undefined;
      if (answer !== undefined) {
        const { status, data, location, text } = answer;
        res.writeHead(status, { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...(location !== undefined ? { location } : {}) }).end(text ?? (data === undefined ? undefined : JSON.stringify(data)));
        return;
      }
      // Deletes the branch of a merge request once: true when it did, with a 204 and no body.
      const deleteBranch = (branch: string): boolean => {
        if (!fake.mrs.some((mr) => mr.branch === branch) || fake.deleted.includes(branch)) {
          return false;
        }
        fake.deleted.push(branch);
        res.writeHead(204).end();
        return true;
      };
      const input = (body ?? {}) as Record<string, string>;
      const mergedAt = (mr: FakeMr): string | null => (mr.state === 'merged' ? mr.merged_at ?? new Date().toISOString() : null);
      if (kind === 'github') {
        const pr = (mr: FakeMr) => ({
          number: mr.number, html_url: `https://github.com/${repoPath}/pull/${mr.number}`, state: mr.state === 'open' ? 'open' : 'closed',
          merged: mr.state === 'merged', merged_at: mergedAt(mr), draft: mr.draft,
          mergeable: mr.mergeable, mergeable_state: mr.mergeableState, merge_commit_sha: mr.merge_commit ?? 'e'.repeat(40),
          head: { ref: mr.branch, sha: HEAD_SHA }, base: { ref: mr.base }, title: mr.title, body: mr.body,
          ...(mr.author_id !== undefined ? { user: { id: mr.author_id, login: `author-${mr.author_id}`, type: 'User' } } : {}),
        });
        if (req.method === 'GET' && path === `${github}/pulls`) {
          const head = url.searchParams.get('head');
          // state=closed: the closed and the merged ones; without it or open: the open ones.
          const states = url.searchParams.get('state') === 'closed' ? ['closed', 'merged'] : ['open'];
          const found = fake.mrs.filter((mr) => states.includes(mr.state) && `${repoPath.split('/')[0]}:${mr.branch}` === head && mr.base === url.searchParams.get('base')).map(pr);
          send(200, url.searchParams.get('direction') === 'desc' ? found.reverse() : found);
          return;
        }
        if (req.method === 'POST' && path === `${github}/pulls`) {
          const mr: FakeMr = {
            number: fake.mrs.length + 1, branch: input.head!, base: input.base!, title: input.title!, body: input.body!, state: 'open', draft: false,
            mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null,
          };
          fake.mrs.push(mr);
          send(201, pr(mr));
          return;
        }
        const one = new RegExp(`^${github}/pulls/(\\d+)(/merge)?$`).exec(path);
        const mr = one === null ? undefined : fake.mrs.find((entry) => entry.number === Number(one[1]));
        if (one !== null && mr === undefined) {
          send(404, { message: 'Not Found' });
          return;
        }
        if (req.method === 'GET' && mr !== undefined && one![2] === undefined) {
          send(200, withTime(pr(mr), fake.statusTime));
          return;
        }
        if (req.method === 'PUT' && mr !== undefined && one![2] === '/merge') {
          if (mr.state !== 'open' || mr.mergeableState !== 'clean') {
            send(405, { message: mr.mergeableState === 'blocked' ? 'Required status check "test" is failing.' : 'Pull Request is not mergeable' });
            return;
          }
          mr.state = 'merged';
          mr.merge_commit = MERGE_SHA;
          mr.merged_at = new Date().toISOString();
          send(200, { sha: MERGE_SHA, merged: true, message: 'Pull Request successfully merged' });
          return;
        }
        if (req.method === 'GET' && path === `${github}/commits/${HEAD_SHA}/check-runs`) {
          send(200, { total_count: fake.checkRuns.length, check_runs: fake.checkRuns });
          return;
        }
        // GET .../compare/<base>...<head>: how many commits of the base the head lacks.
        if (req.method === 'GET' && new RegExp(`^${github}/compare/.+\\.\\.\\.${HEAD_SHA}$`).test(path)) {
          send(200, { status: fake.behind > 0 ? 'diverged' : 'ahead', ahead_by: 1, behind_by: fake.behind, total_commits: 1 });
          return;
        }
        // DELETE .../git/refs/heads/<branch>: the ref path keeps the branch's slashes.
        if (req.method === 'DELETE' && path.startsWith(`${github}/git/refs/heads/`)) {
          const branch = path.slice(`${github}/git/refs/heads/`.length).split('/').map(decodeURIComponent).join('/');
          if (!deleteBranch(branch)) {
            send(422, { message: 'Reference does not exist' });
          }
          return;
        }
        send(404, { message: 'Not Found' });
        return;
      }
      const mrJson = (mr: FakeMr) => ({
        iid: mr.number, web_url: `${fake.url}/${repoPath}/-/merge_requests/${mr.number}`, state: mr.state === 'open' ? 'opened' : mr.state,
        draft: mr.draft, detailed_merge_status: mr.detailed, merge_commit_sha: mr.merge_commit, head_pipeline: mr.pipeline ?? { status: 'success' },
        source_branch: mr.branch, target_branch: mr.base, title: mr.title, description: mr.body, merged_at: mergedAt(mr), has_conflicts: mr.conflicts === true,
        ...(url.searchParams.get('include_diverged_commits_count') === 'true' ? { diverged_commits_count: fake.behind } : {}),
        ...(mr.author_id !== undefined ? { author: { id: mr.author_id, username: `author-${mr.author_id}` } } : {}),
      });
      if (req.method === 'GET' && path === `${gitlab}/merge_requests`) {
        // state=merged: the merged ones; without it or opened: the open ones.
        const wanted = url.searchParams.get('state') === 'merged' ? 'merged' : 'open';
        const found = fake.mrs.filter((mr) => mr.state === wanted && mr.branch === url.searchParams.get('source_branch') && mr.base === url.searchParams.get('target_branch')).map(mrJson);
        send(200, url.searchParams.get('sort') === 'desc' ? found.reverse() : found);
        return;
      }
      if (req.method === 'POST' && path === `${gitlab}/merge_requests`) {
        const mr: FakeMr = {
          number: fake.mrs.length + 1, branch: input.source_branch!, base: input.target_branch!, title: input.title!, body: input.description!, state: 'open', draft: false,
          mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null,
        };
        fake.mrs.push(mr);
        send(201, mrJson(mr));
        return;
      }
      const one = new RegExp(`^${gitlab}/merge_requests/(\\d+)(/merge)?$`).exec(path);
      const mr = one === null ? undefined : fake.mrs.find((entry) => entry.number === Number(one[1]));
      if (req.method === 'GET' && mr !== undefined && one![2] === undefined) {
        send(200, withTime(mrJson(mr), fake.statusTime));
        return;
      }
      if (req.method === 'PUT' && mr !== undefined && one![2] === '/merge') {
        if (mr.detailed !== 'mergeable') {
          send(406, { message: 'Branch cannot be merged' });
          return;
        }
        mr.state = 'merged';
        mr.merge_commit = MERGE_SHA;
        mr.merged_at = new Date().toISOString();
        send(200, withTime(mrJson(mr), fake.mergeReplyTime));
        return;
      }
      // DELETE .../repository/branches/<branch>: the whole name encoded as one segment.
      if (req.method === 'DELETE' && path.startsWith(`${gitlab}/repository/branches/`)) {
        if (!deleteBranch(decodeURIComponent(path.slice(`${gitlab}/repository/branches/`.length)))) {
          send(404, { message: '404 Branch Not Found' });
        }
        return;
      }
      send(404, { message: '404 Not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return fake;
}

export const FAKE_MERGE_SHA = MERGE_SHA;
