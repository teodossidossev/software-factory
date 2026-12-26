// Reads a project's open merge requests and review threads from GitHub or GitLab.
// A snapshot fails on malformed data that could make a published root disappear from the count.
// Comment bodies are host data. Keep them out of logs and snapshots.
import type { Config } from './config.js';
import { FactoryError } from './errors.js';
import { accountId, asArray, asRecord, type Forge, forgeFor, type HostClient, type ReadOptions, type SnapshotRoot, str } from './forge.js';
import { isBotComment } from './mr-overview.js';
import { originUrl } from './mr.js';
import type { Workspace } from './registry.js';

const OPEN_REQUESTS_LIMIT = 50;
const PAGE_SIZE = 100;

export interface OpenRequest {
  number: number;
  title: string;
  author: string;
  source: string;
  target: string;
  url: string;
  updated_at: string;
  draft: boolean;
}

// SonarQube verdicts count as bot comments whoever posts them.
export interface ReviewComment {
  author: string;
  body: string;
  created_at: string;
  bot: boolean;
}

// GitHub has no resolution status. GitLab has one only for discussions with resolvable notes.
export interface ReviewThread {
  id: string;
  resolved: boolean | null;
  path: string | null;
  line: number | null;
  comments: ReviewComment[];
}

export type ForgeReads = Pick<Forge, 'openRequests' | 'threads'>;

type Json = Record<string, unknown>;
const lineOf = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);
const idOf = (value: unknown): string | undefined => (typeof value === 'number' || (typeof value === 'string' && value !== '') ? String(value) : undefined);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const userOf = (value: unknown, key: 'login' | 'username'): string => str(asRecord(value)[key]) ?? 'unknown';

// Exclude forks so a review job cannot push to a same-named branch in the origin project.
function githubSameRepo(entry: Json): boolean {
  const head = asRecord(asRecord(entry.head).repo);
  const base = asRecord(asRecord(entry.base).repo);
  return typeof head.full_name === 'string' && head.full_name !== '' && head.full_name === base.full_name;
}

function gitlabSameProject(entry: Json): boolean {
  return typeof entry.source_project_id === 'number' && typeof entry.target_project_id === 'number' && entry.source_project_id === entry.target_project_id;
}

function openRequestsOf(client: HostClient, entries: Json[], map: (entry: Json) => Omit<OpenRequest, 'number'> & { number: unknown }): OpenRequest[] {
  const requests = entries.map((entry) => {
    const { number, ...request } = map(entry);
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || request.url === '') {
      throw new FactoryError('mr_host_error', `${client.name} answered without the merge request's number or URL.`);
    }
    return { number, ...request };
  });
  return requests.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, OPEN_REQUESTS_LIMIT);
}

// Read through the last page. A page limit could silently drop comments from a snapshot.
// Use strict when a malformed page must fail instead of being treated as an empty list.
export async function allPages(client: HostClient, path: string, what: string, { signal, strict = false }: ReadOptions & { strict?: boolean } = {}): Promise<Json[]> {
  const entries: Json[] = [];
  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const data = client.expect(await client.request('GET', `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`, undefined, signal), what, 200);
    if (strict && (!Array.isArray(data) || data.some((entry) => entry === null || typeof entry !== 'object' || Array.isArray(entry)))) {
      throw new FactoryError('mr_host_error', `${client.name} answered a page that is not a list of entries when asked to ${what}.`);
    }
    const batch = asArray(data);
    entries.push(...batch);
    if (batch.length < PAGE_SIZE) {
      break;
    }
  }
  return entries;
}

const oldestFirst = (threads: ReviewThread[]): ReviewThread[] =>
  threads.filter((thread) => thread.comments.length > 0).sort((a, b) => a.comments[0]!.created_at.localeCompare(b.comments[0]!.created_at));

