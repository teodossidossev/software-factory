// The Git host's merge requests: GitHub (github.com, REST API v3) and GitLab (gitlab.com or the
// host of SF_GITLAB_URL, REST API v4), chosen from the workspace checkout's origin URL. Opens a
// pull request / merge request from the job's branch into its base (or reuses the open one), reads
// its state (with its pipeline and how far it is behind its base) and merges it through the host's API; finds the open and the merged ones of a branch (GET only); lists
// the open ones and reads one's review threads (src/forge-comments.ts); nothing is pushed or forced here. The tokens
// come from the environment file (SF_GITHUB_TOKEN, SF_GITLAB_TOKEN); each goes only in the
// Authorization header of a request to its own host's API, redirects are never followed (where one is
// the answer, HostClient.redirect names its address: src/github-runs.ts), and no message carries it.
import { FactoryError } from './errors.js';
import { allPages, githubReads, gitlabReads, type OpenRequest, type ReviewThread } from './forge-comments.js';
import { checkSummary, countOf, gitlabPipeline, type PipelineSummary } from './mr-overview.js';
import { mergeTime } from './merge-time.js';
import { parseOrigin } from './mr.js';

export type ForgeKind = 'github' | 'gitlab';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_HOST_MESSAGE = 300;
const GITHUB_HOST = 'github.com';
const GITHUB_API = 'https://api.github.com';
// The one GitLab known without SF_GITLAB_URL; a self-hosted GitLab is named by SF_GITLAB_URL.
const GITLAB_HOST = 'gitlab.com';
const GITLAB_API = 'https://gitlab.com/api/v4';

