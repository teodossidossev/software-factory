// Stores frozen inputs for journaled effects so replay can use the same bytes.
// In continuation-inputs/<sha256>.json, the name hashes the canonical JSON of { kind, payload }.
// The caller must scrub free text before saving. readStateBytes rejects links.
// New files are published atomically at mode 0600. The directory is created at mode 0700.
import { createHash } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.js';
import { JOB_STATES } from './jobs.js';
import type { JournalKind } from './workflow-continuation-journal.js';
import { canonical, isRecord, parseStateJson, readStateBytes, SHA256, stateError } from './workflow-snapshot.js';

export const INPUTS_DIR = 'continuation-inputs';

const sha256 = z.string().regex(SHA256);
const time = z.iso.datetime();
const iteration = z.int().min(1);
const object = z.custom<Record<string, unknown>>((value) => isRecord(value));

export const BRANCH_CHOICES = ['fix', 'rerun', 'rerun_review', 'launch', 'refuse', 'staged_fix', 'guard_fix', 'guard_stop', 'prepare'] as const;
export type BranchChoice = (typeof BRANCH_CHOICES)[number];

// Save the guard scan with the branch so replay can use it without scanning again.
// Use withheldHit on the hits before saving.
const guardScan = z.strictObject({
  hits: z.array(z.strictObject({ where: z.string(), match: z.string(), label: z.string(), secret: z.boolean() })),
  failed: z.strictObject({ code: z.string().min(1), message: z.string() }).nullable(), fixes: z.int().min(0), guarded: z.boolean().nullable(),
});
export type GuardScan = z.infer<typeof guardScan>;

// Say uses its held request as input and has no sidecar.
const PAYLOADS: Readonly<Record<Exclude<JournalKind, 'say'>, z.ZodType>> = {
  branch: z.strictObject({ choice: z.enum(BRANCH_CHOICES), inputs: guardScan.optional() }),
  // unapplied holds leftover findings from Accept or evidence used to admit settlement.
  ledger: z.strictObject({ prior_sha256: sha256.nullable(), ledger: z.array(object), unapplied: z.array(object).optional() }),
  gate_override: z.strictObject({ source_iteration: iteration, override: z.strictObject({ at: time, code: z.string().min(1), unapplied: z.union([z.array(object), z.string()]) }) }),
  skip: z.strictObject({ source_iteration: iteration, skipped_at: time, suggestions_sha256: sha256 }),
  check_waiver: z.strictObject({ original_sha256: sha256, accepted_at: time, accepted_from: z.enum(['failed', 'unavailable']) }),
  fix: z.strictObject({ title: z.string().nullable(), body: z.string(), stage: object, task_before_sha256: sha256, task_after_sha256: sha256.nullable() }),
  fix_history: z.strictObject({ fix: iteration, by: z.enum(['you', 'factory']), task_sha256: sha256 }),
  review_reset: z.strictObject({ iteration, record_sha256: sha256 }),
  job_write: z.strictObject({
    set: object, remove: z.array(z.string().min(1)),
    transition: z.strictObject({ action: z.string().min(1), from: z.enum(JOB_STATES), to: z.enum(JOB_STATES), error: z.strictObject({ code: z.string(), message: z.string() }).nullable(), iteration: z.int().min(0), updated_at: time }).optional(),
  }),
  event: z.strictObject({ record: object }),
  launch: z.strictObject({ binding: z.union([z.string().min(1), z.int().min(0)]), check: z.string().min(1).nullable() }),
};

export function inputBytes(kind: Exclude<JournalKind, 'say'>, payload: unknown): { bytes: Buffer; sha256: string } {
  const bytes = Buffer.from(canonical({ kind, payload }), 'utf8');
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function inputsDir(jobDir: string): Promise<string> {
  const dir = join(jobDir, INPUTS_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  });
  const info = await lstat(dir);
  if (info.isSymbolicLink()) {
    throw stateError('checkpoint', 'linked');
  }
  if (!info.isDirectory()) {
    throw stateError('checkpoint', 'unreadable');
  }
  return dir;
}

// Save the sidecar before recording its digest in the journal. A crash could otherwise leave
// a journal entry whose input file is missing.
export async function saveInput(jobDir: string, kind: Exclude<JournalKind, 'say'>, payload: unknown): Promise<string> {
  if (!PAYLOADS[kind].safeParse(payload).success) {
    throw stateError('checkpoint', 'malformed');
  }
  const { bytes, sha256: digest } = inputBytes(kind, payload);
  const path = join(await inputsDir(jobDir), `${digest}.json`);
  const saved = await readStateBytes(path, 'checkpoint');
  if (saved === undefined) {
    await writeFileAtomic(path, bytes, 0o600);
  } else if (!saved.equals(bytes)) {
    throw stateError('checkpoint', 'mismatch');
  }
  return digest;
}

export async function readInput<T>(jobDir: string, kind: Exclude<JournalKind, 'say'>, digest: string): Promise<T> {
  if (!SHA256.test(digest)) {
    throw stateError('checkpoint', 'malformed');
  }
  const bytes = await readStateBytes(join(jobDir, INPUTS_DIR, `${digest}.json`), 'checkpoint');
  if (bytes === undefined) {
    throw stateError('checkpoint', 'unreadable');
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw stateError('checkpoint', 'mismatch');
  }
  const value = parseStateJson(bytes, 'checkpoint');
  if (!isRecord(value) || value.kind !== kind || Object.keys(value).length !== 2 || !PAYLOADS[kind].safeParse(value.payload).success) {
    throw stateError('checkpoint', 'malformed');
  }
  return value.payload as T;
}
