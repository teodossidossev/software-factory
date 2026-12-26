// Measure a quick fix against the tree the user received. Only a small, low-risk change
// can skip the standard review round.
import * as z from 'zod/v4';
import { FactoryError } from './errors.js';
import { pathRiskReasons, type ReviewRules } from './gate-level.js';
import { runGit } from './git.js';
import type { FileChange, IterationMeta, Job } from './jobs.js';

export const QUICK_FIX_STATES = ['ready_for_human_review', 'handed_over'] as const;
export type QuickFixFrom = (typeof QUICK_FIX_STATES)[number];

const OBJECT_ID = /^[0-9a-f]{40,64}$/;

// tree is the handed-over or prepared commit's tree. accepted carries the previous iteration's
// marked paths into MR preparation so a quick fix does not reopen those findings.
export const quickFixSchema = z.strictObject({
  from: z.enum(QUICK_FIX_STATES),
  tree: z.string().regex(OBJECT_ID),
  accepted: z.array(z.string()),
});
export type QuickFix = z.output<typeof quickFixSchema>;

export interface QuickFixEvent {
  type: 'quick_fix';
  action: 'asked' | 'quick' | 'full';
  from?: QuickFixFrom;
  files?: number;
  lines?: number;
  reasons?: string[];
}

// Binary files and submodule entries contribute zero lines.
export interface DeltaEntry {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
  submodule: boolean;
}

const MAX_DELTA_BYTES = 1024 * 1024;

// Read --raw for submodule modes absent from --numstat. Omit Git's output to keep checkout paths
// out of errors.
export async function readDelta(cwd: string, from: string, to: string): Promise<DeltaEntry[]> {
  const run = async (format: string): Promise<string[]> => {
    const result = await runGit(cwd, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', format, '-z', from, to, '--'], MAX_DELTA_BYTES);
    if (result.code !== 0 || result.truncated) {
      throw new Error(result.truncated ? 'the change since the hand-over is too large to list' : `git diff ${format} failed (exit ${String(result.code)})`);
    }
    const fields = result.stdout.toString('utf8').split('\0');
    return fields.at(-1) === '' ? fields.slice(0, -1) : fields;
  };
  // With --raw -z, the metadata and the path are separate NUL-delimited fields.
  const modes = new Map<string, boolean>();
  const raw = await run('--raw');
  for (let index = 0; index < raw.length; index += 2) {
    const [oldMode, newMode] = raw[index]!.slice(1).split(' ');
    const path = raw[index + 1];
    if (!raw[index]!.startsWith(':') || path === undefined || path === '') {
      throw new Error('git diff --raw gave an entry that could not be read');
    }
    modes.set(path, oldMode === '160000' || newMode === '160000');
  }
  const delta = (await run('--numstat')).map((record) => {
    const [added = '', deleted = '', ...rest] = record.split('\t');
    const path = rest.join('\t');
    const binary = added === '-' && deleted === '-';
    const counts = binary ? [0, 0] : [added, deleted].map((count) => (/^\d+$/.test(count) ? Number(count) : Number.NaN));
    const submodule = modes.get(path);
    if (submodule === undefined || counts.some((count) => !Number.isSafeInteger(count))) {
      throw new Error('git diff --numstat gave an entry that could not be read');
    }
    return { path, added: submodule ? 0 : counts[0]!, deleted: submodule ? 0 : counts[1]!, binary: binary && !submodule, submodule };
  });
  if (delta.length !== modes.size) {
    throw new Error('git diff --numstat and --raw listed different paths');
  }
  return delta;
}

export interface QuickFixInput extends Omit<ReviewRules, 'setting'> {
  delta: DeltaEntry[] | { error: string };
  // undefined means the iteration has no file list.
  files: readonly FileChange[] | undefined;
  // undefined means the Task could not be read.
  mayTouch: readonly string[] | undefined;
  // Limits can come from the frozen workflow or the factory configuration.
  maxLines: number;
  maxFiles: number;
}

export function quickFixDecision(input: QuickFixInput): { quick: boolean; files: number; lines: number; reasons: string[] } {
  if (!Array.isArray(input.delta)) {
    return { quick: false, files: 0, lines: 0, reasons: [`unknown: ${input.delta.error}`] };
  }
  const delta = input.delta;
  const lines = delta.reduce((sum, entry) => sum + entry.added + entry.deleted, 0);
  const reasons: string[] = [];
  if (lines > input.maxLines) {
    reasons.push(`size: ${lines} lines`);
  }
  if (delta.length > input.maxFiles) {
    reasons.push(`size: ${delta.length} files`);
  }
  reasons.push(...delta.filter((entry) => entry.binary).map((entry) => `binary: ${entry.path}`));
  reasons.push(...delta.filter((entry) => entry.submodule).map((entry) => `submodule: ${entry.path}`));
  const paths = delta.map((entry) => entry.path);
  if (input.mayTouch === undefined) {
    reasons.push('unknown: the Task file\'s may_touch could not be read');
  }
  if (input.files === undefined) {
    reasons.push('unknown: the iteration has no file list');
  }
  reasons.push(...pathRiskReasons(paths, { mayTouch: input.mayTouch ?? [], fullPaths: input.fullPaths, sensitivePaths: input.sensitivePaths, stated: input.stated, files: input.files ?? [] }));
  const outside = new Set((input.files ?? []).filter((file) => file.scope === 'out').map((file) => file.path));
  reasons.push(...paths.filter((path) => outside.has(path)).map((path) => `scope: ${path}`));
  return { quick: reasons.length === 0, files: delta.length, lines, reasons };
}

const NO_BASELINE = 'The job has no prepared commit to measure a quick fix against. Use sf say.';

export function quickFixBaseline(job: Job): string {
  const commit = job.state === 'handed_over' ? job.handover?.saved : job.prepared_commit;
  if (commit == null) {
    throw new FactoryError('quick_fix_unavailable', NO_BASELINE);
  }
  return commit;
}

export async function quickFixRecord(job: Job, checkout: string, meta: IterationMeta): Promise<QuickFix> {
  const from = job.state === 'handed_over' ? 'handed_over' : 'ready_for_human_review';
  const read = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `${quickFixBaseline(job)}^{tree}`]);
  const tree = read.code === 0 ? read.stdout.toString('utf8').trim() : '';
  if (!OBJECT_ID.test(tree)) {
    throw new FactoryError('quick_fix_unavailable', NO_BASELINE);
  }
  return { from, tree, accepted: markedPaths(meta.files ?? []) };
}

export function withoutQuickFix<T extends { quick_fix?: QuickFix }>(job: T): T {
  const copy = { ...job };
  delete copy.quick_fix;
  return copy;
}

export function markedPaths(files: readonly FileChange[]): string[] {
  return files.filter((file) => file.sensitive !== 'no' || file.scope === 'out').map((file) => file.path);
}
