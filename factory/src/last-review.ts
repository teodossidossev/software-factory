// Build prompts and run read-only sessions for the last review and workspace review steps.
// A saved copy of last_review_skill fixes the instructions across sessions of the same job.
// These sessions report an outcome. The caller applies it to the job.
import { createHash, randomBytes } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import * as z from 'zod/v4';
import { FactoryError } from './errors.js';
import type { UserMessage } from './job-stream.js';
import { USER_DECISIONS_RULE, userDecisionLines } from './prompts.js';
import { cutBuffer, MAX_REVIEW_PATCH_BYTES, type ReviewOptions, runStructuredSession, type StructuredOutcome } from './review.js';
import type { ResultAttemptRef } from './review-result-store.js';
import { MAX_SKILL_BLOCKS_BYTES, omittedLines } from './skills.js';
import { TASK_DIR } from './task-file.js';

export const LAST_REVIEWER = 'last_review';
export const COMMENT_KINDS = ['change', 'question', 'follow_up'] as const;
export type CommentKind = (typeof COMMENT_KINDS)[number];
export const MAX_COMMENTS = 30;
export const MAX_COMMENT_CHARS = 1000;
export const MAX_SUMMARY_CHARS = 2000;
export const MAX_SKILL_FILES = 50;
export const MAX_SKILL_BYTES = 512 * 1024;
export const LAST_REVIEW_TIMEOUT_MS = 10 * 60_000;

const comment = z.strictObject({
  path: z.string().describe('The file the comment is about, relative to the repository.'),
  line: z.number().int().min(1).describe('The line of the file as the change leaves it (the + side of the Patch); 1 for the whole file.'),
  text: z.string().describe('The comment, as the review method writes one.'),
  kind: z.enum(COMMENT_KINDS).describe('change: ask for a change; question: ask why; follow_up: worth a later ticket, not this change.'),
});
export const lastReviewOutput = z.strictObject({
  summary: z.string().describe('One note on the whole change: what to raise with its author first, or that nothing stands out.'),
  comments: z.array(comment),
});
export type LastReviewOutput = z.output<typeof lastReviewOutput>;
const { $schema: _draft, ...lastReviewSchema } = z.toJSONSchema(lastReviewOutput, { target: 'draft-7' });
export const LAST_REVIEW_SCHEMA: Record<string, unknown> = lastReviewSchema;

export interface LastReviewComment {
  id: string;
  path: string;
  line: number;
  text: string;
  kind: CommentKind;
}

// path names the source folder. sha256 identifies the saved copy.
export interface SkillCopy {
  path: string;
  sha256: string;
  files: number;
}

// Saved in iterations/NNN/last-review.json.
export type LastReviewRecord =
  // skill is null without a last_review_skill copy.
  // result_attempt points to the exact published result used for triage, when available.
  | { reviewer: string; summary: string; comments: LastReviewComment[]; dropped: number; skill: SkillCopy | null; cost_usd: number | null; model: string | null; started_at: string; ended_at: string; result_attempt?: ResultAttemptRef }
  | { reviewer: string; error: string; timed_out: boolean; skill: SkillCopy | null; started_at: string; ended_at: string };

// The limit is in UTF-16 code units. Keep surrogate pairs intact.
function cutText(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

export function lastReviewComments(output: LastReviewOutput): { summary: string; comments: LastReviewComment[]; dropped: number } {
  const kept = output.comments.slice(0, MAX_COMMENTS);
  return {
    summary: cutText(output.summary, MAX_SUMMARY_CHARS),
    comments: kept.map((item, index) => ({
      id: `C${index + 1}`, path: item.path.replace(/^(?:\.\/|\/)+/u, ''), line: item.line, text: cutText(item.text, MAX_COMMENT_CHARS), kind: item.kind,
    })),
    dropped: output.comments.length - kept.length,
  };
}

// Skip dot entries and symlinks. Check each directory before readdir in case it became a link.
async function regularFiles(dir: string, limit = Number.POSITIVE_INFINITY): Promise<{ files: string[]; over: boolean }> {
  const files: string[] = [];
  const walk = async (relative: string): Promise<boolean> => {
    // A trailing slash would make lstat follow a symlink.
    const folder = relative === '' ? dir.replace(/(?<=.)\/+$/u, '') : join(dir, relative);
    if ((await lstat(folder)).isSymbolicLink()) {
      throw new Error(`${folder} is a symbolic link`);
    }
    const entries: Dirent[] = await readdir(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.name.startsWith('.')) {
        continue;
      }
      if (entry.isDirectory() && !(await walk(path))) {
        return false;
      }
      if (entry.isFile()) {
        files.push(path);
        if (files.length > limit) {
          return false;
        }
      }
    }
    return true;
  };
  const complete = await walk('');
  return { files: files.sort(), over: !complete };
}

