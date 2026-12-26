// Bind a managed preview to the checkout used for its job's hand-over.
// Hand-over writes preview-checkout.json under the Git lock before switching branches,
// so the preview can verify which checkout received the branch.
// The receipt matches the run and hand-over, and stores a digest in place of the path.
// Hand-over awaits the write but can proceed without a receipt. The preview requires it.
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

// Include the device and inode to detect a checkout replaced at the same path.
export async function checkoutDigest(checkout: string): Promise<string> {
  const real = await realpath(checkout);
  const info = await stat(real, { bigint: true });
  if (!info.isDirectory()) {
    throw new Error('The checkout is not a folder.');
  }
  return createHash('sha256').update(`${real}\0${info.dev}\0${info.ino}`, 'utf8').digest('hex');
}

export async function recordPreviewCheckout(dir: string, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, input: { checkout: string; at: string; saved: string }): Promise<void> {
  try {
    const receipt: PreviewCheckoutReceipt = {
      version: 1, workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, handover: { at: input.at, saved: input.saved }, checkout_sha256: await checkoutDigest(input.checkout),
    };
    await writeFileAtomic(join(dir, PREVIEW_CHECKOUT_FILE), Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8'), 0o600);
  } catch { // Continue hand-over if saving the receipt fails. Log no checkout details.
    console.error('Could not save the preview\'s checkout receipt.');
  }
}

// Open without following links or waiting on a pipe when checking preview eligibility.
export async function readPreviewCheckout(dir: string): Promise<PreviewCheckoutReceipt | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(join(dir, PREVIEW_CHECKOUT_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { // A missing, linked or unreadable file supplies no receipt.
    return undefined;
  }
  let value: unknown;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) {
      return undefined;
    }
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()));
  } catch { // A stat, read or decode failure leaves no usable receipt.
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

export function previewEligible(job: Job): job is Job & { handover: NonNullable<Job['handover']> } {
  return job.engine === 'workflow' && job.state === 'handed_over' && job.handover !== null && job.handover !== undefined && job.handover.step === null;
}

// Never throws. Edits and commits are allowed while HEAD stays on
// the handed-over branch and its saved ref is intact.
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
  } catch { // A receipt, checkout or Git failure leaves it unverified.
    return false;
  }
}
