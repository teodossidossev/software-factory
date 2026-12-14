// The landings of a run and of a Task, as the archive's findings record, the bug links and the Goals
// page read them, and the canonical identity of a merge request.
//
// A landing mark is an event of a job's events.jsonl: a merge_request event with mr_state merged
// (its host, number and url name the merge request) or a merged_on_target event (its mr_host, mr and
// mr_url). A mark whose ts is no time is undated. A Task's first landing is the earliest dated mark
// of its runs by the mark's ts; on a tie, the run created last wins, then the first directory name,
// then the first mark of the log. The host's merge time of a landing is the mark's valid merged_at
// (src/merge-time.ts), else that of the same run's merged merge request in job.json when it is the
// one the mark names (host, number and URL).
//
// A merge request's canonical identity: the forge kind, the lowercase host with a port that is not
// the scheme's default, the project path and the number, a positive safe integer. GitHub:
// https://github.com/<owner>/<repo>/pull/<n>, its path lowercased; GitLab: https://<host>/<group
// [/subgroup]>/<repo>/-/merge_requests/<iid> (http on loopback too, for the tests' fake GitLab),
// its case kept. A query, a fragment and a trailing slash are ignored; credentials, a raw or encoded
// . or .. segment and an encoded / or \ are refused before anything is normalized, and the
// segments are then decoded.
import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import type { ForgeKind } from './forge.js';
import { type JobMr, sameMr } from './jobs.js';
import { mergeTime } from './merge-time.js';
import { STATS_MAX_EVENTS_BYTES } from './stats.js';

// A merge request a landing names: its host, number and URL.
export interface LandingMr {
  host: ForgeKind;
  number: number;
  url: string;
}

// One dated landing mark: its time, its kind, the host's merge time it holds (valid only, else null)
// and the merge request it names (null when any of the three fields is missing or malformed).
export interface Landing {
  ts: string;
  how: 'merge_request' | 'merged_on_target';
  merged_at: string | null;
  mr: LandingMr | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const timeOf = (value: unknown): string | null => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

// A record's host, number and URL fields as the merge request they name; null when any is malformed.
export function landingMr(host: unknown, number: unknown, url: unknown): LandingMr | null {
  return (host === 'github' || host === 'gitlab') && typeof number === 'number' && Number.isSafeInteger(number) && number >= 1 && typeof url === 'string' && url !== ''
    ? { host, number, url } : null;
}

// One event record as a landing: the dated mark, 'undated' for a mark without a readable ts, or
// undefined for any other record.
export function readLanding(record: unknown): Landing | 'undated' | undefined {
  if (!isObject(record) || (record.type !== 'merge_request' && record.type !== 'merged_on_target')) {
    return undefined;
  }
  if (record.type === 'merge_request' && record.mr_state !== 'merged') {
    return undefined;
  }
  const ts = timeOf(record.ts);
  if (ts === null) {
    return 'undated';
  }
  const mr = record.type === 'merge_request' ? landingMr(record.host, record.number, record.url) : landingMr(record.mr_host, record.mr, record.mr_url);
  return { ts, how: record.type, merged_at: mergeTime(record.merged_at) ?? null, mr };
}

// A line that can hold a landing mark: its type, merge_request or merged_on_target, is written out,
// or spelled with a \u escape (JSON's only other way to write a letter). No other line is parsed.
const MAYBE_MARK = /merge|\\u/;

// A log up to this size is read whole (wholeLines); a larger one line by line, so the scans that read
// many logs at once hold little of them.
const WHOLE_READ_BYTES = 4 * 1024 * 1024;

// The lines of the first size bytes of an open file, split as a line reader splits them (\r\n, \n or \r).
async function wholeLines(handle: FileHandle, size: number): Promise<string[]> {
  const bytes = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await handle.read(bytes, filled, size - filled, filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return bytes.toString('utf8', 0, filled).split(/\r\n|\n|\r/);
}

// The landing marks of an event log, in the log's order: read up to the size it had when opened
// (whole up to WHOLE_READ_BYTES, else line by line), every line that can hold a mark parsed (a mark written with spaces in its JSON is one too), without following a symbolic
// link; skipped over the Stats page's STATS_MAX_EVENTS_BYTES, unreadable when it is not a regular
// file or a read fails. A missing log has none. undated: a mark without a readable time was seen.
export async function readLandings(path: string): Promise<{ status: 'read' | 'skipped' | 'unreadable'; landings: Landing[]; undated: boolean }> {
  const landings: Landing[] = [];
  let undated = false;
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'read' : 'unreadable', landings, undated };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return { status: 'unreadable', landings: [], undated: false };
    }
    if (info.size > STATS_MAX_EVENTS_BYTES) {
      return { status: 'skipped', landings: [], undated: false };
    }
    const lines = info.size <= WHOLE_READ_BYTES ? await wholeLines(handle, info.size) : handle.readLines({ start: 0, end: info.size - 1, autoClose: false });
    for await (const line of lines) {
      if (MAYBE_MARK.test(line)) {
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch { // a torn line, or one of no JSON, is no landing
          continue;
        }
        const landing = readLanding(record);
        if (landing === 'undated') {
          undated = true;
        } else if (landing !== undefined) {
          landings.push(landing);
        }
      }
    }
    return { status: 'read', landings, undated };
  } catch { // a read that failed part way: unreadable, its marks dropped
    return { status: 'unreadable', landings: [], undated: false };
  } finally {
    await handle.close();
  }
}