export function githubReads(client: HostClient, base: string): ForgeReads {
  const comment = (entry: Json, time: unknown = entry.created_at): ReviewComment => {
    const author = userOf(entry.user, 'login');
    const body = text(entry.body);
    return { author, body, created_at: text(time), bot: isBotComment(author, asRecord(entry.user).type === 'Bot', body) };
  };
  return {
    async openRequests() {
      const query = new URLSearchParams({ state: 'open', sort: 'updated', direction: 'desc', per_page: String(OPEN_REQUESTS_LIMIT) });
      const entries = asArray(client.expect(await client.request('GET', `${base}/pulls?${query}`), 'list the pull requests', 200)).filter(githubSameRepo);
      return openRequestsOf(client, entries, (entry) => ({
        number: entry.number, title: text(entry.title), author: userOf(entry.user, 'login'), source: text(asRecord(entry.head).ref),
        target: text(asRecord(entry.base).ref), url: text(entry.html_url), updated_at: text(entry.updated_at), draft: entry.draft === true,
      }));
    },
    threads: withSnapshot(async (number) => {
      const pull = `${base}/pulls/${number}`;
      const reviewComments = await allPages(client, `${pull}/comments`, `read the review comments of pull request #${number}`);
      const issueComments = await allPages(client, `${base}/issues/${number}/comments`, `read the comments of pull request #${number}`);
      const reviews = await allPages(client, `${pull}/reviews`, `read the reviews of pull request #${number}`);
      const byId = new Map(reviewComments.flatMap((entry) => {
        const id = idOf(entry.id);
        return id !== undefined ? [[id, entry] as const] : [];
      }));
      const rootOf = (entry: Json): Json => {
        let current = entry;
        for (let hops = 0; hops < byId.size; hops += 1) {
          const parent = idOf(current.in_reply_to_id);
          const next = parent === undefined ? undefined : byId.get(parent);
          if (next === undefined || next === current) {
            break;
          }
          current = next;
        }
        return current;
      };
      const diffThreads = new Map<Json, ReviewThread>();
      for (const entry of reviewComments) {
        const root = rootOf(entry);
        let thread = diffThreads.get(root);
        if (thread === undefined) {
          thread = { id: `comment-${idOf(root.id) ?? diffThreads.size}`, resolved: null, path: str(root.path) ?? null, line: lineOf(root.line) ?? lineOf(root.original_line), comments: [] };
          diffThreads.set(root, thread);
        }
        thread.comments.push(comment(entry));
      }
      const general = (id: string, entry: Json, time?: unknown): ReviewThread => ({ id, resolved: null, path: null, line: null, comments: [comment(entry, time)] });
      return oldestFirst([
        ...[...diffThreads.values()].map((thread) => ({ ...thread, comments: [...thread.comments].sort((a, b) => a.created_at.localeCompare(b.created_at)) })),
        ...issueComments.map((entry, index) => general(`issue-comment-${idOf(entry.id) ?? index}`, entry)),
        ...reviews.filter((entry) => entry.state !== 'PENDING' && text(entry.body).trim() !== '').map((entry, index) => general(`review-${idOf(entry.id) ?? index}`, entry, entry.submitted_at)),
      ]);
    }, (number, signal) => githubSnapshot(client, base, number, signal)),
  };
}

