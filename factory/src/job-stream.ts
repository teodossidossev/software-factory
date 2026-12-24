// The job's Stream: each events.jsonl line as typed entries for the dashboard's job page
// (docs/design/dashboard-v3/prototype.html, its stream entries). An entry depends only on its line
// and the job's files at the time of the build, never on other lines, so the paged route and the
// live event give the same entries (but for the ledger ids of a live verdict, written after its
// review record). The builder never joins a tool and its result: the client does, by id.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { savedFixText } from './fix-history.js';
import { GATE_SANDBOX_UNAVAILABLE } from './gate.js';
import { AUTO_LAND_TITLES, type AutoLandAction } from './job-events.js';
import { scrubText } from './execution/auto-land.js';
import type { GateRecord, IterationMeta, JobStore, ReviewRecord, SimplifyRecord } from './jobs.js';
import { FACTORY_PROBLEMS, type LedgerEntry } from './ledger.js';
import { type OwnStepShown, ownStepShown } from './own-step-result.js';
import { QUICK_FIX_END, QUICK_FIX_LEAD } from './prompts.js';
import { decide, unacceptedItems } from './review.js';
import { judgedChange } from './review-delta.js';
import { iterationResults } from './review-result-store.js';
import type { ReviewResult } from './review-results.js';
import { rolesOf } from './skill-roles.js';
import { skillsText, stepsOf } from './skills.js';
import { canonicalStop, type StopCode, type StopKind, STOPS, withoutDropped } from './stops.js';
import { STALL_LEAD } from './tool-stall.js';
import { CONTINUE_PROMPT } from './turn-limit.js';
import { describeEvent, limitStateText, shortInput } from './watch.js';
import { budgetStreamText } from './workflow-budget.js';

// The bound of a tool's input and a tool's result in an entry, in characters.
export const DETAIL_CHARS = 16384;
// A prompt's parts are found by string search over the frame the factory writes, never by a regex
// over the text it embeds (the job's rule documents, a Report): such text can hold anything, and a
// backtracking pattern over it would stall sf serve for every workspace. Each search below is
// linear in the prompt's length.
// The factory's rules, appended last (factoryPrompt, src/prompts.ts): the prompt is cut at the last
// marker, so a marker inside embedded text never cuts it short.
const RULES_MARK = '\n\nRules from the Software Factory:';
// changeNote (src/execution/prompts.ts), appended after the prompt with a blank line: its lead, a
// path without white space, then its rest.
const NOTE_LEAD = 'The Task file ';
const NOTE_REST = ' changed since you were last given it';
const KEPT_FILES = '\n\nThis job restarts an earlier job of ';
// The Task check's open notes in the first prompt (src/execution/check-notes.ts), shown in its text.
const CHECK_NOTES = '\n\n<task_check_notes>\n';
// The images line of factoryPrompt (src/prompts.ts) and the Resume's note of changed images
// (src/execution/control.ts): each the last paragraph, one line, the images line last before the rules.
const IMAGES_LEAD = "The Task's images are in ";
const IMAGES_END = '. Read them when you need them.';
const IMAGES_CHANGED_LEAD = "The Task's images changed while the job was paused: ";
const CONTINUE = 'Continue where you stopped.';
// The job's <rules> block, then its <recurring_findings> block (each when it has one), in the first
// prompt, after the /implement line and a blank line (firstPrompt, src/execution/prompts.ts), and
// before a Resume's message in a new session (#resumePrompt, src/execution/control.ts): each up to
// the first line that is exactly its closing tag followed by a blank line or by the end.
const BLOCK_TAGS = ['rules', 'recurring_findings'] as const;
// The pack of a fix round in a new session (freshFixPrompt, src/execution/prompts.ts) after its
// fix command line and a blank line: the job's <rules> and <recurring_findings> blocks when it has
// them, <previous_report iteration="N">, then <changed_files>, last, up to the end of the text
// before the factory's rules.
const REPORT_OPEN = '<previous_report iteration="';
const REPORT_CLOSE = '\n</previous_report>';
const FILES_OPEN = '\n\n<changed_files>\n';
const FILES_CLOSE = '\n</changed_files>';
// The frame of a Fix's full text (fixSectionBlock, src/execution/prompts.ts): its opening line's
// parts around the two numbers, and its closing line.
const FRAME_OPEN = '<fix_section n="';
const FRAME_CHARS = '" chars="';
const FRAME_OPENED = '">\n';
const FRAME_CLOSE = '\n</fix_section>';

export type Who = 'implementer' | 'claude' | 'codex' | 'you' | 'factory' | 'mr';
export type PromptKind = 'implement' | 'fix' | 'mr' | 'conflict' | 'continue';

export interface VerdictItem {
  severity: string;
  path: string;
  problem: string;
  expected: string;
  // The ledger id, or null when none is known (the client shows #n).
  id: string | null;
}

export interface SimplifySuggestion {
  path: string;
  what: string;
  why: string;
  saves_lines: number;
}

