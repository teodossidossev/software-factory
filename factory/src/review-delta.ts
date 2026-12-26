// Review changes from the last clean iteration. Use the already accepted changes as context.
// Keep runtime imports independent of jobs.ts.
import * as z from 'zod/v4';
import { changedLines, fullRulePaths, type GateDecision, gateDecision, type GateLevelInput, type PathRules } from './gate-level.js';
import type { UserMessage } from './job-stream.js';
import type { FileChange, GateRecord, IterationMeta, ReviewRecord } from './jobs.js';
import type { TreeChange } from './patch.js';
import type { ReviewItem } from './review.js';

// job.json stores the last deciding clean verdict. Accepting a stop leaves this record alone.
export const cleanSchema = z.strictObject({
  iteration: z.number().int().min(1),
  at: z.iso.datetime(),
  gate_fixes: z.number().int().min(0),
});
export type CleanBaseline = z.output<typeof cleanSchema>;

// meta.json stores the baseline tree and changed files from a diff without renames, limited to
// paths in either iteration's file list. Review the whole change if delta is missing or skipped.
export type IterationDelta = { from: number; from_tree: string; files: FileChange[] } | { from: number; skipped: string };
export type BuiltDelta = Extract<IterationDelta, { files: FileChange[] }>;

export const OUTSIDE_DELTA = ['', 'broken_by_delta', 'asked_by_user'] as const;
export const OUTSIDE_DELTA_DESCRIPTION = 'Only in a delta round, for an item on a file outside the delta: "broken_by_delta" (say in problem which delta line breaks it, or what the delta requires there) or "asked_by_user" (cite the user message after the clean round); otherwise "".';

const markOf = (file: FileChange): string => `${file.sensitive} ${file.scope}`;

// Keep the baseline's sensitivity and scope when a delta path leaves the iteration's file list.
export function deltaFiles(changes: readonly TreeChange[], files: readonly FileChange[], baseFiles: readonly FileChange[]): FileChange[] {
  return changes.map((change) => {
    const marked = files.find((file) => file.path === change.path) ?? baseFiles.find((file) => file.path === change.path);
    return {
      path: change.path, status: change.status, sensitive: marked?.sensitive ?? 'no', scope: marked?.scope ?? 'none',
      additions: change.added, deletions: change.removed,
    };
  });
}

// Changes to sensitivity or scope need review even without a text change.
// Undefined means review the whole change.
export function judgedPaths(files: readonly FileChange[] | undefined, delta: IterationDelta | undefined, baseFiles: readonly FileChange[] | undefined): Set<string> | undefined {
  if (delta === undefined || !('files' in delta) || baseFiles === undefined) {
    return undefined;
  }
  const before = new Map(baseFiles.map((file) => [file.path, markOf(file)]));
  const judged = new Set(delta.files.map((file) => file.path));
  for (const file of files ?? []) {
    if (before.get(file.path) !== markOf(file)) {
      judged.add(file.path);
    }
  }
  return judged;
}

export function judgedFiles(files: FileChange[] | undefined, judged: ReadonlySet<string> | undefined): FileChange[] | undefined {
  return files === undefined || judged === undefined ? files : files.filter((file) => judged.has(file.path));
}

// Review the whole change if the baseline file list is unavailable.
export async function judgedOf(meta: IterationMeta | undefined, read: (iteration: number) => Promise<IterationMeta | undefined>): Promise<Set<string> | undefined> {
  const delta = meta?.delta;
  if (meta === undefined || delta === undefined || !('files' in delta)) {
    return undefined;
  }
  let base: IterationMeta | undefined;
  try {
    base = await read(delta.from);
  } catch (error) {
    console.error(error);
  }
  return judgedPaths(meta.files, delta, base?.files);
}

// Review the full change on each delta path if the Task's may_touch could not be read.
export function wholePaths(delta: BuiltDelta, rules: Omit<PathRules, 'mayTouch'> & { mayTouch: readonly string[] | undefined }): string[] {
  const paths = delta.files.map((file) => file.path);
  return rules.mayTouch === undefined ? paths : fullRulePaths(paths, { ...rules, mayTouch: rules.mayTouch });
}

export const itemPath = (path: string): string => path.replace(/^(?:\.\/)+/, '').replace(/:\d+(?:-\d+)?$/, '');

export interface OutsideInput {
  delta: ReadonlySet<string>;
  // The finding paths verified as files in the tree. Undefined means keep every finding.
  files: ReadonlySet<string> | undefined;
  clean: Pick<CleanBaseline, 'at'>;
  messages: readonly UserMessage[];
}

export function askedAfter(messages: readonly UserMessage[], at: string): boolean {
  const since = Date.parse(at);
  return messages.some((message) => message.at !== null && Date.parse(message.at) > since);
}