// The hosts' settings, read once when sf serve starts.
export interface ForgeSettings {
  githubToken: string | undefined;
  // The GitHub API base: https://api.github.com, or SF_GITHUB_API on loopback (tests only).
  githubApi: string;
  gitlabToken: string | undefined;
  // SF_GITLAB_URL: the API base of the one GitLab the token goes to; required for a self-hosted
  // GitLab (without it, only gitlab.com, at https://gitlab.com/api/v4).
  gitlabUrl: string | undefined;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Whether a URL is https, or http on a loopback host (the tests' fake hosts).
export const isSecure = ({ protocol, hostname }: URL): boolean => protocol === 'https:' || (protocol === 'http:' && LOOPBACK.has(hostname));

// A configured URL as a message may show it: its credentials, query and fragment (which may hold a
// token) replaced by [redacted]; a value that is not a URL is not shown at all.
export function shownUrl(raw: string): string {
  const url = URL.parse(raw);
  if (url === null) {
    return 'a value that is not a URL';
  }
  const userinfo = url.username !== '' || url.password !== '' ? '[redacted]@' : '';
  const authority = url.host !== '' || userinfo !== '' ? `//${userinfo}${url.host}` : '';
  return `"${url.protocol}${authority}${url.pathname}${url.search !== '' ? '?[redacted]' : ''}${url.hash !== '' ? '#[redacted]' : ''}"`;
}

// An http(s) URL without credentials, query or fragment, without the trailing slash.
function apiBase(name: string, raw: string): URL {
  const url = URL.parse(raw);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new FactoryError('invalid_config', `${name} must be an http(s) URL without credentials, query or fragment, got ${shownUrl(raw)}.`);
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

// SF_GITLAB_URL: https, or http on loopback only (the tests' fake GitLab), so the GitLab token
// never travels in cleartext.
function gitlabBase(raw: string): string {
  const url = apiBase('SF_GITLAB_URL', raw);
  if (!isSecure(url)) {
    throw new FactoryError('invalid_config', `SF_GITLAB_URL must use https; http is allowed on loopback only (127.0.0.1, localhost or [::1]), got ${shownUrl(raw)}.`);
  }
  return url.href.replace(/\/$/, '');
}

export function forgeSettings(env: NodeJS.ProcessEnv = process.env): ForgeSettings {
  let githubApi = GITHUB_API;
  if (env.SF_GITHUB_API) {
    const url = apiBase('SF_GITHUB_API', env.SF_GITHUB_API);
    // The GitHub token goes to GitHub's API only; another base is for the tests' fake host.
    if (!LOOPBACK.has(url.hostname)) {
      throw new FactoryError('invalid_config', 'SF_GITHUB_API is for tests only and must point at loopback (127.0.0.1, localhost or [::1]).');
    }
    githubApi = url.href.replace(/\/$/, '');
  }
  return {
    githubToken: env.SF_GITHUB_TOKEN || undefined,
    githubApi,
    gitlabToken: env.SF_GITLAB_TOKEN || undefined,
    gitlabUrl: env.SF_GITLAB_URL ? gitlabBase(env.SF_GITLAB_URL) : undefined,
  };
}

// The environment for a child process (the tunnel, the browser launcher, notify-send) without the
// Git hosts' tokens.
export const HOST_TOKEN_NAMES: readonly string[] = ['SF_GITHUB_TOKEN', 'SF_GITLAB_TOKEN'];

export function withoutHostTokens(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !HOST_TOKEN_NAMES.includes(name)));
}

export type MergeRequestState = 'open' | 'merged' | 'closed';

export interface MergeRequest {
  number: number;
  url: string;
  state: MergeRequestState;
}

// What the host says of a merge request: mergeable is null while the host does not know yet;
// reason says why it cannot be merged; checks summarizes the checks or the pipeline when the host
// reports them. conflicts is there only when true; behind is how many commits of the target the
// source lacks, when the host says (GitLab's diverged_commits_count, GitHub's compare); pipeline
// when the host gives a pipeline or at least one check run.
export interface MergeRequestStatus extends MergeRequest {
  draft: boolean;
  mergeable: boolean | null;
  reason?: string;
  checks?: string;
  merge_commit?: string;
  conflicts?: boolean;
  behind?: number;
  pipeline?: PipelineSummary;
  // When merged: the host's merge time, verbatim, only when it is a valid time (src/merge-time.ts).
  merged_at?: string;
  // The account id of its author (GitHub's user.id, GitLab's author.id) as a string, when the host gives one.
  author_id?: string;
}

// A read's options (and a deletion's): one signal that ends every request of the read (src/mr-findings.ts
// gives one of 60 seconds), the bodies' reads included.
export interface ReadOptions {
  signal?: AbortSignal;
}

// One root comment of a merge request as the findings read counts it, text-free: its id (GitHub's
// namespaced by kind: diff-, conversation- or review-; GitLab's the discussion's first note's), its
// author's account id, its time and whether it is a bot's.
export interface SnapshotRoot {
  id: string;
  author_id: string;
  created_at: string;
  bot: boolean;
}

export type MergedRequest = MergeRequest & { merged_at: string; merge_commit?: string };

export interface Forge {
  readonly kind: ForgeKind;
  // "GitHub" or "GitLab <host>", for messages.
  readonly name: string;
  // The open merge request from branch into base, or a new one with title and body.
  open(input: { branch: string; base: string; title: string; body: string }): Promise<MergeRequest & { reused: boolean }>;
  // Read only (GET): every open merge request from branch into base, newest created first, read page
  // by page to the last; an entry the host answers for another branch or base is dropped.
  findOpen(branch: string, base: string): Promise<MergeRequest[]>;
  // Read only (GET), for the pass of merged jobs: every merged merge request from branch into base,
  // read page by page to the last, latest merged_at first; an entry of another branch, base or (GitLab)
  // project, or without a valid merged_at (src/merge-time.ts), is dropped. merge_commit: the host's merge (GitLab: or squash) commit.
  findMerged(branch: string, base: string): Promise<MergedRequest[]>;
  status(number: number, options?: ReadOptions): Promise<MergeRequestStatus>;
  // Merges an open, mergeable merge request that goes into the branch into; mr_not_open or
  // mr_not_mergeable (another target, or the host's reason) otherwise. GitHub: merge method merge with
  // the host's commit title; GitLab: PUT .../merge.
  // With head (the commit the merge check tested), the host merges only while the branch is there.
  // merged_at: GitLab's reply's valid merge time; GitHub's merge reply never carries one.
  merge(number: number, into: string, head?: string): Promise<{ merge_commit: string | null; merged_at?: string }>;
  // Deletes the branch on the host, after its merge request was merged: 'deleted', or 'gone' when
  // the host has no such branch (already deleted). Any other answer throws, as merge does.
  // The test step deletes its temporary branches with it too (src/execution/github-tests.ts).
  deleteBranch(branch: string, options?: ReadOptions): Promise<'deleted' | 'gone'>;
  // Read only (src/forge-comments.ts): the open merge requests of the project, newest update
  // first, at most 50; the review threads of one, oldest first; with snapshot, its published root
  // comments instead (SnapshotRoot), every page read, or a failure.
  openRequests(): Promise<OpenRequest[]>;
  threads(number: number): Promise<ReviewThread[]>;
  threads(number: number, options: ReadOptions & { snapshot: true }): Promise<SnapshotRoot[]>;
}

// Which host a workspace's origin is on, and why the merge request actions are off when they are:
// a token missing (missing names the variable), or an origin on no supported host.
export type ForgeChoice =
  | { ok: true; kind: ForgeKind; host: string; path: string; api: string; token: string; tokenName: string }
  | { ok: false; kind: ForgeKind | null; code: 'mr_host_unsupported' | 'mr_token_missing'; reason: string; missing?: string };

const hostnameOf = (host: string): string => URL.parse(`https://${host}`)?.hostname ?? host;

export function chooseForge(origin: string | undefined, settings: ForgeSettings): ForgeChoice {
  const parsed = origin === undefined ? undefined : parseOrigin(origin);
  if (parsed === undefined) {
    return { ok: false, kind: null, code: 'mr_host_unsupported', reason: 'the origin URL of the checkout names no GitHub or GitLab repository' };
  }
  const { host, path } = parsed;
  if (host === GITHUB_HOST) {
    if (path.split('/').length !== 2) {
      return { ok: false, kind: 'github', code: 'mr_host_unsupported', reason: `the origin path ${path} is not <owner>/<repository>` };
    }
    if (settings.githubToken === undefined) {
      return { ok: false, kind: 'github', code: 'mr_token_missing', reason: 'SF_GITHUB_TOKEN is not set in the environment file', missing: 'SF_GITHUB_TOKEN' };
    }
    return { ok: true, kind: 'github', host, path, api: settings.githubApi, token: settings.githubToken, tokenName: 'SF_GITHUB_TOKEN' };
  }
  // A host is GitLab only when it is gitlab.com or the host of SF_GITLAB_URL: the GitLab token goes
  // to no other host. With SF_GITLAB_URL set, it goes to that host only, gitlab.com included.
  const hostname = hostnameOf(host);
  let api: string;
  if (settings.gitlabUrl !== undefined) {
    const configured = new URL(settings.gitlabUrl).hostname;
    if (configured !== hostname) {
      return {
        ok: false, kind: 'gitlab', code: 'mr_host_unsupported',
        reason: `the origin is on ${hostname}, but SF_GITLAB_URL is for ${configured}; the GitLab token is not sent to another host`,
      };
    }
    api = settings.gitlabUrl;
  } else if (hostname === GITLAB_HOST) {
    api = GITLAB_API;
  } else {
    return {
      ok: false, kind: null, code: 'mr_host_unsupported',
      reason: `${hostname} is not GitHub or gitlab.com; if it is a GitLab, set SF_GITLAB_URL to its API (https://${hostname}/api/v4)`,
    };
  }
  if (settings.gitlabToken === undefined) {
    return { ok: false, kind: 'gitlab', code: 'mr_token_missing', reason: 'SF_GITLAB_TOKEN is not set in the environment file', missing: 'SF_GITLAB_TOKEN' };
  }
  return { ok: true, kind: 'gitlab', host, path, api, token: settings.gitlabToken, tokenName: 'SF_GITLAB_TOKEN' };
}

// The Forge of the origin; mr_host_unsupported or mr_token_missing when the actions are off.
export function forgeFor(origin: string | undefined, settings: ForgeSettings): Forge {
  const choice = chooseForge(origin, settings);
  if (!choice.ok) {
    throw new FactoryError(choice.code, `Merge requests are off for this workspace: ${choice.reason}.`);
  }
  return forgeOfChoice(choice);
}

// The Forge of a host chooseForge chose, for the project choice.path names (each part encoded in
// the requests, so the path is given decoded).
export function forgeOfChoice(choice: Extract<ForgeChoice, { ok: true }>): Forge {
  if (choice.kind === 'github') {
    return githubForge(new HostClient(choice, 'GitHub'), choice.path);
  }
  return gitlabForge(new HostClient(choice, `GitLab ${hostnameOf(choice.host)}`), choice.path);
}

// The forge tokens' check of sf health: one read-only "who am I" call to the host's API
// (GitHub GET /user, GitLab GET /api/v4/user), the token in the Authorization header only, no
// redirect followed. The answer's body is never read: the result names the host, the variable and
// the status only.
export const TOKEN_CHECK_TIMEOUT_MS = 10_000;

export async function checkForgeToken(choice: Extract<ForgeChoice, { ok: true }>, timeoutMs = TOKEN_CHECK_TIMEOUT_MS): Promise<{ ok: true } | { ok: false; reason: string }> {
  const name = choice.kind === 'github' ? 'GitHub' : `GitLab ${hostnameOf(choice.host)}`;
  let response: Response;
  try {
    response = await fetch(`${choice.api}/user`, {
      headers: {
        authorization: `Bearer ${choice.token}`,
        accept: choice.kind === 'github' ? 'application/vnd.github+json' : 'application/json',
        'user-agent': 'software-factory',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = (error as Error).name === 'TimeoutError';
    return { ok: false, reason: `${name} did not answer${timedOut ? ` within ${timeoutMs / 1000} s` : ''}` };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 200) {
    return { ok: true };
  }
  if (response.status === 401) {
    return { ok: false, reason: `${name} refused ${choice.tokenName} (401): renew it in the environment file` };
  }
  return { ok: false, reason: `${name} answered ${choice.tokenName}'s check with HTTP ${response.status}` };
}

interface Reply {
  status: number;
  data: unknown;
}

// Requests to one host's API with its token. Every failure is a FactoryError whose message holds
// no token.
export class HostClient {
  readonly #api: string;
  readonly #token: string;
  readonly #tokenName: string;
  readonly #kind: ForgeKind;
  readonly name: string;

  constructor(choice: Extract<ForgeChoice, { ok: true }>, name: string) {
    this.name = name;
    this.#api = choice.api;
    this.#token = choice.token;
    this.#tokenName = choice.tokenName;
    this.#kind = choice.kind;
  }

  // The host's own words, cut short, never the token.
  clean(text: string): string {
    const cut = text.replace(/\s+/g, ' ').trim().slice(0, MAX_HOST_MESSAGE);
    return this.#token === '' ? cut : cut.split(this.#token).join('[redacted]');
  }

  // The message of an error reply: GitHub's message and errors, GitLab's message or error.
  hostMessage(data: unknown): string {
    if (data === null || typeof data !== 'object') {
      return typeof data === 'string' ? this.clean(data) : '';
    }
    const record = data as { message?: unknown; error?: unknown; errors?: unknown };
    const parts: string[] = [];
    const add = (value: unknown): void => {
      if (typeof value === 'string') {
        parts.push(value);
      } else if (Array.isArray(value)) {
        value.forEach(add);
      } else if (value !== null && typeof value === 'object') {
        const inner = value as { message?: unknown };
        if (typeof inner.message === 'string') {
          parts.push(inner.message);
        } else {
          for (const [key, entry] of Object.entries(value)) {
            parts.push(`${key} ${Array.isArray(entry) ? entry.join(', ') : String(entry)}`);
          }
        }
      }
    };
    add(record.message);
    add(record.error);
    add(record.errors);
    return this.clean(parts.join('; '));
  }

  // The host's answer to a request, whatever its status but a refused token (401) and a redirect, which throw.
  async request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<Reply> {
    const { reply, location } = await this.#send(method, path, body, signal);
    if (location !== undefined) {
      throw new FactoryError('mr_host_error', `${this.name} answered ${method} with a redirect (${reply.status}); it is not followed.`);
    }
    return reply;
  }

  // The address that a GET answered with a redirect points to, for a download that needs no token:
  // https, or http on loopback (the tests' fake host). No message carries it: it may hold a signature.
  async redirect(path: string, signal?: AbortSignal): Promise<string> {
    const { reply, location } = await this.#send('GET', path, undefined, signal);
    if (location === undefined) {
      this.expect(reply, 'name the address of a download');
    }
    const url = URL.parse(location ?? '');
    if (url === null || !isSecure(url)) {
      throw new FactoryError('mr_host_error', `${this.name} named no usable address of a download.`);
    }
    return url.href;
  }

  // One request and the read of its body; location: the Location of a redirect ('' without one),
  // undefined for any other answer. signal: the read's own (ReadOptions), beside the request's
  // REQUEST_TIMEOUT_MS; either ends the request and the read of its body.
  async #send(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body: unknown, signal: AbortSignal | undefined): Promise<{ reply: Reply; location: string | undefined }> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const ended = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const unreachable = (error: unknown): FactoryError => {
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      const why = timeout.aborted ? `no reply within ${REQUEST_TIMEOUT_MS / 1000} s`
        : signal?.aborted === true ? 'the read ran past its time limit'
          : `${this.clean((error as Error).message)}${cause !== undefined ? ` (${cause})` : ''}`;
      return new FactoryError('mr_host_unreachable', `${this.name} did not answer: ${why}.`);
    };
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
      accept: this.#kind === 'github' ? 'application/vnd.github+json' : 'application/json',
      'user-agent': 'software-factory',
      ...(this.#kind === 'github' ? { 'x-github-api-version': '2022-11-28' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    let response: Response;
    try {
      response = await fetch(`${this.#api}${path}`, {
        method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        // A redirect would carry the token elsewhere.
        redirect: 'manual',
        signal: ended,
      });
    } catch (error) {
      throw unreachable(error);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw unreachable(error);
    }
    let data: unknown = text;
    try {
      data = text === '' ? null : JSON.parse(text);
    } catch { // not JSON: the text itself is the message
    }
    if (response.status === 401) {
      const said = this.hostMessage(data);
      throw new FactoryError('mr_auth_failed', `${this.name} refused the token in ${this.#tokenName} (401${said !== '' ? `: ${said}` : ''}). Check the token and its permissions.`);
    }
    const redirected = response.status >= 300 && response.status < 400;
    return { reply: { status: response.status, data }, location: redirected ? response.headers.get('location') ?? '' : undefined };
  }

  // A reply that must be one of the expected statuses; anything else is mr_host_error.
  expect(reply: Reply, what: string, ...statuses: number[]): unknown {
    if (statuses.includes(reply.status)) {
      return reply.data;
    }
    const said = this.hostMessage(reply.data);
    const hint = reply.status === 403 || reply.status === 404 ? ` (does ${this.#tokenName} have access to the repository?)` : '';
    throw new FactoryError('mr_host_error', `${this.name} refused to ${what}: HTTP ${reply.status}${said !== '' ? `: ${said}` : ''}${hint}.`);
  }
}

type Json = Record<string, unknown>;
export const asRecord = (value: unknown): Json => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {});
export const asArray = (value: unknown): Json[] => (Array.isArray(value) ? value.map(asRecord) : []);
export const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const commitOf = (value: unknown): string | undefined => (typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value) ? value : undefined);
// An account id as a string: a positive safe integer or a non-empty string; undefined otherwise.
export const accountId = (value: unknown): string | undefined =>
  (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) || (typeof value === 'string' && value !== '') ? String(value) : undefined;
// The author_id of a status from the host's user (GitHub) or author (GitLab) object, when it has an id.
const authorOf = (user: unknown): { author_id?: string } => {
  const id = accountId(asRecord(user).id);
  return id === undefined ? {} : { author_id: id };
};

function numbered(client: HostClient, data: Json, key: 'number' | 'iid', urlKey: 'html_url' | 'web_url', state: MergeRequestState): MergeRequest {
  const number = data[key];
  const url = str(data[urlKey]);
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || url === undefined) {
    throw new FactoryError('mr_host_error', `${client.name} answered without the merge request's number or URL.`);
  }
  return { number, url, state };
}

