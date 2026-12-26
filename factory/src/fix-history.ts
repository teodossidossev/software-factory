// Stores full Fix history in job directories while keeping the Task file within its size cap.
// Save fix-ledger.json before fix.md so a saved Fix can replay its transition inputs.
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import type { DecisionNote } from './decision-records.js';
import { FactoryError } from './errors.js';
import type { Job, JobState, JobStore } from './jobs.js';
import { ledgerSchema } from './ledger.js';

// For a legacy Fix, ordinal is its one-based position among the original Task's Fix sections.
export type FixAddress = { kind: 'iteration'; n: number } | { kind: 'legacy'; ordinal: number; n: number };
// A cut Fix ends with a footer pointing to the saved text.
export const FIX_VISIBILITIES = ['full', 'cut', 'omitted'] as const;
export type FixVisibility = (typeof FIX_VISIBILITIES)[number];

const count = z.number().int().min(0);
const objectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
// The target commit and replacement tree are full object IDs. Only conflict Fixes list files.
// Apply the replacement tree to the job worktree before launching the Fix turn.
export const ontoSchema = z.strictObject({ target: objectId, tree: objectId, files: z.array(z.string().min(1)).min(1).optional() });
export type Onto = z.output<typeof ontoSchema>;

// A null ledger means no ledger write. Replay uses the full decision note, including its settings.
export const fixStageSchema = z.strictObject({
  ledger: ledgerSchema.nullable(),
  action: z.enum(['fix', 'tests']),
  by: z.enum(['you', 'factory']),
  counts: z.strictObject({ gate_fixes: count.optional(), gate_stalled: count.optional(), stalled_fixes: count.optional(), least_open: count.optional() }),
  note: z.custom<DecisionNote>((value) => value !== null && typeof value === 'object' && !Array.isArray(value)).optional(),
  onto: ontoSchema.optional(),
});
export type FixStage = z.output<typeof fixStageSchema>;

const positive = z.number().int().min(1);
// The index preserves Task order at the first append. A null source means the full text was inline.
// An unresolved entry keeps the original pointer because its source could not be copied.
export const legacyFixIndexSchema = z.array(z.strictObject({
  ordinal: positive,
  n: positive,
  title: z.string().nullable(),
  source: z.strictObject({ run: z.string().min(1), path: z.string().min(1) }).nullable(),
  unresolved: z.boolean(),
}));
export type LegacyFixIndex = z.output<typeof legacyFixIndexSchema>;

const pad = (n: number): string => String(n).padStart(3, '0');

export function fixPath(address: FixAddress): string {
  return address.kind === 'iteration' ? `iterations/${pad(address.n)}/fix.md` : `legacy-fixes/${pad(address.ordinal)}-fix-${address.n}.md`;
}

export const fixLedgerPath = (n: number): string => `iterations/${pad(n)}/fix-ledger.json`;
export const LEGACY_INDEX_PATH = 'legacy-fixes/index.json';

// Accept only canonical paths so a pointer resolves to the same file when rendered again.
export function parseFixPath(path: string): FixAddress | undefined {
  const iteration = /^iterations\/(\d{3,})\/fix\.md$/u.exec(path);
  const legacy = /^legacy-fixes\/(\d{3,})-fix-(\d+)\.md$/u.exec(path);
  const address: FixAddress | undefined = iteration !== null ? { kind: 'iteration', n: Number(iteration[1]) }
    : legacy !== null ? { kind: 'legacy', ordinal: Number(legacy[1]), n: Number(legacy[2]) } : undefined;
  const numbers = address === undefined ? [] : address.kind === 'iteration' ? [address.n] : [address.ordinal, address.n];
  return address !== undefined && numbers.every(Number.isSafeInteger) && (address.kind === 'iteration' || (address.ordinal >= 1 && address.n >= 1)) && fixPath(address) === path ? address : undefined;
}

// A fence's own lines are inside. Its closing line leaves no fence open.
interface MarkdownLine { line: string; at: number; outside: boolean; closed: boolean }

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

// A closing fence can have trailing whitespace. An unclosed fence covers the rest of the text.
export function markdownLines(text: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let open: { char: string; length: number } | undefined;
  let at = 0;
  for (const line of text.split('\n')) {
    const fence = FENCE.exec(line);
    const marks = fence?.[1] ?? '';
    if (open === undefined && fence !== null && !(marks[0] === '`' && fence[2]!.includes('`'))) {
      open = { char: marks[0]!, length: marks.length };
      lines.push({ line, at, outside: false, closed: false });
    } else if (open !== undefined) {
      if (fence !== null && marks[0] === open.char && marks.length >= open.length && fence[2]!.trim() === '') {
        open = undefined;
      }
      lines.push({ line, at, outside: false, closed: open === undefined });
    } else {
      lines.push({ line, at, outside: true, closed: true });
    }
    at += line.length + 1;
  }
  return lines;
}

