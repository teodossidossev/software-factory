// The re-checks of the automatic Task checks: a sweep every SWEEP_MS over the run queue's entries,
// a forced one left out. For a queued ticket whose current Task text has a stored check, none of it
// pending or running:
// - failed: a new automatic check (retry) once the record's ended_at is RETRY_AFTER_MS old, at most
//   MAX_RETRIES per Task sha256. A retry counts once it ran (its check stored a record), so one that
//   was dropped (a job started, the update marker) is triggered again at a later sweep; the count lives
//   in memory, so a restart of sf serve starts it again.
// - not_ready: one new automatic check (moved) once a ticket the Task lists in lands_after landed
//   after the record's check started: the ticket counts as merged now by the dependency rule (its
//   last job, live or archived, in any workspace) and its run's merge time (landedAt,
//   src/setup-dependencies.ts ticketLandedAt: the first dated landing mark's merged_at, else its
//   merged merge request's) is strictly later than the record's started_at, compared at the
//   times' full fractional precision (exactTime, not Date.parse's milliseconds). A merge without a
//   time does not count. The new record starts after that landing, so the next sweep finds none
//   until another of them lands. A commit on the base or the continued branch never counts by
//   itself, whatever paths it touches, and a Task without lands_after gets no such re-check. A
//   record that read the prepared commit of the ticket its Task builds on is left alone while it
//   counts: a new check would read that same commit. Once that ticket's job offers another commit
//   or none, or its merge is recorded, the record no longer counts (CheckStore.read), and the run
//   queue has the part checked again.
// - ready: never re-checked.
// Once a landing counts, the Task's target (its base, or its continues) is resolved on the work
// checkout (resolveTarget, a fetch), at most once per workspace and branch in a sweep: a fetch or
// Git error skips the workspace's not_ready re-checks for the sweep and is logged once; the next
// sweep tries again. The sweep triggers them only once all of it is read, so a target that fails
// also drops the re-checks of the workspace a target resolved earlier in the same sweep asked for;
// a ticket whose check became pending or started meanwhile (a Task edit, a manual Check) is left
// to it. The new check goes through AutoChecks' trigger, whose guards (a job that runs, a draft,
// checkNeed) all apply, with the record it is for (RecheckOf): when it fires, a record replaced
// meanwhile (another check of the same text, or another text) drops it. Its record replaces the
// old one (same sha256, same file).
import { taskStartBranch } from './continues.js';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { resolveTarget } from './mr.js';
import type { Workspace } from './registry.js';
import { matchesGlob } from './rules.js';
import { type CheckRecord, type CheckStore, currentCheckSha256, recordVerdict } from './task-check.js';
import { checkNeed, isDraft, landsAfter, mayTouch, parseFrontMatter, readTask, taskScope, type TicketRef } from './task-file.js';

// How often the sweep looks at the queued tickets.
export const SWEEP_MS = 600_000;
// The time from a failed check's end to its retry.
export const RETRY_AFTER_MS = 15 * 60_000;
// The automatic retries of one version of a Task file (its check sha256).
export const MAX_RETRIES = 3;

// Why an automatic check runs on a Task text that already has a record: its failed check is tried
// again (retry), its not_ready check is checked again after a lands_after ticket landed (moved), or the factory's
// plan revision (src/plan-revision.ts) asks for a full check after a round (after_revision: the text
// it saved or kept) or after a lands_after ticket landed (after_landing).
export type Recheck = 'retry' | 'moved' | 'after_revision' | 'after_landing';

// The plan revision's re-checks: full checks that go before the other triggers and replace a record
// of the same key whatever its verdict.
export const priorityRecheck = (recheck: Recheck | undefined): boolean => recheck === 'after_revision' || recheck === 'after_landing';

// Whether a record of this verdict may be replaced by a re-check of this kind: any by the plan
// revision's re-checks.
export const recheckApplies = (recheck: Recheck | undefined, record: CheckRecord): boolean =>
  priorityRecheck(recheck) || (recheck === 'retry' && recordVerdict(record) === 'failed') || (recheck === 'moved' && recordVerdict(record) === 'not_ready');

// The record a re-check was asked for: its Task text and its check's times identify it.
export type RecheckOf = Pick<CheckRecord, 'sha256' | 'started_at' | 'ended_at'>;

// Whether record is the one of: the same Task text checked by the same run.
export const sameRecord = (record: RecheckOf, of: RecheckOf): boolean =>
  record.sha256 === of.sha256 && record.started_at === of.started_at && record.ended_at === of.ended_at;

export interface QueuedTicket {
  workspace: string;
  ticket: string;
  force: boolean;
}

