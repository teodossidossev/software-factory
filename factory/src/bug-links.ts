// The bugs reported after a Task landed, linked by hand (sf bug link): a bug of a tracker to the
// first landing of a Task, in <state>/tickets/<workspace>/<ticket>/bug-links.json.
//
// link (under the operation lock, Execution.linkBug): the workspace must be registered; the origin
// is a ticket (TICKET_PATTERN) or a merge request URL (its canonical identity, src/landings.ts),
// else invalid_bug_origin; the bug id is <tracker>:<id> (BUG_ID), else invalid_bug_id; the report
// time is a host-style time (src/merge-time.ts), else invalid_reported_at. Every readable run of
// the workspace is read, archived or current and terminal, with no scan limit (each event log up to
// the Stats page's byte limit): a ticket names its Task's first landing; a merge request URL the
// Tasks whose first landing's mark names it. None with a dated landing is bug_origin_unconfirmed;
// more than one is bug_origin_ambiguous. A link is keyed by the landing (the run's created_at and
// the landing's time) and the bug id, so a ticket and its merge request link the same bug once:
// the same report instant again changes nothing (written false), another one is
// bug_timestamp_conflict. A file that cannot be read or is malformed (a link among them whose
// selector is neither a ticket nor a normalized merge request URL, or whose mr_key is neither null
// nor a canonical key) is bug_links_invalid, and nothing is written; Goals counts it a link gap. The file is replaced atomically; no directory on its path may be a symbolic
// link.
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { readOwnFile } from './decision-settings.js';
import { FactoryError } from './errors.js';
import { type JobStore, TERMINAL_STATES } from './jobs.js';
import { firstLanding, isMrKey, landingIdentity, type LandingRun, mrIdentity, readLandings } from './landings.js';
import { mergeTime } from './merge-time.js';
import { WORKSPACE_NAME_PATTERN, type Workspace } from './registry.js';
import { TICKET_PATTERN } from './task-file.js';

export const BUG_LINKS_FILE = 'bug-links.json';
export const BUG_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*:[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface BugLink {
  bug_id: string;
  reported_at: string;
  // The ticket, or the merge request's normalized URL, as the link was asked by.
  selector: string;
  // The landing: its run's created_at and its mark's time, and its merge request's key (null when
  // the mark names none usable).
  created_at: string;
  landed_at: string;
  mr_key: string | null;
}

export interface BugLinksFile {
  version: 1;
  links: BugLink[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));

// A stored link, or undefined when it is not one: a field missing or malformed, a selector that is
// neither a ticket nor a merge request's normalized URL, an mr_key that is neither null nor a
// canonical key, or a URL selector whose key is not the link's mr_key (a merge request selects only
// the landing that names it).
function bugLink(value: unknown): BugLink | undefined {
  if (!isObject(value) || typeof value.bug_id !== 'string' || !BUG_ID.test(value.bug_id) || mergeTime(value.reported_at) === undefined || typeof value.selector !== 'string'
    || !isTime(value.created_at) || !isTime(value.landed_at) || (value.mr_key !== null && (typeof value.mr_key !== 'string' || !isMrKey(value.mr_key)))) {
    return undefined;
  }
  if (!TICKET_PATTERN.test(value.selector)) {
    const selected = mrIdentity(value.selector);
    if (selected === undefined || selected.url !== value.selector || selected.key !== value.mr_key) {
      return undefined;
    }
  }
  return { bug_id: value.bug_id, reported_at: value.reported_at as string, selector: value.selector, created_at: value.created_at, landed_at: value.landed_at, mr_key: value.mr_key };
}

// A file's content as a bug links file, or undefined when it is not one.
export function bugLinksFile(value: unknown): BugLinksFile | undefined {
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.links)) {
    return undefined;
  }
  const links = value.links.map(bugLink);
  return links.every((link) => link !== undefined) ? { version: 1, links: links as BugLink[] } : undefined;
}

// The parts of a ticket's directory under the state directory, outermost first.
function ticketParts(stateDir: string, workspace: string, ticket: string): string[] {
  const tickets = join(stateDir, 'tickets');
  return [tickets, join(tickets, workspace), join(tickets, workspace, ticket)];
}

// A ticket's links: undefined without a file (or without its directory, or for names that are no
// workspace and ticket names), 'invalid' when a directory on its path is a symbolic link or no
// directory, or the file cannot be read or is malformed.
export async function readBugLinks(stateDir: string, workspace: string, ticket: string): Promise<BugLinksFile | 'invalid' | undefined> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace) || !TICKET_PATTERN.test(ticket)) {
    return undefined;
  }
  const parts = ticketParts(stateDir, workspace, ticket);
  for (const part of parts) {
    try {
      const info = await lstat(part);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return 'invalid';
      }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'invalid';
    }
  }
  let text: string | undefined;
  try {
    text = await readOwnFile(join(parts.at(-1)!, BUG_LINKS_FILE));
  } catch { // linked, not a regular file or unreadable: invalid
    return 'invalid';
  }
  if (text === undefined) {
    return undefined;
  }
  try {
    return bugLinksFile(JSON.parse(text)) ?? 'invalid';
  } catch { // not JSON: invalid
    return 'invalid';
  }
}

