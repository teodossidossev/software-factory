// The reads of a project's merge requests on its Git host: the open merge requests of the origin's
// project (from its own branches, never a fork's) and the review threads of one of them, for GitHub (REST v3) and GitLab (REST v4). Every
// request is a GET through the host's client of src/forge.ts (its token only to its own host, no
// redirect followed, failures as its FactoryErrors); nothing is written to the host. Comment bodies
// are returned as the host gives them: they are data, never logged here. Each comment says whether
// it is a bot's (GitHub's user.type, GitLab's author.bot when the host sends it, and the rules of
// src/mr-overview.ts).
//
// The snapshot read (threads with snapshot, for src/mr-findings.ts) gives the published root
// comments, text-free, every page read strictly. GitHub: each diff comment that answers none (its
// replies followed to their root: one whose root is not in the list, or a loop, fails the read),
// each conversation comment and each submitted review with a body (an approval's too), ids
// namespaced diff-, conversation- and review-; a pending review and its inline comments are left
// out, and so is a review without a body (an approval alone). GitLab: each published discussion's
// first note as the host lists it, its id the note's; a system note (an approval among them) or a
// draft note is left out. A root without its id, its author's account id and name, a valid time,
// its body, (GitHub) its author's type as GitHub names it (Bot, or User, Organization or
// Mannequin) or, for a diff root, a review that is null or a listed review's, or (GitLab) an
// author.bot that is there but no boolean, fails the read; so does (GitHub) a review whose state
// is not PENDING or a submitted one's (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED), or
// (GitLab) a first note whose draft is there but no boolean, a system note's too. A GitLab author
// without bot is classified by the name rules alone; a first note without draft is published.
import type { Config } from './config.js';
import { FactoryError } from './errors.js';
import { accountId, asArray, asRecord, type Forge, forgeFor, type HostClient, type ReadOptions, type SnapshotRoot, str } from './forge.js';
import { isBotComment } from './mr-overview.js';
import { originUrl } from './mr.js';
import type { Workspace } from './registry.js';

// The most open merge requests a list returns, newest update first.
const OPEN_REQUESTS_LIMIT = 50;
// The page size of a paged read.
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

// bot: a bot's comment or SonarQube's (src/mr-overview.ts isBotComment).
export interface ReviewComment {
  author: string;
  body: string;
  created_at: string;
  bot: boolean;
}

// path and line are null for a general comment; resolved is null where the host has no such
// notion (GitHub), and for a GitLab discussion without a resolvable note.
export interface ReviewThread {
  id: string;
  resolved: boolean | null;
  path: string | null;
  line: number | null;
  comments: ReviewComment[];
}

// The reads Forge offers, per host.
export type ForgeReads = Pick<Forge, 'openRequests' | 'threads'>;

type Json = Record<string, unknown>;
const lineOf = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);
const idOf = (value: unknown): string | undefined => (typeof value === 'number' || (typeof value === 'string' && value !== '') ? String(value) : undefined);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const userOf = (value: unknown, key: 'login' | 'username'): string => str(asRecord(value)[key]) ?? 'unknown';

// A same-project request, the only kind a review job may come from: a fork's request of a branch
// named like one of the project's would otherwise make that job push onto the project's branch.
// GitHub: head.repo is present and its full_name is the base repository's; GitLab: both project ids
// are numbers and equal. A request without these fields is dropped.
function githubSameRepo(entry: Json): boolean {
  const head = asRecord(asRecord(entry.head).repo);
  const base = asRecord(asRecord(entry.base).repo);
  return typeof head.full_name === 'string' && head.full_name !== '' && head.full_name === base.full_name;
}

function gitlabSameProject(entry: Json): boolean {
  return typeof entry.source_project_id === 'number' && typeof entry.target_project_id === 'number' && entry.source_project_id === entry.target_project_id;
}

// The open merge requests, newest update first, at most OPEN_REQUESTS_LIMIT; an entry without its
// number or URL is mr_host_error, as in src/forge.ts.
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