export interface RecheckOptions {
  // The run queue's entries.
  queued: () => Promise<QueuedTicket[]>;
  resolve: (name: string) => Promise<Workspace>;
  store: Pick<CheckStore, 'read'>;
  // Whether a check of the ticket is pending or runs: the sweep leaves it alone.
  busy: (workspace: string, ticket: string) => boolean;
  // of: the record a moved re-check is for (none for a retry).
  trigger: (workspace: string, ticket: string, recheck: Recheck, of?: RecheckOf) => void;
  now: () => number;
  // Whether a plan revision's re-check of the ticket is awaited (src/plan-revision.ts): its failed
  // check is retried even when checkNeed says it needs none.
  fullDue?: (workspace: string, ticket: string) => Promise<boolean>;
  // Whether the workspace's automatic checks run (a valid, enabled plan check policy): no retry or
  // re-check of a ticket of a workspace whose checks are off or whose policy cannot be read, and no
  // retry follows its failed check. None: always.
  allowed?: (workspace: string) => Promise<boolean>;
  // When a lands_after ticket landed, asked now (src/setup-dependencies.ts ticketLandedAt): the merge
  // time of its run when it counts as merged, else undefined. None: no landing is found, and no
  // not_ready record is checked again.
  landedAt?: (ref: TicketRef) => Promise<string | undefined>;
}

// One look at a queued ticket: its workspace, base (or continues), lands_after tickets and current check record.
interface Look {
  workspace: Workspace;
  ticket: string;
  base: string;
  landsAfter: TicketRef[];
  record: CheckRecord;
}

const retryKey = (record: Pick<CheckRecord, 'workspace' | 'ticket' | 'sha256'>): string => `${record.workspace}/${record.ticket}/${record.sha256}`;

// A time as a record's started_at or a host's merged_at holds it: seconds, an optional fraction of
// any length, then Z or an offset (src/merge-time.ts).
const EXACT_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

// A time at full precision: its whole seconds since the epoch and its fraction's digits without
// trailing zeros; undefined for anything else. Date.parse alone would cut the fraction to milliseconds.
function exactTime(value: string): { seconds: number; fraction: string } | undefined {
  const match = EXACT_TIME.exec(value);
  const ms = match === null ? NaN : Date.parse(`${match[1]!}${match[3]!}`);
  return Number.isFinite(ms) ? { seconds: ms / 1000, fraction: (match![2] ?? '').replace(/0+$/, '') } : undefined;
}

// Whether time a is strictly later than time b: by the seconds, then by the fraction's digits.
function laterThan(a: { seconds: number; fraction: string }, b: { seconds: number; fraction: string }): boolean {
  if (a.seconds !== b.seconds) {
    return a.seconds > b.seconds;
  }
  const width = Math.max(a.fraction.length, b.fraction.length);
  return a.fraction.padEnd(width, '0') > b.fraction.padEnd(width, '0');
}

// The commit hashes a record may hold; anything else counts as a commit Git does not know.
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// The paths changed from one commit to another, or undefined when Git does not know from.
async function changedPaths(checkout: string, from: string | null, to: string): Promise<string[] | undefined> {
  if (from === null || !COMMIT.test(from) || (await runGit(checkout, ['cat-file', '-e', `${from}^{commit}`])).code !== 0) {
    return undefined;
  }
  const diff = await runGit(checkout, ['diff', '--name-only', '--no-renames', '-z', from, to], 16 * 1024 * 1024);
  if (diff.code !== 0 || diff.truncated) {
    throw new FactoryError('git_failed', `git diff ${from.slice(0, 12)} ${to.slice(0, 12)} failed.`);
  }
  return diff.stdout.toString('utf8').split('\0').filter((path) => path !== '');
}

// Whether a change of these paths (undefined: every path) touches the Task: one of its scope or
// may_touch globs names one; without any glob, any changed path counts.
export function touchesScope(globs: readonly string[], changed: readonly string[] | undefined): boolean {
  if (changed === undefined) {
    return true;
  }
  if (globs.length === 0) {
    return changed.length > 0;
  }
  return changed.some((path) => globs.some((glob) => glob === path || matchesGlob(path, glob)));
}

// A Task's scope and may_touch globs, for movedIntoScope.
export const scopeGlobs = (fields: Map<string, string>): string[] => [...(taskScope(fields) ?? []), ...mayTouch(fields)];

// Whether the commit a check would read now (to) moved from the one a record read (from) in a way
// that touches the Task: another commit, and the paths changed in between match its scope or may_touch
// globs (touchesScope; a commit Git no longer knows counts as every path changed). Throws on a Git
// error. The follow-up check (src/task-check.ts) uses it.
export async function movedIntoScope(checkout: string, from: string | null, to: string, globs: readonly string[]): Promise<boolean> {
  return to !== from && touchesScope(globs, await changedPaths(checkout, from, to));
}

// The retry counts and the sweep (see the top of this file).
export class Rechecks {
  readonly #options: RecheckOptions;
  // The automatic retries by workspace/ticket/sha256.
  readonly #retries = new Map<string, number>();

  constructor(options: RecheckOptions) {
    this.#options = options;
  }

  // A retry of this Task text ran and stored record.
  retried(record: CheckRecord): void {
    this.#retries.set(retryKey(record), (this.#retries.get(retryKey(record)) ?? 0) + 1);
  }