type Body =
  // images: the names of the image blocks sent with the prompt.
  | { t: 'prompt'; kind: PromptKind; text: string; first: string; task_changed: boolean; fix_n?: number; fix?: string; images?: string[] }
  | { t: 'user'; text: string; task_changed: boolean; images?: string[] }
  | { t: 'text'; text: string }
  | { t: 'tool'; id: string; line: string; detail: string }
  | { t: 'tool_result'; id: string; out: string; result: string; err: boolean }
  | { t: 'result'; turns: number | null; ms: number | null; cost: number | null }
  // text: the line of a park on a usage limit or the resume from it (describeEvent).
  | { t: 'state'; from: string | null; to: string; code: string | null; msg: string | null; text?: string; stop_code?: StopCode; stop_kind?: StopKind }
  | { t: 'verdict'; verdict: string; effective: string | null; summary?: string; items?: VerdictItem[] }
  | { t: 'changes'; files: number; paths: string[] }
  | { t: 'simplify'; suggestions: SimplifySuggestion[]; saves_lines: number }
  // The last review's one line: its count of comments, or its error; never the comments' text
  // (they show in the job page's panel).
  | { t: 'last_review'; comments: number; error: string | null }
  | ({ t: 'own_step' } & OwnStepShown)
  // A run of the workspace's test command, or of its e2e command (check: 'e2e'): tests when it starts,
  // tests_result when it ends or the user accepts it, joined by the client by run (the run's start)
  // and check; a tests_result without its tests shows on its own. failing: how many failing specs an e2e run named.
  | { t: 'tests'; run: string; command: string; check?: 'e2e' }
  | { t: 'tests_result'; run: string; command: string; outcome: string; exit_code: number | null; timed_out: boolean; ms: number | null; reason: string | null; tail: string; tail_truncated: boolean; check?: 'e2e'; failing?: number | null }
  | { t: 'note'; text: string };
type Draft = { who: Who } & Body;
// k: "<line>", or "<line>.<n>" when the line gives several entries; it: the iteration, from 1.
export type StreamEntry = { k: string; ts: string | null; it: number } & Draft;

// The job's files an entry is joined with. A context made by streamContext caches its reads, so it
// lives for one page request; the live stream makes one per line.
export interface StreamContext {
  taskCopy(): Promise<string | undefined>;
  // The full text of the job's Fix n (src/fix-history.ts, savedFixText), else its section of
  // task.md; absent: task.md's section.
  fix?(n: number): Promise<string>;
  // undefined when the iteration has no meta.json.
  meta(iteration: number): Promise<IterationMeta | undefined>;
  review(iteration: number): Promise<ReviewRecord | undefined>;
  gate(iteration: number): Promise<GateRecord | undefined>;
  simplify(iteration: number): Promise<SimplifyRecord | undefined>;
  ledger(): Promise<LedgerEntry[]>;
  // The iteration's unified results (iterationResults); absent: none.
  results?(iteration: number): Promise<ReviewResult[]>;
  // Whether the key was shown already in this context (and marks it shown): the automatic landing's
  // actions show once each. Absent: every line shows.
  seen?(key: string): boolean;
}

export function streamContext(jobs: JobStore, workspace: string, ticket: string): StreamContext {
  const cache = new Map<string, Promise<unknown>>();
  const shown = new Set<string>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let value = cache.get(key) as Promise<T> | undefined;
    if (value === undefined) {
      value = read();
      cache.set(key, value);
    }
    return value;
  };
  const taskCopy = (): Promise<string | undefined> => once('task', () => jobs.readTaskCopy(workspace, ticket));
  return {
    taskCopy,
    fix: (n) => once(`fix ${n}`, async () => (await savedFixText(jobs, workspace, ticket, n))?.trim() ?? fixSection(await taskCopy(), n)),
    meta: (iteration) => once(`meta ${iteration}`, () => jobs.readMeta(workspace, ticket, iteration).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    })),
    review: (iteration) => once(`review ${iteration}`, () => jobs.readReview(workspace, ticket, iteration)),
    gate: (iteration) => once(`gate ${iteration}`, () => jobs.readGate(workspace, ticket, iteration)),
    simplify: (iteration) => once(`simplify ${iteration}`, () => jobs.readSimplify(workspace, ticket, iteration)),
    ledger: () => once('ledger', () => jobs.readLedger(workspace, ticket)),
    results: (iteration) => once(`results ${iteration}`, async () => (await iterationResults(jobs, workspace, ticket, iteration)).results.map((entry) => entry.result)),
    seen: (key) => {
      if (shown.has(key)) {
        return true;
      }
      shown.add(key);
      return false;
    },
  };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const blocks = (message: Record<string, unknown>): Array<Record<string, unknown>> => {
  const content = asRecord(message.message).content;
  return Array.isArray(content) ? content.map(asRecord) : [];
};

// A text cut to at most limit characters, the last one the "…" mark, without splitting a surrogate pair.
function cut(text: string, limit = DETAIL_CHARS): string {
  if (text.length <= limit) {
    return text;
  }
  let end = limit - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

// A one-line text cut as shortInput (src/watch.ts) cuts a tool's input: through shortInput itself, as
// a path, since watch.ts exports no other cut.
const shortLine = (text: string): string => shortInput({ path: text });

// The text of a tool result's content: a string, or the text parts of an array.
function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => asRecord(part).text).filter((text) => typeof text === 'string').join('\n');
  }
  return '';
}

