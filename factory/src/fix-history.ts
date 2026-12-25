// The Fix history of a job. Every Fix section the factory appends is saved in full in the job
// directory: iterations/NNN/fix.md, with the inputs of its transition staged before it in
// iterations/NNN/fix-ledger.json; the Fix sections a Task file held before the job's first append
// are saved once under legacy-fixes/ (KKK-fix-N.md, and index.json in their order). The Task file
// then holds its base, one pointer line per earlier Fix and the latest Fix in full, cut or left out,
// so it stays within its cap however long the history gets. This module scans Task texts, migrates
// the legacy sections, budgets the rendered text and holds the checked file reads and writes that
// JobStore's Fix methods (src/jobs.ts) call.
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import type { DecisionNote } from './decision-records.js';
import { FactoryError } from './errors.js';
import type { Job, JobState, JobStore } from './jobs.js';
import { ledgerSchema } from './ledger.js';

// Where a saved Fix is: the one appended at iteration n of the job, or the ordinal-th Fix section
// (from 1, in the order the Task file held them) found at the job's first append, numbered n there.
export type FixAddress = { kind: 'iteration'; n: number } | { kind: 'legacy'; ordinal: number; n: number };
// How the Task file shows the latest Fix: whole, cut with a footer naming its file, or left out.
export const FIX_VISIBILITIES = ['full', 'cut', 'omitted'] as const;
export type FixVisibility = (typeof FIX_VISIBILITIES)[number];

const count = z.number().int().min(0);
const objectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
// Where the job's worktree goes before the turn of a Fix (src/execution/onto-target.ts's moveOnto):
// the target's commit and the tree of the files it gets, both full object ids; files: the files in
// conflict, at least one, in the Fix of a merge that conflicts, and absent in a failed run's Fix.
export const ontoSchema = z.strictObject({ target: objectId, tree: objectId, files: z.array(z.string().min(1)).min(1).optional() });
export type Onto = z.output<typeof ontoSchema>;

// fix-ledger.json: what the Fix's transition to working applies, staged before fix.md is written.
// ledger: the findings ledger written with it (null: none); action: fix, or tests for the Tests and
// E2E Fixes and a merge's Conflict; by: who the ticket's history records it for; counts: the job's
// counters it sets; note: its decision row's note, whole: with the workspace settings the decision
// used when it names them (the Guard's), replayed as they were; onto: where the worktree goes before
// the turn, only in a Fix that moves it. Like job.json's worktree, the file stays in the job directory.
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
// legacy-fixes/index.json: the Fix sections of the Task file at the job's first append, in order.
// title: the heading's text after the number (null: none); source: the file and job (its
// created_at) a pointer or a cut Fix named (null: the section was the whole Fix); unresolved: that
// file could not be found, so no copy was saved and the Task keeps pointing at the source.
export const legacyFixIndexSchema = z.array(z.strictObject({
  ordinal: positive,
  n: positive,
  title: z.string().nullable(),
  source: z.strictObject({ run: z.string().min(1), path: z.string().min(1) }).nullable(),
  unresolved: z.boolean(),
}));
export type LegacyFixIndex = z.output<typeof legacyFixIndexSchema>;

const pad = (n: number): string => String(n).padStart(3, '0');

// The job-relative path of a saved Fix.
export function fixPath(address: FixAddress): string {
  return address.kind === 'iteration' ? `iterations/${pad(address.n)}/fix.md` : `legacy-fixes/${pad(address.ordinal)}-fix-${address.n}.md`;
}

export const fixLedgerPath = (n: number): string => `iterations/${pad(n)}/fix-ledger.json`;
export const LEGACY_INDEX_PATH = 'legacy-fixes/index.json';

