// Task files: <work_checkout>/.software-factory/<ticket>.md, kept out of Git through the
// repository-local .git/info/exclude (never .gitignore).
import { createHash } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { missingAttachments } from './attachments.js';
import { writeFileAtomic } from './atomic.js';
import { validContinues } from './continues.js';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { type FixStage, fixTaskText, fixText, type FixVisibility, migrateLegacyFixes } from './fix-history.js';
import { carriedEstimate, checkFactoryPlan, guardJiraWrite, hasJiraMarks, jiraPrefix, jiraTaskPoints, splitAdvice } from './jira-plan.js';
import { type Job, TASK_POINTS, type TaskPoints, TERMINAL_STATES, type JobStore } from './jobs.js';
import { withLock } from './pid-lock.js';
import { type Workspace, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN } from './registry.js';
import { readWorkspaceEngine } from './workspace-engine.js';

export const TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TICKET_DESCRIPTION = '1-64 characters of A-Z, a-z, 0-9, ".", "_" and "-", starting with a letter or digit';
export const MAX_TASK_BYTES = 256 * 1024;
export const TASK_DIR = '.software-factory';
// Archived Task files: .software-factory/archive/<ticket>.md.
export const ARCHIVE_DIR = 'archive';
const EXCLUDE_ENTRY = `${TASK_DIR}/`;
const EXCLUDE_EQUIVALENTS = new Set([TASK_DIR, `/${TASK_DIR}`, EXCLUDE_ENTRY, `/${EXCLUDE_ENTRY}`]);

// status unchanged: a refreshed Jira plan equal to the saved file, not written (WriteTaskOptions.refreshJira).
export interface WriteTaskResult { path: string; status: 'created' | 'replaced' | 'unchanged'; bytes: number; sha256: string }