// Whether a link is of a landing: the same run (created_at) and landing time, as instants.
export const linkOfLanding = (link: Pick<BugLink, 'created_at' | 'landed_at'>, createdAt: string, landedAt: string): boolean =>
  Date.parse(link.created_at) === Date.parse(createdAt) && Date.parse(link.landed_at) === Date.parse(landedAt);

export class BugLinks {
  readonly #stateDir: string;
  readonly #jobs: JobStore;
  readonly #resolve: (name: string) => Promise<Workspace>;

  constructor(stateDir: string, jobs: JobStore, resolve: (name: string) => Promise<Workspace>) {
    this.#stateDir = stateDir;
    this.#jobs = jobs;
    this.#resolve = resolve;
  }

  read(workspace: string, ticket: string): Promise<BugLinksFile | 'invalid' | undefined> {
    return readBugLinks(this.#stateDir, workspace, ticket);
  }

  // sf bug link (see the top of the file). Only under the operation lock.
  async link(workspace: string, origin: string, bugId: string, reportedAt: string): Promise<{ written: boolean; link: BugLink }> {
    await this.#resolve(workspace);
    const ticketOrigin = TICKET_PATTERN.test(origin) ? origin : undefined;
    const identity = ticketOrigin === undefined ? mrIdentity(origin) : undefined;
    if (ticketOrigin === undefined && identity === undefined) {
      throw new FactoryError('invalid_bug_origin', 'The origin must be a ticket or the URL of a GitHub pull request or a GitLab merge request.');
    }
    if (!BUG_ID.test(bugId)) {
      throw new FactoryError('invalid_bug_id', 'The bug id must be <tracker>:<id>: a lowercase tracker name (letters, digits, single hyphens), a colon, then letters, digits, dots, underscores or hyphens.');
    }
    if (mergeTime(reportedAt) === undefined) {
      throw new FactoryError('invalid_reported_at', 'The report time must be a time such as 2026-12-01T09:30:00Z or 2026-12-01T11:30:00+02:00.');
    }
    const matches = (await this.#firstLandings(workspace)).filter(({ ticket, landing }) =>
      (ticketOrigin !== undefined ? ticket === ticketOrigin : landingIdentity(landing.mr)?.key === identity!.key));
    if (matches.length === 0) {
      throw new FactoryError('bug_origin_unconfirmed', `No Task of ${workspace} has a dated first landing of ${ticketOrigin ?? 'that merge request'}.`);
    }
    if (matches.length > 1) {
      throw new FactoryError('bug_origin_ambiguous', `More than one Task of ${workspace} first landed with that merge request: ${matches.map((match) => match.ticket).sort().join(', ')}.`);
    }
    const [{ ticket, run, landing }] = matches as [(typeof matches)[number]];
    const link: BugLink = {
      bug_id: bugId, reported_at: reportedAt, selector: ticketOrigin ?? identity!.url, created_at: run.created_at, landed_at: landing.ts, mr_key: landingIdentity(landing.mr)?.key ?? null,
    };
    const current = await this.read(workspace, ticket);
    if (current === 'invalid') {
      throw new FactoryError('bug_links_invalid', `The bug links of ${workspace}/${ticket} cannot be read or are malformed; nothing was written.`);
    }
    const links = current?.links ?? [];
    const kept = links.find((entry) => entry.bug_id === bugId && linkOfLanding(entry, link.created_at, link.landed_at));
    if (kept !== undefined) {
      if (Date.parse(kept.reported_at) === Date.parse(reportedAt)) {
        return { written: false, link: kept };
      }
      throw new FactoryError('bug_timestamp_conflict', `${bugId} is already linked to that landing of ${workspace}/${ticket}, reported at ${kept.reported_at}.`);
    }
    const file: BugLinksFile = { version: 1, links: [...links, link] };
    const dir = await this.#ownDir(workspace, ticket);
    await writeFileAtomic(join(dir, BUG_LINKS_FILE), Buffer.from(`${JSON.stringify(file, null, 2)}\n`));
    return { written: true, link };
  }

  // The ticket's directory, created when missing; bug_links_invalid when a part of it is a
  // symbolic link or no directory.
  async #ownDir(workspace: string, ticket: string): Promise<string> {
    const parts = ticketParts(this.#stateDir, workspace, ticket);
    for (const part of parts) {
      await mkdir(part, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      });
      const info = await lstat(part);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new FactoryError('bug_links_invalid', `A directory of the bug links of ${workspace}/${ticket} is not one of the factory's own; nothing was written.`);
      }
    }
    return parts.at(-1)!;
  }

  // The first landing of each Task of the workspace, from every readable run that is archived or
  // terminal; a Task without a dated landing is left out.
  async #firstLandings(workspace: string): Promise<Array<{ ticket: string; run: LandingRun; landing: LandingRun['landings'][number] }>> {
    const runs = new Map<string, LandingRun[]>();
    for (const dir of await this.#jobs.listAll()) {
      if (dir.workspace !== workspace || dir.job === undefined || (!dir.archived && !TERMINAL_STATES.includes(dir.job.state))) {
        continue;
      }
      const read = await readLandings(this.#jobs.eventsPath(workspace, dir.name));
      runs.set(dir.job.ticket, [...(runs.get(dir.job.ticket) ?? []), { created_at: dir.job.created_at, dir: dir.name, landings: read.landings }]);
    }
    return [...runs].flatMap(([ticket, list]) => {
      const first = firstLanding(list);
      return first === undefined ? [] : [{ ticket, ...first }];
    });
  }
}
