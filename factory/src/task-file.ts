// Task files live in <work_checkout>/.software-factory/<ticket>.md.
// Use the repository-local info/exclude so Task files stay out of Git.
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

export const TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TICKET_DESCRIPTION = '1-64 characters of A-Z, a-z, 0-9, ".", "_" and "-", starting with a letter or digit';
export const MAX_TASK_BYTES = 256 * 1024;
export const TASK_DIR = '.software-factory';
export const ARCHIVE_DIR = 'archive';
const EXCLUDE_ENTRY = `${TASK_DIR}/`;
const EXCLUDE_EQUIVALENTS = new Set([TASK_DIR, `/${TASK_DIR}`, EXCLUDE_ENTRY, `/${EXCLUDE_ENTRY}`]);

// An unchanged Jira refresh writes neither the Task file nor its history.
export interface WriteTaskResult { path: string; status: 'created' | 'replaced' | 'unchanged'; bytes: number; sha256: string }

const withoutComment = (text: string): string => text.replace(/\s+#.*$/, '').trim();
const withoutQuotes = (text: string): string => text.replace(/^(["'])(.*)\1$/, '$2');

// The header uses key-value lines. A blank value can take dash items as a single "[a, b]" value.
// Blank and comment lines can separate items. Values lose trailing comments and outer quotes.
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
    // Keep U+2028 and U+2029 in items so they cannot silently end a list.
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

function pathList(fields: Map<string, string>, key: string): string[] {
  const raw = (fields.get(key) ?? '').trim().replace(/^\[|\]$/g, '');
  return raw.split(/[,\s]+/).map((entry) => entry.trim().replace(/^(["'])(.*)\1$/, '$2')).filter((entry) => entry !== '');
}

// may_touch lists sensitive paths or globs the change is expected to touch.
export function mayTouch(fields: Map<string, string>): string[] {
  return pathList(fields, 'may_touch');
}

// With the gate on, 'claude' requests a Claude review and 'codex' skips it.
// With the gate off, Claude reviews either way if the workflow enables it.
export type TaskReview = 'claude' | 'codex';

export function taskReview(fields: Map<string, string>): TaskReview | undefined {
  const value = fields.get('review');
  return value === 'claude' || value === 'codex' ? value : undefined;
}

// Fresh starts a session per Fix. Resume uses the job's session.
export type TaskFixSession = 'fresh' | 'resume';

// Undefined leaves the choice to SF_FIX_SESSION.
export function taskFixSession(fields: Map<string, string>): TaskFixSession | undefined {
  const value = fields.get('fix_session');
  return value === 'fresh' || value === 'resume' ? value : undefined;
}

// Task size selects the workspace's lead-time target.
export type TaskSize = 'small' | 'medium' | 'complex';

export function taskSize(fields: Map<string, string>): TaskSize {
  const value = fields.get('size');
  return value === 'small' || value === 'complex' ? value : 'medium';
}

// The user's agreed file limit replaces the workspace norm.
export function taskAgreedFiles(fields: Map<string, string>): number | undefined {
  const value = fields.get('agreed_files') ?? '';
  const count = /^[1-9][0-9]{0,5}$/.test(value) ? Number(value) : undefined;
  return count !== undefined && count <= 100_000 ? count : undefined;
}

// Important jobs bypass the stalled review and gate round limits and the gate token budget.
export function taskImportant(fields: Map<string, string>): boolean {
  return fields.get('important') === 'true';
}

// Omit points to leave the Task unpointed. A blank value is invalid.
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

export { carriedEstimate, jiraDraftRaw, jiraTaskPoints, MAX_TASK_POINTS, readJiraEstimate, splitAdvice } from './jira-plan.js';

// Each line ending has its own entry. The closing delimiter index lets edits preserve the bytes.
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

export const SLICE_KINDS = ['mechanical', 'preparation', 'change', 'switch', 'cleanup'] as const;
export type SliceKind = (typeof SLICE_KINDS)[number];
export const MAX_SLICES = 20;
export interface TaskSlice { part_of?: string; slice?: { n: number; of: number }; kind: SliceKind; problems: string[] }

// Blank slice fields count as absent. Invalid values get a problem line.
export function taskSlice(fields: Map<string, string>): TaskSlice {
  const problems: string[] = [];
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

// Undefined means scope enforcement is off. Scope includes tests, docs and deletions.
export function taskScope(fields: Map<string, string>): string[] | undefined {
  const scope = pathList(fields, 'scope');
  return scope.length > 0 ? scope : undefined;
}

export interface TicketRef { workspace: string; ticket: string }

// A bare ticket is in the Task's workspace. Invalid names cannot be looked up safely.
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

// The unmerged dependency must be in the same workspace.
export function taskBuildsOn(fields: Map<string, string>): string | null {
  return fields.get('builds_on') ?? null;
}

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

export const CHECK_NEED_MAX_SCOPE = 10;
export const CHECK_NEED_MAX_WORDS = 1200;

// The word limit includes front matter. The first matching rule supplies the reason.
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

// Either draft marker bars a new job until a write of the Task leaves it out.
export const DRAFT_MARKER = '## Status: waiting for the Context owner';
// In the drafts of an older factory, and in a complete Task that waits for its screenshots.
export const OLD_DRAFT_MARKER = '## Status: draft';

export function isDraft(content: string): boolean {
  return content.split(/\r?\n/).some((line) => line.trim() === DRAFT_MARKER || line.trim() === OLD_DRAFT_MARKER);
}

export const DRAFT_NOTE ='Created from the dashboard. The Context owner writes the Task here with write_task after discussing the ticket with the User; the User starts the job on the dashboard.';

// The user's ticket description opens the planning conversation and stays out of the draft.
export function draftContent(ticket: string, title: string, base: string, jiraRaw?: number, workflow?: string): string {
  const points = jiraRaw === undefined ? undefined : jiraTaskPoints(jiraRaw);
  const estimate = jiraRaw === undefined ? '' : `${jiraPrefix(ticket)} ${String(jiraRaw)}\n${points !== undefined ? `points: ${points}\n` : ''}`;
  const split = jiraRaw !== undefined && points === undefined ? `\n${splitAdvice(jiraRaw)}\n` : '';
  return `---\nticket: ${ticket}\ntitle: ${title}\nbase: ${base}\n${workflowLine(workflow)}${estimate}---\n\n# ${ticket}: ${title}\n\n${DRAFT_MARKER}\n\n${DRAFT_NOTE}\n${split}`;
}

const workflowLine = (id?: string): string => id === undefined ? '' : `workflow: ${id}\n`;

export function withTaskWorkflow(content: string, id?: string): string {
  if (id === undefined) return content;
  const newline = /\r?\n/.exec(content)?.[0] ?? '\n';
  return content.replace(/^---\r?\n/, `---${newline}workflow: ${id}${newline}`);
}

// The words stay the Markdown that the person typed, also the indent of a first line. Only the empty
// lines and spaces around them go.
const typed = (words: string): string => words.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();

export function completeTaskContent(ticket: string, title: string, base: string, goal: string, outcome: string, workflow: string, draft = false): string {
  return `---\nticket: ${ticket}\ntitle: ${title}\nbase: ${base}\n${workflowLine(workflow)}---\n\n# ${ticket}: ${title}\n\n${draft ? `${OLD_DRAFT_MARKER}\n\n` : ''}## Goal\n\n${typed(goal)}\n\n## Outcome\n\n${typed(outcome)}\n`;
}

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

// Paused jobs allow Task and attachment edits because Resume picks up the changes.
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

// A checkout can track links that escape it. Check the Task directories before using them.
// Missing directories are safe because writers can create them.
export async function checkTaskFolders(checkout: string, archived: boolean): Promise<void> {
  for (const path of archived ? [TASK_DIR, `${TASK_DIR}/${ARCHIVE_DIR}`] : [TASK_DIR]) {
    const stats = await lstatOrMissing(join(checkout, path));
    if (stats !== undefined && !stats.isDirectory()) {
      throw new FactoryError('forbidden_path', `${path} in the checkout is not a plain directory.`);
    }
  }
}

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

// Serialize writes in this process so they cannot append info/exclude twice.
// Plan approval also holds this queue from reading the Task through recording its receipt.
let queue: Promise<unknown> = Promise.resolve();

export function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => undefined).then(work);
  queue = next;
  return next;
}

// Task writers in different processes share this lock.
export function taskWriteLockPath(stateDir: string, workspace: string, ticket: string): string {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  return join(stateDir, 'locks', 'task-writes', workspace, `${ticket}.lock`);
}

// The lock is not reentrant. Hold it from the writer's first read through its history append.
// The watcher takes it before checking history so it can see the write's record.
export function withTaskWriteLock<T>(stateDir: string, workspace: string, ticket: string, work: () => Promise<T>): Promise<T> {
  return withLock(taskWriteLockPath(stateDir, workspace, ticket), work);
}

// Record the saved digest under the Task write lock so history follows write order.
export type RecordWrite = (sha256: string) => Promise<unknown>;

// A history failure is logged and the Task write succeeds.
async function recordWrite(record: RecordWrite | undefined, sha256: string): Promise<void> {
  try {
    await record?.(sha256);
  } catch (error) {
    console.error(error);
  }
}

export interface WriteTaskOptions {
  // Refuse stale edits or a missing starting version.
  expectedSha256?: string;
  record?: RecordWrite;
  // Save the text byte for byte: nothing of the saved Task is carried into it. The Task must exist.
  verbatim?: boolean;
  createOnly?: boolean;
  // Require an intact factory plan with the same Jira source.
  refreshJira?: boolean;
  // False for a person's own save, which writes what it says. Else a draft's workflow line goes
  // into a text without one.
  keepWorkflow?: boolean;
  // First check under the Task write lock. A rejection refuses the save.
  refuseIf?: () => Promise<void>;
}

// Copy the saved header through its closing line ending. Keep the incoming body byte for byte.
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

function frontMatterBytes(content: string): string | undefined {
  const front = frontMatterParts(content);
  return front === undefined ? undefined : front.parts.slice(0, front.end + 2).join('');
}

export async function writeTask(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions = {}): Promise<WriteTaskResult> {
  return (await writeTaskWithText(workspace, ticket, content, jobs, options)).result;
}

// Returns the saved text, including any Jira estimate carried from a planner Task.
export function writeTaskWithText(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions = {}): Promise<{ result: WriteTaskResult; text: string }> {
  return serialized(() => writeTaskSerialized(workspace, ticket, content, jobs, options));
}

// Call inside serialized. The Task write lock keeps version checks current across processes.
export async function writeTaskSerialized(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions = {}): Promise<{ result: WriteTaskResult; text: string }> {
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  return withTaskWriteLock(dirname(jobs.root), workspace.name, ticket, () => writeTaskLocked(workspace, ticket, content, jobs, options));
}

async function writeTaskLocked(workspace: Workspace, ticket: string, content: string, jobs: JobStore, options: WriteTaskOptions): Promise<{ result: WriteTaskResult; text: string }> {
  // Guard managed Jira fields before restoring the saved estimate on a planner Task.
  // Validate the final text so incoming comments removed by the rewrite cannot block the save.
  await options.refuseIf?.();
  const saved = await readTaskOrMissing(workspace, ticket);
  if (options.createOnly === true && saved !== undefined) {
    throw new FactoryError('ticket_exists', `${TASK_DIR}/${ticket}.md already exists in workspace "${workspace.name}"; the ticket is listed below.`);
  }
  const refuseStale = (onDisk: string): void => {
    if (options.expectedSha256 !== undefined && taskSha256(onDisk) !== options.expectedSha256) {
      throw new FactoryError('task_changed', `${TASK_DIR}/${ticket}.md changed since this version was read; reload it before saving.`);
    }
  };
  let text: string;
  if (options.refreshJira === true) {
    checkFactoryPlan(saved, content, ticket);
    text = content;
  } else if (options.verbatim === true) {
    // The front matter in the text can be older than the one on disk, so a stale version is named
    // before the Jira guard can refuse it as a changed estimate.
    refuseStale(saved ?? await readTaskRaw(workspace, ticket));
    guardJiraWrite(saved, content, ticket);
    text = content;
  } else {
    guardJiraWrite(saved, content, ticket);
    const planner = saved !== undefined && !hasJiraMarks(saved) && !isDraft(content);
    text = planner ? carriedEstimate(content, saved, ticket) : content;
    if (options.keepWorkflow !== false && saved !== undefined && isDraft(saved) && !parseFrontMatter(text)?.has('workflow')) {
      text = withTaskWorkflow(text, parseFrontMatter(saved)?.get('workflow'));
    }
  }
  const buffer = checkTaskContent(ticket, text);
  await refuseWhileJobRunning(workspace, ticket, jobs);
  if (options.expectedSha256 !== undefined) {
    refuseStale(saved ?? await readTaskRaw(workspace, ticket));
  }
  if (options.refreshJira === true && saved === text) {
    return { result: { path: `${TASK_DIR}/${ticket}.md`, status: 'unchanged', bytes: buffer.byteLength, sha256: taskSha256(text) }, text };
  }
  const missing = await missingAttachments(workspace, ticket, text);
  if (missing.length > 0) {
    throw new FactoryError('attachment_missing', `The Task file refers to images ${ticket} does not have: ${missing.join(', ')}. Refer only to the attachments of ${TASK_DIR}/${ticket}/.`);
  }
  const result = await writeTaskFile(workspace, ticket, buffer);
  await recordWrite(options.record, result.sha256);
  return { result, text };
}

// Use the preceding line ending and preserve the rest of the Task byte for byte.
export function withPointsLine(content: string, points: TaskPoints): string {
  const front = frontMatterParts(content);
  if (front === undefined) {
    throw new FactoryError('invalid_content', 'The Task file has no front matter to record points in.');
  }
  const { parts, end } = front;
  return [...parts.slice(0, end), `points: ${points}`, parts[end - 1]!, ...parts.slice(end)].join('');
}

async function readTaskRaw(workspace: Workspace, ticket: string, archived = false): Promise<string> {
  return (await readTaskVersion(workspace, ticket, archived)).bytes.toString('utf8');
}

// Retry if size or mtime changes during the read so the timestamp describes those bytes.
// Only return stats if ctime also held, so the display cache can use them as an identity.
export async function readTaskVersion(workspace: Workspace, ticket: string, archived: boolean): Promise<{ bytes: Buffer; mtime: Date; stats?: BigIntStats }> {
  await checkTaskFolders(workspace.workCheckout, archived);
  const path = archived ? `${TASK_DIR}/${ARCHIVE_DIR}/${ticket}.md` : `${TASK_DIR}/${ticket}.md`;
  for (;;) {
    // Open nonblocking so a FIFO can be rejected without waiting for a writer.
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

export function taskSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

// The workflow write grant takes concrete Create and Modify paths from a single ## Files section.
// Fenced examples, Delete bullets and paths with a ".." component grant no access.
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

export const MAX_TASK_DIFF_BYTES = 64 * 1024;

// Use the Task path in the diff headers. Return undefined for a missing hunk or an oversized diff.
export async function taskDiff(ticket: string, before: string, after: string): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-task-diff-'));
  try {
    for (const [side, text] of [['a', before], ['b', after]] as const) {
      await mkdir(join(dir, side));
      await writeFile(join(dir, side, `${ticket}.md`), text, 'utf8');
    }
    // Git diff exits 1 when the files differ.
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

export async function readTask(workspace: Workspace, ticket: string, archived = false): Promise<string> {
  const content = await readTaskRaw(workspace, ticket, archived);
  checkTaskContent(ticket, content);
  return content;
}

// Validate UTF-8 before hashing the exact bytes. History dates the observation by their mtime.
export async function observedTaskVersion(workspace: Workspace, ticket: string): Promise<{ sha256: string; mtime: Date }> {
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  const { bytes, mtime } = await readTaskVersion(workspace, ticket, false);
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { // Invalid UTF-8 makes this an invalid Task.
    throw new FactoryError('invalid_content', 'content must be well-formed UTF-8 text without NUL characters.');
  }
  checkTaskContent(ticket, content);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), mtime };
}

// A journal repair can rebuild an applied Fix from its saved parts.
export interface FixRequest { fix: number; content: string; title?: string; stage: FixStage; record?: (sha256: string, stage: FixStage) => Promise<unknown>; repair?: true }

// If fix.md exists, use its body and the inputs saved in fix-ledger.json.
// The ledger must precede fix.md so a retry can recover the inputs once the body exists.
// The Task can show a shortened Fix or omit it when the byte limit requires it.
export function appendFix(workspace: Workspace, jobs: JobStore, job: Job, request: FixRequest): Promise<{ text: string; fullFix: string; visibility: FixVisibility }> {
  return serialized(async () => {
    if (job.last_applied_fix?.n === request.fix && request.repair !== true) {
      throw new FactoryError('invalid_state', `The Fix of iteration ${request.fix} was applied already; another needs the next iteration.`);
    }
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
    // Archive existing Fix sections before the first append can replace them with pointers.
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
