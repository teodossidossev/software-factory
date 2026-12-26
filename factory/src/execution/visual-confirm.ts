// Screenshot differences hold automatic landing (ADR 0006, Paired screenshots).
// The confirmation event names the SHA-256 of the result's exact bytes.
// A new capture needs its own confirmation.
// Confirmation is recorded in the job log without opening a workflow decision request.
import { readdir, readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, now } from '../jobs.js';
import { readCommandAttempt } from '../review-result-store.js';
import type { ReviewResult } from '../review-results.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN } from '../task-file.js';
import { hasDifferences, VISUAL_STEP } from '../visual-result.js';
import type { JobStorePort, LockPort } from './ports.js';

export const SCREENSHOTS_UNCONFIRMABLE = 'screenshots_unconfirmable';
export const CONFIRM_REFUSALS = {
  sha256: 'Give the SHA-256 of the current screenshot result.',
  finished: 'The job is finished.',
  none: 'The job has no screenshots to confirm.',
  other: (current: string): string => `These are not the job's current screenshots: the current ones are ${current}.`,
  same: 'The current screenshots have no differences to confirm.',
} as const;

export type ConfirmActor = 'cli' | 'dashboard';
export interface Confirmation { sha256: string; at: string; actor: ConfirmActor }
// The outer null means there are no confirmable differences. A null confirmed means the user
// has not confirmed the result. The dashboard sends back its sha256 to confirm it.
export type VisualConfirmation = { sha256: string; confirmed: { at: string; actor: ConfirmActor } | null } | null;

const SHA256 = /^[0-9a-f]{64}$/u;
const VISUAL_RESULT = /^visual-([1-9][0-9]*)\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/u;

// If this iteration's newest result can't be read, return 'unreadable' to block stale approvals.
// Undefined means no result was found. Never throws.
export async function currentVisualResult(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<{ result: ReviewResult; sha256: string } | 'unreadable' | undefined> {
  let names: string[];
  try {
    names = await readdir(jobs.dir(job.workspace, job.ticket));
  } catch (error) { // A listing error can hide a result.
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

// Use the first matching confirmation even if the log contains duplicates.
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
    } catch { // Skip a line with malformed JSON.
    }
  }
  return undefined;
}

export async function visualConfirmation(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<VisualConfirmation> {
  const current = await currentVisualResult(jobs, job);
  if (current === undefined || current === 'unreadable' || !hasDifferences(current.result.visual)) {
    return null;
  }
  const confirmed = await confirmationOf(jobs, job, current.sha256);
  return { sha256: current.sha256, confirmed: confirmed === undefined ? null : { at: confirmed.at, actor: confirmed.actor } };
}

// Any differing case requires confirmation, even if other cases failed.
export async function screenshotsUnconfirmed(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<boolean | 'unreadable'> {
  const current = await currentVisualResult(jobs, job);
  if (current === 'unreadable') {
    return 'unreadable';
  }
  return current !== undefined && hasDifferences(current.result.visual) && (await confirmationOf(jobs, job, current.sha256)) === undefined;
}

const refuse = (message: string): FactoryError => new FactoryError(SCREENSHOTS_UNCONFIRMABLE, message);

// The operation lock keeps concurrent confirmations from appending twice.
// A repeated confirmation returns the first event's details.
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
