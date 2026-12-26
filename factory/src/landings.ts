// Read merge marks from job logs and identify merge requests across runs and URL spellings.
import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import type { ForgeKind } from './forge.js';
import { type JobMr, sameMr } from './jobs.js';
import { linesWith } from './log-lines.js';
import { mergeTime } from './merge-time.js';
import { STATS_MAX_EVENTS_BYTES } from './stats.js';

export interface LandingMr {
  host: ForgeKind;
  number: number;
  url: string;
}

export interface Landing {
  ts: string;
  how: 'merge_request' | 'merged_on_target';
  merged_at: string | null;
  mr: LandingMr | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const timeOf = (value: unknown): string | null => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

export function landingMr(host: unknown, number: unknown, url: unknown): LandingMr | null {
  return (host === 'github' || host === 'gitlab') && typeof number === 'number' && Number.isSafeInteger(number) && number >= 1 && typeof url === 'string' && url !== ''
    ? { host, number, url } : null;
}

// An undated merge mark is distinct from an unrelated event.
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

const MARK_TYPES = ['merge_request', 'merged_on_target'];

// Scan only the size at open. Missing logs count as empty. Oversized logs are skipped.
// Open without following a final symlink or waiting for a FIFO writer.
export async function readLandings(path: string): Promise<{ status: 'read' | 'skipped' | 'unreadable'; landings: Landing[]; undated: boolean }> {
  const landings: Landing[] = [];
  let undated = false;
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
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
    for await (const line of linesWith(handle, info.size, MARK_TYPES)) {
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch { // A torn or invalid JSON line cannot mark a merge.
        continue;
      }
      const landing = readLanding(record);
      if (landing === 'undated') {
        undated = true;
      } else if (landing !== undefined) {
        landings.push(landing);
      }
    }
    return { status: 'read', landings, undated };
  } catch { // A failed log read discards any partial results.
    return { status: 'unreadable', landings: [], undated: false };
  } finally {
    await handle.close();
  }
}

// Supply dated marks in log order to break ties within a run.
export interface LandingRun {
  created_at: string;
  dir: string;
  landings: readonly Landing[];
}

// On equal event times, prefer the newest run, then the first directory name and log entry.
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

// Fall back to the same run's request only if the host, number and URL match.
// A missing state is allowed for callers that supply only the request identity and time.
export function landingMergeTime(landing: Pick<Landing, 'merged_at' | 'mr'>, mr: (Pick<JobMr, 'host' | 'number' | 'url'> & { merged_at?: unknown; state?: unknown }) | null): string | null {
  if (landing.merged_at !== null) {
    return landing.merged_at;
  }
  if (mr === null || landing.mr === null || (mr.state !== undefined && mr.state !== 'merged') || !sameMr(mr, landing.mr)) {
    return null;
  }
  return mergeTime(mr.merged_at) ?? null;
}

// Equal requests share a key even if their normalized URLs have different schemes.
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

// Check raw path segments before URL parsing can erase dot segments or normalize separators.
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
    } catch { // An invalid escape gives the URL no identity.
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
  // Allow plain HTTP on loopback for local GitLab test servers.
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

// Try both schemes because a port can be the default in one and explicit in the other.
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

export function landingIdentity(mr: LandingMr | null): MrIdentity | undefined {
  const found = mr === null ? undefined : mrIdentity(mr.url);
  return found !== undefined && found.kind === mr!.host && found.number === mr!.number ? found : undefined;
}

// Only an HTTP(S) origin specifies the web port. Compare other origins by hostname.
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

// Decode URL paths by segment. An scp-like origin supplies a literal path.
export function originProject(origin: { path: string }, url: string): string | undefined {
  return /^(?:https?|ssh|git):\/\//i.test(url) ? decodedPath(origin.path) : origin.path;
}

function decodedPath(path: string): string | undefined {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch { // An invalid escape gives the origin no project.
      return undefined;
    }
    if (decoded.includes('/') || decoded.includes('\\')) {
      return undefined;
    }
    segments.push(decoded);
  }
  return segments.join('/');
}
