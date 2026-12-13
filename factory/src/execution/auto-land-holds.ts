// The automatic landing's holds of the run queue (src/execution/auto-land.ts). The landing's own hold is named after it, taken only on a free
// queue and released only while the queue is still held under that very reason (landingHolds: holdIfFree, releaseIfOwn, replaceHoldIfOwn, each
// one compare-and-change step under the queue's mutation lock, RunQueue.changeHold); a user's hold is never changed or released by the factory.
import type { RunQueue } from '../queue.js';
import type { LandingRecord } from './auto-land.js';

// The landings as listLandings gives them: the records and the files that could not be read.
type Listed = { records: Array<{ id: string; record: LandingRecord }>; unreadable: string[] };

// The landing's hold operations on the run queue; reasons are compared exactly as given.
export interface LandingHolds {
  // Taken only on a free queue: taken; own, held under this very reason already; other, held by anyone else (that hold stays as it is).
  holdIfFree(reason: string): Promise<'taken' | 'own' | 'other'>;
  // Released only while the queue is still held under this reason (the landing's own). Whether it released.
  releaseIfOwn(reason: string): Promise<boolean>;
  // The landing's own hold (or the failure's already: a replay) becomes the failure's, a free queue takes it, another's stays (other);
  // no queue pass follows, so the queue is held throughout.
  replaceHoldIfOwn(own: string, failure: string): Promise<'replaced' | 'taken' | 'other'>;
}

export function landingHolds(queue: Pick<RunQueue, 'changeHold'>): LandingHolds {
  return {
    holdIfFree: (reason) => queue.changeHold((hold) => {
      if (hold.held) return hold.hold_reason === reason ? 'own' : 'other';
      [hold.held, hold.hold_reason] = [true, reason];
      return 'taken';
    }),
    releaseIfOwn: (reason) => queue.changeHold((hold) => {
      if (!hold.held || hold.hold_reason !== reason) return false;
      [hold.held, hold.hold_reason] = [false, null];
      return true;
    }),
    replaceHoldIfOwn: (own, failure) => queue.changeHold((hold) => {
      if (hold.held && hold.hold_reason !== own && hold.hold_reason !== failure) return 'other';
      const was = hold.held;
      [hold.held, hold.hold_reason] = [true, failure];
      return was ? 'replaced' as const : 'taken' as const;
    }, false),
  };
}

// The landing's own hold: auto_land:<workspace>/<ticket>, the first 12 characters of its id and what it waits for. Taken before the updater is
// spawned and kept through the whole update (drain, build, a rollback that removes the updating marker, restart, installed smoke), so no queued
// job starts before a pass applies the outcome: released (#finish) or swapped for the failure hold (#held, replaceHoldIfOwn).
const WAITS = "holds the run queue until its update's outcome is applied";
const OWN_HOLD = new RegExp(`^auto_land:[^/\\s]+/\\S+ [0-9a-f]{12} ${WAITS}$`, 'u');
export const ownHold = (record: Pick<LandingRecord, 'key'>, id: string): string => `auto_land:${record.key.workspace}/${record.key.ticket} ${id.slice(0, 12)} ${WAITS}`;

// A hold left by an interrupted finish (sf serve's start and every pass of the automatic landing): a hold whose reason is a landing's own hold
// while no unfinished record has that hold (its record finished, or missing) is released, only while it is still that very hold (releaseIfOwn).
// Any other hold stays: a user's, a failure hold (the user releases it), and every hold while a record cannot be read. Whether it released.
export async function releaseStaleHold(listed: Listed, reason: string | null, releaseIfOwn: (reason: string) => Promise<boolean>): Promise<boolean> {
  if (reason === null || !OWN_HOLD.test(reason) || listed.unreadable.length > 0) return false;
  return listed.records.some(({ id, record }) => record.status !== 'finished' && ownHold(record, id) === reason) ? false : releaseIfOwn(reason);
}

// sf serve's start, before the run queue may start anything: a stale hold released (releaseStaleHold), then each landing whose update was
// spawned and is not applied yet takes its own hold (a free queue only; a user's hold stays as it is): one still updating, whatever its result
// (none yet: this sf serve may be its restart's, the smoke to come; restart_pending; a failure such as serve_not_started or smoke_failed not
// applied yet), or spawned and not updating yet. The automatic landing's pass releases it (#finish) or swaps it for the failure hold (#held).
export async function serveStartHolds(listed: Listed, reason: string | null, queue: Pick<LandingHolds, 'holdIfFree' | 'releaseIfOwn'>): Promise<void> {
  await releaseStaleHold(listed, reason, (stale) => queue.releaseIfOwn(stale));
  for (const { id, record } of listed.records.filter(({ record: one }) => one.status === 'updating' || (one.status === 'planner_wait' && one.update_started_at !== null))) {
    await queue.holdIfFree(ownHold(record, id));
  }
}
