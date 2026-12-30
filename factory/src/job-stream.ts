// Builds each dashboard stream entry from one events.jsonl line and saved job records.
// A page can suppress duplicate entries across its lines.
// The client pairs tool calls with results by ID. Live verdicts can arrive before their ledger IDs.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { savedFixText } from './fix-history.js';
import { GATE_SANDBOX_UNAVAILABLE } from './gate.js';
import { AUTO_LAND_TITLES, type AutoLandAction } from './job-events.js';
import { scrubText } from './execution/auto-land.js';
import type { GateRecord, IterationMeta, JobStore, ReviewRecord, SimplifyRecord } from './jobs.js';
import { FACTORY_PROBLEMS, type LedgerEntry } from './ledger.js';
import { codexShown, type OwnStepShown, ownStepShown } from './own-step-result.js';
import { QUICK_FIX_END, QUICK_FIX_LEAD } from './prompts.js';
import { decide, unacceptedItems } from './review.js';
import { judgedChange } from './review-delta.js';
import { iterationResults } from './review-result-store.js';
import type { ReviewResult } from './review-results.js';
import { rolesOf } from './skill-roles.js';
import { skillsText, stepsOf } from './skills.js';
import { canonicalStop, type StopCode, type StopKind, STOPS, withoutDropped } from './stops.js';
import { testEntry, type TestEntryBody } from './test-entries.js';
import { STALL_LEAD } from './tool-stall.js';
import { CONTINUE_PROMPT } from './turn-limit.js';
import { describeEvent, limitStateText, shortInput } from './watch.js';
import { budgetStreamText } from './workflow-budget.js';
import { EARLIER_CLOSE, EARLIER_OPEN } from './workflow-readers.js';

// Tool details are capped in UTF-16 units.
export const DETAIL_CHARS = 16384;
// Search the factory's prompt markers with bounded string scans. Backtracking over an embedded
// Report or rule document can stall sf serve for every workspace.
// Use the last rules marker so one inside an embedded document cannot cut the prompt short.
const RULES_MARK = '\n\nRules from the Software Factory:';
const NOTE_LEAD = 'The Task file ';
const NOTE_REST = ' changed since you were last given it';
const KEPT_FILES = '\n\nThis job restarts an earlier job of ';
const CHECK_NOTES = '\n\n<task_check_notes>\n';
const IMAGES_LEAD = "The Task's images are in ";
const IMAGES_END = '. Read them when you need them.';
const IMAGES_CHANGED_LEAD = "The Task's images changed while the job was paused: ";
const CONTINUE = 'Continue where you stopped.';
// Keep `rules` to parse saved prompts. Session rules use the system prompt.
const BLOCK_TAGS = ['rules', 'recurring_findings'] as const;
const REPORT_OPEN = '<previous_report iteration="';
const REPORT_CLOSE = '\n</previous_report>';
const FILES_OPEN = '\n\n<changed_files>\n';
const FILES_CLOSE = '\n</changed_files>';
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
  // Null means the ledger ID is unknown. A live verdict can arrive before that ID is saved.
  id: string | null;
}

export interface SimplifySuggestion {
  path: string;
  what: string;
  why: string;
  saves_lines: number;
}

type Body =
  | { t: 'prompt'; kind: PromptKind; text: string; first: string; task_changed: boolean; fix_n?: number; fix?: string; images?: string[] }
  | { t: 'user'; text: string; task_changed: boolean; images?: string[] }
  | { t: 'text'; text: string }
  | { t: 'tool'; id: string; line: string; detail: string }
  | { t: 'tool_result'; id: string; out: string; result: string; err: boolean }
  | { t: 'result'; turns: number | null; ms: number | null; cost: number | null }
  // `text` describes parking or leaving a usage limit.
  | { t: 'state'; from: string | null; to: string; code: string | null; msg: string | null; text?: string; stop_code?: StopCode; stop_kind?: StopKind }
  | { t: 'verdict'; verdict: string; effective: string | null; summary?: string; items?: VerdictItem[] }
  | { t: 'changes'; files: number; paths: string[] }
  | { t: 'simplify'; suggestions: SimplifySuggestion[]; saves_lines: number }
  | { t: 'last_review'; comments: number; error: string | null }
  | ({ t: 'own_step' } & OwnStepShown)
  | TestEntryBody;