// What firstLanding needs of a run: its creation time, its directory's name and its dated marks in
// the log's order.
export interface LandingRun {
  created_at: string;
  dir: string;
  landings: readonly Landing[];
}

// The Task's first landing among its runs (see the top of the file), or undefined without a dated mark.
export function firstLanding<R extends LandingRun>(runs: readonly R[]): { run: R; landing: Landing } | undefined {
  let found: { run: R; landing: Landing } | undefined;
  for (const run of runs) {
    for (const landing of run.landings) {
      if (found === undefined || before(run, landing, found.run, found.landing)) {
        found = { run, landing };
      }
    }
  }
  return found;
}

// Whether a mark comes before another: earlier ts, then the newer run, then the first directory
// name; marks of one run keep the log's order (the first seen stays).
function before(run: LandingRun, landing: Landing, otherRun: LandingRun, other: Landing): boolean {
  const time = Date.parse(landing.ts) - Date.parse(other.ts);
  if (time !== 0) {
    return time < 0;
  }
  if (run === otherRun) {
    return false;
  }
  const created = Date.parse(run.created_at) - Date.parse(otherRun.created_at);
  if (Number.isFinite(created) && created !== 0) {
    return created > 0;
  }
  return run.dir < otherRun.dir;
}

// The host's merge time of a landing: the mark's own, else that of the same run's merged merge
// request (job.json) when the mark names it; null when unknown.
export function landingMergeTime(landing: Pick<Landing, 'merged_at' | 'mr'>, mr: (Pick<JobMr, 'host' | 'number' | 'url'> & { merged_at?: unknown; state?: unknown }) | null): string | null {
  if (landing.merged_at !== null) {
    return landing.merged_at;
  }
  if (mr === null || landing.mr === null || (mr.state !== undefined && mr.state !== 'merged') || !sameMr(mr, landing.mr)) {
    return null;
  }
  return mergeTime(mr.merged_at) ?? null;
}

// A merge request's canonical identity; key is the one string two equal identities share, url its
// normalized page.
export interface MrIdentity {
  kind: ForgeKind;
  host: string;
  project: string;
  number: number;
  key: string;
  url: string;
}

