// The Board's landings: one row per landed Task (workspace and ticket), from every job directory,
// current and archived. A run is landed when its events.jsonl holds a landing mark, dated or
// undated (src/landings.ts readLandings). Its merged_at is the host's merge time of its first dated
// mark (landingMergeTime), else the merge time of its own merged merge request in job.json, else
// null. Of a Task's landed runs the row shows the one merged last; a run without merged_at loses to
// a dated one; on a tie, and among undated runs, the run created last wins.
//
// There are two listings of the job directories. The full one, for a search, looks at every log. The
// one of the recent landings, which the first list of jobs waits for, leaves out unread every log
// that changed more than CLOCK_MS before its window begins: a mark is written after the merge it
// tells of, so such a log holds no landing of the window, and of a Task's runs the one merged last
// is shown, so a run left out could not be the one to show. Each is made at most every
// LANDINGS_READ_MS per job store (callers in between share the in-flight or the last one). A full
// listing that is finished and at most that old serves recent too; while one still runs, recent uses
// or starts its own. A listing of recent never serves a search.
//
// What a log told is kept, whichever listing read it, until the log's identity (device, inode, size,
// modification time) changes or its directory is gone; until then the events.jsonl is not read again
// (two listings that run at once may each read it; what the later look at it told is kept, whichever
// ends last). A directory whose log a listing looks at and cannot read is left out with its error on
// the console; the rows of the others are still answered.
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

// How long one listing of the job directories is reused.
export const LANDINGS_READ_MS = 60_000;
// How far back the jobs payload's landings reach (merged_at at or after now minus this).
export const LANDINGS_RECENT_MS = 72 * 60 * 60_000;
// How far the clock of the host, which gives the merge times, may be ahead of this machine's.
const CLOCK_MS = 5 * 60_000;
// How many logs a listing reads at once.
const LOGS_AT_ONCE = 16;

// One landed Task: the run shown (its created_at), its title (the Task file's, else that run's own
// copy of the Task file, else the ticket), its merge time (null when unknown) and the status of the
// automatic landing that owns that run (src/execution/auto-land.ts), else null.
export interface LandingRow {
  workspace: string;
  ticket: string;
  title: string;
  created_at: string;
  merged_at: string | null;
  landing: string | null;
  // Whether the run shown is an archived one (its directory <ticket>.<YYYYMMDDTHHMMSSZ>), whose
  // merge request the page opens by its created_at (GET api/jobs/<ws>/<ticket>/archived-mr).
  archived_run: boolean;
}

// GET api/landings: the landed Tasks outside the jobs payload's window that match the search, and
// the archived Task files that match and are not landed rows.
export interface LandingSearch {
  landings: LandingRow[];
  archived: ArchivedRow[];
}

// A landed run as the listing keeps it: dir is its job directory's name.
interface LandedRun {
  workspace: string;
  ticket: string;
  dir: string;
  // Whether dir is the run's archived directory (archivedRunDir).
  archived: boolean;
  created_at: string;
  merged_at: string | null;
  // The run's revision, as an automatic landing's record keys it: its iteration and prepared commit.
  iteration: number;
  sha: string | null;
}

// An events.jsonl's identity and what its marks tell: landed (any mark) and the first dated mark;
// look: which look at a log saw that identity (Landings counts them).
interface Marks {
  look: number;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  landed: boolean;
  first: Landing | undefined;
}

// The two listings (see the top of the file).
type ListingKind = 'full' | 'recent';

// One listing: when it began, its landed runs, and whether it is finished.
interface Listing {
  at: number;
  runs: Promise<LandedRun[]>;
  finished: boolean;
}

type LandingsSetup = Pick<DashboardSetup, 'taskTitle' | 'archivedTickets'>;

const parsed = (time: string | null): number => (time === null ? Number.NaN : Date.parse(time));

// Whether run a is the one to show over run b (see the top of the file).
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

// Newest merge first, undated last; among equals the run created last.
function newestFirst(a: LandingRow, b: LandingRow): number {
  const at = parsed(a.merged_at), bt = parsed(b.merged_at);
  if (Number.isFinite(at) !== Number.isFinite(bt)) {
    return Number.isFinite(at) ? -1 : 1;
  }
  return (Number.isFinite(at) && bt !== at ? bt - at : 0) || parsed(b.created_at) - parsed(a.created_at) || 0;
}

