// The Board's latest landed run per Task, from current and archived job directories.
// A dated or undated landing mark in events.jsonl counts. Recent listings skip logs last
// modified before the window, with CLOCK_MS of slack, because a landing mark follows the merge.
import { constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DashboardSetup } from './dashboard.js';
import { archivedRunDir } from './dashboard-delivery.js';
import { listLandings, OWNING_STATUSES } from './execution/auto-land.js';
import type { Job, JobStore } from './jobs.js';
import { firstLanding, type Landing, landingMergeTime, readLandings } from './landings.js';
import { mergeTime } from './merge-time.js';
import type { ArchivedRow } from './setup.js';
import { MAX_TASK_BYTES, parseFrontMatter } from './task-file.js';

export const LANDINGS_READ_MS = 60_000;
export const LANDINGS_RECENT_MS = 72 * 60 * 60_000;
// Allow this much clock skew when the forge is ahead of this machine.
const CLOCK_MS = 5 * 60_000;
const LOGS_AT_ONCE = 16;

export interface LandingRow {
  workspace: string;
  ticket: string;
  title: string;
  created_at: string;
  merged_at: string | null;
  landing: string | null;
  // The Board opens the archived merge request by created_at.
  archived_run: boolean;
}

export interface LandingSearch {
  landings: LandingRow[];
  archived: ArchivedRow[];
}

interface LandedRun {
  workspace: string;
  ticket: string;
  dir: string;
  archived: boolean;
  created_at: string;
  merged_at: string | null;
  iteration: number;
  sha: string | null;
}

interface Marks {
  look: number;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  landed: boolean;
  first: Landing | undefined;
}

type ListingKind = 'full' | 'recent';

interface Listing {
  at: number;
  runs: Promise<LandedRun[]>;
  finished: boolean;
}

type LandingsSetup = Pick<DashboardSetup, 'taskTitle' | 'searchArchivedTickets'>;

const parsed = (time: string | null): number => (time === null ? Number.NaN : Date.parse(time));

function shownOver(a: LandedRun, b: LandedRun): boolean {
  const merged = parsed(a.merged_at) - parsed(b.merged_at);
  if (Number.isFinite(merged) && merged !== 0) {
    return merged > 0;
  }
  if (a.merged_at !== null && b.merged_at === null) {
    return true;
  }
  if (a.merged_at === null && b.merged_at !== null) {
    return false;
  }
  const created = parsed(a.created_at) - parsed(b.created_at);
  if (Number.isFinite(created) && created !== 0) {
    return created > 0;
  }
  return a.dir > b.dir;
}

function newestFirst(a: LandingRow, b: LandingRow): number {
  const at = parsed(a.merged_at), bt = parsed(b.merged_at);
  if (Number.isFinite(at) !== Number.isFinite(bt)) {
    return Number.isFinite(at) ? -1 : 1;
  }
  return (Number.isFinite(at) && bt !== at ? bt - at : 0) || parsed(b.created_at) - parsed(a.created_at) || 0;
}