const FIX_HEADING = /^## Fix (\d+)\b/u;

// Ignore headings inside fenced examples.
export function fixHeadings(text: string): Array<{ at: number; n: number; line: string }> {
  return markdownLines(text).flatMap(({ line, at, outside }) => {
    const n = outside ? Number(FIX_HEADING.exec(line)?.[1] ?? 0) : 0;
    return Number.isSafeInteger(n) && n >= 1 ? [{ at, n, line }] : [];
  });
}

// Strip the two newlines each append adds before a Fix heading.
export function fixSections(text: string): { base: string; sections: Array<{ n: number; heading: string; text: string }> } {
  const heads = fixHeadings(text);
  const cut = (part: string): string => (part.endsWith('\n\n') ? part.slice(0, -2) : part);
  return {
    base: heads.length === 0 ? text : cut(text.slice(0, heads[0]!.at)),
    sections: heads.map((head, index) => ({ n: head.n, heading: head.line, text: index + 1 < heads.length ? cut(text.slice(head.at, heads[index + 1]!.at)) : text.slice(head.at) })),
  };
}

export function headingTitle(line: string): string | null {
  const rest = line.slice(FIX_HEADING.exec(line)?.[0].length ?? line.length);
  return rest.startsWith(': ') ? rest.slice(2) : rest.trim() === '' ? null : rest.trim();
}

const PATH = String.raw`(?:iterations/\d{3,}/fix|legacy-fixes/\d{3,}-fix-\d+)\.md`;
const POINTER = new RegExp(String.raw`^## Fix (\d+)(?:: (.*))? \(full text: (${PATH}) in job ([^\s()]+)\)$`, 'u');
const FOOTER = new RegExp(String.raw`^Full Fix: (${PATH}) in job ([^\s()]+)$`, 'u');

export const pointerLine = (n: number, title: string | null, path: string, run: string): string => `## Fix ${n}${title === null ? '' : `: ${title}`} (full text: ${path} in job ${run})`;

export const footerLine = (path: string, run: string): string => `Full Fix: ${path} in job ${run}`;

export function parsePointer(line: string): { n: number; title: string | null; path: string; run: string } | undefined {
  const match = POINTER.exec(line);
  return match === null ? undefined : { n: Number(match[1]), title: match[2] ?? null, path: match[3]!, run: match[4]! };
}

function cutSource(section: string): { path: string; run: string } | undefined {
  const last = markdownLines(section).filter((line) => line.line !== '').at(-1);
  const match = last?.outside === true ? FOOTER.exec(last.line) : null;
  return match === null ? undefined : { path: match[1]!, run: match[2]! };
}

export function withoutPointerSuffixes(text: string): string {
  return markdownLines(text).map(({ line, outside }) => {
    const pointer = outside ? parsePointer(line) : undefined;
    return pointer === undefined ? line : `## Fix ${pointer.n}${pointer.title === null ? '' : `: ${pointer.title}`}`;
  }).join('\n');
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const SEPARATOR = '\n\n';

export const fixText = (fix: number, title: string | null | undefined, body: string): string => `## Fix ${fix}${title !== undefined && title !== null ? `: ${title}` : ''}\n\n${body}\n`;

// Capture the original Fix sections before rendering pointers to them.
// On append, hold the Task write lock so the capture and the pointers use the same Task text.
export async function fixTaskText(jobs: JobStore, job: Job, task: string, fix: number, full: string, max: number): Promise<{ text: string; visibility: FixVisibility }> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    await migrateLegacyFixes(jobs, job, task);
  }
  const pointers = (await earlierFixes(jobs, job, fix)).map((row) => row.pointer);
  return renderFixTask(fixSections(task).base, pointers, full, footerLine(fixPath({ kind: 'iteration', n: fix }), job.created_at), max);
}