const lineCount = (text: string): number => (text === '' ? 0 : text.replace(/\n$/u, '').split('\n').length);

// The `## Fix N` section of a Task file, heading included, up to the next heading of level 1 or 2
// outside a code fence; "" when it is missing.
function fixSection(task: string | undefined, fix: number): string {
  if (task === undefined) {
    return '';
  }
  const lines = task.split('\n');
  let fenced = false;
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && start < 0 && new RegExp(`^## Fix ${fix}(?:\\D|$)`, 'u').test(line)) {
      start = index;
    } else if (!fenced && start >= 0 && /^#{1,2} /u.test(line)) {
      return lines.slice(start, index).join('\n').trim();
    }
  }
  return start < 0 ? '' : lines.slice(start).join('\n').trim();
}

// A quick fix's prompt without the note after the user's message (quickFixNote, src/prompts.ts):
// from the last blank line followed by its first line, through its last line at the end.
function withoutQuickFixNote(text: string): string {
  const start = text.lastIndexOf(`\n\n${QUICK_FIX_LEAD}\n`);
  return start >= 0 && text.endsWith(`\n${QUICK_FIX_END}`) ? text.slice(0, start) : text;
}

// The text without its last paragraph when that paragraph is one line from lead to end, with more
// than minMiddle characters between them; middle, when given, must also accept those characters.
function withoutLastLine(text: string, lead: string, end: string, minMiddle: number, middle?: (between: string) => boolean): string {
  const at = text.lastIndexOf('\n\n');
  if (at < 0) {
    return text;
  }
  const line = text.slice(at + 2);
  const between = line.slice(lead.length, line.length - end.length);
  // One line: none of the line terminators a regex's "." stops at.
  const oneLine = !['\n', '\r', '\u{2028}', '\u{2029}'].some((terminator) => line.includes(terminator));
  const matches = line.length >= lead.length + end.length + minMiddle && line.startsWith(lead) && line.endsWith(end) && oneLine && (middle?.(between) ?? true);
  return matches ? text.slice(0, at) : text;
}

// The images line (imagesLine, src/prompts.ts): "<dir>: <names>" between its lead and its end,
// each part not empty.
function withoutImagesLine(text: string): string {
  return withoutLastLine(text, IMAGES_LEAD, IMAGES_END, 3, (between) => {
    const colon = between.indexOf(': ', 1);
    return colon > 0 && colon + 2 < between.length;
  });
}

const isSpace = (char: string): boolean => /^\s$/u.test(char);

// The index past the ASCII digits that start at from.
function digitsEnd(text: string, from: number): number {
  let at = from;
  while (at < text.length && text[at]! >= '0' && text[at]! <= '9') {
    at += 1;
  }
  return at;
}

// Where the change note starts (at the text's start or after a blank line), the first one; -1
// without one.
function changeNoteAt(text: string): number {
  for (let found = text.indexOf(NOTE_LEAD); found >= 0; found = text.indexOf(NOTE_LEAD, found + 1)) {
    if (found !== 0 && !text.startsWith('\n\n', found - 2)) {
      continue;
    }
    let end = found + NOTE_LEAD.length;
    while (end < text.length && !isSpace(text[end]!)) {
      end += 1;
    }
    if (end > found + NOTE_LEAD.length && text.startsWith(NOTE_REST, end)) {
      return found === 0 ? 0 : found - 2;
    }
  }
  return -1;
}

// The end of a <tag> block that starts at from: past the first line that is exactly its closing tag
// followed by a blank line or by the end of the text; -1 when no block starts there.
function blockEnd(text: string, tag: string, from: number): number {
  const open = `<${tag}>\n`;
  if (!text.startsWith(open, from)) {
    return -1;
  }
  const close = `\n</${tag}>`;
  for (let found = text.indexOf(close, from + open.length); found >= 0; found = text.indexOf(close, found + 1)) {
    const end = found + close.length;
    if (end === text.length || text.startsWith('\n\n', end)) {
      return end;
    }
  }
  return -1;
}

// The first prompt's blocks cut from the text after its command line: each after a blank line,
// the blank line after it kept.
function withoutFirstBlocks(rest: string): string {
  let at = 0;
  for (const tag of BLOCK_TAGS) {
    const end = rest.startsWith('\n\n', at) ? blockEnd(rest, tag, at + 2) : -1;
    at = end >= 0 ? end : at;
  }
  return rest.slice(at);
}

// Where the text goes on past the blocks at its start, each with the blank line after it.
function leadingBlocksEnd(text: string): number {
  let at = 0;
  for (const tag of BLOCK_TAGS) {
    const end = blockEnd(text, tag, at);
    at = end < 0 ? at : end === text.length ? end : end + 2;
  }
  return at;
}

// The blocks at the start of the text cut, each with the blank line after it.
function withoutLeadingBlocks(text: string): string {
  return text.slice(leadingBlocksEnd(text));
}