// Take the forge merge time from the first dated landing mark, then fall back to job.json.
function mergedAt(first: Landing | undefined, mr: Job['mr']): string | null {
  const marked = first === undefined ? null : landingMergeTime(first, mr ?? null);
  if (marked !== null) {
    return marked;
  }
  return mr?.state === 'merged' ? mergeTime(mr.merged_at) ?? null : null;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Landings {
  readonly #jobs: JobStore;
  readonly #stateDir: string;
  readonly #now: () => number;
  readonly #listings: { [kind in ListingKind]?: Listing | undefined } = {};
  readonly #marks = new Map<string, Marks>();
  #looks = 0;

  constructor(jobs: JobStore, options: { stateDir?: string; now?: () => number } = {}) {
    this.#jobs = jobs;
    this.#stateDir = options.stateDir ?? dirname(jobs.root);
    this.#now = options.now ?? Date.now;
  }

  // Pass the current job records already read to avoid reading their job.json again.
  async recent(setup: LandingsSetup, current?: readonly Job[]): Promise<LandingRow[]> {
    const cut = this.#now() - LANDINGS_RECENT_MS;
    const runs = (await this.#runs('recent', current)).filter((run) => parsed(run.merged_at) >= cut);
    return (await this.#rows(runs, setup)).sort(newestFirst);
  }

  // Keep Tasks with landed runs out of the archived results, even if their landing is recent.
  // Search returns only older or undated landings because the Board already shows recent ones.
  // An archive that cannot be read fails the whole search, so that no answer looks complete without it.
  async search(setup: LandingsSetup, workspace: string | null, q: string): Promise<LandingSearch> {
    if (q === '') {
      return { landings: [], archived: [] };
    }
    const needle = q.toLowerCase();
    const matches = (ws: string, ticket: string, title: string): boolean => (workspace === null || ws === workspace)
      && [ticket, `${ws}/${ticket}`, title].some((text) => text.toLowerCase().includes(needle));
    const cut = this.#now() - LANDINGS_RECENT_MS;
    const runs = await this.#runs('full');
    const older = runs.filter((run) => (workspace === null || run.workspace === workspace) && !(parsed(run.merged_at) >= cut));
    const titled = await Promise.all(older.map(async (run) => ({ run, title: await this.#title(run, setup) })));
    const found = titled.filter(({ run, title }) => matches(run.workspace, run.ticket, title));
    const landings = (await this.#rows(found.map(({ run }) => run), setup, new Map(found.map(({ run, title }) => [run, title])))).sort(newestFirst);
    const landed = new Set(runs.map((run) => `${run.workspace}/${run.ticket}`));
    const archived = (await setup.searchArchivedTickets(workspace)).filter((row) => !landed.has(`${row.workspace}/${row.ticket}`) && matches(row.workspace, row.ticket, row.title));
    return { landings, archived };
  }

  // Recent can reuse a fresh, finished full listing. A search always needs a full listing.
  // Evict failed listings so the next call can retry.
  async #runs(kind: ListingKind, current?: readonly Job[]): Promise<LandedRun[]> {
    const at = this.#now();
    const fresh = (one: Listing | undefined): Listing | undefined => (one !== undefined && at - one.at < LANDINGS_READ_MS ? one : undefined);
    const own = fresh(this.#listings[kind]);
    const full = fresh(this.#listings.full);
    const listing = (full?.finished === true && (own?.finished !== true || full.at > own.at) ? full : own) ?? this.#list(kind, at, current);
    try {
      return await listing.runs;
    } catch (error) {
      console.error(`warning: the landings could not be listed: ${message(error)}`);
      return [];
    }
  }

  #list(kind: ListingKind, at: number, current?: readonly Job[]): Listing {
    const since = kind === 'full' ? -Infinity : at - LANDINGS_RECENT_MS - CLOCK_MS;
    const listing: Listing = { at, runs: this.#collect(since, current), finished: false };
    this.#listings[kind] = listing;
    listing.runs.then(() => {
      listing.finished = true;
    }, () => {
      if (this.#listings[kind] === listing) {
        this.#listings[kind] = undefined;
      }
    });
    return listing;
  }

  async #collect(since: number, current?: readonly Job[]): Promise<LandedRun[]> {
    const shown = new Map<string, LandedRun>();
    const before = [...this.#marks];
    const listed = (await this.#jobs.listAll(current)).map((dir) => ({ ...dir, path: this.#jobs.eventsPath(dir.workspace, dir.name) }));
    // Keep entries another listing replaced while the directories were being listed.
    const paths = new Set(listed.map((dir) => dir.path));
    for (const [path, marks] of before) {
      if (!paths.has(path) && this.#marks.get(path) === marks) {
        this.#marks.delete(path);
      }
    }
    const dirs = listed.flatMap((dir) => (dir.job === undefined ? [] : [{ ...dir, job: dir.job }]));
    const read: Array<Pick<Marks, 'landed' | 'first'> | { failed: unknown }> = [];
    for (let start = 0; start < dirs.length; start += LOGS_AT_ONCE) {
      read.push(...(await Promise.all(dirs.slice(start, start + LOGS_AT_ONCE).map((dir) => this.#marksOf(dir.path, since).catch((failed: unknown) => ({ failed }))))));
    }
    for (const [index, dir] of dirs.entries()) {
      const marks = read[index]!;
      if ('failed' in marks) {
        console.error(`warning: the landings of ${dir.workspace}/${dir.name} could not be read: ${message(marks.failed)}`);
        continue;
      }
      if (!marks.landed) {
        continue;
      }
      const run: LandedRun = {
        workspace: dir.workspace, ticket: dir.job.ticket, dir: dir.name, archived: dir.archived && archivedRunDir(dir.name, dir.job.ticket), created_at: dir.job.created_at, merged_at: mergedAt(marks.first, dir.job.mr),
        iteration: dir.job.iteration, sha: typeof dir.job.prepared_commit === 'string' ? dir.job.prepared_commit : null,
      };
      const key = `${run.workspace}/${run.ticket}`;
      const held = shown.get(key);
      if (held === undefined || shownOver(run, held)) {
        shown.set(key, run);
      }
    }
    return [...shown.values()];
  }

  // A missing, oversized or out-of-window log contributes no marks.
  async #marksOf(path: string, since: number): Promise<Pick<Marks, 'landed' | 'first'>> {
    this.#looks += 1;
    const look = this.#looks;
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
    if (info === undefined) {
      this.#keep(path, look, undefined);
      return { landed: false, first: undefined };
    }
    if (info.mtimeMs < since) {
      return { landed: false, first: undefined };
    }
    if (!info.isFile()) {
      this.#keep(path, look, undefined);
      throw new Error('events.jsonl is not a regular file');
    }
    const held = this.#marks.get(path);
    if (held !== undefined && held.dev === info.dev && held.ino === info.ino && held.size === info.size && held.mtimeMs === info.mtimeMs) {
      return held;
    }
    const read = await readLandings(path);
    if (read.status === 'unreadable') {
      this.#keep(path, look, undefined);
      throw new Error('events.jsonl could not be read');
    }
    if (read.status === 'skipped') {
      console.error(`warning: ${path} is over the size the landings are read from; its landings are not shown`);
    }
    const first = firstLanding([{ created_at: '', dir: '', landings: read.landings }])?.landing;
    const marks: Marks = { look, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, landed: read.landings.length > 0 || read.undated, first };
    this.#keep(path, look, marks);
    return marks;
  }

  // A read that started earlier can finish last. Keep the newer read's cached log marks.
  #keep(path: string, look: number, marks: Marks | undefined): void {
    const held = this.#marks.get(path);
    if (held !== undefined && held.look > look) {
      return;
    }
    if (marks === undefined) {
      this.#marks.delete(path);
    } else {
      this.#marks.set(path, marks);
    }
  }

  // Match the landing to the exact run and revision so another attempt cannot supply its status.
  async #rows(runs: readonly LandedRun[], setup: LandingsSetup, titles?: ReadonlyMap<LandedRun, string>): Promise<LandingRow[]> {
    if (runs.length === 0) {
      return [];
    }
    const owning = (await listLandings(this.#stateDir)).records.filter(({ record }) => OWNING_STATUSES.includes(record.status));
    return Promise.all(runs.map(async (run): Promise<LandingRow> => ({
      workspace: run.workspace,
      ticket: run.ticket,
      title: titles?.get(run) ?? await this.#title(run, setup),
      created_at: run.created_at,
      merged_at: run.merged_at,
      landing: owning.find(({ record: { key } }) => key.workspace === run.workspace && key.ticket === run.ticket && key.created_at === run.created_at
        && key.iteration === run.iteration && key.sha === run.sha)?.record.status ?? null,
      archived_run: run.archived,
    })));
  }

  async #title(run: LandedRun, setup: LandingsSetup): Promise<string> {
    return (await setup.taskTitle(run.workspace, run.ticket)) ?? (await this.#copyTitle(run)) ?? run.ticket;
  }

  // Open the saved Task with O_NOFOLLOW before checking the file type and size.
  async #copyTitle(run: LandedRun): Promise<string | null> {
    const path = join(this.#jobs.dir(run.workspace, run.dir), 'task.md');
    let handle: FileHandle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`warning: the Task copy of ${run.workspace}/${run.dir} could not be read: ${message(error)}`);
      }
      return null;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_TASK_BYTES) {
        return null;
      }
      return parseFrontMatter(await handle.readFile('utf8'))?.get('title') || null;
    } catch (error) {
      console.error(`warning: the Task copy of ${run.workspace}/${run.dir} could not be read: ${message(error)}`);
      return null;
    } finally {
      await handle.close();
    }
  }
}

const perStore = new WeakMap<JobStore, Landings>();
export function landingsOf(jobs: JobStore): Landings {
  let landings = perStore.get(jobs);
  if (landings === undefined) {
    landings = new Landings(jobs);
    perStore.set(jobs, landings);
  }
  return landings;
}