  // Whether a retry follows this failed automatic check: its ticket is queued, not forced, its
  // workspace's automatic checks run (allowed), and the retries of this Task text that ran are below MAX_RETRIES.
  async retryFollows(record: CheckRecord): Promise<boolean> {
    if ((this.#retries.get(retryKey(record)) ?? 0) >= MAX_RETRIES || !(await this.#allowed(record.workspace))) {
      return false;
    }
    const queued = await this.#options.queued();
    return queued.some((entry) => entry.workspace === record.workspace && entry.ticket === record.ticket && !entry.force);
  }

  // One sweep over the queued tickets. A failed record's retry is triggered at once; the moved
  // re-checks wait for the end of the sweep, so a target that fails after another resolved still
  // skips every not_ready re-check of its workspace, whatever the queue's order. A ticket that became
  // busy while the sweep read the later ones keeps its pending or running check.
  async sweep(): Promise<void> {
    const targets = new Map<string, Promise<unknown>>();
    const skipped = new Set<string>();
    const landings = new Map<string, Promise<string | undefined>>();
    const moved: Array<{ entry: QueuedTicket; record: CheckRecord }> = [];
    for (const entry of await this.#options.queued()) {
      if (entry.force || this.#options.busy(entry.workspace, entry.ticket)) {
        continue;
      }
      const look = await this.#look(entry.workspace, entry.ticket);
      if (look === undefined) {
        continue;
      }
      const verdict = recordVerdict(look.record);
      if (verdict === 'failed') {
        this.#retry(look.record);
      } else if (verdict === 'not_ready' && look.record.builds_on?.[0]?.how !== 'prepared' && look.base !== '' && !look.base.startsWith('-') && !skipped.has(entry.workspace)
        && (await this.#landedSince(look, landings))) {
        const key = `${entry.workspace}\0${look.base}`;
        try {
          if (!targets.has(key)) {
            targets.set(key, resolveTarget(look.workspace.workCheckout, look.base));
          }
          await targets.get(key);
          moved.push({ entry, record: look.record });
        } catch (error) {
          skipped.add(entry.workspace);
          console.error(`warning: the re-check of the not-ready Task checks of ${entry.workspace} skipped this sweep: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    for (const { entry, record } of moved) {
      if (!skipped.has(entry.workspace) && !this.#options.busy(entry.workspace, entry.ticket)) {
        this.#options.trigger(entry.workspace, entry.ticket, 'moved', { sha256: record.sha256, started_at: record.started_at, ended_at: record.ended_at });
      }
    }
  }

  // Whether a ticket of the Task's lands_after landed strictly after the record's check started
  // (landedAt; each ticket asked at most once in a sweep, landings). A lookup that throws counts as
  // no landing of that ticket, with a warning.
  async #landedSince(look: Look, landings: Map<string, Promise<string | undefined>>): Promise<boolean> {
    const landedAt = this.#options.landedAt;
    const started = exactTime(look.record.started_at);
    if (landedAt === undefined || started === undefined) {
      return false;
    }
    for (const ref of look.landsAfter) {
      const key = `${ref.workspace}/${ref.ticket}`;
      if (!landings.has(key)) {
        landings.set(key, landedAt(ref).catch((error: unknown) => {
          console.error(`warning: the landing of ${key} could not be read: ${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        }));
      }
      const at = await landings.get(key)!;
      const merged = at === undefined ? undefined : exactTime(at);
      if (merged !== undefined && laterThan(merged, started)) {
        return true;
      }
    }
    return false;
  }

  // Whether the workspace's automatic checks run; a reader that throws counts as no.
  async #allowed(workspace: string): Promise<boolean> {
    return this.#options.allowed === undefined || (await this.#options.allowed(workspace).catch(() => false));
  }

  // The ticket's Task file and the record of its current text; undefined when there is none, the
  // file is missing or a draft, it needs no check, or its workspace's automatic checks do not run.
  async #look(name: string, ticket: string): Promise<Look | undefined> {
    try {
      if (!(await this.#allowed(name))) {
        return undefined;
      }
      const workspace = await this.#options.resolve(name);
      const task = await readTask(workspace, ticket);
      if (isDraft(task) || (!checkNeed(task, name).needed && (await this.#options.fullDue?.(name, ticket)) !== true)) {
        return undefined;
      }
      const record = await this.#options.store.read(name, ticket, await currentCheckSha256(workspace, ticket, task));
      const fields = parseFrontMatter(task) ?? new Map<string, string>();
      return record === undefined ? undefined : { workspace, ticket, base: taskStartBranch(fields), landsAfter: landsAfter(fields, name), record };
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return undefined;
    }
  }

  // A failed record RETRY_AFTER_MS old, below MAX_RETRIES: one more retry.
  #retry(record: CheckRecord): void {
    if ((this.#retries.get(retryKey(record)) ?? 0) < MAX_RETRIES && this.#options.now() - Date.parse(record.ended_at) >= RETRY_AFTER_MS) {
      this.#options.trigger(record.workspace, record.ticket, 'retry');
    }
  }
}
