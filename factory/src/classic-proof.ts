// The classic engine's latest proof (ADR 0006, Product rollout: a health warning flags 24 hours
// without a passing classic job or smoke): <stateDir>/classic-proof.json, the user's real state
// directory that sf serve reads, holding the UTC time a classic run completed and its source:
// `smoke` (sf smoke's classic leg passed; the parent sf smoke process writes it, never the smoke's
// throwaway state) or `job` (a classic job's Core.transition with action ready into
// ready_for_human_review or handed_over, its workspace/ticket in job).
// Writers serialize on their own PID lock (<stateDir>/classic-proof.lock) and replace the file
// atomically, and only with a newer proof: a writer that finds a proof as new or newer keeps it.
// The health check classic-engine (src/health.ts) reads it.
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { withLock } from './pid-lock.js';
import { checkStateVersion } from './state-version.js';

export const CLASSIC_PROOF_FILE = 'classic-proof.json';
export const CLASSIC_PROOF_LOCK = 'classic-proof.lock';
// The proof's age above which the classic-engine check warns (strictly over 24 hours).
export const CLASSIC_PROOF_MAX_AGE_MS = 24 * 60 * 60_000;

export const CLASSIC_PROOF_SOURCES = ['smoke', 'job'] as const;
export type ClassicProofSource = (typeof CLASSIC_PROOF_SOURCES)[number];

// A UTC time as toISOString writes it.
const utc = z.iso.datetime().refine((text) => text.endsWith('Z') && Number.isFinite(Date.parse(text)));

const proofSchema = z.strictObject({
  schema_version: z.literal(1),
  completed_at: utc,
  source: z.enum(CLASSIC_PROOF_SOURCES),
  // The job's "<workspace>/<ticket>", for source job only.
  job: z.string().min(1).optional(),
}).refine((proof) => (proof.source === 'job') === (proof.job !== undefined), { message: 'job names the job of a job proof only' });

export type ClassicProof = z.infer<typeof proofSchema>;

// What the file holds: a usable proof, none, or an unusable one with its reason.
export type ClassicProofRead =
  | { kind: 'proof'; proof: ClassicProof }
  | { kind: 'absent' }
  | { kind: 'unusable'; reason: string };

export const classicProofPath = (root: string): string => join(root, CLASSIC_PROOF_FILE);

// The proof in root: absent when the file is missing; unusable when it is a link, not a regular
// file, unreadable, not JSON or not a proof (the reason names which, never the file's text).
export async function readClassicProof(root: string): Promise<ClassicProofRead> {
  let handle;
  try {
    handle = await open(classicProofPath(root), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return { kind: 'unusable', reason: code === 'ELOOP' ? 'the proof file is a symbolic link' : `the proof file cannot be read (${code ?? 'error'})` };
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return { kind: 'unusable', reason: 'the proof file is not a regular file' };
    }
    let data: unknown;
    try {
      data = JSON.parse(await handle.readFile('utf8'));
    } catch { // any parse failure is the one reason below; the file's text is never shown
      return { kind: 'unusable', reason: 'the proof file is not JSON' };
    }
    const parsed = proofSchema.safeParse(data);
    return parsed.success ? { kind: 'proof', proof: parsed.data } : { kind: 'unusable', reason: 'the proof file is not a classic proof' };
  } catch (error) {
    return { kind: 'unusable', reason: `the proof file cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})` };
  } finally {
    await handle.close();
  }
}

// What a writer records: when the classic run completed and its source.
export interface ProofInput {
  completedAt: Date;
  source: ClassicProofSource;
  // For source job: "<workspace>/<ticket>".
  job?: string;
}

// Records the proof in root under the proof's lock: written when there is no usable proof or the
// one there is older; kept (nothing written) when the one there is as new or newer. A link or a
// non-regular file at the proof's path is refused (classic_proof_unsafe), never replaced.
export async function recordClassicProof(root: string, input: ProofInput): Promise<'written' | 'kept'> {
  const proof: ClassicProof = {
    schema_version: 1, completed_at: input.completedAt.toISOString(), source: input.source,
    ...(input.source === 'job' && input.job !== undefined ? { job: input.job } : {}),
  };
  const checked = proofSchema.safeParse(proof);
  if (!checked.success) {
    throw new FactoryError('invalid_argument', 'The classic proof is incomplete: a job proof names its job, a smoke proof none.');
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  return withLock(join(root, CLASSIC_PROOF_LOCK), async () => {
    const path = classicProofPath(root);
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    });
    if (stat !== undefined && !stat.isFile()) {
      throw new FactoryError('classic_proof_unsafe', `${CLASSIC_PROOF_FILE} in the state directory is ${stat.isSymbolicLink() ? 'a symbolic link' : 'not a regular file'}; it is left as it is.`);
    }
    const current = await readClassicProof(root);
    if (current.kind === 'proof' && Date.parse(current.proof.completed_at) >= Date.parse(proof.completed_at)) {
      return 'kept';
    }
    await writeFileAtomic(path, Buffer.from(`${JSON.stringify(proof, null, 2)}\n`, 'utf8'), 0o600);
    return 'written';
  });
}

// sf smoke's classic leg passed: its proof in the user's state directory root, after the state
// version check (a state written by a newer factory is refused, state_too_new). Never throws: the
// line it returns says what happened, a failure with its reason.
export async function recordSmokeProof(root: string, at: () => Date = () => new Date()): Promise<string> {
  try {
    await checkStateVersion(root);
    const outcome = await recordClassicProof(root, { completedAt: at(), source: 'smoke' });
    return outcome === 'written' ? 'classic proof recorded' : 'classic proof kept: a newer one is recorded';
  } catch (error) {
    return `classic proof not recorded: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 300)}`;
  }
}

// The proof's words for sf health and the dashboard: its UTC time and its source.
export function proofText(proof: ClassicProof): string {
  return `last classic proof ${proof.completed_at} (${proof.source === 'job' ? `job ${proof.job}` : 'sf smoke'})`;
}
