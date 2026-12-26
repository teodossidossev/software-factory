// Reads and updates merge requests through the GitHub or GitLab API selected from the origin.
// Send tokens only to the selected API. Never follow redirects with credentials.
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
const GITLAB_HOST = 'gitlab.com';
const GITLAB_API = 'https://gitlab.com/api/v4';

export interface ForgeSettings {
  githubToken: string | undefined;
  // SF_GITHUB_API may override this on loopback for tests.
  githubApi: string;
  gitlabToken: string | undefined;
  // SF_GITLAB_URL selects the only GitLab API that receives the token.
  gitlabUrl: string | undefined;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const isSecure = ({ protocol, hostname }: URL): boolean => protocol === 'https:' || (protocol === 'http:' && LOOPBACK.has(hostname));

// Hide URL credentials, query and fragment because they can contain tokens.
export function shownUrl(raw: string): string {
  const url = URL.parse(raw);
  if (url === null) {
    return 'a value that is not a URL';
  }
  const userinfo = url.username !== '' || url.password !== '' ? '[redacted]@' : '';
  const authority = url.host !== '' || userinfo !== '' ? `//${userinfo}${url.host}` : '';
  return `"${url.protocol}${authority}${url.pathname}${url.search !== '' ? '?[redacted]' : ''}${url.hash !== '' ? '#[redacted]' : ''}"`;
}

function apiBase(name: string, raw: string): URL {
  const url = URL.parse(raw);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new FactoryError('invalid_config', `${name} must be an http(s) URL without credentials, query or fragment, got ${shownUrl(raw)}.`);
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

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
    // A custom GitHub API is only for local tests.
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

export const HOST_TOKEN_NAMES: readonly string[] = ['SF_GITHUB_TOKEN', 'SF_GITLAB_TOKEN'];

// Strip Git host tokens before passing the environment to unrelated child processes.
export function withoutHostTokens(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !HOST_TOKEN_NAMES.includes(name)));
}

export type MergeRequestState = 'open' | 'merged' | 'closed';

export interface MergeRequest {
  number: number;
  url: string;
  state: MergeRequestState;
}

// A null mergeable value means the host cannot yet decide.
// behind counts the target commits missing from the source.
export interface MergeRequestStatus extends MergeRequest {
  draft: boolean;
  mergeable: boolean | null;
  reason?: string;
  checks?: string;
  merge_commit?: string;
  conflicts?: boolean;
  behind?: number;
  pipeline?: PipelineSummary;
  // Valid host merge time, kept verbatim.
  merged_at?: string;
  // The host's account ID as a string.
  author_id?: string;
}

// The same signal bounds all requests in an operation, including their bodies.
export interface ReadOptions {
  signal?: AbortSignal;
}

// GitHub prefixes IDs by comment kind. GitLab uses the first note's ID.
export interface SnapshotRoot {
  id: string;
  author_id: string;
  created_at: string;
  bot: boolean;
}

export type MergedRequest = MergeRequest & { merged_at: string; merge_commit?: string };

export interface Forge {
  readonly kind: ForgeKind;
  readonly name: string;
  // Reuse an open request with the same branch and base.
  open(input: { branch: string; base: string; title: string; body: string }): Promise<MergeRequest & { reused: boolean }>;
  // Read every page. The host can return entries for a different branch or base.
  findOpen(branch: string, base: string): Promise<MergeRequest[]>;
  // Read every page and require a valid host merge time. GitLab can supply a squash commit.
  findMerged(branch: string, base: string): Promise<MergedRequest[]>;
  status(number: number, options?: ReadOptions): Promise<MergeRequestStatus>;
  // Pass the tested head so the host can refuse a merge after the branch moves.
  // Only GitLab can return a merge time here.
  merge(number: number, into: string, head?: string): Promise<{ merge_commit: string | null; merged_at?: string }>;
  deleteBranch(branch: string, options?: ReadOptions): Promise<'deleted' | 'gone'>;
  openRequests(): Promise<OpenRequest[]>;
  threads(number: number): Promise<ReviewThread[]>;
  threads(number: number, options: ReadOptions & { snapshot: true }): Promise<SnapshotRoot[]>;
}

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
  // A custom GitLab URL replaces the gitlab.com default. Only its host can receive the token.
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