const withoutComment = (text: string): string => text.replace(/\s+#.*$/, '').trim();
const withoutQuotes = (text: string): string => text.replace(/^(["'])(.*)\1$/, '$2');

// Reads the leading `---` block as `key: value` lines; a trailing ` # comment` and one pair
// of surrounding quotes are dropped from values. Under a key with no value on its line, the lines
// `- item` that follow are its value, written as `[a, b]`: an item is read as a value is, an empty
// one adds nothing, blank and comment lines are passed over, and any other line ends the list.
export function parseFrontMatter(content: string): Map<string, string> | undefined {
  const lines = content.split(/\r?\n/);
  if (lines[0] !== '---') {
    return undefined;
  }
  const end = lines.indexOf('---', 1);
  if (end < 0) {
    return undefined;
  }
  const fields = new Map<string, string>();
  // The key whose list may follow, with the items read so far, joined by commas.
  let list: { key: string; items: string } | undefined;
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(line);
    if (match) {
      const value = withoutComment(match[2]!);
      fields.set(match[1]!, withoutQuotes(value));
      list = value === '' ? { key: match[1]!, items: '' } : undefined;
      continue;
    }
    if (list === undefined || /^\s*(#|$)/.test(line)) {
      continue;
    }
    // An item whatever characters it holds (U+2028 or U+2029 included: s), so that none ends the list unseen.
    const item = /^\s*-(\s.*)?$/s.exec(line);
    if (item === null) {
      list = undefined;
      continue;
    }
    const entry = withoutQuotes(withoutComment(item[1] ?? ''));
    if (entry !== '') {
      list.items += list.items === '' ? entry : `, ${entry}`;
      fields.set(list.key, `[${list.items}]`);
    }
  }
  return fields;
}

// A front matter list of paths or globs, as "[a, b]" or "a, b" (comma or whitespace separated).
function pathList(fields: Map<string, string>, key: string): string[] {
  const raw = (fields.get(key) ?? '').trim().replace(/^\[|\]$/g, '');
  return raw.split(/[,\s]+/).map((entry) => entry.trim().replace(/^(["'])(.*)\1$/, '$2')).filter((entry) => entry !== '');
}

// The sensitive paths or globs the Task file declares it is expected to change: `may_touch:` in
// the front matter.
export function mayTouch(fields: Map<string, string>): string[] {
  return pathList(fields, 'may_touch');
}

// The reviewer a Task asks for: `review: claude` (the Claude review and the gate in one round) or
// `review: codex` (the gate alone).
export type TaskReview = 'claude' | 'codex';

// The Task's review key; undefined without the key or with any other value.
export function taskReview(fields: Map<string, string>): TaskReview | undefined {
  const value = fields.get('review');
  return value === 'claude' || value === 'codex' ? value : undefined;
}

// The session a Task asks its fix rounds to run in: `fix_session: fresh` (a new session per fix
// round) or `fix_session: resume` (the job's one session).
export type TaskFixSession = 'fresh' | 'resume';

// The Task's fix_session key; undefined without the key or with any other value (SF_FIX_SESSION decides).
export function taskFixSession(fields: Map<string, string>): TaskFixSession | undefined {
  const value = fields.get('fix_session');
  return value === 'fresh' || value === 'resume' ? value : undefined;
}

// The planner's estimate of a Task's size: `size: small | medium | complex`; it picks the lead-time
// target of the workspace's norms (src/lead-time.ts).
export type TaskSize = 'small' | 'medium' | 'complex';

// The Task's size; medium without the key or with any other value.
export function taskSize(fields: Map<string, string>): TaskSize {
  const value = fields.get('size');
  return value === 'small' || value === 'complex' ? value : 'medium';
}

// The user's agreement to a bigger change: `agreed_files: <n>`, a change of up to n files (the
// workspace's rule checks compare a change's file count with it instead of the norm). An integer
// from 1 to 100000 written in decimal digits; undefined without the key or with any other value.
export function taskAgreedFiles(fields: Map<string, string>): number | undefined {
  const value = fields.get('agreed_files') ?? '';
  const count = /^[1-9][0-9]{0,5}$/.test(value) ? Number(value) : undefined;
  return count !== undefined && count <= 100_000 ? count : undefined;
}

// Whether the Task is important: `important: true` (quoted or with a comment too). Any other value,
// or none, is not; an important job is never stopped by SF_MAX_ITERATIONS, SF_GATE_MAX_ROUNDS or
// the gate budget.
export function taskImportant(fields: Map<string, string>): boolean {
  return fields.get('important') === 'true';
}

// The Task's points: `points:` with one of TASK_POINTS, undefined without the key. Any other value,
// an empty one included, is refused with invalid_content and the values allowed.
export function taskPoints(fields: Map<string, string>): TaskPoints | undefined {
  const value = fields.get('points');
  if (value === undefined) {
    return undefined;
  }
  const points = TASK_POINTS.find((allowed) => String(allowed) === value);
  if (points === undefined) {
    throw new FactoryError('invalid_content', `points must be one of ${TASK_POINTS.join(', ')}, or the key left out.`);
  }
  return points;
}

// The Jira estimate's helpers live with the Jira plan (src/jira-plan.ts).
export { carriedEstimate, jiraDraftRaw, jiraTaskPoints, MAX_TASK_POINTS, readJiraEstimate, splitAdvice } from './jira-plan.js';

// The text split into lines and their line ends ([line, end, line, end, ..., last line]) with the
// index of the line that closes the leading front matter, as parseFrontMatter finds it.
export function frontMatterParts(content: string): { parts: string[]; end: number } | undefined {
  const parts = content.split(/(\r?\n)/);
  if (parts[0] !== '---') {
    return undefined;
  }
  for (let index = 2; index < parts.length; index += 2) {
    if (parts[index] === '---') {
      return { parts, end: index };
    }
  }
  return undefined;
}

// Which slice of a task a Task is (Handbook: Slicing a solution): `part_of: <ticket>`,
// `slice: N/M` and `kind:` in the front matter.
export const SLICE_KINDS = ['mechanical', 'preparation', 'change', 'switch', 'cleanup'] as const;
export type SliceKind = (typeof SLICE_KINDS)[number];
export const MAX_SLICES = 20;
// part_of and slice only when valid; kind is 'change' without a valid one; problems: one line per key set and not valid.
export interface TaskSlice { part_of?: string; slice?: { n: number; of: number }; kind: SliceKind; problems: string[] }

// The Task's slice keys; a key with an empty value counts as absent.
export function taskSlice(fields: Map<string, string>): TaskSlice {
  const problems: string[] = [];
  // The key's value read by parse: undefined when absent, or when not valid (with its problem line).
  const read = <T>(key: string, parse: (value: string) => T | undefined): T | undefined => {
    const value = fields.get(key) ?? '';
    const parsed = value === '' ? undefined : parse(value);
    if (value !== '' && parsed === undefined) {
      problems.push(`${key}: "${value}" is not valid; it is ignored.`);
    }
    return parsed;
  };
  const partOf = read('part_of', (value) => (TICKET_PATTERN.test(value) ? value : undefined));
  const slice = read('slice', (value) => {
    const match = /^(\d+)\/(\d+)$/.exec(value);
    const [n, of] = [Number(match?.[1]), Number(match?.[2])];
    return match !== null && n >= 1 && n <= of && of <= MAX_SLICES ? { n, of } : undefined;
  });
  const kind = read('kind', (value) => SLICE_KINDS.find((known) => known === value));
  return { ...(partOf !== undefined ? { part_of: partOf } : {}), ...(slice !== undefined ? { slice } : {}), kind: kind ?? 'change', problems };
}

// The file scope of the Task: `scope:` in the front matter, in the forms of may_touch, the
// files the ticket is expected to create, modify or delete, tests and docs included. Undefined when
// the Task declares none (no field, or an empty list): then nothing is checked.
export function taskScope(fields: Map<string, string>): string[] | undefined {
  const scope = pathList(fields, 'scope');
  return scope.length > 0 ? scope : undefined;
}

// A ticket this one lands after: its workspace and its name.
export interface TicketRef { workspace: string; ticket: string }

// The tickets the Task waits for: `lands_after:` in the front matter, in the forms of
// may_touch, each entry `<ticket>` (in workspace, this Task's own) or `<workspace>/<ticket>`.
// Entries that name no valid workspace or ticket are dropped (they could not be looked up safely),
// and each ticket is listed once.
export function landsAfter(fields: Map<string, string>, workspace: string): TicketRef[] {
  const refs: TicketRef[] = [];
  for (const entry of pathList(fields, 'lands_after')) {
    const parts = entry.split('/');
    const ref = parts.length === 1 ? { workspace, ticket: parts[0]! } : parts.length === 2 ? { workspace: parts[0]!, ticket: parts[1]! } : undefined;
    if (ref === undefined || !WORKSPACE_NAME_PATTERN.test(ref.workspace) || !TICKET_PATTERN.test(ref.ticket)) {
      continue;
    }
    if (!refs.some((other) => other.workspace === ref.workspace && other.ticket === ref.ticket)) {
      refs.push(ref);
    }
  }
  return refs;
}

// The ticket of the same workspace whose unmerged change this Task's change builds on:
// `builds_on:` in the front matter (src/builds-on.ts); null without the field.
export function taskBuildsOn(fields: Map<string, string>): string | null {
  return fields.get('builds_on') ?? null;
}

// The write-time check of a Task's builds_on (invalid_content): another ticket, a valid ticket
// name, and not together with continues.
function validBuildsOn(name: string, ticket: string, fields: Map<string, string>): void {
  if (name === ticket) {
    throw new FactoryError('invalid_content', 'builds_on must name another ticket.');
  }
  if (!TICKET_PATTERN.test(name)) {
    throw new FactoryError('invalid_content', `builds_on must be a ticket key: ${TICKET_DESCRIPTION}.`);
  }
  if (fields.has('continues')) {
    throw new FactoryError('invalid_content', 'builds_on and continues cannot be used together.');
  }
}

// The limits of a Task that starts without a plan check.
export const CHECK_NEED_MAX_SCOPE = 10;
export const CHECK_NEED_MAX_WORDS = 1200;

// Whether a Task needs a plan check, and why: the one place of the rule. `check: skip`
// never needs one; `check: required` (or any other value) always does; otherwise a Task needs one
// with no scope, more than CHECK_NEED_MAX_SCOPE scope entries, a glob in scope, a lands_after
// ticket of another workspace or more than CHECK_NEED_MAX_WORDS words (the whitespace-separated
// tokens of the whole file, front matter included). The first match gives the reason.
export function checkNeed(content: string, workspace: string): { needed: boolean; reason: string } {
  const fields = parseFrontMatter(content) ?? new Map<string, string>();
  const words = content.split(/\s+/).filter((word) => word !== '').length;
  const check = fields.get('check');
  if (check === 'skip') {
    return { needed: false, reason: 'check: skip' };
  }
  if (check !== undefined) {
    return { needed: true, reason: 'check: required' };
  }
  const scope = taskScope(fields);
  if (scope === undefined) {
    return { needed: true, reason: 'no scope' };
  }
  if (scope.length > CHECK_NEED_MAX_SCOPE) {
    return { needed: true, reason: `scope has ${scope.length} entries` };
  }
  if (scope.some((entry) => entry.includes('*'))) {
    return { needed: true, reason: 'scope has a glob' };
  }
  const other = landsAfter(fields, workspace).find((ref) => ref.workspace !== workspace);
  if (other !== undefined) {
    return { needed: true, reason: `lands after ${other.workspace}/${other.ticket}` };
  }
  if (words > CHECK_NEED_MAX_WORDS) {
    return { needed: true, reason: `${words} words` };
  }
  return { needed: false, reason: `small: ${scope.length} scope entries, ${words} words` };
}

// The skeleton of a ticket created from the dashboard, and Task files written with the older
// "## Status: draft" marker: the Context owner has not written the Task yet, so no job may start on it.
export const DRAFT_MARKER = '## Status: waiting for the Context owner';
export const OLD_DRAFT_MARKER = '## Status: draft';

export function isDraft(content: string): boolean {
  return content.split(/\r?\n/).some((line) => line.trim() === DRAFT_MARKER || line.trim() === OLD_DRAFT_MARKER);
}

export const DRAFT_NOTE ='Created from the dashboard. The Context owner writes the Task here with write_task after discussing the ticket with the User; the User starts the job on the dashboard.';

// The skeleton of a new ticket: the Task front matter, the heading and the marker with its note.
// The User's own words are not in it: they open the conversation instead. jiraRaw, the ticket's
// Jira estimate: `# Jira estimate <ticket>: <raw>` and its points (jiraTaskPoints) close the front
// matter; above MAX_TASK_POINTS the comment alone, and the split advice after the note.
export function draftContent(ticket: string, title: string, base: string, jiraRaw?: number): string {
  const points = jiraRaw === undefined ? undefined : jiraTaskPoints(jiraRaw);
  const estimate = jiraRaw === undefined ? '' : `${jiraPrefix(ticket)} ${String(jiraRaw)}\n${points !== undefined ? `points: ${points}\n` : ''}`;
  const split = jiraRaw !== undefined && points === undefined ? `\n${splitAdvice(jiraRaw)}\n` : '';
  return `---\nticket: ${ticket}\ntitle: ${title}\nbase: ${base}\n${estimate}---\n\n# ${ticket}: ${title}\n\n${DRAFT_MARKER}\n\n${DRAFT_NOTE}\n${split}`;
}

// Validates the content of a Task file for ticket and returns its UTF-8 bytes.
export function checkTaskContent(ticket: string, content: string): Buffer {
  if (content.includes('\0') || /\p{Surrogate}/u.test(content)) {
    throw new FactoryError('invalid_content', 'content must be well-formed UTF-8 text without NUL characters.');
  }
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.byteLength < 1 || buffer.byteLength > MAX_TASK_BYTES) {
    throw new FactoryError('invalid_content', `content must be 1 to ${MAX_TASK_BYTES} bytes of UTF-8.`);
  }
  const fields = parseFrontMatter(content);
  if (fields === undefined) {
    throw new FactoryError('invalid_content', 'content must start with a front-matter block between two "---" lines.');
  }
  if (fields.get('ticket') !== ticket) {
    throw new FactoryError('invalid_content', `the front matter must contain "ticket: ${ticket}".`);
  }
  for (const key of ['title', 'base']) {
    if (!fields.get(key)) {
      throw new FactoryError('invalid_content', `the front matter must contain a non-empty "${key}:".`);
    }
  }
  const continues = fields.get('continues');
  if (continues !== undefined) {
    validContinues(continues, fields.get('base')!);
  }
  const buildsOn = taskBuildsOn(fields);
  if (buildsOn !== null) {
    validBuildsOn(buildsOn, ticket, fields);
  }
  return buffer;
}

export const MAX_FIX_BYTES = 64 * 1024;

// write_task is refused while a job for the ticket exists in a non-terminal state, paused aside:
// the Task file changes while the job is paused, and Resume hands the change on.
// The same guard keeps a ticket's images unchanged; what: what the refusal says cannot be
// done.
export async function refuseWhileJobRunning(workspace: Workspace, ticket: string, jobs: JobStore, what = 'the Task file cannot be replaced now'): Promise<void> {
  const job = await jobs.read(workspace.name, ticket);
  if (job !== undefined && !TERMINAL_STATES.includes(job.state) && job.state !== 'paused') {
    throw new FactoryError('job_active', `The job for ${workspace.name}/${ticket} is ${job.state}; ${what}.`);
  }
}

async function lstatOrMissing(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

// The folders of a checkout's ticket files must be plain directories: .software-factory and, for
// an archived ticket (archived), its archive too. A link (a checkout may track one to a folder
// outside it) or anything else is forbidden_path; a missing folder passes (it holds nothing, and
// its writer makes it).
export async function checkTaskFolders(checkout: string, archived: boolean): Promise<void> {
  for (const path of archived ? [TASK_DIR, `${TASK_DIR}/${ARCHIVE_DIR}`] : [TASK_DIR]) {
    const stats = await lstatOrMissing(join(checkout, path));
    if (stats !== undefined && !stats.isDirectory()) {
      throw new FactoryError('forbidden_path', `${path} in the checkout is not a plain directory.`);
    }
  }
}

// Appends ".software-factory/" to the repository's info/exclude once.
export async function ensureExcluded(workCheckout: string): Promise<void> {
  const result = await runGit(workCheckout, ['rev-parse', '--git-path', 'info/exclude']);
  const relativePath = result.stdout.toString('utf8').trim();
  if (result.code !== 0 || relativePath === '') {
    throw new FactoryError('workspace_invalid', 'Git could not locate info/exclude of the work checkout.');
  }
  const excludePath = resolve(workCheckout, relativePath);
  await mkdir(dirname(excludePath), { recursive: true });
  const stats = await lstatOrMissing(excludePath);
  if (stats !== undefined && !stats.isFile()) {
    throw new FactoryError('forbidden_path', 'info/exclude of the work checkout is not a regular file.');
  }
  const current = stats === undefined ? '' : await readFile(excludePath, 'utf8');
  if (current.split(/\r?\n/).some((line) => EXCLUDE_EQUIVALENTS.has(line.trim()))) {
    return;
  }
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  const handle = await open(excludePath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  try {
    await handle.writeFile(`${separator}${EXCLUDE_ENTRY}\n`);
  } finally {
    await handle.close();
  }
}

// One write at a time in this process, so concurrent calls cannot append the exclude twice; an
// approval of the plan (src/plan-approval.ts) reads the file and records under it too.
let queue: Promise<unknown> = Promise.resolve();

export function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => undefined).then(work);
  queue = next;
  return next;
}

// The lock of a ticket's Task file writes and their history records, across the factory's processes
// (sf serve and the job runners): <state>/locks/task-writes/<ws>/<ticket>.lock, both names checked.
export function taskWriteLockPath(stateDir: string, workspace: string, ticket: string): string {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  return join(stateDir, 'locks', 'task-writes', workspace, `${ticket}.lock`);
}

// Runs work holding the ticket's Task write lock: the shared writer from its first read of the file
// to its history record (writeTaskSerialized, appendFix), and the watcher's look at the history and
// its record of a write the factory did not make (src/task-check-auto.ts). Not reentrant.
export function withTaskWriteLock<T>(stateDir: string, workspace: string, ticket: string, work: () => Promise<T>): Promise<T> {
  return withLock(taskWriteLockPath(stateDir, workspace, ticket), work);
}

// Records a write of the Task file in the ticket's history, given the sha256 of the text
// written; called inside the write's serialized section and the ticket's Task write lock, so the
// history follows the file's order and the watcher sees the record with the write.
export type RecordWrite = (sha256: string) => Promise<unknown>;

// A failed history append does not undo or fail the write that happened: it is logged.
async function recordWrite(record: RecordWrite | undefined, sha256: string): Promise<void> {
  try {
    await record?.(sha256);
  } catch (error) {
    console.error(error);
  }
}

// expectedSha256 (the page's Save): the sha256 of the version the edit started from; the
// write is refused with task_changed when the file is another version now (or task_not_found when
// it is gone), so a concurrent write is never overwritten unseen. record: see RecordWrite.
// preserveFrontMatter (the factory's plan revision, src/plan-revision.ts): the text written is the
// saved file's leading front matter, byte for byte (its line ends included), followed by what comes
// after the incoming text's own front matter (withFrontMatterOf); a missing file is task_not_found,
// and carriedEstimate does not apply (the saved front matter already holds the estimate).
// createOnly (Create): an existing Task file is ticket_exists. refreshJira (Create and Refresh of a
// Jira plan, src/setup-ticket.ts): the text is the factory's Jira plan (src/jira-plan.ts
// checkFactoryPlan, over the saved plan of the same source), and one equal to the saved file is not
// written nor recorded (status unchanged). Every other write passes the Jira guard (guardJiraWrite).
// refuseIf (both Create paths, src/setup-ticket-keys.ts refuseTakenKey): run under the ticket's Task
// write lock before every other check; what it throws refuses the write. It must not take that lock
// again (the lock is not reentrant).
export interface WriteTaskOptions {
  expectedSha256?: string;
  record?: RecordWrite;
  preserveFrontMatter?: boolean;
  createOnly?: boolean;
  refreshJira?: boolean;
  refuseIf?: () => Promise<void>;
}

// The incoming text with its leading front matter replaced by the saved text's, byte for byte (from
// the opening `---` through the closing `---` and its line end); every byte after the incoming
// front matter stays. Either text without a leading front matter is invalid_content.
export function withFrontMatterOf(incoming: string, saved: string): string {
  const head = frontMatterBytes(saved);
  const own = frontMatterBytes(incoming);
  if (head === undefined) {
    throw new FactoryError('invalid_content', 'The saved Task file has no front matter to keep.');
  }
  if (own === undefined) {
    throw new FactoryError('invalid_content', 'The Task text has no front matter: it must start with the saved front matter.');
  }
  return `${head}${incoming.slice(own.length)}`;
}

// The leading front matter of a text as it is written: from the opening `---` through the closing
// `---` and its line end (none when the text ends there); undefined without one.
function frontMatterBytes(content: string): string | undefined {
  const front = frontMatterParts(content);
  return front === undefined ? undefined : front.parts.slice(0, front.end + 2).join('');
}

export async function writeTask(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions = {}): Promise<WriteTaskResult> {
  return (await writeTaskWithText(workspace, ticket, content, jobs, options)).result;
}

// writeTask, answering the text written too. In a workspace whose engine is workflow (read from
// the state directory of jobs), a write over a planner Task that is not a skeleton keeps the saved
// file's Jira estimate (carriedEstimate); the file is read within the write's serialized section, so no other
// write of this process comes between the read and the write. The content checks, the attachment
// check and the sha256 apply to the text written.
export function writeTaskWithText(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions = {}): Promise<{ result: WriteTaskResult; text: string }> {
  return serialized(() => writeTaskSerialized(workspace, ticket, content, jobs, options));
}

// The writer's core, for a caller already inside serialized (src/plan-approval.ts): every check of
// writeTaskWithText, refuseWhileJobRunning with jobs included, then the write and options.record.
// All under the ticket's Task write lock: a writer of another process waiting for it reads and
// checks (expectedSha256) the version this one saved; the watcher sees the write with its record.
export async function writeTaskSerialized(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions = {}): Promise<{ result: WriteTaskResult; text: string }> {
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  return withTaskWriteLock(dirname(jobs.root), workspace.name, ticket, () => writeTaskLocked(workspace, ticket, content, jobs, options));
}

async function writeTaskLocked(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions): Promise<{ result: WriteTaskResult; text: string }> {
  // The caller's refuseIf before anything else. Then the text written (a missing file is created as given), so every check below is the
  // written text's: an incoming text is never refused for comments the rewrite removes. A Jira
  // plan's managed data is guarded before carriedEstimate, which applies to planner Tasks alone.
  await options.refuseIf?.();
  const saved = await readTaskOrMissing(workspace, ticket);
  if (options.createOnly === true && saved !== undefined) {
    throw new FactoryError('ticket_exists', `${TASK_DIR}/${ticket}.md already exists in workspace "${workspace.name}"; the ticket is listed below.`);
  }
  let text: string;
  if (options.refreshJira === true) {
    checkFactoryPlan(saved, content, ticket);
    text = content;
  } else if (options.preserveFrontMatter === true) {
    text = withFrontMatterOf(content, saved ?? await readTaskRaw(workspace, ticket));
    guardJiraWrite(saved, text, ticket);
  } else {
    guardJiraWrite(saved, content, ticket);
    const planner = saved !== undefined && !hasJiraMarks(saved) && !isDraft(content);
    text = planner && (await readWorkspaceEngine(workspace.name, dirname(jobs.root))) === 'workflow' ? carriedEstimate(content, saved, ticket) : content;
  }
  const buffer = checkTaskContent(ticket, text);
  await refuseWhileJobRunning(workspace, ticket, jobs);
  if (options.expectedSha256 !== undefined && taskSha256(saved ?? await readTaskRaw(workspace, ticket)) !== options.expectedSha256) {
    throw new FactoryError('task_changed', `${TASK_DIR}/${ticket}.md changed since this version was read; reload it before saving.`);
  }
  if (options.refreshJira === true && saved === text) {
    return { result: { path: `${TASK_DIR}/${ticket}.md`, status: 'unchanged', bytes: buffer.byteLength, sha256: taskSha256(text) }, text };
  }
  // Every image the Task file refers to in the ticket's folder must be there.
  const missing = await missingAttachments(workspace, ticket, text);
  if (missing.length > 0) {
    throw new FactoryError('attachment_missing', `The Task file refers to images ${ticket} does not have: ${missing.join(', ')}. Refer only to the attachments of ${TASK_DIR}/${ticket}/.`);
  }
  const result = await writeTaskFile(workspace, ticket, buffer);
  await recordWrite(options.record, result.sha256);
  return { result, text };
}

// The Task text with one `points: <points>` line inserted right before the closing `---` of its
// front matter, ending as the line before it does (carriedEstimate); every other byte stays. A text
// without a front matter is invalid_content.
export function withPointsLine(content: string, points: TaskPoints): string {
  const front = frontMatterParts(content);
  if (front === undefined) {
    throw new FactoryError('invalid_content', 'The Task file has no front matter to record points in.');
  }
  const { parts, end } = front;
  return [...parts.slice(0, end), `points: ${points}`, parts[end - 1]!, ...parts.slice(end)].join('');
}

// The Task file's text (or its archived copy's) as it is on disk, unvalidated; a missing file is
// task_not_found, anything but a regular file, or a file under a folder that is not plain
// (checkTaskFolders), forbidden_path.
async function readTaskRaw(workspace: Workspace, ticket: string, archived = false): Promise<string> {
  return (await readTaskVersion(workspace, ticket, archived)).bytes.toString('utf8');
}

// The bytes of the Task file (or its archived copy) and their mtime, opened without following a
// symbolic link and read from the regular file opened: stat, read, stat again, the whole read again
// (opened anew) while the size or the mtime changed in between, so the mtime is the bytes'; stats:
// the file's when its change time held too (the display cache's identity, src/setup-reads.ts).
export async function readTaskVersion(workspace: Workspace, ticket: string, archived: boolean): Promise<{ bytes: Buffer; mtime: Date; stats?: BigIntStats }> {
  await checkTaskFolders(workspace.workCheckout, archived);
  const path = archived ? `${TASK_DIR}/${ARCHIVE_DIR}/${ticket}.md` : `${TASK_DIR}/${ticket}.md`;
  for (;;) {
    // Non-blocking, so a FIFO in its place is refused below rather than waited on.
    const handle = await open(join(workspace.workCheckout, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT' ? new FactoryError('task_not_found', `${path} does not exist in the work checkout of "${workspace.name}".`)
        : error.code === 'ELOOP' ? new FactoryError('forbidden_path', `${path} is not a regular file.`) : error;
    });
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) {
        throw new FactoryError('forbidden_path', `${path} is not a regular file.`);
      }
      const bytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      if (after.size === before.size && after.mtimeNs === before.mtimeNs) {
        return { bytes, mtime: after.mtime, ...(after.ctimeNs === before.ctimeNs ? { stats: after } : {}) };
      }
    } finally {
      await handle.close();
    }
  }
}

// readTaskRaw, with undefined for a missing file (task_not_found); any other refusal is thrown.
async function readTaskOrMissing(workspace: Workspace, ticket: string): Promise<string | undefined> {
  try {
    return await readTaskRaw(workspace, ticket);
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'task_not_found') {
      return undefined;
    }
    throw error;
  }
}

// The sha256 of a Task file's text: what a job records of the version it was given.
export function taskSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

// The repository-relative files a Task's body creates or modifies (a workflow claim's write grant):
// the backticked path of each Create or Modify bullet of its single top-level ## Files section,
// outside code fences, normalized; Delete bullets, globs, absolute paths and paths that leave the
// repository are left out. None without exactly one such section.
export function taskWriteFiles(content: string): string[] {
  let fence: string | undefined;
  const outside = content.split(/\r?\n/).filter((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker !== undefined && (fence === undefined || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence === undefined ? marker : undefined;
      return false;
    }
    return fence === undefined;
  });
  const heads = outside.flatMap((line, index) => (/^#{1,2}\s/.test(line) ? [index] : []));
  const files = heads.filter((index) => /^##\s+Files\s*$/.test(outside[index]!));
  const end = files.length === 1 ? heads.find((index) => index > files[0]!) ?? outside.length : 0;
  return [...new Set(outside.slice(files.length === 1 ? files[0]! + 1 : 0, end).flatMap((line) => {
    const raw = /^\s*[-*+]\s+(?:Create|Modify)\b[^`]*`([^`]+)`/.exec(line)?.[1]?.trim() ?? '';
    const path = posix.normalize(raw).replace(/\/+$/, '');
    return raw === '' || /[*?[\]{}\\]/.test(raw) || raw.startsWith('/') || raw.startsWith('~') || raw.split('/').includes('..') || path === '.' ? [] : [path];
  }))];
}

// The bound of a Task file diff in bytes; a longer one is not sent.
export const MAX_TASK_DIFF_BYTES = 64 * 1024;

// The unified diff of the ticket's Task file from before to after, with the file's own
// path in its header (a/ and b/ .software-factory/<ticket>.md); undefined when Git cannot make one
// or it is longer than MAX_TASK_DIFF_BYTES.
export async function taskDiff(ticket: string, before: string, after: string): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-task-diff-'));
  try {
    for (const [side, text] of [['a', before], ['b', after]] as const) {
      await mkdir(join(dir, side));
      await writeFile(join(dir, side, `${ticket}.md`), text, 'utf8');
    }
    // Exit code 1: the files differ.
    const result = await runGit(dir, ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U3', '--', `a/${ticket}.md`, `b/${ticket}.md`], MAX_TASK_DIFF_BYTES + 4096);
    if (result.code !== 1 || result.truncated) {
      return undefined;
    }
    const lines = result.stdout.toString('utf8').split('\n');
    const first = lines.findIndex((line) => line.startsWith('@@'));
    if (first < 0) {
      return undefined;
    }
    const diff = [`--- a/${TASK_DIR}/${ticket}.md`, `+++ b/${TASK_DIR}/${ticket}.md`, ...lines.slice(first)].join('\n').replace(/\n$/, '');
    return Buffer.byteLength(diff, 'utf8') > MAX_TASK_DIFF_BYTES ? undefined : diff;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Reads the Task file of the work checkout (or its archived copy) and returns its validated text.
export async function readTask(workspace: Workspace, ticket: string, archived = false): Promise<string> {
  const content = await readTaskRaw(workspace, ticket, archived);
  checkTaskContent(ticket, content);
  return content;
}

// The sha256 of the bytes of the ticket's Task file (not its archived copy) and their mtime
// (readTaskVersion) when they are a valid Task file (readTask's checks, and well-formed UTF-8 byte
// for byte, so the digest is the file's): what the watcher records of a write the factory did not
// make, dated by its mtime. readTaskRaw's refusals (a symbolic link or anything but a regular file
// forbidden_path, a missing file task_not_found); bytes that are not UTF-8 invalid_content.
export async function observedTaskVersion(workspace: Workspace, ticket: string): Promise<{ sha256: string; mtime: Date }> {
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  const { bytes, mtime } = await readTaskVersion(workspace, ticket, false);
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { // not UTF-8: not a Task file
    throw new FactoryError('invalid_content', 'content must be well-formed UTF-8 text without NUL characters.');
  }
  checkTaskContent(ticket, content);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), mtime };
}

// What appendFix is asked to append at iteration fix of the job: the body, the title after the
// number ("## Fix N: <title>", Simplify), the inputs its transition applies (stage) and the record
// of the Task text it leaves (record: see RecordWrite, given the stage the Fix holds too).
// repair: a journal's repair of a Fix applied already (src/execution/continuation-effects.ts), its saved parts made again.
export interface FixRequest { fix: number; content: string; title?: string; stage: FixStage; record?: (sha256: string, stage: FixStage) => Promise<unknown>; repair?: true }

// Appends the job's Fix at iteration fix: "## Fix N[: title]", a blank line and the body, saved
// whole as iterations/NNN/fix.md in the job directory after its staged inputs (fix-ledger.json),
// the Task's legacy Fix sections saved first at the job's first append (src/fix-history.ts). A Fix
// already saved there and not applied yet (last_applied_fix) is taken as saved, whatever this
// request holds; one applied is refused (invalid_state). The Task file then becomes its base, a
// pointer line per earlier Fix and this Fix within MAX_TASK_BYTES (renderFixTask), written unless
// it holds that text already. Returns the Task text, the Fix's full text and how the Task shows it.
export function appendFix(workspace: Workspace, jobs: JobStore, job: Job, request: FixRequest): Promise<{ text: string; fullFix: string; visibility: FixVisibility }> {
  return serialized(async () => {
    if (job.last_applied_fix?.n === request.fix && request.repair !== true) {
      throw new FactoryError('invalid_state', `The Fix of iteration ${request.fix} was applied already; another needs the next iteration.`);
    }
    // The ticket's Task write lock from the read of the Task to the record, as writeTaskSerialized.
    return withTaskWriteLock(dirname(jobs.root), job.workspace, job.ticket, () => appendFixLocked(workspace, jobs, job, request));
  });
}

async function appendFixLocked(workspace: Workspace, jobs: JobStore, job: Job, request: FixRequest): Promise<{ text: string; fullFix: string; visibility: FixVisibility }> {
  const { ticket } = job;
  const { fix } = request;
  const task = await readTask(workspace, ticket);
  const address = { kind: 'iteration', n: fix } as const;
  let fullFix = await jobs.readFix(job.workspace, ticket, address);
  let stage = fullFix === undefined ? request.stage : await jobs.readFixLedger(job.workspace, ticket, fix);
  if (stage === undefined) {
    throw new FactoryError('job_invalid', `The Fix of iteration ${fix} of ${job.workspace}/${ticket} has no staged inputs.`);
  }
  if (fullFix === undefined) {
    const { content, title } = request;
    if (content.includes('\0') || /\p{Surrogate}/u.test(content) || content.length === 0 || Buffer.byteLength(content, 'utf8') > MAX_FIX_BYTES) {
      throw new FactoryError('invalid_content', `content must be 1 to ${MAX_FIX_BYTES} bytes of well-formed UTF-8 without NUL characters.`);
    }
    if ((await jobs.readLegacyFixIndex(job.workspace, ticket)) === undefined) {
      await migrateLegacyFixes(jobs, job, task);
    }
    fullFix = fixText(fix, title, content);
    stage = request.stage;
    await jobs.writeFixLedger(job.workspace, ticket, fix, stage);
    await jobs.writeFix(job.workspace, ticket, address, fullFix);
  }
  const { text, visibility } = await fixTaskText(jobs, job, task, fix, fullFix, MAX_TASK_BYTES);
  const buffer = checkTaskContent(ticket, text);
  const sha256 = text === task ? taskSha256(text) : (await writeTaskFile(workspace, ticket, buffer)).sha256;
  const { record } = request;
  const saved = stage;
  await recordWrite(record === undefined ? undefined : (written) => record(written, saved), sha256);
  return { text, fullFix, visibility };
}

async function writeTaskFile(workspace: Workspace, ticket: string, buffer: Buffer): Promise<WriteTaskResult> {
  await ensureExcluded(workspace.workCheckout);

  const dir = join(workspace.workCheckout, TASK_DIR);
  const dirStats = await lstatOrMissing(dir);
  if (dirStats === undefined) {
    await mkdir(dir, { mode: 0o700 });
  } else if (!dirStats.isDirectory()) {
    throw new FactoryError('forbidden_path', `${TASK_DIR} in the work checkout is not a plain directory.`);
  }
  const path = `${TASK_DIR}/${ticket}.md`;
  const target = join(workspace.workCheckout, path);
  const fileStats = await lstatOrMissing(target);
  if (fileStats !== undefined && !fileStats.isFile()) {
    throw new FactoryError('forbidden_path', `${path} is not a regular file.`);
  }
  await writeFileAtomic(target, buffer);
  return { path, status: fileStats === undefined ? 'created' : 'replaced', bytes: buffer.byteLength, sha256: createHash('sha256').update(buffer).digest('hex') };
}