// The end of a <fix_section n="N" chars="C"> frame that starts at from (fixSectionBlock,
// src/execution/prompts.ts): past its closing tag, found C UTF-16 units after the opening line, so
// nothing in the Fix's text can end it early; -1 when no frame starts there.
function frameEnd(text: string, from: number): number {
  if (!text.startsWith(FRAME_OPEN, from)) {
    return -1;
  }
  const number = from + FRAME_OPEN.length;
  const numberEnd = digitsEnd(text, number);
  if (numberEnd === number || !text.startsWith(FRAME_CHARS, numberEnd)) {
    return -1;
  }
  const chars = numberEnd + FRAME_CHARS.length;
  const charsEnd = digitsEnd(text, chars);
  if (charsEnd === chars || !text.startsWith(FRAME_OPENED, charsEnd)) {
    return -1;
  }
  const close = charsEnd + FRAME_OPENED.length + Number(text.slice(chars, charsEnd));
  return text.startsWith(FRAME_CLOSE, close) ? close + FRAME_CLOSE.length : -1;
}

// The prompt without the frame of a Fix the Task file shows cut or not at all: after its fix
// command line and a blank line (a Fix's turn, its blank line before cut too), or after the leading
// blocks of a new session's Resume (its blank line after cut too). Any other text as it is.
function withoutFixFrame(text: string): string {
  const newline = text.indexOf('\n');
  const end = newline >= 0 && text.startsWith('\n\n', newline) ? frameEnd(text, newline + 2) : -1;
  if (end >= 0 && (end === text.length || text.startsWith('\n\n', end))) {
    return `${text.slice(0, newline)}${text.slice(end)}`;
  }
  const at = leadingBlocksEnd(text);
  const after = frameEnd(text, at);
  return after >= 0 && text.startsWith('\n\n', after) ? `${text.slice(0, at)}${text.slice(after + 2)}` : text;
}

// A fresh fix round's pack cut to its fix command line: a first line ending in " Fix <n>", a blank
// line, a <previous_report iteration="..."> opening, and the last <changed_files> block, right after
// a closing </previous_report> and at the end of the text. Any other text as it is.
function withoutFixPack(text: string): string {
  const newline = text.indexOf('\n');
  if (newline < 0 || !text.startsWith('\n\n', newline) || !text.endsWith(FILES_CLOSE)) {
    return text;
  }
  const command = text.slice(0, newline);
  const fix = command.lastIndexOf(' Fix ');
  if (fix < 0 || fix + ' Fix '.length === command.length || digitsEnd(command, fix + ' Fix '.length) !== command.length) {
    return text;
  }
  // The last <changed_files> opening right after a closing </previous_report>: the factory writes it
  // after the Report, so a copy inside the Report comes before it.
  const closed = text.lastIndexOf(`${REPORT_CLOSE}${FILES_OPEN}`);
  if (closed < 0 || closed + REPORT_CLOSE.length + FILES_OPEN.length > text.length - FILES_CLOSE.length) {
    return text;
  }
  // A report's opening before its closing: its iteration's digits, then '">' and a line break.
  for (let report = text.indexOf(REPORT_OPEN, newline + 2); report >= 0 && report < closed; report = text.indexOf(REPORT_OPEN, report + 1)) {
    const digits = report + REPORT_OPEN.length;
    const after = digitsEnd(text, digits);
    if (after > digits && text.startsWith('">\n', after) && after + '">\n'.length <= closed) {
      return command;
    }
  }
  return text;
}