type Draft = { who: Who } & Body;
// The key uses the zero-based log line and adds a zero-based suffix for multiple entries.
// Iteration numbers shown here start at 1, except for an own step before the first change (0).
// `service` is true for what the factory notes for itself, which the page shows only with Show
// everything, and false where the page would take an entry for such a note. Without it the page goes
// by the kind and the wording.
export type StreamEntry = { k: string; ts: string | null; it: number; service?: boolean } & Draft;

// Use one context per page or per live line so cached reads stay local to that build.
export interface StreamContext {
  taskCopy(): Promise<string | undefined>;
  // If omitted, use the Fix section from the Task copy.
  fix?(n: number): Promise<string>;
  meta(iteration: number): Promise<IterationMeta | undefined>;
  review(iteration: number): Promise<ReviewRecord | undefined>;
  gate(iteration: number): Promise<GateRecord | undefined>;
  simplify(iteration: number): Promise<SimplifyRecord | undefined>;
  ledger(): Promise<LedgerEntry[]>;
  results?(iteration: number): Promise<ReviewResult[]>;
  // Returns whether the key was seen and marks it seen. Omit to show duplicates.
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

// Reserve room for the ellipsis and keep surrogate pairs intact.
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

// Pass text as a path to use shortInput's plain-text limit without JSON quoting.
const shortLine = (text: string): string => shortInput({ path: text });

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

// Includes the heading and stops at the next level 1 or 2 heading outside a code fence.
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

function withoutQuickFixNote(text: string): string {
  const start = text.lastIndexOf(`\n\n${QUICK_FIX_LEAD}\n`);
  return start >= 0 && text.endsWith(`\n${QUICK_FIX_END}`) ? text.slice(0, start) : text;
}

// `minMiddle` is inclusive. The optional predicate validates the text between the markers.
function withoutLastLine(text: string, lead: string, end: string, minMiddle: number, middle?: (between: string) => boolean): string {
  const at = text.lastIndexOf('\n\n');
  if (at < 0) {
    return text;
  }
  const line = text.slice(at + 2);
  const between = line.slice(lead.length, line.length - end.length);
  const oneLine = !['\n', '\r', '\u{2028}', '\u{2029}'].some((terminator) => line.includes(terminator));
  const matches = line.length >= lead.length + end.length + minMiddle && line.startsWith(lead) && line.endsWith(end) && oneLine && (middle?.(between) ?? true);
  return matches ? text.slice(0, at) : text;
}

function withoutImagesLine(text: string): string {
  return withoutLastLine(text, IMAGES_LEAD, IMAGES_END, 3, (between) => {
    const colon = between.indexOf(': ', 1);
    return colon > 0 && colon + 2 < between.length;
  });
}

const isSpace = (char: string): boolean => /^\s$/u.test(char);

function digitsEnd(text: string, from: number): number {
  let at = from;
  while (at < text.length && text[at]! >= '0' && text[at]! <= '9') {
    at += 1;
  }
  return at;
}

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

// Accept a closing tag only if a blank line or the end of the text follows it.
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

function withoutFirstBlocks(rest: string): string {
  let at = 0;
  for (const tag of BLOCK_TAGS) {
    const end = rest.startsWith('\n\n', at) ? blockEnd(rest, tag, at + 2) : -1;
    at = end >= 0 ? end : at;
  }
  return rest.slice(at);
}

function leadingBlocksEnd(text: string): number {
  let at = 0;
  for (const tag of BLOCK_TAGS) {
    const end = blockEnd(text, tag, at);
    at = end < 0 ? at : end === text.length ? end : end + 2;
  }
  return at;
}

function withoutLeadingBlocks(text: string): string {
  return text.slice(leadingBlocksEnd(text));
}

// Use the length from fixSectionBlock in UTF-16 units so a tag inside the Fix cannot end it.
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

// A full Fix can follow the Fix command or the leading blocks of a new session's Resume.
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
  // Search from the end because freshFixPrompt appends the real files block after the Report.
  const closed = text.lastIndexOf(`${REPORT_CLOSE}${FILES_OPEN}`);
  if (closed < 0 || closed + REPORT_CLOSE.length + FILES_OPEN.length > text.length - FILES_CLOSE.length) {
    return text;
  }
  for (let report = text.indexOf(REPORT_OPEN, newline + 2); report >= 0 && report < closed; report = text.indexOf(REPORT_OPEN, report + 1)) {
    const digits = report + REPORT_OPEN.length;
    const after = digitsEnd(text, digits);
    if (after > digits && text.startsWith('">\n', after) && after + '">\n'.length <= closed) {
      return command;
    }
  }
  return text;
}

