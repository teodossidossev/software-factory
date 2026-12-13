// The end of one Task check attempt: its commit (the classic record and the Task text it checked)
// and its unified result (src/review-result-store.ts), at most one per attempt, with what its Claude
// session measured; and sf serve's attempts still under way, tracked from before their session can
// be launched until their result is written, which sf serve's shutdown waits for a while
// (drainCheckAttempts). Only the classic record counts for readiness; the result is a shadow.
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type CheckRunSettings, recordCheckResult, resultGapLine, type ResultSite } from './review-result-store.js';
import type { ReviewFailureReason } from './review-results.js';
import { type CheckRun, type CheckStore, recordVerdict } from './task-check.js';

// How long sf serve's shutdown waits for the check attempts under way.
export const CHECK_ATTEMPT_DRAIN_MS = 5_000;

type CheckSite = Pick<ResultSite, 'workspace' | 'ticket'>;

// The result of the run's attempt beside the record's path, the checks directory made when missing
// (a result is written only into a directory of its own: writeResult); reason: why the attempt itself
// failed, else the record's effective verdict. Never throws: a failure is logged as resultGapLine.
async function recordAttempt(store: CheckStore, run: CheckRun, settings: CheckRunSettings, reason?: ReviewFailureReason): Promise<void> {
  const { record } = run;
  let classic: string;
  try {
    classic = store.path(record.workspace, record.ticket, record.sha256);
    await mkdir(dirname(classic), { recursive: true, mode: 0o700 });
  } catch { // the shadow record only: no place for it, the gap is logged, the classic outcome stands
    console.error(resultGapLine(record, 'task_check'));
    return;
  }
  await recordCheckResult(dirname(store.root), classic, record, reason === undefined ? recordVerdict(record) : 'failed', settings, { usage: run.usage, reason });
}

// The commit of a check that ended (sf check-task, sf serve's manual and automatic checks): its
// record and Task text (write, the path returned; with signal, writeUnless: nothing, undefined, when
// a cancel came first), then its unified result with settings, the review's model and effort. A run
// whose checkout could not be removed (cleanupFailure) commits nothing: its result says cleanup
// failed and its error is thrown. A commit that throws: its result says commit failed, and the
// error is thrown. A cancel (run.cancelled, or one writeUnless saw) once a session was launched
// (Claude's, with its usage, or a Codex process of the check: run.launched): its result says
// cancelled; before either was launched, there is no result (with no signal, the
// record is still written). Otherwise the result has the record's effective verdict.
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
  await shadow(run.cancelled === true ? 'cancelled' : undefined);
  return path;
}

// A check run in its checkout (run), then the checkout removed (remove). run's own error is thrown,
// a removal that fails as well only logged; a removal that fails once run returned is returned with
// its run as cleanupFailure, the usage run took kept (commitCheck commits nothing then, and throws it).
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

// sf serve's check attempts under way, each with the ticket it checks.
const pending = new Set<{ site: CheckSite; done: Promise<void> }>();

// One of sf serve's check attempts, tracked from this call (made before its setup's first await, so
// before it can launch a session) until the promise given to the returned function settles (none:
// at once); that function returns the promise it was given.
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

// Waits until no check attempt is under way (one that starts meanwhile too), at most ms; then logs
// one resultGapLine for each attempt still under way. Never throws.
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
