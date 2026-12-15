// The user's confirmation of a job's paired screenshots (ADR 0006, "Paired screenshots"):
// a complete capture with differences does not stop the job, but the automatic landing does not
// land it until the user has confirmed the differences of its current visual result on the job
// page (the dashboard's screenshots-confirm route, actor dashboard) or with sf screenshots confirm
// (actor cli). The current visual result is the latest published one of the job's current
// iteration (visual-<iteration>.result-<attempt>.json in the job's folder), named by the SHA-256 of
// its exact bytes: the digest the workflow's gate stages as its bound ref. A confirmation is one
// visual_confirmed event of the job's log naming that SHA-256, never a workflow decision request
// (those hold the job at a stop); a later capture is another result and needs its own.
import { readdir, readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, now } from '../jobs.js';
import { readCommandAttempt } from '../review-result-store.js';
import type { ReviewResult } from '../review-results.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN } from '../task-file.js';
import { hasDifferences, VISUAL_STEP } from '../visual-result.js';
import type { JobStorePort, LockPort } from './ports.js';

// The refusal's code (http.ts answers it 409) and its words.
export const SCREENSHOTS_UNCONFIRMABLE = 'screenshots_unconfirmable';
export const CONFIRM_REFUSALS = {
  sha256: 'Give the SHA-256 of the current screenshot result.',
  finished: 'The job is finished.',
  none: 'The job has no screenshots to confirm.',
  other: (current: string): string => `These are not the job's current screenshots: the current ones are ${current}.`,
  same: 'The current screenshots have no differences to confirm.',
} as const;

// Who confirmed: the CLI (sf screenshots confirm) or the job page (either port).
export type ConfirmActor = 'cli' | 'dashboard';
export interface Confirmation { sha256: string; at: string; actor: ConfirmActor }
// What the job's detail shows (dashboard-payloads.ts): the current result's SHA-256, which the page sends back, and its confirmation.
export type VisualConfirmation = { sha256: string; confirmed: { at: string; actor: ConfirmActor } | null } | null;

const SHA256 = /^[0-9a-f]{64}$/u;
// A visual result file of the job's folder: its iteration and attempt.
const VISUAL_RESULT = /^visual-([1-9][0-9]*)\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/u;

// The job's current visual result (the file's header) with the SHA-256 of its exact bytes; undefined
// when the current iteration has none (or the job's folder is missing); unreadable when its newest one
// does not read back (readCommandAttempt: a linked, malformed or mismatched file), which nothing older
// stands in for. Never throws.
export async function currentVisualResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<{ result: ReviewResult; sha256: string } | 'unreadable' | undefined> {
  let names: string[];
  try {
    names = await readdir(jobs.dir(job.workspace, job.ticket));
  } catch (error) { // no folder: no result; one that cannot be listed may hide the newest
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'unreadable';
  }
  const attempts = names.flatMap((name) => {
    const match = VISUAL_RESULT.exec(name);
    return match !== null && Number(match[1]) === job.iteration ? [match[2]!] : [];
  }).sort();
  const newest = attempts.at(-1);
  if (newest === undefined) {
    return undefined;
  }
  const read = await readCommandAttempt(jobs, job, VISUAL_STEP, job.iteration, newest, { evidence: true });
  return read === undefined ? 'unreadable' : { result: read.result, sha256: read.sha256 };
}

// The first visual_confirmed event of the job's log naming sha256, or undefined; a line that does not
// parse, or an event of another shape, says nothing.
export async function confirmationOf(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket'>, sha256: string): Promise<Confirmation | undefined> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  for (const line of text.split('\n')) {
    if (!line.includes('"visual_confirmed"')) {
      continue;
    }
    try {
      const record = JSON.parse(line) as { type?: unknown; sha256?: unknown; actor?: unknown; at?: unknown };
      if (record.type === 'visual_confirmed' && record.sha256 === sha256 && (record.actor === 'cli' || record.actor === 'dashboard') && typeof record.at === 'string') {
        return { sha256, at: record.at, actor: record.actor };
      }
    } catch { // a line that is not JSON says nothing
    }
  }
  return undefined;
}

// What the job's detail shows: while the current result has a different case, its SHA-256 and its
// confirmation (null before it); null otherwise (no result, an unreadable one, no difference).
export async function visualConfirmation(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<VisualConfirmation> {
  const current = await currentVisualResult(jobs, job);
  if (current === undefined || current === 'unreadable' || !hasDifferences(current.result.visual)) {
    return null;
  }
  const confirmed = await confirmationOf(jobs, job, current.sha256);
  return { sha256: current.sha256, confirmed: confirmed === undefined ? null : { at: confirmed.at, actor: confirmed.actor } };
}

// Whether the automatic landing waits for the user's confirmation (auto-land-eligibility.ts): the current
// result has a different case, whatever else failed, and no confirmation names it; unreadable when it
// cannot be read.
export async function screenshotsUnconfirmed(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<boolean | 'unreadable'> {
  const current = await currentVisualResult(jobs, job);
  if (current === 'unreadable') {
    return 'unreadable';
  }
  return current !== undefined && hasDifferences(current.result.visual) && (await confirmationOf(jobs, job, current.sha256)) === undefined;
}

const refuse = (message: string): FactoryError => new FactoryError(SCREENSHOTS_UNCONFIRMABLE, message);

// The user's confirmation of the job's current screenshots by their SHA-256 (the file's header), under
// the operation lock: refused (screenshots_unconfirmable) for a sha256 that is not 64 lowercase hex
// digits, a merged, aborted or archived job, no current visual result, another result than the current
// one (the refusal names the current one) and one without a different case. One visual_confirmed event;
// a confirmation of the same result again returns the first and appends nothing.
export function confirmScreenshots(ports: { store: Pick<JobStorePort, 'jobs'>; locks: Pick<LockPort, 'locked'> }, workspace: string, ticket: string, sha256: string, actor: ConfirmActor): Promise<Confirmation> {
  return ports.locks.locked(async () => {
    const { jobs } = ports.store;
    if (!SHA256.test(sha256)) {
      throw refuse(CONFIRM_REFUSALS.sha256);
    }
    if (!TICKET_PATTERN.test(ticket)) {
      throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
    }
    const job = await jobs.read(workspace, ticket);
    if (job === undefined) {
      // Archived (merged, or reset since): finished; never there: no job.
      if ((await jobs.listAll()).some((dir) => dir.workspace === workspace && dir.archived && dir.job?.ticket === ticket)) {
        throw refuse(CONFIRM_REFUSALS.finished);
      }
      throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
    }
    if (job.state === 'aborted' || job.mr?.state === 'merged') {
      throw refuse(CONFIRM_REFUSALS.finished);
    }
    const current = await currentVisualResult(jobs, job);
    if (current === undefined || current === 'unreadable') {
      throw refuse(CONFIRM_REFUSALS.none);
    }
    if (current.sha256 !== sha256) {
      throw refuse(CONFIRM_REFUSALS.other(current.sha256));
    }
    if (!hasDifferences(current.result.visual)) {
      throw refuse(CONFIRM_REFUSALS.same);
    }
    const first = await confirmationOf(jobs, job, sha256);
    if (first !== undefined) {
      return first;
    }
    const at = now();
    await jobs.appendEvent(workspace, ticket, { ts: at, iteration: job.iteration, type: 'visual_confirmed', sha256, actor, at });
    return { sha256, at, actor };
  });
}