// Apply the outside-delta rules only to paths known to be files in the iteration tree.
// For asked_by_user, require a message after the clean verdict.
export function outsideDelta(items: readonly ReviewItem[], input: OutsideInput): { kept: ReviewItem[]; dropped: ReviewItem[] } {
  const asked = askedAfter(input.messages, input.clean.at);
  const kept: ReviewItem[] = [];
  const dropped: ReviewItem[] = [];
  for (const item of items) {
    const path = itemPath(item.path);
    const outside = input.files !== undefined && path !== '' && input.files.has(path) && !input.delta.has(path);
    const reason = item.outside_delta ?? '';
    const stands = !outside || reason === 'broken_by_delta' || (reason === 'asked_by_user' && asked);
    (stands ? kept : dropped).push(item);
  }
  return { kept, dropped };
}

export function withoutEmptyReasons<T extends { items: ReviewItem[] }>(output: T): T {
  return {
    ...output,
    items: output.items.map((item) => {
      if (item.outside_delta !== undefined && item.outside_delta !== '') {
        return item;
      }
      const { outside_delta: _none, ...rest } = item;
      return rest;
    }),
  };
}

export interface DeltaReads {
  meta(iteration: number): Promise<IterationMeta>;
  messages(): Promise<UserMessage[]>;
  // Return paths that are blobs in the iteration tree.
  filesOf(tree: string, paths: string[]): Promise<ReadonlySet<string>>;
  diff(from: string, to: string, paths: string[]): Promise<{ patch: Buffer; truncated: boolean }>;
  sections(patch: string): Map<string, string>;
  // Persist a skipped delta in the iteration's meta.json.
  record(meta: IterationMeta): Promise<void>;
}

// Filter only when the built delta matches the current clean baseline.
export async function dropOutside(job: { iteration: number; clean?: CleanBaseline }, items: ReviewItem[], reads: DeltaReads): Promise<{ kept: ReviewItem[]; dropped: ReviewItem[] }> {
  const none = { kept: items, dropped: [] };
  if (items.length === 0 || job.clean === undefined) {
    return none;
  }
  let meta: IterationMeta;
  try {
    meta = await reads.meta(job.iteration);
  } catch (error) {
    console.error(error);
    return none;
  }
  const delta = meta.delta;
  if (delta === undefined || !('files' in delta) || delta.from !== job.clean.iteration) {
    return none;
  }
  let files: ReadonlySet<string> | undefined;
  try {
    files = meta.commit_tree === undefined ? undefined : await reads.filesOf(meta.commit_tree, items.map((item) => itemPath(item.path)));
  } catch (error) {
    console.error(error);
  }
  return outsideDelta(items, { delta: new Set(delta.files.map((file) => file.path)), files, clean: job.clean, messages: await reads.messages() });
}

export async function withinDelta<R extends ReviewRecord | GateRecord>(job: { iteration: number; clean?: CleanBaseline }, record: R | undefined, reads: DeltaReads): Promise<[R | undefined, ReviewItem[]]> {
  if (record === undefined || !('verdict' in record)) {
    return [record, []];
  }
  const { kept, dropped } = await dropOutside(job, record.items, reads);
  return [{ ...record, items: kept }, dropped];
}

// Keep the original time and fix count when resuming the same clean iteration.
export function withClean<J extends { iteration: number; gate_fixes: number; clean?: CleanBaseline }>(job: J, at: string): J {
  return job.clean?.iteration === job.iteration ? job : { ...job, clean: { iteration: job.iteration, at, gate_fixes: job.gate_fixes } };
}

// Undefined means the iteration's file list is unavailable. An empty list means no judged files.
export async function judgedChange(iteration: number, read: (iteration: number) => Promise<IterationMeta | undefined>): Promise<FileChange[] | undefined> {
  let meta: IterationMeta | undefined;
  try {
    meta = await read(iteration);
  } catch (error) {
    console.error(error);
    return undefined;
  }
  return judgedFiles(meta?.files, await judgedOf(meta, read));
}

export interface DeltaMaterial {
  from: number;
  fromTree: string;
  // The saved tree includes the iteration's new untracked files.
  toTree: string;
  patch: Buffer;
  patchCut: boolean;
  wholePaths: string[];
  whole: Buffer;
  change: FileChange[];
  marked: FileChange[] | undefined;
}

async function rebuilt(meta: IterationMeta, delta: BuiltDelta, reads: DeltaReads): Promise<{ patch: Buffer; truncated: boolean; toTree: string } | string> {
  const toTree = meta.commit_tree;
  if (toTree === undefined) {
    return 'this iteration has no commit_tree';
  }
  try {
    return { ...(await reads.diff(delta.from_tree, toTree, delta.files.map((file) => file.path))), toTree };
  } catch (error) {
    console.error(error);
    return `git could not rebuild the delta from the trees of iteration ${delta.from} and this iteration`;
  }
}