// The results of the steps before Implement stand at the end of the first prompt, or before a person's
// words. No text among them can hold the closing tag.
function withoutEarlierSteps(text: string): string {
  const open = text.indexOf(EARLIER_OPEN);
  const close = open < 0 || (open > 0 && !text.startsWith('\n\n', open - 2)) ? -1 : text.indexOf(EARLIER_CLOSE, open + EARLIER_OPEN.length);
  const end = close + EARLIER_CLOSE.length;
  if (close < 0 || (end < text.length && !text.startsWith('\n\n', end))) {
    return text;
  }
  return end === text.length ? text.slice(0, Math.max(0, open - 2)) : `${text.slice(0, open)}${text.slice(end + 2)}`;
}

// Use the recorded sender when present. For saved prompts without it, infer the kind from text.
async function promptEntry(prompt: string, ctx: StreamContext, sent: unknown, by: unknown, said: unknown): Promise<Draft> {
  // Check for a stall note before stripping the rules because the retry appends it after them.
  const last = prompt.lastIndexOf('\n\n');
  if (by !== 'user' && last >= 0 && prompt.startsWith(STALL_LEAD, last + 2)) {
    const note = prompt.slice(last + 2);
    return { t: 'prompt', who: 'factory', kind: 'continue', text: note, first: note.split('\n')[0]!, task_changed: false };
  }
  const rules = prompt.lastIndexOf(RULES_MARK);
  let text = withoutImagesLine(rules < 0 ? prompt : prompt.slice(0, rules));
  text = withoutLastLine(text, IMAGES_CHANGED_LEAD, '.', 1);
  // Skip Fix frame stripping for user prompts. A prefixed user prompt supplies `said`.
  text = by === 'user' ? text : withoutFixFrame(text);
  // Strip the previous Report and changed-files block first. A Report can mimic a Task change note.
  text = withoutFixPack(text);
  const note = changeNoteAt(text);
  const taskChanged = note >= 0;
  if (note >= 0) {
    text = text.slice(0, note);
  }
  text = withoutQuickFixNote(text);
  text = withoutLeadingBlocks(by === 'factory' ? withoutEarlierSteps(text) : text);
  const names = Array.isArray(sent) ? sent.map((image) => asRecord(image).name).filter((name): name is string => typeof name === 'string') : [];
  const images = names.length > 0 ? { images: names } : {};
  // Display `said` verbatim. Look for a Task change note only after those words.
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
  // Without the implement skill, the command is the Task path. A bare path needs a factory sender
  // to count as an Implement prompt.
  const implement = /^\/implement \S+$/u.test(first) || (by === 'factory' && /^\.software-factory\/\S+\.md$/u.test(first));
  const fix = /^(?:\/implement \S+|\.software-factory\/\S+\.md) Fix (\d+)$/u.exec(first);
  const rest = text.slice(first.length);
  const base = { t: 'prompt' as const, text, first, task_changed: taskChanged, ...images };
  if (implement) {
    const left = withoutFirstBlocks(rest);
    if (left === '' || left.startsWith(KEPT_FILES) || left.startsWith(CHECK_NOTES)) {
      return { ...base, text: `${first}${left}`, who: 'factory', kind: 'implement' };
    }
  }
  // Keep a factory Fix classified as a Fix even when its pack was not recognized.
  if (fix !== null && (rest === '' || by === 'factory')) {
    const number = Number(fix[1]);
    return { ...base, who: 'factory', kind: 'fix', fix_n: number, fix: ctx.fix !== undefined ? await ctx.fix(number) : fixSection(await ctx.taskCopy(), number) };
  }
  if (text.startsWith('MR preparation for ')) {
    return { ...base, who: 'mr', kind: 'mr' };
  }
  // Saved rebase conflicts and landing merge conflicts both appear under MR preparation.
  if (text.startsWith("The factory's rebase of ") || /^The factory's merge of .+ into the pushed branch of /u.test(first)) {
    return { ...base, who: 'factory', kind: 'conflict' };
  }
  if (text === CONTINUE || text === CONTINUE_PROMPT) {
    return { ...base, who: 'factory', kind: 'continue' };
  }
  return by === 'factory' ? { ...base, who: 'factory', kind: implement ? 'implement' : 'continue' } : yours;
}