export function gitlabReads(client: HostClient, project: string): ForgeReads {
  return {
    async openRequests() {
      const query = new URLSearchParams({ state: 'opened', order_by: 'updated_at', per_page: String(OPEN_REQUESTS_LIMIT) });
      const entries = asArray(client.expect(await client.request('GET', `${project}/merge_requests?${query}`), 'list the merge requests', 200)).filter(gitlabSameProject);
      return openRequestsOf(client, entries, (entry) => ({
        number: entry.iid, title: text(entry.title), author: userOf(entry.author, 'username'), source: text(entry.source_branch),
        target: text(entry.target_branch), url: text(entry.web_url), updated_at: text(entry.updated_at), draft: entry.draft === true || entry.work_in_progress === true,
      }));
    },
    threads: withSnapshot(async (number) => {
      const discussions = await allPages(client, `${project}/merge_requests/${number}/discussions`, `read the discussions of merge request !${number}`);
      return oldestFirst(discussions.map((discussion, index) => {
        const notes = asArray(discussion.notes).filter((note) => note.system !== true);
        const placed = notes.find((note) => str(asRecord(note.position).new_path) !== undefined || str(asRecord(note.position).old_path) !== undefined);
        const position = asRecord(placed?.position);
        const resolvable = notes.find((note) => note.resolvable === true);
        const path = str(position.new_path) ?? str(position.old_path) ?? null;
        return {
          id: idOf(discussion.id) ?? String(index),
          resolved: resolvable === undefined ? null : resolvable.resolved === true,
          path,
          line: path === null ? null : lineOf(position.new_line) ?? lineOf(position.old_line),
          comments: notes.map((note) => {
            const author = userOf(note.author, 'username');
            const body = text(note.body);
            return { author, body, created_at: text(note.created_at), bot: isBotComment(author, asRecord(note.author).bot === true, body) };
          }),
        };
      }));
    }, (number, signal) => gitlabSnapshot(client, project, number, signal)),
  };
}

function withSnapshot(threads: (number: number) => Promise<ReviewThread[]>, snapshot: (number: number, signal: AbortSignal | undefined) => Promise<SnapshotRoot[]>): Forge['threads'] {
  return ((number: number, options?: ReadOptions & { snapshot?: true }) => (options?.snapshot === true ? snapshot(number, options.signal) : threads(number))) as Forge['threads'];
}

const HUMAN_TYPES: ReadonlySet<string> = new Set(['User', 'Organization', 'Mannequin']);
const SUBMITTED_STATES: ReadonlySet<string> = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']);

const timeOf = (value: unknown): string | undefined => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined);

// An undefined flag means the host did not give enough information to classify the author.
function snapshotRoot(client: HostClient, what: string, id: string | undefined, user: unknown, nameKey: 'login' | 'username', time: unknown, body: unknown, flagged: boolean | undefined): SnapshotRoot {
  const author = asRecord(user);
  const authorId = accountId(author.id);
  const name = str(author[nameKey]);
  const createdAt = timeOf(time);
  if (id === undefined || authorId === undefined || name === undefined || createdAt === undefined || typeof body !== 'string') {
    throw new FactoryError('mr_host_error', `${client.name} answered ${what} without the id, author, time or body of a comment.`);
  }
  if (flagged === undefined) {
    throw new FactoryError('mr_host_error', `${client.name} answered ${what} with a comment whose author it does not tell a bot or not.`);
  }
  return { id, author_id: authorId, created_at: createdAt, bot: isBotComment(name, flagged, body) };
}