export function forgeFor(origin: string | undefined, settings: ForgeSettings): Forge {
  const choice = chooseForge(origin, settings);
  if (!choice.ok) {
    throw new FactoryError(choice.code, `Merge requests are off for this workspace: ${choice.reason}.`);
  }
  return forgeOfChoice(choice);
}

// Pass a decoded project path. The forge encodes it for API requests.
export function forgeOfChoice(choice: Extract<ForgeChoice, { ok: true }>): Forge {
  if (choice.kind === 'github') {
    return githubForge(new HostClient(choice, 'GitHub'), choice.path);
  }
  return gitlabForge(new HostClient(choice, `GitLab ${hostnameOf(choice.host)}`), choice.path);
}

export const TOKEN_CHECK_TIMEOUT_MS = 10_000;

// Check the token using the HTTP status alone. Discard the response body.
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

  // The host may echo credentials. Redact full occurrences of the token in the excerpt.
  clean(text: string): string {
    const cut = text.replace(/\s+/g, ' ').trim().slice(0, MAX_HOST_MESSAGE);
    return this.#token === '' ? cut : cut.split(this.#token).join('[redacted]');
  }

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

  async request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<Reply> {
    const { reply, location } = await this.#send(method, path, body, signal);
    if (location !== undefined) {
      throw new FactoryError('mr_host_error', `${this.name} answered ${method} with a redirect (${reply.status}); it is not followed.`);
    }
    return reply;
  }

  // Return the URL for a separate download. Its signature must stay out of errors.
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

  // Both the request timeout and the caller's signal cover reading the body.
  // Only redirects set location. An empty string means the redirect gave no URL.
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
    } catch { // Invalid JSON. Use the response text as the message.
    }
    if (response.status === 401) {
      const said = this.hostMessage(data);
      throw new FactoryError('mr_auth_failed', `${this.name} refused the token in ${this.#tokenName} (401${said !== '' ? `: ${said}` : ''}). Check the token and its permissions.`);
    }
    const redirected = response.status >= 300 && response.status < 400;
    return { reply: { status: response.status, data }, location: redirected ? response.headers.get('location') ?? '' : undefined };
  }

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
export const accountId = (value: unknown): string | undefined =>
  (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) || (typeof value === 'string' && value !== '') ? String(value) : undefined;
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

function mergedEntry(client: HostClient, data: Json, key: 'number' | 'iid', urlKey: 'html_url' | 'web_url', commit: string | undefined): MergedRequest | undefined {
  const mergedAt = mergeTime(data.merged_at);
  if (mergedAt === undefined) {
    return undefined;
  }
  return { ...numbered(client, data, key, urlKey, 'merged'), merged_at: mergedAt, ...(commit !== undefined ? { merge_commit: commit } : {}) };
}

const latestMerged = (list: Array<MergedRequest | undefined>): MergedRequest[] =>
  list.filter((entry): entry is MergedRequest => entry !== undefined).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));

interface TargetedStatus {
  status: MergeRequestStatus;
  target: string | undefined;
}

// The target can change after the merge check.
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
      // A token without Checks read can still read the pull request.
      const runs = await client.request('GET', `${base}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`, undefined, signal).catch(() => undefined);
      summary = runs?.status === 200 ? checkSummary(asArray(asRecord(runs.data).check_runs), numberedPull.url) : undefined;
      // A failed compare can leave the behind count unknown.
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
        // Another client may have opened the pull request after our lookup.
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
      // GitHub decides whether checks and reviews block the merge.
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
      // Preserve slashes as ref path separators.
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

// A numeric source project ID must match the target. Missing or nonnumeric IDs pass this check.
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
      // GitLab takes the entire branch name as one path segment.
      const reply = await client.request('DELETE', `${project}/repository/branches/${encodeURIComponent(branch)}`, undefined, options?.signal);
      // GitLab also returns 404 for a missing project.
      if (reply.status === 404 && /branch not found/i.test(client.hostMessage(reply.data))) {
        return 'gone';
      }
      client.expect(reply, `delete the branch ${branch}`, 204);
      return 'deleted';
    },
  };
}
