// Restart's retirement of the old run and its claim of the new one, once the old runner has stopped:
// the kept files staged (--keep-files), the job and its hold checked again (restartRecheck, its
// decision lock held to the end), the final claim prepared, the old worktree and branch set aside
// reversibly under the workspace's Git lock (src/worktree.ts retireWorktree), then the engine
// selected again under its lock, held through the archive and the claim. A refusal of that last
// selection (the engine settings, the live routing check, a switch the prepared bytes cannot serve)
// puts the old worktree and branch back once the engine lock is released, so the old run stays as it
// was; once the archive begins, the hold stays and a failure names its locations. After the claim is
// recorded, discardRestartHold drops the hold. Git and the runner's shutdown stay outside the engine lock.
import { randomUUID } from 'node:crypto';
import { type BigIntStats, lstatSync, readFileSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { FactoryError } from '../errors.js';
import type { Job } from '../jobs.js';
import { type ClaimEngine, type ClaimRequest, withClaimEngine, type WorkspaceEngine } from '../workspace-engine.js';
import { checkRetirable, discardRetiredWorktree, holdLocations, restoreRetiredWorktree, RetirementError, type RetiredWorktree, retireWorktree } from '../worktree.js';
import { archiveWithFindings } from './archive.js';
import { type Kept, logKeptStays, saveKept } from './kept-files.js';
import type { LockPort } from './ports.js';
import { exists } from './shared.js';
import { prepareRestartClaim, restartClaimBytes } from './workflow-budget.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { restartRecheck } from './workflow-hook-holds.js';

export interface RetireAndClaimInput<T> {
  ports: WorkflowPorts;
  old: Job;
  checkout: string;
  // The old worktree's path (job.worktree, else where it would be).
  worktree: string;
  keepFiles: boolean;
  claim: ClaimRequest;
  // The branch check of the Restart, repeated under the retirement's Git lock: true when the old branch exists and may go.
  branchCheck: () => Promise<boolean>;
  // The claim's bytes for an engine (its snapshot, its budget fuse), for prepareRestartClaim.
  prepare: (engine: WorkspaceEngine) => Promise<Buffer>;
  // The new claim's record, under the final engine lock, after the archive.
  claimWith: (engine: ClaimEngine, snapshot: Buffer) => Promise<T>;
}

export interface RetiredAndClaimed<T> {
  claim: T;
  archived: string;
  saved: Kept | undefined;
  retired: RetiredWorktree;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// An error's system code (EIO, ...), for a message shown to the caller in place of its text.
function systemCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'an unexpected error';
}

// The error with note appended to its message in place, so its class, code and fields are kept. An
// error that is not a FactoryError would reach the caller as internal_error, its note lost: it becomes
// restart_failed, its system code alone in the message (its own text may hold host paths) and the
// original logged.
function noted(error: unknown, note: string, label: string): unknown {
  if (note === '') {
    return error;
  }
  if (error instanceof FactoryError) {
    error.message = `${error.message}${note}`;
    return error;
  }
  console.error(`${label}:`, error);
  return new FactoryError('restart_failed', `The restart failed (${systemCode(error)}).${note}`);
}

// work under the workspace's Git lock. A failed release replaces the callback's error (withLock), so
// that error is captured inside the callback: when work failed, its own error is thrown, carrying its
// recovery details, and the release's failure is logged. A RetirementError that reports the old run
// untouched or put back is not trusted once the lock failed after it: it becomes restored false, its
// failing operation kept and the release's failure named by its system code (its text may hold host
// paths), so the kept files' staging stays.
async function gitLockedOwn<T>(locks: Pick<LockPort, 'gitLocked'>, workspace: string, label: string, work: () => Promise<T>): Promise<T> {
  let own: { error: unknown } | undefined;
  try {
    return await locks.gitLocked(workspace, () => work().catch((error: unknown) => {
      own = { error };
      throw error;
    }));
  } catch (error) {
    if (own !== undefined && own.error !== error) {
      console.error(`${label}: the workspace's Git lock could not be released: ${message(error)}`);
      if (own.error instanceof RetirementError && own.error.restored) {
        throw new RetirementError(`${own.error.failure} The workspace's Git lock could not be released afterwards (${systemCode(error)}), so the old worktree and branch are not confirmed as they were; check them before relying on them.`, false, own.error.failure);
      }
      throw own.error;
    }
    throw error;
  }
}

// Retires the old run and claims the new one (the file's header). Throws the refusal as it came, its
// code and message kept: with nothing changed, or the old worktree and branch fully put back, the
// kept files' staging is removed; otherwise the staging stays (named per the kept-files rule) and the
// message names the recovery locations left. A failed removal of the staging or release of the
// decision lock is logged and named, and the outcome is then not reported complete (cleanupFailed). With --keep-files the old
// worktree's directory and registration are checked (checkRetirable) before anything is staged.
export async function retireAndClaim<T>(input: RetireAndClaimInput<T>): Promise<RetiredAndClaimed<T>> {
  const { ports, old, worktree } = input;
  const { workspace, ticket } = old;
  const label = `${workspace}/${ticket}`;
  // The kept files' staging folder, from its creation on, and what was saved into it.
  let staging: string | undefined;
  let saved: Kept | undefined;
  // Whether the old worktree is not back where it was: the staged files may be the only copy then.
  let notPutBack = false;
  let release: (() => Promise<void>) | undefined;
  try {
    if (input.keepFiles && old.base_commit !== null && (await exists(worktree))) {
      await ports.locks.gitLocked(workspace, () => checkRetirable(input.checkout, worktree));
      const stateDir = ports.settings.config.stateDir;
      await mkdir(join(stateDir, 'tmp'), { recursive: true, mode: 0o700 });
      staging = await mkdtemp(join(stateDir, 'tmp', `restart-${ticket}-`));
      saved = await saveKept(worktree, old.base_commit, staging, label);
    }
    // The runner drained: the job and its hold checked again under the decision lock, held through the archive and the claim (a Stop's settlement is serialized with it).
    release = await restartRecheck(ports, old);
    // The final claim prepared and validated now, before anything is retired: the selected engine's (a failure refuses), the other best effort (workflow-budget.ts).
    const prepared = await withClaimEngine(input.claim, (engine) => prepareRestartClaim(engine.engine, input.prepare));
    // Recorded inside the Git lock: a lock that fails to release after the retirement is not an untouched
    // refusal, and one that fails after a failed retirement keeps the retirement's error, never reported
    // put back (gitLockedOwn).
    let held: RetiredWorktree | undefined;
    await gitLockedOwn(ports.locks, workspace, label, async () => {
      held = await retireWorktree(input.checkout, worktree, (await input.branchCheck()) ? old.branch : null, workspace, ticket, old.branch);
    }).catch(async (error: unknown) => {
      if (held !== undefined) {
        notPutBack = true;
        throw noted(error, ` ${await holdLocations(held)}`, label);
      }
      throw error;
    });
    const retired = held!;
    let archiving = false;
    try {
      // The engine selected again under its lock, which holds through the archive and the claim.
      const done = await withClaimEngine(input.claim, async (engine) => {
        // The bytes prepared for this selection before the retirement (a workflow claim's: the snapshot its precheck verified,
        // hooks included; a script changed since is caught at launch); recalibrated at this run's created_at.
        const snapshot = restartClaimBytes(prepared, engine.engine);
        archiving = true;
        const name = await archiveWithFindings(ports.store, old);
        return { claim: await input.claimWith(engine, snapshot), archived: `jobs/${workspace}/${name}` };
      });
      return { ...done, saved, retired };
    } catch (error) {
      if (archiving) {
        notPutBack = true;
        throw noted(error, ` ${await holdLocations(retired)}`, label);
      }
      // A refusal of the final selection: the old worktree and branch put back, the engine lock released.
      // A failed restore's own error names what is left, even when the lock's release fails after it.
      const failure = await gitLockedOwn(ports.locks, workspace, label, () => restoreRetiredWorktree(retired)).then(() => undefined, (undo: unknown) => undo);
      if (failure !== undefined) {
        notPutBack = true;
        // A RetirementError names what is left; a restore that could not start (its Git lock) leaves the whole hold.
        throw noted(error, failure instanceof RetirementError ? ` ${failure.message}` : ` The old run could not be put back: ${message(failure)}. ${await holdLocations(retired)}`, label);
      }
      throw error;
    }
  } catch (error) {
    notPutBack ||= error instanceof RetirementError && !error.restored;
    const removing = staging !== undefined && !notPutBack;
    // The cleanup after a failure (the staging's removal, the decision lock's release): what of it failed, logged and named by its system code.
    const failed: string[] = [];
    if (removing) {
      await rm(staging!, { recursive: true, force: true }).catch((failure: unknown) => {
        console.error(`${label}: the kept files' staging ${staging} could not be removed: ${message(failure)}`);
        failed.push(`the kept files' staging could not be removed (${systemCode(failure)})`);
      });
    }
    const releasing = release;
    release = undefined;
    await releasing?.().catch((failure: unknown) => {
      console.error(`${label}: the restart's decision lock could not be released: ${message(failure)}`);
      failed.push(`the restart's decision lock could not be released (${systemCode(failure)})`);
    });
    const outcome = cleanupFailed(error, failed);
    if (removing) {
      throw outcome;
    }
    if (saved?.skipped === true) {
      logKeptStays(saved.dir, label);
    }
    throw noted(outcome, saved !== undefined && (saved.paths.length > 0 || saved.skipped) ? ` The files kept from the old worktree are in ${saved.dir}.` : '', label);
  } finally {
    // After a success: a failed release of the decision lock is logged; it never replaces the outcome.
    await release?.().catch((failure: unknown) => console.error(`${label}: the restart's decision lock could not be released: ${message(failure)}`));
  }
}

// A failure whose cleanup (failed: what of it failed) did not finish: never reported as complete. A
// RetirementError that reports the old run untouched or put back becomes restored false, its failing
// operation kept and the cleanup named; another FactoryError keeps its code with the cleanup appended;
// any other error is kept as it is (the cleanup is logged).
function cleanupFailed(error: unknown, failed: string[]): unknown {
  if (failed.length === 0) {
    return error;
  }
  const what = `${failed.join('; ')} afterwards`;
  if (error instanceof RetirementError && error.restored) {
    return new RetirementError(`${error.failure} ${what[0]!.toUpperCase()}${what.slice(1)}, so the restart did not finish cleaning up; check the old worktree and branch before relying on them.`, false, error.failure);
  }
  if (error instanceof FactoryError) {
    error.message = `${error.message} ${what[0]!.toUpperCase()}${what.slice(1)}.`;
  }
  return error;
}

// Drops the old run's hold once the new claim is recorded, under the workspace's Git lock (lockFile:
// its file, Core.gitLocked's); a failure is logged with the locations left and the launch goes on.
// The discard's own error names them (kept when the lock's release fails after it, gitLockedOwn); a
// lock not acquired gets them appended. A release that failed, or a taking that failed after making
// the file, can leave the lock file naming this process, which the launch's own Git lock would wait on
// for ever (pid-lock.ts withLock): it is freed (freeOwnLock). Returns the launch's failure
// (start_failed) when it cannot be.
export async function discardRestartHold(locks: Pick<LockPort, 'gitLocked'>, workspace: string, ticket: string, retired: RetiredWorktree, lockFile: string): Promise<FactoryError | undefined> {
  const label = `${workspace}/${ticket}`;
  let own: unknown;
  // The lock file as the discard held it; set once the work ran (the lock was acquired).
  let held: BigIntStats | null | undefined;
  let discarded = false;
  return gitLockedOwn(locks, workspace, label, async () => {
    held = await lstat(lockFile, { bigint: true }).catch(() => null);
    await discardRetiredWorktree(retired).catch((error: unknown) => {
      own = error;
      throw error;
    });
    discarded = true;
  }).then(() => undefined, async (error: unknown) => {
    // Not acquired: first, before any await, the file a failed taking left (leftByThisProcess).
    const taking = held === undefined;
    held ??= leftByThisProcess(lockFile, label);
    const where = error === own ? '' : discarded ? ' (the Git lock\'s release after the old run\'s hold was discarded)' : ` The old run's hold was not discarded. ${await holdLocations(retired)}`;
    console.error(`${label}: ${message(error)}${where}`);
    return held === null ? undefined : freeOwnLock(lockFile, held, label, taking);
  });
}

// The lock file a failed taking of the workspace's Git lock left naming this process (pid-lock.ts
// tryLock: its temp file's removal failed after the link), or null. Read synchronously as the taking's
// rejection arrives: no other taking in this process can have made it then, as Core.gitLocked runs them
// one after another and the next one starts only after that rejection, with file work (an await) before
// its link; another process never writes this process's pid. A failed read is logged; the launch's own
// Git lock then meets the file.
function leftByThisProcess(lockFile: string, label: string): BigIntStats | null {
  try {
    const stats = lstatSync(lockFile, { bigint: true });
    return stats.isFile() && readFileSync(lockFile, 'utf8').trim().split(' ')[0] === String(process.pid) ? stats : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`${label}: the workspace's Git lock ${lockFile} could not be read: ${message(error)}`);
    }
    return null;
  }
}