async function readRegular(path: string, maxBytes = Number.POSITIVE_INFINITY): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    if (stats.size > maxBytes) {
      throw new RangeError(`${path} has more than ${maxBytes} bytes`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// Read and validate the source before moving any existing copy aside.
// Stage the new copy next to dest so the final rename publishes a complete folder.
// A failure before that rename can leave the old copy under its temporary name.
export async function copySkill(source: string, dest: string): Promise<SkillCopy> {
  const refuse = (what: string): FactoryError => new FactoryError('last_review_skill', `The last review's skill folder ${source} ${what}.`);
  const tooLarge = `holds more than ${MAX_SKILL_FILES} files or ${MAX_SKILL_BYTES / 1024} KiB`;
  const cause = (error: unknown): FactoryError => refuse(`could not be read: ${(error instanceof Error ? error.message : String(error)).replace(/\.+$/u, '')}`);
  let listed: { files: string[]; over: boolean };
  try {
    listed = await regularFiles(source, MAX_SKILL_FILES);
  } catch (error) {
    throw cause(error);
  }
  if (listed.over) {
    throw refuse(tooLarge);
  }
  if (!listed.files.includes('SKILL.md')) {
    throw refuse('has no SKILL.md');
  }
  const contents: Array<[string, Buffer]> = [];
  let bytes = 0;
  for (const path of listed.files) {
    let content: Buffer;
    try {
      content = await readRegular(join(source, path), MAX_SKILL_BYTES - bytes);
    } catch (error) {
      throw error instanceof RangeError ? refuse(tooLarge) : cause(error);
    }
    bytes += content.length;
    if (bytes > MAX_SKILL_BYTES) {
      throw refuse(tooLarge);
    }
    contents.push([path, content]);
  }
  const temp = join(dirname(dest), `.${basename(dest)}.${process.pid}.${randomBytes(4).toString('hex')}`);
  const old = `${temp}.old`;
  try {
    for (const [path, content] of contents) {
      await mkdir(dirname(join(temp, path)), { recursive: true });
      await writeFile(join(temp, path), content);
    }
    await rename(dest, old).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    });
    await rename(temp, dest);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  await rm(old, { recursive: true, force: true });
  return { path: source, sha256: await skillSha256(dest), files: contents.length };
}

// Hash sorted relative paths and file bytes independently of timestamps and modes.
export async function skillSha256(dir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const path of (await regularFiles(dir)).files) {
    const content = await readRegular(join(dir, path));
    hash.update(`${path}\0${content.length}\0`).update(content);
  }
  return hash.digest('hex');
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

function textOf(content: Buffer): string | undefined {
  if (content.includes(0)) {
    return undefined;
  }
  try {
    return UTF8.decode(content);
  } catch { // Invalid UTF-8 is omitted from the method.
    return undefined;
  }
}

// Give SKILL.md first claim on the byte budget. An oversized file leaves room for later files.
export async function skillMethod(dir: string, maxBytes = MAX_SKILL_BLOCKS_BYTES): Promise<{ text: string; omitted: string[] }> {
  const files = (await regularFiles(dir)).files;
  const ordered = [...files.filter((path) => path === 'SKILL.md'), ...files.filter((path) => path !== 'SKILL.md')];
  const parts: string[] = [];
  const omitted: string[] = [];
  let bytes = 0;
  for (const path of ordered) {
    const text = textOf(await readRegular(join(dir, path)));
    const part = text === undefined ? undefined
      : path === 'SKILL.md' ? text.replace(/^---\r?\n[\s\S]*?\r?\n---[^\S\n]*(?:\r?\n|$)/, '').trim()
      : `<skill_file path="${path}">\n${text.trimEnd()}\n</skill_file>`;
    if (part === '') {
      continue;
    }
    const size = part === undefined ? 0 : Buffer.byteLength(part) + (parts.length > 0 ? 2 : 0);
    if (part === undefined || bytes + size > maxBytes) {
      omitted.push(path);
      continue;
    }
    parts.push(part);
    bytes += size;
  }
  return { text: parts.join('\n\n'), omitted };
}

// Skill names prefix omitted paths so files in different skills can be distinguished.
export async function skillsMethod(folder: string, names: readonly string[]): Promise<{ text: string; omitted: string[] }> {
  const blocks: string[] = [];
  const omitted: string[] = [];
  let bytes = 0;
  for (const name of names) {
    const dir = join(folder, name);
    if (!(await lstat(join(dir, 'SKILL.md')).then((stats) => stats.isFile(), () => false))) {
      throw new Error(`the job has no copy of the skill ${name}`);
    }
    const [open, close] = [`<skill name="${name}">\n`, '\n</skill>'];
    const wrapper = open.length + close.length + (blocks.length > 0 ? 2 : 0);
    const method = await skillMethod(dir, MAX_SKILL_BLOCKS_BYTES - bytes - wrapper);
    omitted.push(...method.omitted.map((path) => `${name}/${path}`));
    if (method.text !== '') {
      blocks.push(`${open}${method.text}${close}`);
      bytes += wrapper + Buffer.byteLength(method.text);
    }
  }
  return { text: blocks.join('\n\n'), omitted };
}

export interface LastReviewInput {
  ticket: string;
  iteration: number;
  // Use the factory's copy of the Task.
  task: string;
  // Use the patch against the job's base, which may have been truncated at publication.
  patch: Buffer;
  patchTruncated: boolean;
  // A pinned launch prepends its skill instructions (withSkills).
  method: { text: string; omitted: string[] } | { pinned: number };
  // Include messages through the reviewed iteration.
  userMessages?: UserMessage[];
}

export const PINNED_REVIEW_LINE = 'Review the change the way the skills listed above say. Your comments are advice for the user, who chooses which go to the change\'s author; none of them blocks the change.';
export const NO_SKILL_REVIEW_LINE = 'Review the Patch and changed files against the Task and repository rules. Give concrete advice anchored to lines on the Patch\'s added side.';

// Fall back to the default review instructions only when no skill text or omissions are present.
const givenMethod = ({ method }: LastReviewInput): LastReviewInput['method'] => ('text' in method && method.text === '' && method.omitted.length === 0 ? { pinned: 0 } : method);

export function lastReviewPrompt(input: LastReviewInput): string {
  const method = givenMethod(input);
  return readingPrompt(input, {
    opening: `Last review of ticket ${input.ticket}, iteration ${input.iteration}: its reviewers found the change clean. You read; you change nothing.`,
    moving: 'The factory may commit and rebase it while you read: take',
    advice: !('pinned' in method) ? ["Review the change the way the review method below says. Your comments are advice for the user, who chooses which go to the change's author; none of them blocks the change."]
      : [method.pinned > 0 ? PINNED_REVIEW_LINE : NO_SKILL_REVIEW_LINE],
  });
}

// earlier is the JSON text of what the steps before this one left. The two folders stand only before the
// first change: inputs with the files of those steps, and outputs for the ones that this step names,
// which come as JSON text too. beforeImplement says that the step reads for the Implementer.
export type OwnStepInput = LastReviewInput & {
  step: string; fix: boolean; judge?: boolean; beforeImplement?: boolean; method: { text: string; omitted: string[] }; earlier?: string; inputs?: string; outputs?: { folder: string; paths: string };
};
const NO_EARLIER = '[]';

// What the prompt says of the results that go to the Implementer in any case. Only a reader after
// Implement gets the status findings, and past a fail the walk goes on only there, at a command that
// failed and at a No. The text can leave out the oldest results for room, so it is the text that is asked.
function goesAnyway(earlier: string): string {
  const shown = new Set((JSON.parse(earlier) as Array<{ status?: string }>).map(({ status }) => status));
  if (shown.has('fail')) {
    return ' What a step with the status findings asks to change, a command that failed and a No go to the Implementer in any case: do not ask for it again.';
  }
  return shown.has('findings') ? ' What a step with the status findings asks to change goes to the Implementer in any case: do not ask for it again.' : '';
}

function outputLines({ folder, paths }: NonNullable<OwnStepInput['outputs']>, judge: boolean): string[] {
  return [
    `The folder for your files (SF_OUT) is ${folder}. Write these files there with Write or Edit, each at its path below that folder, in this order: ${paths}. The folders in these paths are there already.`,
    'This step fails when one of these files is missing, is larger than 10 MB, or when all are larger than 50 MB together. Whatever else you write there is thrown away. Give the usual answer in the output schema too.',
    ...(judge ? ['The files stay also when your answer asks for changes, for the user and for the steps after this one.'] : []),
  ];
}

// What becomes of the answer of a step before the first change.
function answerLines({ judge = false, beforeImplement = false }: OwnStepInput): string[] {
  if (!beforeImplement) {
    return [
      ...(judge ? ['A comment of the kind change fails this step. Write one only for what must change before the work is good enough.'] : []),
      'Every comment, of each kind, stays on the job\'s page for the user.',
    ];
  }
  return [judge
    ? 'A comment of the kind change stops the job before the first change, until a person lets this step read again. Write one only for what has to change before the work begins. When you ask for no change, your summary and your comments go to the Implementer with the first prompt. The user reads them on the job\'s page either way.'
    : 'Your summary and your comments go to the Implementer with the first prompt. They stay on the job\'s page for the user too.'];
}

// Iteration 0 is the tree before the first change: no patch, no message and no Fix for a comment.
function earlyStepPrompt(input: OwnStepInput): string {
  const { ticket, step, method, beforeImplement = false, earlier = NO_EARLIER, inputs, outputs } = input;
  const bare = method.text === '' && method.omitted.length === 0;
  const first = earlier === NO_EARLIER;
  return [
    `Step ${step} of ticket ${ticket}. No change has been made for this ticket. You read; you change nothing${outputs === undefined ? '' : ' outside the folder for your files'}.`,
    `The current directory is the job's worktree. Your tools are ${outputs === undefined ? 'Read, Grep and Glob' : 'Read, Grep, Glob, Write and Edit'}; nothing else is available.`,
    bare ? 'Read what the Task below asks for and report what you find.' : 'Do for the Task below what the method below says: each <skill> block is one skill of this step.',
    ...(first ? [] : ['What the steps before this one left is in <earlier_steps> as JSON, the latest result of each, the oldest first. Use what this step needs of it. An answer is a person\'s, and their words are its summary. A summary that is null was left out for room or is lost.']),
    ...(inputs === undefined ? [] : [`The files that the steps before this one left are in the folder ${inputs}, which you can only read, each at <step>/<path>.${first ? '' : ' <earlier_steps> names them under files with their sizes in bytes. An entry can be left out there for room, but its files are in the folder all the same.'} The folder is empty when no step left a file.`]),
    ...(outputs === undefined ? [] : outputLines(outputs, input.judge === true)),
    ...answerLines(input),
    `At most ${MAX_COMMENTS} comments are kept: write the most important first.`,
    `- Do not spawn sub-agents and ask nothing.${bare ? '' : ' Where the method says to run a command or to read a diff, read the files instead.'}`,
    '- Each comment: the path, the line of the file (1 for the whole file), the text, and its kind: change (something to change), question, follow_up (worth a later ticket).',
    `- summary: the result of this step. The steps after this one${beforeImplement ? ' and the Implementer' : ''} read it. No comment is a good answer when nothing stands out.`,
    '- Answer only with the output schema.',
    '',
    ...(bare ? [] : ['<review_method>', method.text.trimEnd(), ...omittedLines(method.omitted), '</review_method>', '']),
    ...(first ? [] : ['<earlier_steps>', earlier, '</earlier_steps>', '']),
    `<task_file path="${TASK_DIR}/${ticket}.md">`,
    input.task.trimEnd(),
    '</task_file>',
  ].join('\n');
}

export function ownStepPrompt(input: OwnStepInput): string {
  if (input.iteration === 0) {
    return earlyStepPrompt(input);
  }
  const { earlier = NO_EARLIER } = input;
  const said = `The latest results of the steps that read before you are in <earlier_steps>, the oldest first.${goesAnyway(earlier)}`;
  return readingPrompt(input, {
    earlier: earlier === NO_EARLIER ? [] : [said, '<earlier_steps>', earlier, '</earlier_steps>', ''],
    opening: `Step ${input.step} of ticket ${input.ticket}, iteration ${input.iteration}: the Implementer has just ended this version and no reviewer has read it yet. You read; you change nothing.`,
    moving: 'Take',
    advice: [
      'pinned' in givenMethod(input) ? NO_SKILL_REVIEW_LINE : 'Review the change the way the review method below says: each <skill> block is one skill of this step.',
      input.fix
        ? "Every comment of the kind change goes to the change's author, who fixes it before the reviewers read the change: write each so that it can be done without asking you. A question or a follow_up stays on the job's page for the user."
        : "Every comment, of each kind, stays on the job's page for the user; none goes to the change's author and none holds the change back.",
      `At most ${MAX_COMMENTS} comments are kept: write the most important first.`,
    ],
  });
}

function readingPrompt(input: LastReviewInput, { opening, moving, advice, earlier = [] }: { opening: string; moving: string; advice: string[]; earlier?: string[] }): string {
  const { ticket } = input;
  const cut = input.patch.length > MAX_REVIEW_PATCH_BYTES;
  const notes: string[] = [];
  if (cut) {
    notes.push(`The Patch has ${input.patch.length} bytes; only the first ${MAX_REVIEW_PATCH_BYTES} are below. Read the changed files in the worktree for the rest.`);
  }
  if (input.patchTruncated) {
    notes.push('The published Patch was cut at its size limit. Read the changed files in the worktree for the rest.');
  }
  const { userMessages = [] } = input;
  const method = givenMethod(input);
  const omitted = 'omitted' in method ? method.omitted : [];
  return [
    opening,
    `The current directory is the job's worktree: it holds the change, not committed. ${moving} each line number from the Patch below (its + side), not from the files. Your tools are Read, Grep and Glob; nothing else is available.`,
    ...advice,
    ...(userMessages.length > 0 ? [`${USER_DECISIONS_RULE} Never ask to undo what a message asked for. A message that the change does not follow is worth a comment.`] : []),
    `- Do not spawn sub-agents and ask nothing.${!('pinned' in method) ? ' Where the method says to run a command or to read a diff, read the Patch and the files instead.'
      : method.pinned > 0 ? ' Where a skill says to run a command or to read a diff, read the Patch and the files instead.' : ''}`,
    '- Each comment: the path, the line of the file as the change leaves it (1 for the whole file), the text, and its kind: change (ask for a change), question (ask why), follow_up (worth a later ticket, not this change).',
    '- summary: one note on the whole change. No comment is a good answer when nothing stands out.',
    '- Answer only with the output schema.',
    '',
    ...('text' in method ? [
      '<review_method>',
      method.text.trimEnd(),
      ...omittedLines(omitted),
      '</review_method>',
      '',
    ] : []),
    `<task_file path="${TASK_DIR}/${ticket}.md">`,
    input.task.trimEnd(),
    '</task_file>',
    '',
    ...(userMessages.length > 0 ? ['<user_decisions>', ...userDecisionLines(userMessages), '</user_decisions>', ''] : []),
    ...earlier,
    ...notes.map((note) => `Note: ${note}`),
    '<patch>',
    (cut ? cutBuffer(input.patch, MAX_REVIEW_PATCH_BYTES) : input.patch.toString('utf8')).trimEnd(),
    '</patch>',
  ].join('\n');
}

// Cap the delay because Node timers can fire almost immediately on overflow.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Session failures return a failed outcome. Errors building path denials can propagate.
// timedOut marks a failed session whose deadline expired without caller cancellation.
export async function runLastReview(prompt: string, options: ReviewOptions, { timeoutMs = LAST_REVIEW_TIMEOUT_MS, noun = 'last review' }: { timeoutMs?: number; noun?: string } = {}): Promise<StructuredOutcome<LastReviewOutput> & { timedOut: boolean }> {
  const timeout = AbortSignal.timeout(Math.min(timeoutMs, MAX_TIMEOUT_MS));
  const outcome = await runStructuredSession(prompt, { ...options, signal: AbortSignal.any([options.signal, timeout]) }, {
    schema: LAST_REVIEW_SCHEMA, output: lastReviewOutput, noun, outputNoun: 'answer',
  });
  return { ...outcome, timedOut: !outcome.ok && timeout.aborted && !options.signal.aborted };
}