// A merged entry of a list: its merged_at (a valid time) and merge commit; undefined without a
// valid merged_at.
function mergedEntry(client: HostClient, data: Json, key: 'number' | 'iid', urlKey: 'html_url' | 'web_url', commit: string | undefined): MergedRequest | undefined {
  const mergedAt = mergeTime(data.merged_at);
  if (mergedAt === undefined) {
    return undefined;
  }
  return { ...numbered(client, data, key, urlKey, 'merged'), merged_at: mergedAt, ...(commit !== undefined ? { merge_commit: commit } : {}) };
}

// The latest merged first.
const latestMerged = (list: Array<MergedRequest | undefined>): MergedRequest[] =>
  list.filter((entry): entry is MergedRequest => entry !== undefined).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));

// A merge request's status and the branch it goes into, of the same read; undefined when the host does
// not name the branch.
interface TargetedStatus {
  status: MergeRequestStatus;
  target: string | undefined;
}

// Refuses (mr_not_mergeable) the merge of a request that does not go into the branch it was checked for.
function checkTarget(request: string, host: string, target: string | undefined, into: string): void {
  if (target !== into) {
    throw new FactoryError('mr_not_mergeable', `${request} goes into ${target ?? 'a branch the host does not name'} on ${host} now, but it was checked for ${into}; nothing was merged. Set its target back to ${into}, or merge it on ${host} yourself.`);
  }
}