// The address of a path fixPath gives; undefined for any other text.
export function parseFixPath(path: string): FixAddress | undefined {
  const iteration = /^iterations\/(\d{3,})\/fix\.md$/u.exec(path);
  const legacy = /^legacy-fixes\/(\d{3,})-fix-(\d+)\.md$/u.exec(path);
  const address: FixAddress | undefined = iteration !== null ? { kind: 'iteration', n: Number(iteration[1]) }
    : legacy !== null ? { kind: 'legacy', ordinal: Number(legacy[1]), n: Number(legacy[2]) } : undefined;
  const numbers = address === undefined ? [] : address.kind === 'iteration' ? [address.n] : [address.ordinal, address.n];
  return address !== undefined && numbers.every(Number.isSafeInteger) && (address.kind === 'iteration' || (address.ordinal >= 1 && address.n >= 1)) && fixPath(address) === path ? address : undefined;
}

// One line of a Markdown text: where it starts, whether it is outside a fenced code block (a
// fence's own lines are inside) and whether no fence is open after it.
interface MarkdownLine { line: string; at: number; outside: boolean; closed: boolean }

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

// The lines of a Markdown text with its fenced code blocks told apart: a fence opens with three or
// more backticks or tildes (a backtick fence's info has no backtick) and closes with at least as
// many of the same character and nothing else; one never closed runs to the end.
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

// The `## Fix N` headings of a text outside fenced code blocks, N a positive safe integer.
export function fixHeadings(text: string): Array<{ at: number; n: number; line: string }> {
  return markdownLines(text).flatMap(({ line, at, outside }) => {
    const n = outside ? Number(FIX_HEADING.exec(line)?.[1] ?? 0) : 0;
    return Number.isSafeInteger(n) && n >= 1 ? [{ at, n, line }] : [];
  });
}

// A text cut at its Fix headings: the base before the first and each section from its heading
// through the next heading or the end, without the two LFs each append put before the next heading.
export function fixSections(text: string): { base: string; sections: Array<{ n: number; heading: string; text: string }> } {
  const heads = fixHeadings(text);
  const cut = (part: string): string => (part.endsWith('\n\n') ? part.slice(0, -2) : part);
  return {
    base: heads.length === 0 ? text : cut(text.slice(0, heads[0]!.at)),
    sections: heads.map((head, index) => ({ n: head.n, heading: head.line, text: index + 1 < heads.length ? cut(text.slice(head.at, heads[index + 1]!.at)) : text.slice(head.at) })),
  };
}

// The title of a Fix heading: its text after "## Fix N: ", else after the number; null without one.
export function headingTitle(line: string): string | null {
  const rest = line.slice(FIX_HEADING.exec(line)?.[0].length ?? line.length);
  return rest.startsWith(': ') ? rest.slice(2) : rest.trim() === '' ? null : rest.trim();
}

const PATH = String.raw`(?:iterations/\d{3,}/fix|legacy-fixes/\d{3,}-fix-\d+)\.md`;
const POINTER = new RegExp(String.raw`^## Fix (\d+)(?:: (.*))? \(full text: (${PATH}) in job ([^\s()]+)\)$`, 'u');
const FOOTER = new RegExp(String.raw`^Full Fix: (${PATH}) in job ([^\s()]+)$`, 'u');

// The heading line of an earlier Fix in the Task file: its number, its title and where its full text is.
export const pointerLine = (n: number, title: string | null, path: string, run: string): string => `## Fix ${n}${title === null ? '' : `: ${title}`} (full text: ${path} in job ${run})`;

// The last line of a cut Fix in the Task file.
export const footerLine = (path: string, run: string): string => `Full Fix: ${path} in job ${run}`;

// A pointer line read back; undefined for any other line.
export function parsePointer(line: string): { n: number; title: string | null; path: string; run: string } | undefined {
  const match = POINTER.exec(line);
  return match === null ? undefined : { n: Number(match[1]), title: match[2] ?? null, path: match[3]!, run: match[4]! };
}

// The file and job a cut Fix section's footer names: its last non-empty line, outside fences.
function cutSource(section: string): { path: string; run: string } | undefined {
  const last = markdownLines(section).filter((line) => line.line !== '').at(-1);
  const match = last?.outside === true ? FOOTER.exec(last.line) : null;
  return match === null ? undefined : { path: match[1]!, run: match[2]! };
}