// A prompt event's entry. by: its sender as recorded when it was written (src/session.ts), the only
// thing that makes it the user's: a 'user' prompt is always the user's message, with the factory's
// parts cut as below; a 'factory' prompt is never one, and one the rules below would read as the
// user's (a Report or rule document whose text the frame's search below misreads) is the factory's prompt,
// its kind from its first line. An event without by (written before senders were recorded) shows
// as these rules decide. said: the user's own words a 'user' prompt recorded (src/session.ts).
async function promptEntry(prompt: string, ctx: StreamContext, sent: unknown, by: unknown, said: unknown): Promise<Draft> {
  // A turn's instruction sent again after a hung command (src/session.ts): the stalled prompt, then
  // the stall note as its last paragraph. It shows as the factory's continuation with the note as
  // its text, and is never one of the user's messages; checked on the whole prompt, before the rules
  // block is cut, since the note comes after it. A prompt the user sent is never read as one.
  const last = prompt.lastIndexOf('\n\n');
  if (by !== 'user' && last >= 0 && prompt.startsWith(STALL_LEAD, last + 2)) {
    const note = prompt.slice(last + 2);
    return { t: 'prompt', who: 'factory', kind: 'continue', text: note, first: note.split('\n')[0]!, task_changed: false };
  }
  const rules = prompt.lastIndexOf(RULES_MARK);
  let text = withoutImagesLine(rules < 0 ? prompt : prompt.slice(0, rules));
  // The note of changed images is cut too; task_changed stays the Task text's.
  text = withoutLastLine(text, IMAGES_CHANGED_LEAD, '.', 1);
  // The frame of a Fix's full text is cut by its length first: the Fix's text may hold anything. Only
  // in the factory's prompts: a 'user' prompt the factory put a frame before records the user's own
  // words (said), and one without said is the user's text alone, kept whole whatever it holds.
  text = by === 'user' ? text : withoutFixFrame(text);
  // A fresh fix round's pack is cut as a first prompt's rules are, before a Report in it could
  // read as a change note: the command line stays.
  text = withoutFixPack(text);
  const note = changeNoteAt(text);
  const taskChanged = note >= 0;
  if (note >= 0) {
    text = text.slice(0, note);
  }
  text = withoutQuickFixNote(text);
  text = withoutLeadingBlocks(text);
  const names = Array.isArray(sent) ? sent.map((image) => asRecord(image).name).filter((name): name is string => typeof name === 'string') : [];
  const images = names.length > 0 ? { images: names } : {};
  // A 'user' prompt that records the user's own words (said): they are its text, whatever the
  // factory put before them (a new session's rule blocks, which may hold the rules marker or an
  // early </rules>); the Task change note, if any, comes after them.
  if (by === 'user' && typeof said === 'string') {
    const at = prompt.lastIndexOf(said);
    const tail = at < 0 ? '' : prompt.slice(at + said.length);
    const mark = tail.lastIndexOf(RULES_MARK);
    return { t: 'user', who: 'you', text: said, task_changed: changeNoteAt(mark < 0 ? tail : tail.slice(0, mark)) >= 0, ...images };
  }
  const yours: Draft = { t: 'user', who: 'you', text, task_changed: taskChanged, ...images };
  if (by === 'user') {
    return yours;
  }
  const first = text.split('\n')[0]!;
  // The first prompt's command and a fix command, each in both forms of implementCommand
  // (src/execution/prompts.ts): with /implement, or the Task file's path alone when the job's
  // Implementer has no implement skill (a first prompt's only from the factory: a user may send a path).
  const implement = /^\/implement \S+$/u.test(first) || (by === 'factory' && /^\.software-factory\/\S+\.md$/u.test(first));
  const fix = /^(?:\/implement \S+|\.software-factory\/\S+\.md) Fix (\d+)$/u.exec(first);
  const rest = text.slice(first.length);
  const base = { t: 'prompt' as const, text, first, task_changed: taskChanged, ...images };
  if (implement) {
    // The first prompt of a job with rules or a findings checklist: the blocks are cut, the rest
    // decides as without them.
    const left = withoutFirstBlocks(rest);
    if (left === '' || left.startsWith(KEPT_FILES) || left.startsWith(CHECK_NOTES)) {
      return { ...base, text: `${first}${left}`, who: 'factory', kind: 'implement' };
    }
  }
  // A factory prompt's fix command makes it a fix entry whatever follows (a pack whose frame was
  // not recognised).
  if (fix !== null && (rest === '' || by === 'factory')) {
    const number = Number(fix[1]);
    return { ...base, who: 'factory', kind: 'fix', fix_n: number, fix: ctx.fix !== undefined ? await ctx.fix(number) : fixSection(await ctx.taskCopy(), number) };
  }
  if (text.startsWith('MR preparation for ')) {
    return { ...base, who: 'mr', kind: 'mr' };
  }
  // The conflict turns: the rebase at Clean's (conflictPrompt) and the merge of the base into a pushed
  // branch's (mergeConflictPrompt, the automatic landing's recovery); the page groups both with MR preparation.
  if (text.startsWith("The factory's rebase of ") || /^The factory's merge of .+ into the pushed branch of /u.test(first)) {
    return { ...base, who: 'factory', kind: 'conflict' };
  }
  if (text === CONTINUE || text === CONTINUE_PROMPT) {
    return { ...base, who: 'factory', kind: 'continue' };
  }
  return by === 'factory' ? { ...base, who: 'factory', kind: implement ? 'implement' : 'continue' } : yours;
}

// The entries of one SDK message: of the Implementer, or of a Claude session in a review_message.
function messageEntries(message: Record<string, unknown>, who: 'implementer' | 'claude'): Draft[] {
  if (message.type === 'assistant') {
    return blocks(message).flatMap((block): Draft[] => {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        // As recorded: trimmed only to tell an empty block.
        return [{ t: 'text', who, text: block.text }];
      }
      if (block.type === 'tool_use') {
        const input = block.input ?? {};
        const command = asRecord(input).command;
        const what = typeof command === 'string' ? command : shortInput(input);
        return [{ t: 'tool', who, id: String(block.id ?? ''), line: shortLine(`${String(block.name)} ${what}`), detail: cut(JSON.stringify(input, null, 2)) }];
      }
      return [];
    });
  }
  if (message.type === 'user') {
    return blocks(message).filter((block) => block.type === 'tool_result').map((block): Draft => {
      const text = resultText(block.content);
      const err = block.is_error === true;
      const lines = lineCount(text);
      const out = err ? `failed: ${shortLine(text.split('\n')[0]!)}` : `${lines} ${lines === 1 ? 'line' : 'lines'}`;
      return { t: 'tool_result', who, id: String(block.tool_use_id ?? ''), out, result: cut(text), err };
    });
  }
  if (message.type === 'result') {
    return [{ t: 'result', who, turns: numberOrNull(message.num_turns), ms: numberOrNull(message.duration_ms), cost: numberOrNull(message.total_cost_usd) }];
  }
  return [];
}

