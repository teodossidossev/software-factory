// The hand-over's proof of the checkout a managed preview may run in (src/managed-preview.ts):
// preview-checkout.json in the job's folder, written by a workflow job's hand-over
// (src/execution/handover-steps.ts) under the workspace's Git lock, right before the checkout
// changes, with the hand-over's own time and commit. It names the job's run (workspace, ticket,
// created_at), the hand-over (at, saved) and the checkout by one digest: the SHA-256 of the
// checkout's canonical path and its directory's device and inode (no path is stored). A write that
// fails is only logged: the hand-over never waits for it, and a job without its receipt shows no
// preview.
//
// Read back (readPreviewCheckout), the file must be a regular file of one link, opened without
// following a link and without blocking, holding exactly the version 1 fields. The checkout is
// verified (verifyPreviewCheckout) only for a workflow job handed over and finished (no step): the
// receipt of its run and hand-over, the checkout's digest unchanged, the checkout its Git
// repository's top level, HEAD the symbolic ref of the hand-over's branch and the saved ref
// (refs/factory/<ticket>) the hand-over's commit. Edits and commits on that branch keep it verified.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, open, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { gitToplevel, runGit } from './git.js';
import { savedRef } from './handoff.js';
import type { Job } from './jobs.js';

export const PREVIEW_CHECKOUT_FILE = 'preview-checkout.json';

export interface PreviewCheckoutReceipt {
  version: 1;
  workspace: string;
  ticket: string;
  created_at: string;
  handover: { at: string; saved: string };
  checkout_sha256: string;
}

const SHA256 = /^[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactly = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// The checkout's identity: the SHA-256 of its canonical (real) path and its directory's device and
// inode; throws when the checkout cannot be resolved.
export async function checkoutDigest(checkout: string): Promise<string> {
  const real = await realpath(checkout);
  const info = await stat(real, { bigint: true });
  if (!info.isDirectory()) {
    throw new Error('The checkout is not a folder.');
  }
  return createHash('sha256').update(`${real}\0${info.dev}\0${info.ino}`, 'utf8').digest('hex');
}

// The hand-over's receipt for a workflow job, in its folder (dir), with the hand-over's time and
// commit; any failure is logged without its detail and never refuses the hand-over.
export async function recordPreviewCheckout(dir: string, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, input: { checkout: string; at: string; saved: string }): Promise<void> {
  try {
    const receipt: PreviewCheckoutReceipt = {
      version: 1, workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, handover: { at: input.at, saved: input.saved }, checkout_sha256: await checkoutDigest(input.checkout),
    };
    await writeFileAtomic(join(dir, PREVIEW_CHECKOUT_FILE), Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8'), 0o600);
  } catch { // the receipt is the preview's only: the hand-over goes on without it
    console.error('Could not save the preview\'s checkout receipt.');
  }
}

// The receipt in the job's folder; undefined when it is missing, linked, not a regular file of one
// link, unreadable or not exactly a version 1 receipt.
export async function readPreviewCheckout(dir: string): Promise<PreviewCheckoutReceipt | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(join(dir, PREVIEW_CHECKOUT_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { // missing, a link or unreadable: no receipt
    return undefined;
  }
  let value: unknown;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) {
      return undefined;
    }
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()));
  } catch { // unreadable, not UTF-8 or not JSON: no receipt
    return undefined;
  } finally {
    await handle.close();
  }
  if (!isRecord(value) || !exactly(value, ['version', 'workspace', 'ticket', 'created_at', 'handover', 'checkout_sha256']) || value.version !== 1
    || typeof value.workspace !== 'string' || typeof value.ticket !== 'string' || typeof value.created_at !== 'string'
    || !isRecord(value.handover) || !exactly(value.handover, ['at', 'saved']) || typeof value.handover.at !== 'string' || typeof value.handover.saved !== 'string'
    || typeof value.checkout_sha256 !== 'string' || !SHA256.test(value.checkout_sha256)) {
    return undefined;
  }
  return value as unknown as PreviewCheckoutReceipt;
}

// Whether a job may preview its checkout: the job's stored engine workflow, handed over with the
// hand-over finished (no step).
export function previewEligible(job: Job): job is Job & { handover: NonNullable<Job['handover']> } {
  return job.engine === 'workflow' && job.state === 'handed_over' && job.handover !== null && job.handover !== undefined && job.handover.step === null;
}

// Whether the job's hand-over still holds in the checkout (the file's header); dir: the job's
// folder, checkout: the workspace's checkout as resolveWorkspace gives it now. Never throws.
export async function verifyPreviewCheckout(job: Job, dir: string, checkout: string): Promise<boolean> {
  if (!previewEligible(job)) {
    return false;
  }
  const handover = job.handover;
  try {
    const receipt = await readPreviewCheckout(dir);
    if (receipt === undefined || receipt.workspace !== job.workspace || receipt.ticket !== job.ticket || receipt.created_at !== job.created_at
      || receipt.handover.at !== handover.at || receipt.handover.saved !== handover.saved || receipt.checkout_sha256 !== (await checkoutDigest(checkout))) {
      return false;
    }
    const real = await realpath(checkout);
    const top = await gitToplevel(real);
    if (top === undefined || (await realpath(top)) !== real) {
      return false;
    }
    const head = await runGit(real, ['symbolic-ref', '-q', 'HEAD']);
    if (head.code !== 0 || head.stdout.toString('utf8').trim() !== `refs/heads/${handover.branch}`) {
      return false;
    }
    const saved = await runGit(real, ['rev-parse', '--verify', '-q', `${savedRef(job.ticket)}^{commit}`]);
    return saved.code === 0 && saved.stdout.toString('utf8').trim() === handover.saved;
  } catch { // a checkout or a Git call that fails: not verified
    return false;
  }
}
