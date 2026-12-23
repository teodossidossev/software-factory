// The automatic landing's steps inside the classic parts (src/execution/auto-land.ts): the Skip of a simplification offer by rule
// (ReviewsPart), the attempted commit of a landing's merge and the checks of a recovered branch's push (MrPart), each one call there.
import { FactoryError } from '../errors.js';
import { type Job, now, type SimplifyRecord } from '../jobs.js';
import type { JobStorePort, SettingsPort } from './ports.js';

export { checkRecoveryPush, recoveryRequest } from './auto-land-recovery.js';

// Where jobs land by themselves (autoLand, the registry now) a simplification offer with suggestions is skipped by rule as the user's
// Skip is (the record's skipped_by and the simplify_chosen event's by: rule); MR preparation follows. Whether it skipped.
export async function skipSimplifyByRule(settings: SettingsPort, store: JobStorePort, job: Job, record: Extract<SimplifyRecord, { suggestions: unknown }>): Promise<boolean> {
  if ((await settings.resolve(job.workspace).catch(() => undefined))?.autoLand !== true) {
    return false;
  }
  const at = now();
  await store.jobs.writeSimplify(job.workspace, job.ticket, job.iteration, { ...record, skipped_at: at, skipped_by: 'rule' });
  await store.jobs.appendEvent(job.workspace, job.ticket, { ts: at, iteration: job.iteration, type: 'simplify_chosen', choice: 'skip', suggestions: record.suggestions.length, by: 'rule' });
  return true;
}

// The automatic landing's merge (landing: its attempted commit) goes only while the commit found (what: the prepared commit, or the head
// the merge check tested) is the attempted one (landing_head_moved otherwise); a merge by hand has no landing.
export function checkLandingHead(landing: { sha: string } | undefined, found: string | null, what: string): void {
  if (landing !== undefined && found !== landing.sha) {
    throw new FactoryError('landing_head_moved', `${what} is not the attempted ${landing.sha}.`);
  }
}