// Frees the workspace's Git lock file a failed release (or taking) left behind: only while the file at lockFile is
// the one held (same device, inode and change time), so a lock taken since is never touched; moved
// aside, checked again (put back if another file came) and removed. undefined: the lock is free or
// not the one held; else start_failed naming the file to remove. taking: left by a failed taking, not a release.
async function freeOwnLock(lockFile: string, held: BigIntStats, label: string, taking: boolean): Promise<FactoryError | undefined> {
  const same = (now: BigIntStats, changed = true): boolean => now.dev === held.dev && now.ino === held.ino && (!changed || now.ctimeNs === held.ctimeNs);
  try {
    const now = await lstat(lockFile, { bigint: true }).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (now === null || !same(now)) {
      return undefined;
    }
    const aside = join(dirname(lockFile), `.${basename(lockFile)}.${randomUUID()}.released`);
    await rename(lockFile, aside);
    // The rename changes the change time; device and inode still name the file moved.
    const ours = same(await lstat(aside, { bigint: true }), false);
    if (!ours) {
      await link(aside, lockFile);
    }
    await rm(aside, { force: true }).catch((failure: unknown) => console.error(`${label}: ${aside} could not be removed: ${message(failure)}`));
    if (ours) {
      console.error(`${label}: the workspace's Git lock ${lockFile} was left held after its ${taking ? 'taking' : 'release'} failed; it was freed.`);
    }
    return undefined;
  } catch (error) {
    console.error(`${label}: the workspace's Git lock ${lockFile} could not be freed: ${message(error)}`);
    return new FactoryError('start_failed', `The workspace's Git lock ${lockFile} was left held ${taking ? 'after its taking for the discard of the old run\'s hold failed' : 'after the old run\'s hold was discarded'} and could not be freed (${systemCode(error)}), so the new worktree was not made; remove that file once no other Git work of the factory runs, then sf restart the ticket.`);
  }
}
