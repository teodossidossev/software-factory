// The check record decides readiness. The separate attempt result records evidence and usage.
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type CheckRunSettings, recordCheckResult, resultGapLine, type ResultSite } from './review-result-store.js';
import type { ReviewFailureReason } from './review-results.js';
import { type CheckRun, type CheckStore, recordVerdict } from './task-check.js';

export const CHECK_ATTEMPT_DRAIN_MS = 5_000;

type CheckSite = Pick<ResultSite, 'workspace' | 'ticket'>;

// An uncommitted attempt may need a checks directory before its result can be written.
// Result recording never throws. It logs write failures without changing readiness.
async function recordAttempt(store: CheckStore, run: CheckRun, settings: CheckRunSettings, reason?: ReviewFailureReason): Promise<void> {
  const { record } = run;
  let classic: string;
  try {
    classic = store.path(record.workspace, record.ticket, record.sha256);
    await mkdir(dirname(classic), { recursive: true, mode: 0o700 });
  } catch { // Invalid check path or mkdir failed. Log the missing result.
    console.error(resultGapLine(record, 'task_check'));
    return;
  }
  await recordCheckResult(dirname(store.root), classic, record, reason === undefined ? recordVerdict(record) : 'failed', settings, { usage: run.usage, reason });
}

// A signal abort before commit returns undefined. Record cancellation only if a session
// or process launched. Cleanup failure prevents committing the check record.
export async function commitCheck(store: CheckStore, run: CheckRun, settings: CheckRunSettings, signal?: AbortSignal): Promise<string | undefined> {
  const launched = run.usage !== undefined || run.launched === true;
  const shadow = async (reason?: ReviewFailureReason): Promise<void> => {
    if (launched || run.cancelled !== true) {
      await recordAttempt(store, run, settings, reason);
    }
  };
  if (run.cleanupFailure !== undefined) {
    await shadow('cleanup failed');
    throw run.cleanupFailure.cause;
  }
  let path: string | undefined;
  try {
    // Without a signal, commit even if the run says it was cancelled.
    path = signal === undefined ? await store.write(run.record, run.task) : await store.writeUnless(run.record, signal, run.task);
  } catch (error) {
    await shadow('commit failed');
    throw error;
  }
  if (path === undefined) {
    if (launched) {
      await recordAttempt(store, run, settings, 'cancelled');
    }
    return undefined;
  }
  // Commit the check record and Task text first so they survive a stop during attempt logging.
  await shadow(run.cancelled === true ? 'cancelled' : undefined);
  return path;
}

// Preserve the run error if cleanup also fails. Capture a cleanup failure on a completed
// run so its attempt result keeps the usage.
export async function removedAfter(run: () => Promise<Omit<CheckRun, 'task'>>, remove: () => Promise<void>): Promise<Omit<CheckRun, 'task'>> {
  let built: Omit<CheckRun, 'task'>;
  try {
    built = await run();
  } catch (error) {
    await remove().catch((cleanup: unknown) => console.error(cleanup));
    throw error;
  }
  return remove().then(() => built, (cause: unknown) => ({ ...built, cleanupFailure: { cause } }));
}

const pending = new Set<{ site: CheckSite; done: Promise<void> }>();

// Register before setup can yield so shutdown can see the attempt.
// Pass the completion promise to the returned function, or omit it to finish immediately.
export function checkAttempt(site: CheckSite): <T>(until?: Promise<T>) => Promise<T | undefined> {
  let end!: () => void;
  const entry = { site: { workspace: site.workspace, ticket: site.ticket }, done: new Promise<void>((resolve) => {
    end = () => {
      pending.delete(entry);
      resolve();
    };
  }) };
  pending.add(entry);
  return <T>(until: Promise<T | undefined> = Promise.resolve(undefined)) => {
    until.then(end, end);
    return until;
  };
}

// Drain attempts that start during the wait too. On timeout, log each pending attempt.
// A failed check attempt does not reject the wait.
export async function drainCheckAttempts(ms = CHECK_ATTEMPT_DRAIN_MS, log: (line: string) => void = (line) => console.error(line)): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), ms);
  });
  try {
    while (pending.size > 0) {
      const settled = Promise.all([...pending].map((entry) => entry.done)).then(() => false as const);
      if (await Promise.race([settled, expired])) {
        for (const entry of pending) {
          log(resultGapLine(entry.site, 'task_check'));
        }
        return;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