// The text with each pointer line outside fences read as the heading it points to (its suffix cut).
export function withoutPointerSuffixes(text: string): string {
  return markdownLines(text).map(({ line, outside }) => {
    const pointer = outside ? parsePointer(line) : undefined;
    return pointer === undefined ? line : `## Fix ${pointer.n}${pointer.title === null ? '' : `: ${pointer.title}`}`;
  }).join('\n');
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const SEPARATOR = '\n\n';

// The full text of a Fix appended at iteration fix: its heading ("## Fix N", ": <title>" after the
// number when it has one), a blank line and its body.
export const fixText = (fix: number, title: string | null | undefined, body: string): string => `## Fix ${fix}${title !== undefined && title !== null ? `: ${title}` : ''}\n\n${body}\n`;

// The Task text a Fix of iteration fix leaves (renderFixTask within max bytes over task's base, the
// pointer lines of the job's earlier Fixes and the Fix's full text), the Task's legacy Fix sections
// saved first at the job's first append (migrateLegacyFixes). Under the Task write lock.
export async function fixTaskText(jobs: JobStore, job: Job, task: string, fix: number, full: string, max: number): Promise<{ text: string; visibility: FixVisibility }> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    await migrateLegacyFixes(jobs, job, task);
  }
  const pointers = (await earlierFixes(jobs, job, fix)).map((row) => row.pointer);
  return renderFixTask(fixSections(task).base, pointers, full, footerLine(fixPath({ kind: 'iteration', n: fix }), job.created_at), max);
}

// The Task text of base, the earlier Fixes' pointer lines and the latest Fix (full, its exact saved
// text, footer the line naming its file) within max UTF-8 bytes: all of them when they fit; else the
// smaller of the full Fix and its heading with the footer is reserved, the oldest pointers dropped
// until the reservation fits, and the Fix given whole when it fits now, else its longest prefix of
// complete lines that ends outside a fence, then a blank line and the footer. When the reservation
// does not fit without any pointer, the base alone.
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

// The parts of a job's Task text: its earlier Fixes as pointer lines, oldest first (the legacy
// captures in their order, then the job's own Fixes before n), each with its original heading.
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

// At the job's first append: every Fix section of the Task text saved under legacy-fixes/ and
// listed in index.json, which is written last, even when empty. A plain section is saved as it
// is; a pointer line, or a section cut with a footer, is saved as the full text of the file it
// names (in the job of that created_at, src/jobs.ts readFix), recorded as its source; one whose file
// is missing is saved nowhere and listed unresolved.
export async function migrateLegacyFixes(jobs: JobStore, job: Job, task: string): Promise<LegacyFixIndex> {
  const { workspace, ticket } = job;
  const index: LegacyFixIndex = [];
  for (const [position, section] of fixSections(task).sections.entries()) {
    const ordinal = position + 1;
    const address: FixAddress = { kind: 'legacy', ordinal, n: section.n };
    const pointer = parsePointer(section.heading);
    const source = pointer ?? cutSource(section.text);
    // A pointer's own title, null when it has none; only another section's heading is parsed.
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

// The states from which a saved, unapplied Fix goes on (src/execution/turns.ts, TurnsPart.fix): from
// preparing_mr with a Tests Fix's transition, from the others with a Fix's (src/jobs.ts, JOB_TRANSITIONS).
export const STAGED_FIX_STATES: readonly JobState[] = ['preparing_mr', 'awaiting_review', 'ready_for_human_review', 'needs_human'];

// Whether the job saved a Fix at its iteration (iterations/NNN/fix.md). A job without its legacy
// index (written before its first Fix) has saved none: its iteration folder is not read for one.
export async function savedFixAt(jobs: JobStore, job: Job): Promise<boolean> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    return false;
  }
  return (await jobs.readFix(job.workspace, job.ticket, { kind: 'iteration', n: job.iteration })) !== undefined;
}

// Whether a Fix of the job's iteration is saved and not applied yet (a stop came between its file
// and its turn), in a state it goes on from (STAGED_FIX_STATES).
export async function hasStagedFix(jobs: JobStore, job: Job): Promise<boolean> {
  return STAGED_FIX_STATES.includes(job.state) && job.last_applied_fix?.n !== job.iteration && (await savedFixAt(jobs, job));
}