// Every page of a list (page=1, 2, ...) until a page holds fewer than PAGE_SIZE entries: no page
// limit, so nothing is cut off silently. signal ends every request of the read (ReadOptions);
// strict: a page that is not a list of objects is mr_host_error, where otherwise it reads as empty
// and its entries that are not objects as empty ones.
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

// The threads, oldest first: by their first comment's time, in the host's order on a tie.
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
      // A reply joins the thread of the comment it answers (followed to the thread's first comment).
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
        // A pending review (the token owner's draft, not submitted) is no comment yet.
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

// Forge.threads of one host: its review threads, or with snapshot its root comments.
function withSnapshot(threads: (number: number) => Promise<ReviewThread[]>, snapshot: (number: number, signal: AbortSignal | undefined) => Promise<SnapshotRoot[]>): Forge['threads'] {
  return ((number: number, options?: ReadOptions & { snapshot?: true }) => (options?.snapshot === true ? snapshot(number, options.signal) : threads(number))) as Forge['threads'];
}

// GitHub's account types of no bot (Bot is the bot's), and the states of a submitted review
// (PENDING is the unsubmitted one's): any other value fails the snapshot read.
const HUMAN_TYPES: ReadonlySet<string> = new Set(['User', 'Organization', 'Mannequin']);
const SUBMITTED_STATES: ReadonlySet<string> = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']);

const timeOf = (value: unknown): string | undefined => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined);

// One root of the snapshot from its entry: refused (mr_host_error) without its id, its author's
// account id and name, a valid time or its body, or without the host's flag (flagged undefined:
// the author cannot be told a bot or not); bot by isBotComment with that flag.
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

// GitHub's snapshot (see the top of the file).
async function githubSnapshot(client: HostClient, base: string, number: number, signal: AbortSignal | undefined): Promise<SnapshotRoot[]> {
  const pull = `${base}/pulls/${number}`;
  const what = `the comments of pull request #${number}`;
  const read = (path: string, kind: string): Promise<Json[]> => allPages(client, path, `read the ${kind} of pull request #${number}`, { signal, strict: true });
  const diff = await read(`${pull}/comments`, 'review comments');
  const conversation = await read(`${base}/issues/${number}/comments`, 'comments');
  const reviews = await read(`${pull}/reviews`, 'reviews');
  const malformed = (why: string): FactoryError => new FactoryError('mr_host_error', `${client.name} answered ${what} with ${why}.`);
  // A bot or not by its account type; undefined (the root fails the read) for a type GitHub does
  // not name.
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
      // A reply: its chain must reach a root in the list, without a loop.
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
    // Its review tells a published root from a pending review's: null (a comment of no review) is
    // published; an id must be a listed review's, else whether it is pending cannot be told.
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

// GitLab's snapshot (see the top of the file).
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
    // A published note may leave draft out; there but not a boolean, the read fails before the
    // note is told published or not.
    if (note.draft !== undefined && typeof note.draft !== 'boolean') {
      throw new FactoryError('mr_host_error', `${client.name} answered ${what} with a note it does not tell a draft or not.`);
    }
    if (note.system === true || note.draft === true) {
      continue;
    }
    // GitLab's note author (UserBasic) does not always carry bot: absent, the name rules alone
    // decide; there but not a boolean, the root fails the read.
    const flag = asRecord(note.author).bot;
    roots.push(snapshotRoot(client, what, idOf(note.id), note.author, 'username', note.created_at, note.body, flag === undefined ? false : typeof flag === 'boolean' ? flag : undefined));
  }
  return roots;
}

// The Forge of a registered workspace's origin: its work checkout's origin URL, the host chosen
// from it. mr_host_unsupported or mr_token_missing when the merge request actions are off.
export async function workspaceForge(config: Config, resolve: (name: string) => Promise<Workspace>, workspaceName: string): Promise<Forge> {
  const checkout = (await resolve(workspaceName)).workCheckout;
  return forgeFor(await originUrl(checkout), config.forge);
}