// The entries of one Codex event of the gate; undefined for an event that is a note.
function codexEntries(event: Record<string, unknown>): Draft[] | undefined {
  const item = asRecord(event.item);
  const id = String(item.id ?? '');
  if (event.type === 'item.started' && item.type === 'command_execution') {
    const command = Array.isArray(item.command) ? item.command.map(String).join(' ') : String(item.command ?? '');
    return [{ t: 'tool', who: 'codex', id, line: shortLine(`$ ${command}`), detail: cut(JSON.stringify({ command: item.command }, null, 2)) }];
  }
  if (event.type !== 'item.completed') {
    return undefined;
  }
  if (item.type === 'command_execution') {
    const code = item.exit_code;
    const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
    return [{ t: 'tool_result', who: 'codex', id, out: `exit ${String(code ?? '?')}`, result: cut(output), err: typeof code === 'number' && code !== 0 }];
  }
  if (item.type === 'agent_message') {
    // As recorded: trimmed only to tell an empty message.
    const text = typeof item.text === 'string' ? item.text : '';
    return text.trim() === '' || isJsonObject(text) ? [] : [{ t: 'text', who: 'codex', text }];
  }
  return undefined;
}

// The gate's verdict is an agent message that parses as a JSON object.
function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch { // not JSON: not a verdict
    return false;
  }
}

const reviewerWho = (reviewer: unknown): 'claude' | 'codex' => (reviewer === 'codex' ? 'codex' : 'claude');

async function verdictEntry(record: Record<string, unknown>, it: number, ctx: StreamContext): Promise<Draft> {
  const who = reviewerWho(record.reviewer);
  const effective = record.effective === 'clean' || record.effective === 'fix' ? record.effective : null;
  const entry: Draft = { t: 'verdict', who, verdict: String(record.verdict), effective };
  const file = who === 'codex' ? await ctx.gate(it) : await ctx.review(it);
  // A file a retry rewrote, or that is missing or failed, is not this record's.
  if (file === undefined || !('verdict' in file) || file.verdict !== record.verdict || file.items.length !== record.items) {
    return entry;
  }
  const ledger = await ctx.ledger();
  const items = file.items.map((item): VerdictItem => {
    const found = ledger.find((candidate) => candidate.reviewer === record.reviewer && candidate.iteration === record.iteration
      && candidate.path === item.path && candidate.problem === item.problem);
    const reopens = item.reopens ?? '';
    return {
      severity: item.severity, path: item.path, problem: item.problem, expected: item.expected,
      id: found !== undefined ? found.id : reopens !== '' ? reopens : null,
    };
  });
  return { ...entry, summary: file.summary, items };
}

// The `changes` entry after a state change that ends a publish (publish then transition: the work
// path in src/execution/turns.ts, the conflict path in src/execution/mr-steps.ts, or an escalation
// from the Fix table); the retry paths start from needs_human and publish nothing.
async function changesEntry(state: { from: unknown; to: unknown; code: string | null }, it: number, ctx: StreamContext): Promise<Draft[]> {
  const published = (state.to === 'awaiting_review' && (state.from === 'working' || state.from === 'preparing_mr'))
    || (state.to === 'needs_human' && state.code === 'escalated' && state.from === 'working');
  const meta = published ? await ctx.meta(it) : undefined;
  if (meta === undefined) {
    return [];
  }
  const paths = (meta.files ?? meta.changed_files).map((file) => file.path);
  return [{ t: 'changes', who: 'factory', files: paths.length, paths }];
}

async function simplifyEntry(it: number, ctx: StreamContext): Promise<Draft> {
  const file = await ctx.simplify(it);
  const suggestions = file !== undefined && 'suggestions' in file
    ? file.suggestions.map(({ path, what, why, saves_lines }) => ({ path, what, why, saves_lines }))
    : [];
  return { t: 'simplify', who: 'claude', suggestions, saves_lines: suggestions.reduce((sum, item) => sum + item.saves_lines, 0) };
}

// A record as one plain line: describeEvent's first line without its time, iteration and
// reviewer prefix; none when it gives no line.
function noteEntry(raw: string, who: Who): Draft[] {
  const line = describeEvent(raw)?.lines[0];
  if (line === undefined) {
    return [];
  }
  return [{ t: 'note', who, text: line.replace(/^\S+ \[[^\]]*\] /u, '').replace(/^(?:codex|review) \| /u, '') }];
}

// After the gate's failure in a joint round (src/round.ts) whose Claude verdict is a fix, as decide reads
// it: the job goes on with Claude's Fix section, and the line says the gate runs again; none
// otherwise (the failure then stops the job).
async function gateAgainEntry(record: Record<string, unknown>, it: number, ctx: StreamContext): Promise<Draft[]> {
  if (record.type !== 'review_failed' || record.reviewer !== 'codex' || record.ignored === true) {
    return [];
  }
  const review = await ctx.review(it);
  if (review === undefined || !('verdict' in review)) {
    return [];
  }
  const byUser = (await ctx.ledger()).filter((entry) => entry.status === 'accepted_risk' && FACTORY_PROBLEMS.includes(entry.problem)).map((entry) => entry.path);
  // In a delta iteration only its judged paths count, as in the round (src/review-delta.ts).
  const unaccepted = unacceptedItems((await judgedChange(it, (iteration) => ctx.meta(iteration))) ?? [], [...review.accepted_sensitive, ...byUser]);
  if (decide(withoutDropped(review), unaccepted).verdict !== 'fix') {
    return [];
  }
  const code = typeof record.error === 'string' && record.error.includes(GATE_SANDBOX_UNAVAILABLE) ? GATE_SANDBOX_UNAVAILABLE : 'gate_failed';
  return [{ t: 'note', who: 'factory', text: `The gate failed (${code}); it runs again in the next round, with the Claude review.` }];
}