function githubForge(client: HostClient, path: string): Forge {
  const [owner, repo] = path.split('/') as [string, string];
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const findOpen = async (branch: string, target: string): Promise<MergeRequest[]> => {
    const query = new URLSearchParams({ state: 'open', head: `${owner}:${branch}`, base: target, sort: 'created', direction: 'desc' });
    const list = await allPages(client, `${base}/pulls?${query}`, 'list the pull requests');
    return list.filter((pr) => asRecord(pr.head).ref === branch && asRecord(pr.base).ref === target).map((pr) => numbered(client, pr, 'number', 'html_url', 'open'));
  };
  const findMerged = async (branch: string, target: string): Promise<MergedRequest[]> => {
    const query = new URLSearchParams({ state: 'closed', head: `${owner}:${branch}`, base: target, sort: 'updated', direction: 'desc' });
    const list = await allPages(client, `${base}/pulls?${query}`, 'list the pull requests');
    return latestMerged(list.filter((pr) => asRecord(pr.head).ref === branch && asRecord(pr.base).ref === target)
      .map((pr) => mergedEntry(client, pr, 'number', 'html_url', commitOf(pr.merge_commit_sha))));
  };
  const read = async (number: number, { signal }: ReadOptions = {}): Promise<TargetedStatus> => {
    const data = asRecord(client.expect(await client.request('GET', `${base}/pulls/${number}`, undefined, signal), `read pull request #${number}`, 200));
    const state: MergeRequestState = data.merged === true || str(data.merged_at) !== undefined ? 'merged' : data.state === 'open' ? 'open' : 'closed';
    const draft = data.draft === true;
    const mergeableState = str(data.mergeable_state);
    const target = str(asRecord(data.base).ref);
    const targetBranch = target ?? 'the base';
    let mergeable: boolean | null = typeof data.mergeable === 'boolean' ? data.mergeable : null;
    let reason: string | undefined;
    if (state !== 'open') {
      mergeable = false;
      reason = `it is ${state}`;
    } else if (draft) {
      mergeable = false;
      reason = 'it is a draft';
    } else if (data.mergeable === false || mergeableState === 'dirty') {
      mergeable = false;
      reason = `it has conflicts with ${targetBranch}`;
    } else if (mergeableState === 'blocked') {
      mergeable = false;
      reason = 'it is blocked: required checks or reviews have not passed';
    } else if (mergeableState === 'behind') {
      mergeable = false;
      reason = `the branch is behind ${targetBranch}, which must be up to date before merging`;
    } else if (mergeable === null) {
      reason = 'GitHub has not computed yet whether it can be merged';
    }
    const numberedPull = numbered(client, data, 'number', 'html_url', state);
    const sha = str(asRecord(data.head).sha);
    let summary: ReturnType<typeof checkSummary>;
    let behind: number | undefined;
    if (sha !== undefined && state === 'open') {
      // Best effort: a token without Checks read sees none.
      const runs = await client.request('GET', `${base}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`, undefined, signal).catch(() => undefined);
      summary = runs?.status === 200 ? checkSummary(asArray(asRecord(runs.data).check_runs), numberedPull.url) : undefined;
      // Best effort too: how many commits of the base the head lacks; any failure leaves it out.
      if (target !== undefined) {
        const ref = target.split('/').map(encodeURIComponent).join('/');
        const compare = await client.request('GET', `${base}/compare/${ref}...${encodeURIComponent(sha)}`, undefined, signal).catch(() => undefined);
        behind = compare?.status === 200 ? countOf(asRecord(compare.data).behind_by) : undefined;
      }
    }
    const conflicts = data.mergeable === false || mergeableState === 'dirty';
    const mergeCommit = state === 'merged' ? commitOf(data.merge_commit_sha) : undefined;
    const mergedAt = state === 'merged' ? mergeTime(data.merged_at) : undefined;
    const status: MergeRequestStatus = {
      ...numberedPull, draft, mergeable, ...authorOf(data.user),
      ...(reason !== undefined ? { reason } : {}), ...(summary !== undefined ? { checks: summary.checks } : {}), ...(mergeCommit !== undefined ? { merge_commit: mergeCommit } : {}),
      ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}),
      ...(conflicts ? { conflicts } : {}), ...(behind !== undefined ? { behind } : {}), ...(summary !== undefined ? { pipeline: summary.pipeline } : {}),
    };
    return { status, target };
  };
  return {
    kind: 'github',
    name: 'GitHub',
    ...githubReads(client, base),
    findOpen,
    findMerged,
    async open({ branch, base: target, title, body }) {
      const [existing] = await findOpen(branch, target);
      if (existing !== undefined) {
        return { ...existing, reused: true };
      }
      const reply = await client.request('POST', `${base}/pulls`, { title, head: branch, base: target, body });
      if (reply.status === 422) {
        // Opened meanwhile by someone else: that one is reused.
        const [raced] = await findOpen(branch, target);
        if (raced !== undefined) {
          return { ...raced, reused: true };
        }
      }
      const created = asRecord(client.expect(reply, 'open the pull request', 201));
      return { ...numbered(client, created, 'number', 'html_url', 'open'), reused: false };
    },
    async status(number, options) {
      return (await read(number, options)).status;
    },
    async merge(number, into, head) {
      const { status, target } = await read(number);
      if (status.state !== 'open') {
        throw new FactoryError('mr_not_open', `Pull request #${number} is ${status.state} on GitHub; nothing was merged.`);
      }
      checkTarget(`Pull request #${number}`, 'GitHub', target, into);
      // A draft or a conflict is refused here; GitHub decides the rest (checks, reviews) and says why.
      if (status.mergeable === false && (status.draft || /conflicts/.test(status.reason ?? ''))) {
        throw new FactoryError('mr_not_mergeable', `GitHub cannot merge pull request #${number}: ${status.reason}.`);
      }
      const reply = await client.request('PUT', `${base}/pulls/${number}/merge`, { merge_method: 'merge', ...(head !== undefined ? { sha: head } : {}) });
      if (reply.status === 405 || reply.status === 409 || reply.status === 422) {
        const said = client.hostMessage(reply.data);
        throw new FactoryError('mr_not_mergeable', `GitHub refused to merge pull request #${number}: ${said !== '' ? said : `HTTP ${reply.status}`}${status.reason !== undefined ? ` (${status.reason})` : ''}.`);
      }
      const data = asRecord(client.expect(reply, `merge pull request #${number}`, 200));
      if (data.merged === false) {
        throw new FactoryError('mr_not_mergeable', `GitHub did not merge pull request #${number}: ${client.hostMessage(data) || 'no reason given'}.`);
      }
      return { merge_commit: commitOf(data.sha) ?? null };
    },
    async deleteBranch(branch, options) {
      // The ref path keeps the branch's slashes; each part is encoded.
      const ref = branch.split('/').map(encodeURIComponent).join('/');
      const reply = await client.request('DELETE', `${base}/git/refs/heads/${ref}`, undefined, options?.signal);
      if (reply.status === 422 && /reference does not exist/i.test(client.hostMessage(reply.data))) {
        return 'gone';
      }
      client.expect(reply, `delete the branch ${branch}`, 204);
      return 'deleted';
    },
  };
}