const GITHUB_HOST = 'github.com';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const URL_SHAPE = /^(https?):\/\/([^/?#]*)([^?#]*)(?:\?[^#]*)?(?:#.*)?$/;
const NUMBER = /^[1-9]\d*$/;

const keyOf = (kind: ForgeKind, host: string, project: string, number: number): string => `${kind}:${host}/${project}#${number}`;

// A merge request URL's identity, or undefined when it is none (see the top of the file).
export function mrIdentity(raw: string): MrIdentity | undefined {
  const shape = URL_SHAPE.exec(raw);
  if (shape === null) {
    return undefined;
  }
  const [, scheme, authority, rawPath] = shape as unknown as [string, string, string, string];
  if (authority.includes('@') || authority === '' || /[\\\s]/.test(raw)) {
    return undefined;
  }
  const rawSegments = rawPath.replace(/\/$/, '').split('/').slice(1);
  if (rawPath === '' || rawSegments.length === 0) {
    return undefined;
  }
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '' || /%2f|%5c/i.test(segment)) {
      return undefined;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch { // a malformed escape: no identity
      return undefined;
    }
    if (segment === '.' || segment === '..' || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || /[\u0000-\u001f\u007f]/.test(decoded)) {
      return undefined;
    }
    segments.push(decoded);
  }
  const url = URL.parse(`${scheme}://${authority}/`);
  if (url === null || url.hostname === '') {
    return undefined;
  }
  const host = url.host.toLowerCase();
  if (url.hostname.toLowerCase() === GITHUB_HOST) {
    const [owner, repo, word, number] = segments;
    if (scheme !== 'https' || host !== GITHUB_HOST || segments.length !== 4 || word !== 'pull' || !NUMBER.test(number!)) {
      return undefined;
    }
    return identity('github', host, `${owner}/${repo}`.toLowerCase(), Number(number), 'https');
  }
  if (scheme !== 'https' && !LOOPBACK.has(url.hostname.toLowerCase())) {
    return undefined;
  }
  const dash = segments.indexOf('-');
  if (dash < 2 || segments.length !== dash + 3 || segments[dash + 1] !== 'merge_requests' || !NUMBER.test(segments[dash + 2]!) || segments.slice(0, dash).includes('-')) {
    return undefined;
  }
  return identity('gitlab', host, segments.slice(0, dash).join('/'), Number(segments[dash + 2]), scheme);
}

function identity(kind: ForgeKind, host: string, project: string, number: number, scheme: string): MrIdentity | undefined {
  if (!Number.isSafeInteger(number)) {
    return undefined;
  }
  const path = project.split('/').map(encodeURIComponent).join('/');
  const url = kind === 'github' ? `https://${host}/${path}/pull/${number}` : `${scheme}://${host}/${path}/-/merge_requests/${number}`;
  return { kind, host, project, number, key: keyOf(kind, host, project, number), url };
}

const KEY_SHAPE = /^(github|gitlab):([^/\s]+)\/(.+)#([1-9]\d*)$/;

// Whether a string is a canonical key (keyOf): one that mrIdentity gives back unchanged for its
// merge request's URL over https or over http (a GitHub project lowercased, no . or .. segment, a
// safe number). Both schemes, as mrIdentity accepts both: each drops only its own default port, so
// a loopback http key keeps a :443 (127.0.0.1:443) and an https key a :80.
export function isMrKey(key: string): boolean {
  const shape = KEY_SHAPE.exec(key);
  if (shape === null) {
    return false;
  }
  const [, kind, host, project, number] = shape as unknown as [string, ForgeKind, string, string, string];
  return ['https', 'http'].some((scheme) => {
    const url = identity(kind, host, project, Number(number), scheme)?.url;
    return url !== undefined && mrIdentity(url)?.key === key;
  });
}

// The identity of a landing's merge request: its URL's, when the URL's kind and number are the
// record's; undefined when it names none or the two disagree.
export function landingIdentity(mr: LandingMr | null): MrIdentity | undefined {
  const found = mr === null ? undefined : mrIdentity(mr.url);
  return found !== undefined && found.kind === mr!.host && found.number === mr!.number ? found : undefined;
}

// Whether an identity is of the project of an origin (chooseForge's kind, host and path of the
// origin URL url): same kind, host and project (GitHub's case aside). The host, case aside: an
// http(s) origin names its web host with its port when that is not the scheme's default, so the
// two match exactly; an ssh, git or scp-like origin names no web port, so its host name matches the
// identity's whatever the identity's port. The project, compared decoded like the identity's: a
// URL origin's path keeps its escapes (my%20app), so each segment is decoded, and a segment that
// does not decode or decodes to a separator matches nothing; a scp-like origin's path is raw.
export function ofProject(found: Pick<MrIdentity, 'kind' | 'host' | 'project'>, origin: { kind: ForgeKind; host: string; path: string }, url: string): boolean {
  const path = originProject(origin, url);
  if (path === undefined) {
    return false;
  }
  const project = origin.kind === 'github' ? path.toLowerCase() : path;
  const host = origin.host.toLowerCase();
  const sameHost = /^https?:\/\//i.test(url) ? found.host === host : found.host.replace(/:\d+$/, '') === host.replace(/:\d+$/, '');
  return found.kind === origin.kind && sameHost && found.project === project;
}

// The project path of an origin (chooseForge's path of the origin URL url), decoded: a URL origin's
// segments decoded (decodedPath), a scp-like origin's path as it is; undefined when a URL origin's
// path does not decode.
export function originProject(origin: { path: string }, url: string): string | undefined {
  return /^(?:https?|ssh|git):\/\//i.test(url) ? decodedPath(origin.path) : origin.path;
}

// A URL path's segments decoded and joined by slashes; undefined when a segment holds a malformed
// escape or decodes to a slash or a backslash.
function decodedPath(path: string): string | undefined {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch { // a malformed escape: no project
      return undefined;
    }
    if (decoded.includes('/') || decoded.includes('\\')) {
      return undefined;
    }
    segments.push(decoded);
  }
  return segments.join('/');
}