const skippedMeta = (meta: IterationMeta, delta: BuiltDelta, why: string): IterationMeta => ({ ...meta, delta: { from: delta.from, skipped: why } });

// Use the whole change for the gate if the delta cannot be rebuilt, even if saving that fails.
// Reading meta.json can throw. If saving fails, the review reads the original delta again.
export async function checkedMeta(iteration: number, reads: DeltaReads): Promise<IterationMeta> {
  const meta = await reads.meta(iteration);
  const delta = meta.delta;
  if (delta === undefined || !('files' in delta)) {
    return meta;
  }
  const text = await rebuilt(meta, delta, reads);
  if (typeof text !== 'string') {
    return meta;
  }
  const skipped = skippedMeta(meta, delta, text);
  await reads.record(skipped).catch((error: unknown) => console.error(error));
  return skipped;
}

// Save a skipped delta before falling back to whole review. If the write fails, abort
// the review so its filter cannot drop findings using the stale delta.
export async function deltaMaterial(meta: IterationMeta, patch: Buffer, rules: Parameters<typeof wholePaths>[1], reads: DeltaReads): Promise<DeltaMaterial | undefined> {
  const delta = meta.delta;
  if (delta === undefined || !('files' in delta)) {
    return undefined;
  }
  const text = await rebuilt(meta, delta, reads);
  if (typeof text === 'string') {
    await reads.record(skippedMeta(meta, delta, text));
    return undefined;
  }
  const whole = wholePaths(delta, { ...rules, files: meta.files ?? [] });
  const sections = reads.sections(patch.toString('utf8'));
  return {
    from: delta.from, fromTree: delta.from_tree, toTree: text.toTree, wholePaths: whole, patch: text.patch, patchCut: text.truncated,
    whole: Buffer.from(whole.map((path) => sections.get(path) ?? '').join(''), 'utf8'),
    change: meta.files ?? [],
    marked: judgedFiles(meta.files, await judgedOf(meta, (iteration) => reads.meta(iteration))),
  };
}

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

// Count only fixes after the matching clean baseline.
// Use the saved file counts for a built delta because the diff text may have been cut.
export function roundGateDecision(input: GateLevelInput, job: { claudeReview: boolean; gateFixes: number; clean: CleanBaseline | undefined }, delta: IterationDelta | undefined): GateDecision {
  const baseline = delta !== undefined && job.clean?.iteration === delta.from ? job.clean : undefined;
  const fixes = baseline === undefined ? job.gateFixes : Math.max(0, job.gateFixes - baseline.gate_fixes);
  const noClaude = (reasons: string[], files: number | null, lines: number | null): GateDecision => ({ level: 'full', ran: true, reasons: ['no Claude review', ...reasons], files, lines });
  if (delta === undefined) {
    return job.claudeReview ? gateDecision(input, fixes) : noClaude([], null, null);
  }
  if (!('files' in delta)) {
    const whole = `whole change: ${delta.skipped}`;
    if (!job.claudeReview) {
      return noClaude([whole], null, null);
    }
    const decision = gateDecision(input, fixes);
    return { ...decision, reasons: [...decision.reasons, whole] };
  }
  const lines = changedLines(delta.files);
  const since = `delta since iteration ${delta.from}: ${counted(delta.files.length, 'file')}, ${counted(lines, 'line')}`;
  if (!job.claudeReview) {
    return noClaude([since], delta.files.length, lines);
  }
  const decision = gateDecision({ ...input, files: delta.files, patchTruncated: false }, fixes);
  return { ...decision, reasons: [since, ...decision.reasons] };
}

export function deltaLines(material: Pick<DeltaMaterial, 'from' | 'wholePaths'>): string[] {
  const { from } = material;
  return [
    `- The change was clean at iteration ${from}; judge the delta since then: <delta_patch from="${from}"> below. The rest of the change (<accepted_change>) was accepted at that clean round and is context only. An item on a file outside the delta stands only when the delta breaks that file (set \`outside_delta\` to \`broken_by_delta\` and say in \`problem\` which delta line breaks it) or a user message after the clean round asks for it (\`asked_by_user\`, citing the message); otherwise the factory drops it.`,
    '- An item about something the delta is missing, or requires elsewhere (a test, a doc, a caller it should have changed), goes on the delta file it concerns, or sets `outside_delta` to `broken_by_delta`, saying in `problem` what the delta requires.',
    '- Read each file of the delta in full and find its direct callers yourself (Grep, `rg`): they are the delta\'s context.',
    ...(material.wholePaths.length > 0 ? [`- These delta paths are security-relevant, so their whole section of the change is in <patch> below and judged whole: ${material.wholePaths.join(', ')}.`] : []),
  ];
}

export function acceptedLines(change: readonly FileChange[]): string[] {
  return change.length === 0 ? ['None.'] : change.map((file) => `- ${file.path} (${file.status}, +${file.additions} -${file.deletions})`);
}