async function githubSnapshot(client: HostClient, base: string, number: number, signal: AbortSignal | undefined): Promise<SnapshotRoot[]> {
  const pull = `${base}/pulls/${number}`;
  const what = `the comments of pull request #${number}`;
  const read = (path: string, kind: string): Promise<Json[]> => allPages(client, path, `read the ${kind} of pull request #${number}`, { signal, strict: true });
  const diff = await read(`${pull}/comments`, 'review comments');
  const conversation = await read(`${base}/issues/${number}/comments`, 'comments');
  const reviews = await read(`${pull}/reviews`, 'reviews');
  const malformed = (why: string): FactoryError => new FactoryError('mr_host_error', `${client.name} answered ${what} with ${why}.`);
  const typeOf = (user: unknown): boolean | undefined => {
    const type = asRecord(user).type;
    return type === 'Bot' ? true : typeof type === 'string' && HUMAN_TYPES.has(type) ? false : undefined;
  };
  const roots: SnapshotRoot[] = [];
  const pending = new Set<string>();
  const submitted = new Set<string>();
  for (const review of reviews) {
    const id = idOf(review.id);
    const state = review.state;
    if (id === undefined || state === undefined || state === null) {
      throw malformed('a review without its id or state');
    }
    if (state === 'PENDING') {
      pending.add(id);
      continue;
    }
    if (typeof state !== 'string' || !SUBMITTED_STATES.has(state)) {
      throw malformed('a review of a state it does not name');
    }
    submitted.add(id);
    const body = review.body ?? '';
    if (typeof body === 'string' && body.trim() === '') {
      continue;
    }
    roots.push(snapshotRoot(client, what, `review-${id}`, review.user, 'login', review.submitted_at, body, typeOf(review.user)));
  }
  const byId = new Map<string, Json>();
  for (const entry of diff) {
    const id = idOf(entry.id);
    if (id === undefined || byId.has(id)) {
      throw malformed('a review comment without an id of its own');
    }
    byId.set(id, entry);
  }
  for (const [id, entry] of byId) {
    if (entry.in_reply_to_id !== undefined && entry.in_reply_to_id !== null) {
      // A broken reply chain makes it impossible to identify the thread's root.
      const seen = new Set([id]);
      let current = entry;
      while (current.in_reply_to_id !== undefined && current.in_reply_to_id !== null) {
        const parent = idOf(current.in_reply_to_id);
        const next = parent === undefined ? undefined : byId.get(parent);
        if (next === undefined) {
          throw malformed('a reply to a comment it does not list');
        }
        if (seen.has(parent!)) {
          throw malformed('replies that answer each other in a loop');
        }
        seen.add(parent!);
        current = next;
      }
      continue;
    }
    // A null review ID means the comment was published on its own.
    // A missing or unlisted review ID leaves it unclear whether the comment is a draft.
    if (entry.pull_request_review_id !== null) {
      const review = idOf(entry.pull_request_review_id);
      if (review === undefined) {
        throw malformed('a review comment without its review id');
      }
      if (pending.has(review)) {
        continue;
      }
      if (!submitted.has(review)) {
        throw malformed('a review comment of a review it does not list');
      }
    }
    roots.push(snapshotRoot(client, what, `diff-${id}`, entry.user, 'login', entry.created_at, entry.body, typeOf(entry.user)));
  }
  for (const entry of conversation) {
    const id = idOf(entry.id);
    roots.push(snapshotRoot(client, what, id === undefined ? undefined : `conversation-${id}`, entry.user, 'login', entry.created_at, entry.body, typeOf(entry.user)));
  }
  return roots;
}

async function gitlabSnapshot(client: HostClient, project: string, number: number, signal: AbortSignal | undefined): Promise<SnapshotRoot[]> {
  const what = `the discussions of merge request !${number}`;
  const discussions = await allPages(client, `${project}/merge_requests/${number}/discussions`, `read ${what}`, { signal, strict: true });
  const roots: SnapshotRoot[] = [];
  for (const discussion of discussions) {
    const notes = discussion.notes;
    const first: unknown = Array.isArray(notes) ? notes[0] : undefined;
    if (first === null || typeof first !== 'object' || Array.isArray(first) || typeof (first as Json).system !== 'boolean') {
      throw new FactoryError('mr_host_error', `${client.name} answered ${what} with a discussion without its first note.`);
    }
    const note = first as Json;
    // GitLab can omit draft on published notes. Validate any draft flag even on system notes.
    if (note.draft !== undefined && typeof note.draft !== 'boolean') {
      throw new FactoryError('mr_host_error', `${client.name} answered ${what} with a note it does not tell a draft or not.`);
    }
    if (note.system === true || note.draft === true) {
      continue;
    }
    // GitLab can omit bot. In that case, classify by the author name and comment body.
    const flag = asRecord(note.author).bot;
    roots.push(snapshotRoot(client, what, idOf(note.id), note.author, 'username', note.created_at, note.body, flag === undefined ? false : typeof flag === 'boolean' ? flag : undefined));
  }
  return roots;
}

export async function workspaceForge(config: Config, resolve: (name: string) => Promise<Workspace>, workspaceName: string): Promise<Forge> {
  const checkout = (await resolve(workspaceName)).workCheckout;
  return forgeFor(await originUrl(checkout), config.forge);
}
