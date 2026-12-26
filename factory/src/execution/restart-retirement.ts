// Restart holds the operation lock while it retires the prior run and records the claim.
// A final routing refusal triggers restoration of the worktree and branch. Once archiving starts,
// a failure leaves the hold available for recovery.
import { randomUUID } from 'node:crypto';
import { type BigIntStats, lstatSync, readFileSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { FactoryError } from '../errors.js';
import { type Job, madeWorktree } from '../jobs.js';
import { checkRetirable, discardRetiredWorktree, holdLocations, restoreRetiredWorktree, RetirementError, type RetiredWorktree, retireWorktree } from '../worktree.js';
import { archiveWithFindings } from './archive.js';
import { type Kept, saveKept } from './kept-files.js';
import type { LockPort } from './ports.js';
import { exists } from './shared.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { restartRecheck } from './workflow-hook-holds.js';

export interface RetireAndClaimInput<T> {
  ports: WorkflowPorts;
  old: Job;
  checkout: string;
  // Use the expected path when the job has no worktree recorded.
  worktree: string;
  keepFiles: boolean;
  checkRouting: () => Promise<void>;
  // Check under the Git lock. True means the branch exists and can be retired.
  branchCheck: () => Promise<boolean>;
  // Revalidate the claim and return the snapshot whose hooks were verified, with its budget.
  prepare: () => Promise<Buffer>;
  claimWith: (snapshot: Buffer) => Promise<T>;
}

export interface RetiredAndClaimed<T> {
  claim: T;
  archived: string;
  saved: Kept | undefined;
  retired: RetiredWorktree;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function systemCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'an unexpected error';
}

// Use only the system code for an unexpected error. Its text may contain host paths.
// Wrap it so the recovery note reaches the caller instead of internal_error.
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

// withLock can mask the work's error if release fails. Preserve its recovery details,
// but treat a reported restore as unconfirmed so the staged files are kept.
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

// Call after the runner has drained, with the operation lock held.
// Stage kept files before retirement. If restoration is unconfirmed, preserve the staging
// because it may hold the only copy.
export async function retireAndClaim<T>(input: RetireAndClaimInput<T>): Promise<RetiredAndClaimed<T>> {
  const { ports, old, worktree } = input;
  const { workspace, ticket } = old;
  const label = `${workspace}/${ticket}`;
  let staging: string | undefined;
  let saved: Kept | undefined;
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
    // Hold the decision lock through the claim so a Stop settlement cannot interleave.
    release = await restartRecheck(ports, old);
    // Validate the claim before retirement. Launch checks the hook bytes again.
    await input.checkRouting();
    const snapshot = await input.prepare();
    // Record the hold before lock release so a release error can report its locations.
    let held: RetiredWorktree | undefined;
    await gitLockedOwn(ports.locks, workspace, label, async () => {
      held = await retireWorktree(input.checkout, worktree, (await input.branchCheck()) ? old.branch : null, workspace, ticket, old.branch, madeWorktree(old));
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
      await input.checkRouting();
      archiving = true;
      const name = await archiveWithFindings(ports.store, old);
      return { claim: await input.claimWith(snapshot), archived: `jobs/${workspace}/${name}`, saved, retired };
    } catch (error) {
      if (archiving) {
        notPutBack = true;
        throw noted(error, ` ${await holdLocations(retired)}`, label);
      }
      const failure = await gitLockedOwn(ports.locks, workspace, label, () => restoreRetiredWorktree(retired)).then(() => undefined, (undo: unknown) => undo);
      if (failure !== undefined) {
        notPutBack = true;
        throw noted(error, failure instanceof RetirementError ? ` ${failure.message}` : ` The old run could not be put back: ${message(failure)}. ${await holdLocations(retired)}`, label);
      }
      throw error;
    }
  } catch (error) {
    notPutBack ||= error instanceof RetirementError && !error.restored;
    const removing = staging !== undefined && !notPutBack;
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
    throw noted(outcome, saved !== undefined && saved.paths.length > 0 ? ` The files kept from the old worktree are in ${saved.dir}.` : '', label);
  } finally {
    // A release failure cannot undo the recorded claim.
    await release?.().catch((failure: unknown) => console.error(`${label}: the restart's decision lock could not be released: ${message(failure)}`));
  }
}

// Mark a restore unconfirmed if cleanup failed.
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

// Call after recording the claim. A failed discard is logged and launch can proceed.
// A failed Git lock acquisition or release can leave this process holding the lock. Free it
// so launch cannot deadlock. Return start_failed if it cannot be freed.
export async function discardRestartHold(locks: Pick<LockPort, 'gitLocked'>, workspace: string, ticket: string, retired: RetiredWorktree, lockFile: string): Promise<FactoryError | undefined> {
  const label = `${workspace}/${ticket}`;
  let own: unknown;
  // Undefined if the lock callback never ran. Null if stat failed.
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
    // If the lock stat is missing, look for a lock owned by this process before yielding.
    const taking = held === undefined;
    held ??= leftByThisProcess(lockFile, label);
    const where = error === own ? '' : discarded ? ' (the Git lock\'s release after the old run\'s hold was discarded)' : ` The old run's hold was not discarded. ${await holdLocations(retired)}`;
    console.error(`${label}: ${message(error)}${where}`);
    return held === null ? undefined : freeOwnLock(lockFile, held, label, taking);
  });
}

// tryLock can link the lock before failing to remove its temp file. Inspect synchronously
// before the next queued Git operation can create a lock with this PID.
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

// Check device, inode and ctime before moving the lock. Recheck the file after the move
// because another process can replace it between the check and the rename.
async function freeOwnLock(lockFile: string, held: BigIntStats, label: string, taking: boolean): Promise<FactoryError | undefined> {
  const same = (now: BigIntStats, changed = true): boolean => now.dev === held.dev && now.ino === held.ino && (!changed || now.ctimeNs === held.ctimeNs);
  try {
    const now = await lstat(lockFile, { bigint: true }).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (now === null || !same(now)) {
      return undefined;
    }
    const aside = join(dirname(lockFile), `.${basename(lockFile)}.${randomUUID()}.released`);
    await rename(lockFile, aside);
    // Rename changes ctime, so check only the device and inode here.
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