// The staged inputs of the Fix saved at the job's iteration and not applied yet; undefined without
// one. The Fix of an applied iteration is refused (invalid_state); a saved Fix without its inputs is
// job_invalid.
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

// A saved Fix goes on only from STAGED_FIX_STATES: invalid_state from any other.
export function checkStagedState(job: Job): void {
  if (!STAGED_FIX_STATES.includes(job.state)) {
    throw new FactoryError('invalid_state', `The saved Fix of iteration ${job.iteration} needs preparing_mr, awaiting_review, ready_for_human_review or needs_human; the job is ${job.state}.`);
  }
}

// Whether the Task text has the base the job's task.md (what the Implementer was last given) has:
// then a change between them is the factory's own Fix sections, not a change made while paused.
export async function sameTaskBase(jobs: JobStore, job: Job, task: string): Promise<boolean> {
  return fixSections(task).base === fixSections((await jobs.readTaskCopy(job.workspace, job.ticket)) ?? '').base;
}

// The full text of the job's Fix n as a stream entry shows it: the one appended at iteration n,
// else the newest legacy capture numbered n that was saved; undefined when neither is.
export async function savedFixText(jobs: JobStore, workspace: string, ticket: string, n: number): Promise<string | undefined> {
  const own = await jobs.readFix(workspace, ticket, { kind: 'iteration', n });
  if (own !== undefined) {
    return own;
  }
  const entry = ((await jobs.readLegacyFixIndex(workspace, ticket)) ?? []).filter((row) => row.n === n && !row.unresolved).at(-1);
  return entry === undefined ? undefined : jobs.readFix(workspace, ticket, { kind: 'legacy', ordinal: entry.ordinal, n: entry.n });
}

// The original headings of the job's applied Fixes, one per line: the legacy captures' (also those
// whose pointer the Task dropped) and the job's own Fixes, without a Fix staged at the current
// iteration and not applied yet. Before the job's first append: the Task's Fix headings, pointer
// suffixes cut.
export async function appliedFixHeadings(jobs: JobStore, job: Job, task: string): Promise<string> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    return fixHeadings(withoutPointerSuffixes(task)).map((head) => head.line).join('\n');
  }
  const rows = await earlierFixes(jobs, job, job.iteration + 1);
  return rows.filter((row) => row.iteration === undefined || row.iteration < job.iteration || job.last_applied_fix?.n === row.iteration).map((row) => row.heading).join('\n');
}

// The Fixes the simplification pass lists: every legacy capture (its files unknown) and each Fix
// the job appended, by number; undefined before the job's first append.
export async function simplifyFixRows(jobs: JobStore, job: Job): Promise<Array<{ fix: number; legacy: boolean }> | undefined> {
  if ((await jobs.readLegacyFixIndex(job.workspace, job.ticket)) === undefined) {
    return undefined;
  }
  return (await earlierFixes(jobs, job, job.iteration + 1)).map((row) => ({ fix: row.iteration ?? row.n, legacy: row.iteration === undefined }));
}

// The file at rel (a path fixPath, fixLedgerPath or LEGACY_INDEX_PATH gives) under a job
// directory: undefined when it or a folder on its way is missing; forbidden_path when one of them is
// not a plain folder, or the file is a link or not a regular file.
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

// Writes the file at rel under a job directory atomically, making the directory and its missing
// folders; refused as readJobFile refuses.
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

// Whether every folder of rel under dir is there, each a plain folder (forbidden_path when not);
// make: missing ones are made.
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

// A JSON file of the job read through schema; undefined for a missing file; job_invalid for one
// that is not JSON or does not match.
export function parseJobJson<T>(text: string | undefined, schema: z.ZodType<T>, what: string): T | undefined {
  if (text === undefined) {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: reported as job_invalid below
    data = undefined;
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new FactoryError('job_invalid', `${what} is invalid.`);
  }
  return parsed.data;
}