function messageEntries(message: Record<string, unknown>, who: 'implementer' | 'claude'): Draft[] {
  if (message.type === 'assistant') {
    return blocks(message).flatMap((block): Draft[] => {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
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
    const text = typeof item.text === 'string' ? item.text : '';
    return text.trim() === '' || isJsonObject(text) ? [] : [{ t: 'text', who: 'codex', text }];
  }
  return undefined;
}

// Hide JSON object messages because the verdict has its own entry.
function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch { // Non-JSON text remains visible.
    return false;
  }
}

const reviewerWho = (reviewer: unknown): 'claude' | 'codex' => (reviewer === 'codex' ? 'codex' : 'claude');

async function verdictEntry(record: Record<string, unknown>, it: number, ctx: StreamContext): Promise<Draft> {
  const who = reviewerWho(record.reviewer);
  const effective = record.effective === 'clean' || record.effective === 'fix' ? record.effective : null;
  const entry: Draft = { t: 'verdict', who, verdict: String(record.verdict), effective };
  const file = who === 'codex' ? await ctx.gate(it) : await ctx.review(it);
  // A retry can replace the verdict file. Check its verdict and item count before joining it.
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

// Publish writes metadata before changing state. A review retry changes state without publishing.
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

function noteEntry(raw: string, who: Who): Draft[] {
  const line = describeEvent(raw)?.lines[0];
  if (line === undefined) {
    return [];
  }
  return [{ t: 'note', who, text: line.replace(/^\S+ \[[^\]]*\] /u, '').replace(/^(?:codex|review) \| /u, '') }];
}

// Show that a failed gate runs again when Claude's findings send the job to a Fix.
async function gateAgainEntry(record: Record<string, unknown>, it: number, ctx: StreamContext): Promise<Draft[]> {
  if (record.type !== 'review_failed' || record.reviewer !== 'codex' || record.ignored === true) {
    return [];
  }
  const review = await ctx.review(it);
  if (review === undefined || !('verdict' in review)) {
    return [];
  }
  const byUser = (await ctx.ledger()).filter((entry) => entry.status === 'accepted_risk' && FACTORY_PROBLEMS.includes(entry.problem)).map((entry) => entry.path);
  // An unaccepted sensitive path outside the judged change must not force a Fix.
  const unaccepted = unacceptedItems((await judgedChange(it, (iteration) => ctx.meta(iteration))) ?? [], [...review.accepted_sensitive, ...byUser]);
  if (decide(withoutDropped(review), unaccepted).verdict !== 'fix') {
    return [];
  }
  const code = typeof record.error === 'string' && record.error.includes(GATE_SANDBOX_UNAVAILABLE) ? GATE_SANDBOX_UNAVAILABLE : 'gate_failed';
  return [{ t: 'note', who: 'factory', text: `The gate failed (${code}); it runs again in the next round, with the Claude review.` }];
}

async function drafts(raw: string, record: Record<string, unknown>, it: number, ctx: StreamContext): Promise<Draft[]> {
  if (typeof record.prompt === 'string') {
    // The message stands where it was first sent.
    return record.again === true ? [] : [await promptEntry(record.prompt, ctx, record.images, record.by, record.said)];
  }
  if (record.state !== undefined) {
    const state = asRecord(record.state);
    const error = asRecord(state.error);
    const code = typeof error.code === 'string' ? error.code : null;
    const text = limitStateText(state.from, state.to);
    const msg = typeof error.message === 'string' ? error.message : null;
    // Resolve stop aliases on the server so every client gets the canonical code.
    const stop = code === null ? null : canonicalStop(code, msg, new Date());
    const entry: Draft = {
      t: 'state', who: 'factory', from: typeof state.from === 'string' ? state.from : null, to: String(state.to),
      code, msg, ...(text !== undefined ? { text } : {}), ...(stop !== null ? { stop_code: stop, stop_kind: STOPS[stop].kind } : {}),
    };
    return [entry, ...(await changesEntry({ from: state.from, to: state.to, code }, it, ctx))];
  }
  if (record.type === 'review' || record.type === 'review_failed') {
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
    const { executor, tokens } = codexShown(record);
    if (record.ignored === true) {
      // The job had moved on, so the factory tells it. Codex and what it used stand behind its words.
      const reader = executor === undefined ? '' : ` · Codex${tokens === undefined ? '' : ` · ${(tokens.input + tokens.output).toLocaleString('en-US')} tokens`}`;
      return noteEntry(raw, 'factory').map((entry) => (entry.t === 'note' ? { ...entry, text: `${entry.text}${reader}` } : entry));
    }
    const who = record.answer !== undefined ? 'you' : record.exit_code !== undefined ? 'factory' : executor ?? 'claude';
    return [{ t: 'own_step', who, ...(await ownStepShown(record, it, async () => (await ctx.results?.(it)) ?? [])) }];
  }
  if (record.type === 'review_message') {
    return messageEntries(asRecord(record.message), 'claude');
  }
  if (record.type === 'gate_event') {
    return codexEntries(asRecord(record.event)) ?? noteEntry(raw, 'codex');
  }
  const tests = testEntry(record);
  if (tests !== undefined) {
    return [tests];
  }
  if (record.type === 'skills') {
    return [{ t: 'note', who: 'factory', text: skillsText({ versions: Object.fromEntries(Object.entries(asRecord(record.versions)).map(([name, hash]) => [name, String(hash)])), missing: Array.isArray(record.missing) ? record.missing.map(String) : [], ...(typeof record.error === 'string' ? { error: record.error } : {}), ...(typeof record.roles === 'object' && record.roles !== null ? { roles: rolesOf({ roles: record.roles }) } : {}), steps: stepsOf(record.steps) }) }];
  }
  if (record.type === 'skill_missing') {
    const skill = String(record.skill);
    return [{ t: 'note', who: 'factory', text: `The ${skill} skill is missing: /${skill} was read as plain text.` }];
  }
  // Scrub landing details again when rendering saved events.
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
  // Scrub the saved arbitration reason before showing it.
  if (record.type === 'workflow_arbitration') {
    if (typeof record.resolution_id !== 'string' || ctx.seen?.(`workflow_arbitration ${record.resolution_id}`) === true) {
      return typeof record.resolution_id === 'string' ? [] : noteEntry(raw, 'factory');
    }
    // Include the ledger ID that `sf settle` accepts when a gate item has one.
    const ledgerIds = typeof record.ledger_ids === 'object' && record.ledger_ids !== null ? record.ledger_ids as Record<string, unknown> : {};
    const waived = (Array.isArray(record.waived_ids) ? record.waived_ids.map(String) : []).map((id) => (typeof ledgerIds[id] === 'string' && ledgerIds[id] !== id ? `${id} as ${ledgerIds[id]}` : id));
    const reason = typeof record.reason === 'string' ? scrubText(record.reason).replace(/\s+/gu, ' ').trim() : '';
    const text = `Workflow arbitration: ${String(record.action)} at ${String(record.category)}${waived.length > 0 ? `, waiving ${waived.join(', ')}` : ''}${reason !== '' ? `. ${reason}` : '.'}`;
    return [{ t: 'note', who: 'factory', text }];
  }
  if (record.type === 'budget_warning' || record.type === 'budget_calibration_off') {
    const text = budgetStreamText(record);
    return text === undefined ? noteEntry(raw, 'factory') : ctx.seen?.(`${record.type} ${String(record.event_id)}`) === true ? [] : [{ t: 'note', who: 'factory', text }];
  }
  if (record.type === 'mr_edited') {
    return noteEntry(raw, record.action === 'factory_new' ? 'factory' : 'you');
  }
  if (record.type === undefined && record.message !== undefined) {
    const message = asRecord(record.message);
    return message.type === 'system' ? noteEntry(raw, 'factory') : messageEntries(message, 'implementer');
  }
  return noteEntry(raw, 'factory');
}

export async function lineEntries(raw: string, line: number, ctx: StreamContext): Promise<StreamEntry[]> {
  const record = lineRecord(raw);
  return record === undefined ? [] : recordEntries(raw, record, line, ctx);
}

function lineRecord(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch { // Malformed lines produce no entries.
    return undefined;
  }
  return parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ? undefined : parsed as Record<string, unknown>;
}

async function recordEntries(raw: string, record: Record<string, unknown>, line: number, ctx: StreamContext): Promise<StreamEntry[]> {
  // Only an own step can run before the first change, so only its entries can belong to iteration 0.
  // The change from the last of them to the Implementer begins round 1.
  const { from, to } = asRecord(record.state);
  const ownStep = record.type === 'own_step' || (from === 'running_step' && to !== 'working') || to === 'running_step' || (record.type === 'interrupted' && record.step === 'workflow_step');
  const it = Math.max(ownStep ? 0 : 1, typeof record.iteration === 'number' ? record.iteration : 1);
  const ts = typeof record.ts === 'string' ? record.ts : null;
  const entries = await drafts(raw, record, it, ctx);
  return entries.map((entry, index) => {
    const service = serviceMark(record, entry);
    return { ...entry, k: entries.length === 1 ? String(line) : `${line}.${index}`, ts, it, ...(service === undefined ? {} : { service }) };
  });
}

const PLAIN_STATES = ['starting', 'working', 'awaiting_review', 'preparing_mr'];

function serviceMark(record: Record<string, unknown>, entry: Draft): boolean | undefined {
  const service = isService(record, entry);
  // The prompt after a hung command has the kind of an ordinary continuation and holds a warning.
  return service ? true : entry.t === 'prompt' && entry.kind === 'continue' ? false : undefined;
}

// A leaving of a stop is its outcome, and a state with a reason, a code or a message tells something.
function isService(record: Record<string, unknown>, entry: Draft): boolean {
  switch (entry.t) {
    case 'tool':
    case 'tool_result':
    case 'result':
      return true;
    case 'text':
      return entry.who !== 'implementer' && entry.who !== 'mr';
    case 'prompt':
      return entry.kind === 'continue' && !entry.text.startsWith(STALL_LEAD);
    case 'state':
      return PLAIN_STATES.includes(entry.to) && entry.from !== 'needs_human' && entry.code === null && entry.msg === null && entry.text === undefined;
    case 'note':
      return isServiceNote(record);
    default:
      return false;
  }
}

function isServiceNote(record: Record<string, unknown>): boolean {
  if (record.type === 'gate_event') {
    const event = asRecord(record.event);
    return event.type === 'turn.completed' || asRecord(event.item).type === 'reasoning';
  }
  if (record.type === 'skills') {
    return typeof record.error !== 'string' && !(Array.isArray(record.missing) && record.missing.length > 0);
  }
  const { type, subtype } = asRecord(record.message);
  return record.type === 'gate_level' || record.type === 'placeholders_removed' || (record.type === undefined && type === 'system' && subtype === 'init');
}

export interface UserMessage {
  iteration: number;
  at: string | null;
  text: string;
}

// Only prompts explicitly attributed to the user count, even if the stream infers a sender
// for a saved prompt without one.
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