async function drafts(raw: string, record: Record<string, unknown>, it: number, ctx: StreamContext): Promise<Draft[]> {
  if (typeof record.prompt === 'string') {
    return [await promptEntry(record.prompt, ctx, record.images, record.by, record.said)];
  }
  if (record.state !== undefined) {
    const state = asRecord(record.state);
    const error = asRecord(state.error);
    const code = typeof error.code === 'string' ? error.code : null;
    const text = limitStateText(state.from, state.to);
    const msg = typeof error.message === 'string' ? error.message : null;
    // A stop's canonical row (src/stops.ts), so the page resolves no alias of its own.
    const stop = code === null ? null : canonicalStop(code, msg, new Date());
    const entry: Draft = {
      t: 'state', who: 'factory', from: typeof state.from === 'string' ? state.from : null, to: String(state.to),
      code, msg, ...(text !== undefined ? { text } : {}), ...(stop !== null ? { stop_code: stop, stop_kind: STOPS[stop].kind } : {}),
    };
    return [entry, ...(await changesEntry({ from: state.from, to: state.to, code }, it, ctx))];
  }
  if (record.type === 'review' || record.type === 'review_failed') {
    // The gate's skills left out of its prompt (over the size limit, or not in the snapshot), named after its verdict.
    const omitted = Array.isArray(record.skills_omitted) && record.skills_omitted.length > 0
      ? [{ t: 'note' as const, who: 'factory' as const, text: `Skills left out of the review's prompt (over 64 KiB, or not in the snapshot): ${record.skills_omitted.map(String).join(', ')}.` }] : [];
    return record.type === 'review' && record.ignored !== true ? [await verdictEntry(record, it, ctx), ...omitted] : [...noteEntry(raw, reviewerWho(record.reviewer)), ...(await gateAgainEntry(record, it, ctx))];
  }
  if (record.type === 'simplify') {
    if (record.ignored === true) {
      return noteEntry(raw, reviewerWho(record.reviewer));
    }
    return typeof record.error === 'string' ? noteEntry(raw, 'factory') : [await simplifyEntry(it, ctx)];
  }
  if (record.type === 'last_review') {
    if (record.ignored === true) {
      return noteEntry(raw, 'factory');
    }
    return [{
      t: 'last_review', who: 'claude', comments: typeof record.comments === 'number' ? record.comments : 0, error: typeof record.error === 'string' ? record.error : null,
    }];
  }
  if (record.type === 'own_step') {
    return record.ignored === true ? noteEntry(raw, 'factory') : [{ t: 'own_step', who: 'claude', ...(await ownStepShown(record, it, async () => (await ctx.results?.(it)) ?? [])) }];
  }
  if (record.type === 'review_message') {
    // The Claude review's and the simplification pass's session alike.
    return messageEntries(asRecord(record.message), 'claude');
  }
  if (record.type === 'gate_event') {
    return codexEntries(asRecord(record.event)) ?? noteEntry(raw, 'codex');
  }
  if (record.type === 'tests_started' || record.type === 'e2e_started') {
    return [{ t: 'tests', who: 'factory', run: String(record.run ?? ''), command: String(record.command ?? ''), ...(record.type === 'e2e_started' ? { check: 'e2e' as const } : {}) }];
  }
  if (record.type === 'tests' || record.type === 'e2e') {
    return [{
      t: 'tests_result', who: 'factory', run: String(record.run ?? ''), command: String(record.command ?? ''), outcome: String(record.outcome ?? ''),
      exit_code: numberOrNull(record.exit_code), timed_out: record.timed_out === true, ms: numberOrNull(record.duration_ms),
      reason: typeof record.reason === 'string' ? record.reason : null, tail: cut(typeof record.tail === 'string' ? record.tail : ''), tail_truncated: record.tail_truncated === true,
      ...(record.type === 'e2e' ? { check: 'e2e' as const, failing: numberOrNull(record.failed_tests) } : {}),
    }];
  }
  if (record.type === 'skills') {
    return [{ t: 'note', who: 'factory', text: skillsText({ versions: Object.fromEntries(Object.entries(asRecord(record.versions)).map(([name, hash]) => [name, String(hash)])), missing: Array.isArray(record.missing) ? record.missing.map(String) : [], ...(typeof record.error === 'string' ? { error: record.error } : {}), ...(typeof record.roles === 'object' && record.roles !== null ? { roles: rolesOf({ roles: record.roles }) } : {}), steps: stepsOf(record.steps) }) }];
  }
  if (record.type === 'skill_missing') {
    const skill = String(record.skill);
    return [{ t: 'note', who: 'factory', text: `The ${skill} skill is missing: /${skill} was read as plain text.` }];
  }
  // The automatic landing's action: its title and its detail (scrubbed again), once per landing and action.
  if (record.type === 'auto_land') {
    const action = typeof record.action === 'string' && Object.hasOwn(AUTO_LAND_TITLES, record.action) ? record.action as AutoLandAction : undefined;
    if (action === undefined) {
      return noteEntry(raw, 'factory');
    }
    if (ctx.seen?.(`auto_land ${String(record.landing_id)} ${action}`) === true) {
      return [];
    }
    const detail = typeof record.detail === 'string' ? scrubText(record.detail).replace(/\s+/gu, ' ').trim() : '';
    return [{ t: 'note', who: 'factory', text: `${AUTO_LAND_TITLES[action]}${detail !== '' ? `: ${detail}` : '.'}` }];
  }
  // The arbiter's resolution: its action, the category, every finding it waived and its reason
  // (scrubbed again), once per resolution.
  if (record.type === 'workflow_arbitration') {
    if (typeof record.resolution_id !== 'string' || ctx.seen?.(`workflow_arbitration ${record.resolution_id}`) === true) {
      return typeof record.resolution_id === 'string' ? [] : noteEntry(raw, 'factory');
    }
    // A gate item's ID with the ledger entry it became (gate:2:… as R7), which sf settle takes.
    const ledgerIds = typeof record.ledger_ids === 'object' && record.ledger_ids !== null ? record.ledger_ids as Record<string, unknown> : {};
    const waived = (Array.isArray(record.waived_ids) ? record.waived_ids.map(String) : []).map((id) => (typeof ledgerIds[id] === 'string' && ledgerIds[id] !== id ? `${id} as ${ledgerIds[id]}` : id));
    const reason = typeof record.reason === 'string' ? scrubText(record.reason).replace(/\s+/gu, ' ').trim() : '';
    const text = `Workflow arbitration: ${String(record.action)} at ${String(record.category)}${waived.length > 0 ? `, waiving ${waived.join(', ')}` : ''}${reason !== '' ? `. ${reason}` : '.'}`;
    return [{ t: 'note', who: 'factory', text }];
  }
  // The budget fuse's notes (src/workflow-budget.ts's budgetStreamText), once per event ID.
  if (record.type === 'budget_warning' || record.type === 'budget_calibration_off') {
    const text = budgetStreamText(record);
    return text === undefined ? noteEntry(raw, 'factory') : ctx.seen?.(`${record.type} ${String(record.event_id)}`) === true ? [] : [{ t: 'note', who: 'factory', text }];
  }
  // The MR text: the user's save or reset; a new Clean that kept the user's text.
  if (record.type === 'mr_edited') {
    return noteEntry(raw, record.action === 'factory_new' ? 'factory' : 'you');
  }
  if (record.type === undefined && record.message !== undefined) {
    const message = asRecord(record.message);
    return message.type === 'system' ? noteEntry(raw, 'factory') : messageEntries(message, 'implementer');
  }
  return noteEntry(raw, 'factory');
}

