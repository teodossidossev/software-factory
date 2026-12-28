// Sweep queued tickets for failed checks and for not-ready checks overtaken by
// a lands_after merge. Retry counts live in memory and reset on serve restart.
// Count only retries that stored a record. Skip a merge-triggered re-check if
// the record used a prepared builds_on commit the next check would read again.
import { taskStartBranch } from './continues.js';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { resolveTarget } from './mr.js';
import type { Workspace } from './registry.js';
import { matchesGlob } from './rules.js';
import { type CheckRecord, type CheckStore, currentCheckSha256, recordVerdict } from './task-check.js';
import { checkNeed, isDraft, landsAfter, mayTouch, parseFrontMatter, readTask, taskScope, type TicketRef } from './task-file.js';

export const SWEEP_MS = 600_000;
export const RETRY_AFTER_MS = 15 * 60_000;
export const MAX_RETRIES = 3;

export type Recheck = 'retry' | 'moved' | 'after_revision' | 'after_landing';

// Plan revision re-checks take precedence and can replace a record of any verdict while the note of the
// revision awaits its check. One is full unless, at its launch, the note and the settings allow a follow-up.
export const priorityRecheck = (recheck: Recheck | undefined): boolean => recheck === 'after_revision' || recheck === 'after_landing';

// Whether a sweep's re-check replaces the record. For a re-check of a revision, its note decides.
export const recheckApplies = (recheck: Recheck | undefined, record: CheckRecord): boolean =>
  (recheck === 'retry' && recordVerdict(record) === 'failed') || (recheck === 'moved' && recordVerdict(record) === 'not_ready');

export type RecheckOf = Pick<CheckRecord, 'sha256' | 'started_at' | 'ended_at'>;

export const sameRecord = (record: RecheckOf, of: RecheckOf): boolean =>
  record.sha256 === of.sha256 && record.started_at === of.started_at && record.ended_at === of.ended_at;

export interface QueuedTicket {
  workspace: string;
  ticket: string;
  force: boolean;
}

export interface RecheckOptions {
  queued: () => Promise<QueuedTicket[]>;
  resolve: (name: string) => Promise<Workspace>;
  store: Pick<CheckStore, 'read'>;
  // Busy includes pending checks.
  busy: (workspace: string, ticket: string) => boolean;
  // A moved re-check carries its original record so a newer check can supersede it.
  trigger: (workspace: string, ticket: string, recheck: Recheck, of?: RecheckOf) => void;
  now: () => number;
  // A note of a plan revision stands: its check, full or a follow-up, can retry even when the Task
  // needs no ordinary check.
  fullDue?: (workspace: string, ticket: string) => Promise<boolean>;
  // With no callback, allow automatic checks. If the callback throws, skip them.
  allowed?: (workspace: string) => Promise<boolean>;
  // Return the host's merge time only when the ticket counts as merged.
  // Without a dated landing, the sweep cannot trigger a moved re-check.
  landedAt?: (ref: TicketRef) => Promise<string | undefined>;
}

interface Look {
  workspace: Workspace;
  ticket: string;
  base: string;
  landsAfter: TicketRef[];
  record: CheckRecord;
}

const retryKey = (record: Pick<CheckRecord, 'workspace' | 'ticket' | 'sha256'>): string => `${record.workspace}/${record.ticket}/${record.sha256}`;

const EXACT_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

// Parse the fraction separately because Date.parse cuts it to milliseconds.
function exactTime(value: string): { seconds: number; fraction: string } | undefined {
  const match = EXACT_TIME.exec(value);
  const ms = match === null ? NaN : Date.parse(`${match[1]!}${match[3]!}`);
  return Number.isFinite(ms) ? { seconds: ms / 1000, fraction: (match![2] ?? '').replace(/0+$/, '') } : undefined;
}

function laterThan(a: { seconds: number; fraction: string }, b: { seconds: number; fraction: string }): boolean {
  if (a.seconds !== b.seconds) {
    return a.seconds > b.seconds;
  }
  const width = Math.max(a.fraction.length, b.fraction.length);
  return a.fraction.padEnd(width, '0') > b.fraction.padEnd(width, '0');
}

const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// An absent, invalid or unknown starting commit means the changed paths are unknown.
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

// Unknown changes count as touching scope. Without globs, any changed path counts.
export function touchesScope(globs: readonly string[], changed: readonly string[] | undefined): boolean {
  if (changed === undefined) {
    return true;
  }
  if (globs.length === 0) {
    return changed.length > 0;
  }
  return changed.some((path) => globs.some((glob) => glob === path || matchesGlob(path, glob)));
}

export const scopeGlobs = (fields: Map<string, string>): string[] => [...(taskScope(fields) ?? []), ...mayTouch(fields)];

// A failed or truncated Git diff throws so a follow-up can fall back to a full check.
export async function movedIntoScope(checkout: string, from: string | null, to: string, globs: readonly string[]): Promise<boolean> {
  return to !== from && touchesScope(globs, await changedPaths(checkout, from, to));
}

export class Rechecks {
  readonly #options: RecheckOptions;
  readonly #retries = new Map<string, number>();

  constructor(options: RecheckOptions) {
    this.#options = options;
  }

  // Call only after a retry stores its record.
  retried(record: CheckRecord): void {
    this.#retries.set(retryKey(record), (this.#retries.get(retryKey(record)) ?? 0) + 1);
  }

  async retryFollows(record: CheckRecord): Promise<boolean> {
    if ((this.#retries.get(retryKey(record)) ?? 0) >= MAX_RETRIES || !(await this.#allowed(record.workspace))) {
      return false;
    }
    const queued = await this.#options.queued();
    return queued.some((entry) => entry.workspace === record.workspace && entry.ticket === record.ticket && !entry.force);
  }

  // Defer merge-triggered re-checks so one branch resolution failure can drop all
  // of them in that workspace. Check again for pending or running checks before triggering.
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

  // Only a lands_after merge strictly later than check start qualifies.
  // An unreadable landing is skipped and logged once per sweep.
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

  // A failed policy read closes the gate.
  async #allowed(workspace: string): Promise<boolean> {
    return this.#options.allowed === undefined || (await this.#options.allowed(workspace).catch(() => false));
  }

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

  #retry(record: CheckRecord): void {
    if ((this.#retries.get(retryKey(record)) ?? 0) < MAX_RETRIES && this.#options.now() - Date.parse(record.ended_at) >= RETRY_AFTER_MS) {
      this.#options.trigger(record.workspace, record.ticket, 'retry');
    }
  }
}