// Budget in UTF-8 bytes. Drop the oldest pointers to make room for the latest Fix.
// Cut only after complete lines with no open fence so the footer stays visible.
export function renderFixTask(base: string, pointers: readonly string[], full: string, footer: string, max: number): { text: string; visibility: FixVisibility } {
  const join = (kept: readonly string[], section: string): string => [base, ...kept, section].join(SEPARATOR);
  if (bytes(join(pointers, full)) <= max) {
    return { text: join(pointers, full), visibility: 'full' };
  }
  const lines = markdownLines(full.endsWith('\n') ? full.slice(0, -1) : full);
  const tail = `\n${footer}\n`;
  const reserve = bytes(SEPARATOR) + Math.min(bytes(full), bytes(`${lines[0]!.line}\n`) + bytes(tail));
  let used = bytes(base) + pointers.reduce((total, pointer) => total + bytes(SEPARATOR) + bytes(pointer), 0);
  let first = 0;
  while (used + reserve > max && first < pointers.length) {
    used -= bytes(SEPARATOR) + bytes(pointers[first]!);
    first += 1;
  }
  if (used + reserve > max) {
    return { text: base, visibility: 'omitted' };
  }
  const kept = pointers.slice(first);
  const room = max - used - bytes(SEPARATOR);
  if (bytes(full) <= room) {
    return { text: join(kept, full), visibility: 'full' };
  }
  let prefix = '';
  let size = 0;
  let taken = '';
  for (const { line, closed } of lines) {
    size += bytes(line) + 1;
    if (size + bytes(tail) > room) {
      break;
    }
    taken += `${line}\n`;
    if (closed) {
      prefix = taken;
    }
  }
  return { text: join(kept, `${prefix}${tail}`), visibility: 'cut' };
}

// Keep the legacy captures in Task order before the job's own Fixes.
export async function earlierFixes(jobs: JobStore, job: Job, n: number): Promise<Array<{ pointer: string; heading: string; n: number; iteration?: number }>> {
  const { workspace, ticket, created_at: run } = job;
  const rows: Array<{ pointer: string; heading: string; n: number; iteration?: number }> = [];
  for (const entry of (await jobs.readLegacyFixIndex(workspace, ticket)) ?? []) {
    const own = fixPath({ kind: 'legacy', ordinal: entry.ordinal, n: entry.n });
    const source = entry.unresolved && entry.source !== null ? entry.source : { path: own, run };
    rows.push({ pointer: pointerLine(entry.n, entry.title, source.path, source.run), heading: `## Fix ${entry.n}${entry.title === null ? '' : `: ${entry.title}`}`, n: entry.n });
  }
  for (let iteration = 0; iteration < n; iteration += 1) {
    const text = await jobs.readFix(workspace, ticket, { kind: 'iteration', n: iteration });
    if (text !== undefined) {
      const heading = text.split('\n')[0]!;
      const number = Number(FIX_HEADING.exec(heading)?.[1] ?? iteration);
      rows.push({ pointer: pointerLine(number, headingTitle(heading), fixPath({ kind: 'iteration', n: iteration }), run), heading, n: number, iteration });
    }
  }
  return rows;
}

// Write the index last, even if it is empty, so it marks a complete capture.
// Follow pointers and cut footers to copy the full Fix. Keep unresolved sources in the index.
export async function migrateLegacyFixes(jobs: JobStore, job: Job, task: string): Promise<LegacyFixIndex> {
  const { workspace, ticket } = job;
  const index: LegacyFixIndex = [];
  for (const [position, section] of fixSections(task).sections.entries()) {
    const ordinal = position + 1;
    const address: FixAddress = { kind: 'legacy', ordinal, n: section.n };
    const pointer = parsePointer(section.heading);
    const source = pointer ?? cutSource(section.text);
    // An untitled pointer has a null title. Parsing its heading would use the suffix as a title.
    const title = pointer !== undefined ? pointer.title : headingTitle(section.heading);
    const target = source === undefined ? undefined : parseFixPath(source.path);
    const text = source === undefined ? section.text : target === undefined ? undefined : await jobs.readFix(workspace, ticket, target, source.run);
    if (text !== undefined) {
      await jobs.writeFix(workspace, ticket, address, text);
    }
    index.push({ ordinal, n: section.n, title, source: source === undefined ? null : { run: source.run, path: source.path }, unresolved: text === undefined });
  }
  await jobs.writeLegacyFixIndex(workspace, ticket, index);
  return index;
}

// Replay uses the tests transition from preparing_mr and the fix transition from the other states.
export const STAGED_FIX_STATES: readonly JobState[] = ['preparing_mr', 'awaiting_review', 'ready_for_human_review', 'needs_human'];

// Require the legacy index, which is written before the first iteration Fix.
export async function savedFixAt(jobs: JobStore, job: Job): Promise<boolean> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    return false;
  }
  return (await jobs.readFix(job.workspace, job.ticket, { kind: 'iteration', n: job.iteration })) !== undefined;
}

// Detect a stop after fix.md was saved but before the Fix transition was applied.
export async function hasStagedFix(jobs: JobStore, job: Job): Promise<boolean> {
  return STAGED_FIX_STATES.includes(job.state) && job.last_applied_fix?.n !== job.iteration && (await savedFixAt(jobs, job));
}

