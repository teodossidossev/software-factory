// Which lines of a plan a revision keeps. In every revision these are the decisions sections and whole
// list items or paragraphs with a quotation of at least three characters or a word of approval, waiver
// or grant. For a targeted revision it depends on whose the last word on the text is. The scanners read
// lines by their form, also in fenced code.
import type { LastWord } from './ticket-history.js';

const QUOTATION = /“[^”]{3,}”|"[^"]{3,}"/;
const PERMISSION = /\b(?:approv|waiv|grant)\w*/i;
const HEADING = /^(#{1,6})\s/;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;
const PLANNER_LIST = /^#{1,6}\s+decisions taken without asking:?$/i;

// The words of a refusal for what every revision keeps.
export const PROTECTED_KINDS = 'a decision, a quotation, an approval, a waiver or a grant';

const holdsPermission = (lines: readonly string[]): boolean => {
  const text = lines.map((line) => line.trim()).join('\n');
  return QUOTATION.test(text) || PERMISSION.test(text);
};

const linesOf = (task: string): string[] => task.split(/\r?\n/);

// The index of the first line below the front matter.
const bodyStart = (all: readonly string[]): number => (all[0] === '---' ? all.indexOf('---', 1) : -1) + 1;

export function protectedLines(task: string): string[] {
  const lines = linesOf(task);
  return protectedIndexes(task).map((index) => lines[index]!.trim());
}

// The zero-based places of those lines among all lines of the Task. Another line with the same text
// is not protected.
export function protectedIndexes(task: string): number[] {
  const all = linesOf(task);
  const start = bodyStart(all);
  const lines = all.slice(start).map((line) => line.trim());
  const kept = new Set<number>();
  let unit: number[] = [];
  const flush = (): void => {
    if (holdsPermission(unit.map((index) => lines[index]!))) {
      unit.forEach((index) => kept.add(index));
    }
    unit = [];
  };
  let decisions: number | undefined;
  for (const [index, line] of lines.entries()) {
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      const level = heading[1]!.length;
      if (decisions !== undefined && level <= decisions) {
        decisions = undefined;
      }
      if (decisions === undefined && /decision/i.test(line)) {
        decisions = level;
      }
    } else if (line === '') {
      flush();
    } else {
      if (LIST_ITEM.test(line)) {
        flush();
      }
      unit.push(index);
    }
    if (decisions !== undefined && line !== '') {
      kept.add(index);
    }
  }
  flush();
  return [...kept].sort((a, b) => a - b).map((index) => index + start);
}

// Match trimmed lines anywhere in the output. Order and repetition do not matter.
export function droppedProtected(input: string, output: string): string[] {
  const kept = new Set(linesOf(output).map((line) => line.trim()));
  return protectedLines(input).filter((line) => !kept.has(line));
}

// The places of the lines in the items of the planner's lists that hold no quotation and no permission.
// An item goes on over nested items and indented paragraphs to the next marker that is not indented
// deeper than the list's first one. Prose after a blank line that is not indented deeper either, or a
// heading, ends the list.
function freeIndexes(task: string): Set<number> {
  const lines = linesOf(task);
  const free = new Set<number>();
  let item: number[] = [];
  const endItem = (): void => {
    if (!holdsPermission(item.map((index) => lines[index]!))) {
      item.forEach((index) => free.add(index));
    }
    item = [];
  };
  let inSection = false;
  let listIndent: number | undefined;
  for (let index = bodyStart(lines); index < lines.length; index += 1) {
    const line = lines[index]!;
    const text = line.trim();
    if (HEADING.test(text)) {
      endItem();
      inSection = PLANNER_LIST.test(text);
      listIndent = undefined;
      continue;
    }
    const marked = LIST_ITEM.test(text);
    if (!inSection || (listIndent === undefined && !marked)) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    listIndent ??= indent;
    if (text !== '' && indent <= listIndent) {
      if (marked) {
        endItem();
      } else if (lines[index - 1]!.trim() === '') {
        endItem();
        inSection = false;
        continue;
      }
    }
    item.push(index);
  }
  endItem();
  return free;
}

// The places of the lines that a targeted revision keeps, in the case of the text's last word.
export function keptIndexes(task: string, lastWord: LastWord): number[] {
  if (lastWord === 'unknown') {
    const lines = linesOf(task);
    const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
    return lines.slice(0, end).map((_line, index) => index).slice(bodyStart(lines));
  }
  const kept = protectedIndexes(task);
  if (lastWord === 'other') {
    return kept;
  }
  const free = freeIndexes(task);
  return kept.filter((index) => !free.has(index));
}

// Whether every line that is kept before still stands among the kept ones after, compared trimmed, in
// the same order and each with a line of its own.
export function staysProtected(before: string, after: string, lastWord: LastWord): boolean {
  const kept = (task: string): string[] => {
    const lines = linesOf(task);
    return keptIndexes(task, lastWord).map((index) => lines[index]!.trim());
  };
  const wanted = kept(before);
  let found = 0;
  for (const line of kept(after)) {
    if (line === wanted[found]) {
      found += 1;
    }
  }
  return found === wanted.length;
}