// GitLab's detailed_merge_status in words, for the ones that block a merge.
const GITLAB_REASONS: Record<string, string> = {
  conflict: 'it has conflicts with the target branch',
  draft_status: 'it is a draft',
  ci_must_pass: 'its pipeline must succeed first',
  ci_still_running: 'its pipeline is still running',
  not_approved: 'it needs approvals',
  discussions_not_resolved: 'its discussions are not resolved',
  blocked_status: 'it is blocked by another merge request',
  need_rebase: 'it must be rebased onto the target branch',
  not_open: 'it is not open',
  requested_changes: 'a reviewer requested changes',
  jira_association_missing: 'it lacks a Jira issue',
  external_status_checks: 'its external status checks have not passed',
  merge_request_blocked: 'it is blocked',
  security_policy_violations: 'it violates a security policy',
  commits_status: 'its source branch is missing or has no commits',
};
const GITLAB_PENDING = new Set(['checking', 'unchecked', 'preparing', 'approvals_syncing']);

// A fork's merge request of a branch of the same name comes from another project: dropped.
const sameProject = (mr: Json): boolean => typeof mr.source_project_id !== 'number' || mr.source_project_id === mr.target_project_id;

function gitlabForge(client: HostClient, path: string): Forge {
  const project = `/projects/${encodeURIComponent(path)}`;
  const stateOf = (value: unknown): MergeRequestState => (value === 'opened' ? 'open' : value === 'merged' ? 'merged' : 'closed');
  const findOpen = async (branch: string, target: string): Promise<MergeRequest[]> => {
    const query = new URLSearchParams({ state: 'opened', source_branch: branch, target_branch: target, order_by: 'created_at', sort: 'desc' });
    const list = await allPages(client, `${project}/merge_requests?${query}`, 'list the merge requests');
    return list.filter((mr) => mr.source_branch === branch && mr.target_branch === target && sameProject(mr)).map((mr) => numbered(client, mr, 'iid', 'web_url', 'open'));
  };
  const findMerged = async (branch: string, target: string): Promise<MergedRequest[]> => {
    const query = new URLSearchParams({ state: 'merged', source_branch: branch, target_branch: target, order_by: 'updated_at', sort: 'desc' });
    const list = await allPages(client, `${project}/merge_requests?${query}`, 'list the merge requests');
    return latestMerged(list.filter((mr) => mr.source_branch === branch && mr.target_branch === target && sameProject(mr))
      .map((mr) => mergedEntry(client, mr, 'iid', 'web_url', commitOf(mr.merge_commit_sha) ?? commitOf(mr.squash_commit_sha))));
  };
  const read = async (number: number, { signal }: ReadOptions = {}): Promise<TargetedStatus> => {
    const data = asRecord(client.expect(await client.request('GET', `${project}/merge_requests/${number}?include_diverged_commits_count=true`, undefined, signal), `read merge request !${number}`, 200));
    const state = stateOf(data.state);
    const draft = data.draft === true || data.work_in_progress === true;
    const detailed = str(data.detailed_merge_status);
    let mergeable: boolean | null;
    let reason: string | undefined;
    if (state !== 'open') {
      mergeable = false;
      reason = `it is ${state}`;
    } else if (detailed !== undefined) {
      mergeable = detailed === 'mergeable' ? true : GITLAB_PENDING.has(detailed) ? null : false;
      reason = mergeable === true ? undefined : mergeable === null ? 'GitLab is still checking whether it can be merged' : (GITLAB_REASONS[detailed] ?? `GitLab says ${detailed}`);
    } else if (data.has_conflicts === true || data.merge_status === 'cannot_be_merged') {
      mergeable = false;
      reason = draft ? 'it is a draft' : 'it has conflicts with the target branch';
    } else {
      mergeable = data.merge_status === 'can_be_merged' ? !draft : null;
      reason = draft ? 'it is a draft' : mergeable === null ? 'GitLab is still checking whether it can be merged' : undefined;
    }
    const pipelineData = asRecord(data.head_pipeline ?? data.pipeline);
    const pipeline = str(pipelineData.status);
    const mergeCommit = state === 'merged' ? commitOf(data.merge_commit_sha) ?? commitOf(data.squash_commit_sha) : undefined;
    const mergedAt = state === 'merged' ? mergeTime(data.merged_at) : undefined;
    const behind = countOf(data.diverged_commits_count);
    const status: MergeRequestStatus = {
      ...numbered(client, data, 'iid', 'web_url', state), draft, mergeable, ...authorOf(data.author),
      ...(reason !== undefined ? { reason } : {}), ...(pipeline !== undefined ? { checks: `pipeline ${pipeline}` } : {}),
      ...(mergeCommit !== undefined ? { merge_commit: mergeCommit } : {}), ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}),
      ...(data.has_conflicts === true ? { conflicts: true } : {}), ...(behind !== undefined ? { behind } : {}),
      ...(pipeline !== undefined ? { pipeline: gitlabPipeline(pipeline, pipelineData.web_url) } : {}),
    };
    return { status, target: str(data.target_branch) };
  };
  return {
    kind: 'gitlab',
    name: client.name,
    ...gitlabReads(client, project),
    findOpen,
    findMerged,
    async open({ branch, base: target, title, body }) {
      const [existing] = await findOpen(branch, target);
      if (existing !== undefined) {
        return { ...existing, reused: true };
      }
      const reply = await client.request('POST', `${project}/merge_requests`, { source_branch: branch, target_branch: target, title, description: body });
      if (reply.status === 409) {
        const [raced] = await findOpen(branch, target);
        if (raced !== undefined) {
          return { ...raced, reused: true };
        }
      }
      const created = asRecord(client.expect(reply, 'open the merge request', 201));
      return { ...numbered(client, created, 'iid', 'web_url', 'open'), reused: false };
    },
    async status(number, options) {
      return (await read(number, options)).status;
    },
    async merge(number, into, head) {
      const { status, target } = await read(number);
      if (status.state !== 'open') {
        throw new FactoryError('mr_not_open', `Merge request !${number} is ${status.state} on GitLab; nothing was merged.`);
      }
      checkTarget(`Merge request !${number}`, 'GitLab', target, into);
      if (status.mergeable === false) {
        throw new FactoryError('mr_not_mergeable', `GitLab cannot merge merge request !${number}: ${status.reason}.`);
      }
      const reply = await client.request('PUT', `${project}/merge_requests/${number}/merge`, head !== undefined ? { sha: head } : undefined);
      if (reply.status === 405 || reply.status === 406 || reply.status === 409 || reply.status === 422) {
        const said = client.hostMessage(reply.data);
        throw new FactoryError('mr_not_mergeable', `GitLab refused to merge merge request !${number}: ${said !== '' ? said : `HTTP ${reply.status}`}.`);
      }
      const data = asRecord(client.expect(reply, `merge merge request !${number}`, 200));
      const mergedAt = mergeTime(data.merged_at);
      return { merge_commit: commitOf(data.merge_commit_sha) ?? commitOf(data.squash_commit_sha) ?? null, ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}) };
    },
    async deleteBranch(branch, options) {
      // The whole name is one path segment: its slashes are encoded too.
      const reply = await client.request('DELETE', `${project}/repository/branches/${encodeURIComponent(branch)}`, undefined, options?.signal);
      // A missing project answers 404 too, with other words.
      if (reply.status === 404 && /branch not found/i.test(client.hostMessage(reply.data))) {
        return 'gone';
      }
      client.expect(reply, `delete the branch ${branch}`, 204);
      return 'deleted';
    },
  };
}