// The entries of one events.jsonl line (0-based number line); none for a line that is not a JSON
// object or shows nothing.
export async function lineEntries(raw: string, line: number, ctx: StreamContext): Promise<StreamEntry[]> {
  const record = lineRecord(raw);
  return record === undefined ? [] : recordEntries(raw, record, line, ctx);
}

// The JSON object of an events.jsonl line; undefined for a line that is not one.
function lineRecord(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch { // not JSON: the line shows nothing
    return undefined;
  }
  return parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ? undefined : parsed as Record<string, unknown>;
}

async function recordEntries(raw: string, record: Record<string, unknown>, line: number, ctx: StreamContext): Promise<StreamEntry[]> {
  const it = Math.max(1, typeof record.iteration === 'number' ? record.iteration : 1);
  const ts = typeof record.ts === 'string' ? record.ts : null;
  const entries = await drafts(raw, record, it, ctx);
  return entries.map((entry, index) => ({ ...entry, k: entries.length === 1 ? String(line) : `${line}.${index}`, ts, it }));
}

// One of the user's own messages to the job: a prompt recorded as sent by the user (by: 'user'),
// as the Stream shows it.
// iteration: the iteration the turn publishes; at: the record's ts.
export interface UserMessage {
  iteration: number;
  at: string | null;
  text: string;
}

// The user's own messages to the job, oldest first: the prompts of events.jsonl recorded as sent by
// the user (by: 'user'; never an event without by, nor a prompt the factory built, whatever its
// text), as lineEntries gives them: the words the prompt recorded (said) when it has them, else its
// text with the factory's rules block, images lines and Task-change note cut. None when the job has
// no events.jsonl.
export async function jobUserMessages(jobs: JobStore, workspace: string, ticket: string): Promise<UserMessage[]> {
  const ctx = streamContext(jobs, workspace, ticket);
  const messages: UserMessage[] = [];
  let line = -1;
  try {
    const lines = createInterface({ input: createReadStream(jobs.eventsPath(workspace, ticket), 'utf8'), crlfDelay: Infinity });
    for await (const raw of lines) {
      line += 1;
      const record = raw.includes('"prompt"') ? lineRecord(raw) : undefined;
      if (record === undefined || record.by !== 'user' || typeof record.prompt !== 'string') {
        continue;
      }
      for (const entry of await recordEntries(raw, record, line, ctx)) {
        if (entry.t === 'user' && entry.who === 'you') {
          messages.push({ iteration: entry.it, at: entry.ts, text: entry.text });
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  return messages;
}