// A Fix already applied at this iteration is an error. Undefined means no Fix was saved.
export async function stagedFix(jobs: JobStore, job: Job): Promise<FixStage | undefined> {
  const { workspace, ticket, iteration } = job;
  if (job.last_applied_fix?.n === iteration) {
    throw new FactoryError('invalid_state', `The Fix of iteration ${iteration} was applied already; another needs the next iteration.`);
  }
  if (!(await savedFixAt(jobs, job))) {
    return undefined;
  }
  const stage = await jobs.readFixLedger(workspace, ticket, iteration);
  if (stage === undefined) {
    throw new FactoryError('job_invalid', `The Fix of iteration ${iteration} of ${workspace}/${ticket} has no staged inputs.`);
  }
  return stage;
}

export function checkStagedState(job: Job): void {
  if (!STAGED_FIX_STATES.includes(job.state)) {
    throw new FactoryError('invalid_state', `The saved Fix of iteration ${job.iteration} needs preparing_mr, awaiting_review, ready_for_human_review or needs_human; the job is ${job.state}.`);
  }
}

// Compare only the base so replay does not treat the factory's own Fix as a paused Task edit.
export async function sameTaskBase(jobs: JobStore, job: Job, task: string): Promise<boolean> {
  return fixSections(task).base === fixSections((await jobs.readTaskCopy(job.workspace, job.ticket)) ?? '').base;
}

// Prefer the iteration Fix, then the latest resolved legacy capture with that heading number.
export async function savedFixText(jobs: JobStore, workspace: string, ticket: string, n: number): Promise<string | undefined> {
  const own = await jobs.readFix(workspace, ticket, { kind: 'iteration', n });
  if (own !== undefined) {
    return own;
  }
  const entry = ((await jobs.readLegacyFixIndex(workspace, ticket)) ?? []).filter((row) => row.n === n && !row.unresolved).at(-1);
  return entry === undefined ? undefined : jobs.readFix(workspace, ticket, { kind: 'legacy', ordinal: entry.ordinal, n: entry.n });
}

// Include headings even if their pointers fell out of the Task. Omit a staged, unapplied Fix.
// Captured headings use their stored number and title.
// Before the first append, read the headings from the Task and strip pointer suffixes.
export async function appliedFixHeadings(jobs: JobStore, job: Job, task: string): Promise<string> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    return fixHeadings(withoutPointerSuffixes(task)).map((head) => head.line).join('\n');
  }
  const rows = await earlierFixes(jobs, job, job.iteration + 1);
  return rows.filter((row) => row.iteration === undefined || row.iteration < job.iteration || job.last_applied_fix?.n === row.iteration).map((row) => row.heading).join('\n');
}

// Legacy rows use the heading number. The job's own rows use the iteration number.
export async function simplifyFixRows(jobs: JobStore, job: Job): Promise<Array<{ fix: number; legacy: boolean }> | undefined> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    return undefined;
  }
  return (await earlierFixes(jobs, job, job.iteration + 1)).map((row) => ({ fix: row.iteration ?? row.n, legacy: row.iteration === undefined }));
}

// Use a job-relative path from fixPath, fixLedgerPath or LEGACY_INDEX_PATH.
// Missing paths return undefined. Symlinks and unexpected file types are refused.
export async function readJobFile(dir: string, rel: string): Promise<string | undefined> {
  if (!(await plainFolders(dir, rel, false))) {
    return undefined;
  }
  let handle;
  try {
    handle = await open(join(dir, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return undefined;
    }
    throw code === 'ELOOP' ? new FactoryError('forbidden_path', `${rel} of the job is not a regular file.`) : error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new FactoryError('forbidden_path', `${rel} of the job is not a regular file.`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

// Use the same generated paths as readJobFile. Symlinks and unexpected file types are refused.
export async function writeJobFile(dir: string, rel: string, content: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await plainFolders(dir, rel, true);
  const target = await lstat(join(dir, rel)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (target !== undefined && !target.isFile()) {
    throw new FactoryError('forbidden_path', `${rel} of the job is not a regular file.`);
  }
  await writeFileAtomic(join(dir, rel), content);
}

async function plainFolders(dir: string, rel: string, make: boolean): Promise<boolean> {
  const parts = rel.split('/').slice(0, -1);
  for (let index = 1; index <= parts.length; index += 1) {
    const path = join(dir, ...parts.slice(0, index));
    const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    });
    if (stats === undefined && !make) {
      return false;
    }
    if (stats === undefined) {
      await mkdir(path, { mode: 0o700 });
    } else if (!stats.isDirectory()) {
      throw new FactoryError('forbidden_path', `${parts.slice(0, index).join('/')} of the job is not a plain directory.`);
    }
  }
  return true;
}

export function parseJobJson<T>(text: string | undefined, schema: z.ZodType<T>, what: string): T | undefined {
  if (text === undefined) {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // Invalid JSON. Report job_invalid below.
    data = undefined;
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new FactoryError('job_invalid', `${what} is invalid.`);
  }
  return parsed.data;
}