// The run's merge time: its first mark's (landingMergeTime), else its merged merge request's.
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
  // The last listing of each kind.
  readonly #listings: { [kind in ListingKind]?: Listing | undefined } = {};
  readonly #marks = new Map<string, Marks>();
  // How many looks at a log began (#marksOf).
  #looks = 0;

  // stateDir: the state directory of the automatic landing's records, by default the job store's
  // own; now: the clock of the listing's age and of the window.
  constructor(jobs: JobStore, options: { stateDir?: string; now?: () => number } = {}) {
    this.#jobs = jobs;
    this.#stateDir = options.stateDir ?? dirname(jobs.root);
    this.#now = options.now ?? Date.now;
  }

  // The rows merged within LANDINGS_RECENT_MS, newest first; none when the listing fails. current:
  // the current job records the caller just listed (the jobs payload's), which a new listing takes
  // instead of reading their job.json again.
  async recent(setup: LandingsSetup, current?: readonly Job[]): Promise<LandingRow[]> {
    const cut = this.#now() - LANDINGS_RECENT_MS;
    const runs = (await this.#runs('recent', current)).filter((run) => parsed(run.merged_at) >= cut);
    return (await this.#rows(runs, setup)).sort(newestFirst);
  }

  // The search of GET api/landings: q matched case-insensitively against the ticket, the
  // "<workspace>/<ticket>" key and the title; workspace null for every workspace. Landings: the
  // rows outside recent's window (older or without merged_at), newest first, undated last.
  // Archived: the archived Task files that match, minus the Tasks of any landed row (recent ones
  // included, which the Board shows already). An empty q answers nothing.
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
    const archived = (await setup.archivedTickets()).filter((row) => !landed.has(`${row.workspace}/${row.ticket}`) && matches(row.workspace, row.ticket, row.title));
    return { landings, archived };
  }

  // The landed runs, one per Task, from a listing of the kind at most LANDINGS_READ_MS old, for
  // recent the finished full one unless its own is finished and newer; a failed listing answers none
  // and is not kept.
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

  // Begins a listing of the kind, which takes the place of the last one.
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

  // The landed runs, one per Task, of the job directories whose log changed at or after since (ms).
  async #collect(since: number, current?: readonly Job[]): Promise<LandedRun[]> {
    const shown = new Map<string, LandedRun>();
    const before = [...this.#marks];
    const listed = (await this.#jobs.listAll(current)).map((dir) => ({ ...dir, path: this.#jobs.eventsPath(dir.workspace, dir.name) }));
    // What the logs of directories that are gone told is forgotten; what the other listing read meanwhile stays.
    const paths = new Set(listed.map((dir) => dir.path));
    for (const [path, marks] of before) {
      if (!paths.has(path) && this.#marks.get(path) === marks) {
        this.#marks.delete(path);
      }
    }
    const dirs = listed.flatMap((dir) => (dir.job === undefined ? [] : [{ ...dir, job: dir.job }]));
    // The logs are read LOGS_AT_ONCE at a time; their rows are then taken in the listing's order.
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

  // The marks of one log, kept while its identity holds. A missing log has none, and one that changed
  // before since (ms) counts as none, whatever it is, unread; a link or any other non-regular file, and
  // a read that fails, throw; a log over readLandings' size limit counts as none (reported when
  // it is read).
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

  // Keeps what a look at a log told, or forgets the log when it told nothing. What a later look told
  // stays: the other listing may have read the changed log while this look still read.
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

  // The rows of runs, each with its title (from titles when given) and the status of the owning
  // automatic landing of that very run and revision: the record's workspace, ticket, created_at,
  // iteration and prepared commit (sha) all the run's, through archiving, update and smoke.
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

  // The Task file's title, else the title of the run's own task.md, else the ticket.
  async #title(run: LandedRun, setup: LandingsSetup): Promise<string> {
    return (await setup.taskTitle(run.workspace, run.ticket)) ?? (await this.#copyTitle(run)) ?? run.ticket;
  }

  // The title in the front matter of the run's task.md: read without following a link, a regular
  // file within MAX_TASK_BYTES only; null without one.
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

// The Landings of a job store, one per store.
const perStore = new WeakMap<JobStore, Landings>();
export function landingsOf(jobs: JobStore): Landings {
  let landings = perStore.get(jobs);
  if (landings === undefined) {
    landings = new Landings(jobs);
    perStore.set(jobs, landings);
  }
  return landings;
}
