// Which lines of a plan a revision keeps. A revision of the whole Task, and a targeted one of a text
// whose last word is not a planner's, keep the decisions sections and whole list items or paragraphs with
// a quotation of at least three characters or a word of approval, waiver or grant. A targeted one keeps
// every line where no planner is known, and in a planner's text the user's decisions, the words of
// approval, waiver or grant and the headings of the decisions sections; the other decisions can change
// there. nothingAdded says for a targeted one that no line came into a protected item or paragraph.
// protectedIndexes reads lines by their form, also in fenced code; planUnits reads a text as Markdown.
import type { LastWord } from './ticket-history.js';

const QUOTATION = /“[^”]{3,}”|"[^"]{3,}"/;
const PERMISSION = /\b(?:approv|waiv|grant)\w*/i;
const HEADING = /^(#{1,6})\s/;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;
const PLANNER_LIST = /^#{1,6}\s+decisions taken without asking:?$/i;

// The words of a refusal for what every revision keeps, and for what stays in a planner's text.
export const PROTECTED_KINDS = 'a decision, a quotation, an approval, a waiver or a grant';
export const PLANNER_KINDS = 'in a planner\'s text: a decision of the user or the owner, an approval, a waiver, a grant or a heading of a decisions section';

// A decision is the user's when it names the person and one of these verbs, or the person's yes. Other
// forms of the verbs say what the product does.
export const DECIDED_WORDS = ['decided', 'said', 'answered', 'wants', 'wanted', 'chose', 'chosen', 'agreed', 'confirmed'] as const;
const PERSON = /\b(?:user|owner)\b/i;
const DECIDED = new RegExp(`\\b(?:${DECIDED_WORDS.join('|')})\\b`, 'i');
// The person's yes is a yes anywhere after "the owner's", with any emphasis around the person, or one
// with "of", "from" or "by" and the person anywhere after it, with up to four words between those two.
// No character is both in a word and between words, so that a long row of dashes takes no longer.
const WHOSE = /\b(?:user|owner)[^\p{L}\p{N}]*['’]s\b/iu;
const YES = /\byes\b/i;
const BY_PERSON = /\b(?:of|from|by)[^\p{L}\p{N}_]+(?:[\p{L}\p{N}_]+[^\p{L}\p{N}_]+){0,4}(?:user|owner)\b/iu;
// The text from the first match on.
const from = (text: string, words: RegExp): string => {
  const at = text.search(words);
  return at < 0 ? '' : text.slice(at);
};
const isUsers = (text: string): boolean => (PERSON.test(text) && DECIDED.test(text)) || YES.test(from(text, WHOSE)) || BY_PERSON.test(from(text, YES));

// In a planner's text a marker or the signs of a heading count alone on their line too, as in Markdown.
const PLANNER_HEADING = /^(#{1,6})(?:\s|$)/;
const MARKER = /^(?:[-*+]|\d+[.)])(?=\s|$)/;
// Right under a line of a paragraph only these begin an item. Another number or an empty marker goes on
// with the paragraph.
const INTERRUPTS = /^(?:[-*+]|1[.)])\s/;
const MARKER_ALONE = /^(?:[-*+]|\d+[.)])$/;
// Under a paragraph these signs make a heading of it: of the first level with "=", of the second with "-".
const UNDERLINE = /^(?:=+|-+)$/;
// The target of a link, which can stand on up to three lines. It is no paragraph, so nothing goes on with it.
const LINK_TARGET = /^\[[^\]]+\]:\s*(?:<[^<>]*>|[^<\s]\S*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?$/;
const LINK_TITLE = /^(?:"[^"]*"|'[^']*'|\([^()]*\))$/;
// Whether a page shows nothing of a line of text: a comment or tags alone, or the target of a link.
export const showsNothing = (text: string): boolean => LINK_TARGET.test(text) || text.replace(/<!--.*?-->|<[^<>]*>/g, '').trim() === '';
// The signs of quotes and the markers of items before the text of a line.
const BEFORE_TEXT = /^(?:[>\s]|(?:[-*+]|\d+[.)])\s)+/;
// A line across the page. It ends a paragraph, and an item unless it is indented as far as its text.
const RULE = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
// The first line of a code block. Its last line has as many of the same signs, or more, and nothing else.
const FENCE = /^(?:`{3,}(?=[^`]*$)|~{3,})/;
// The beginnings of the HTML blocks that go on to a sign of their own, each with that sign.
const HTML_TO_SIGN: ReadonlyArray<readonly [begin: RegExp, end: RegExp]> = [
  [/^<(?:pre|script|style|textarea)(?:[\s>]|$)/i, /<\/(?:pre|script|style|textarea)>/i], [/^<!--/, /-->/], [/^<\?/, /\?>/], [/^<![a-z]/i, />/], [/^<!\[CDATA\[/, /\]\]>/],
];
// The others go on to a blank line. The second kind is any tag that is alone on its line, but not right
// under a line of a paragraph.
const HTML = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i;
const HTML_TAG_ALONE = /^<(?:[a-z][a-z0-9-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?|\/[a-z][a-z0-9-]*\s*)>$/i;

// The kind of the HTML that goes on to a blank line. What it stands in can end it too, so it needs no end.
const TO_BLANK = 'blank';

// A block in which nothing counts by its form: code between two lines of signs, or HTML.
interface Raw {
  kind: string;
  // How many signs a fenced code block begins with: a shorter one can have an end where a longer has none.
  size: number;
  ends: (text: string, indent: number) => boolean;
  // Its end is in its first line.
  atOnce: boolean;
}

function rawAt(text: string, prose: boolean): Raw | undefined {
  const signs = FENCE.exec(text)?.[0];
  if (signs !== undefined) {
    return { kind: signs[0]!, size: signs.length, ends: (line, indent) => indent < 4 && line.startsWith(signs) && line.replaceAll(signs[0]!, '') === '', atOnce: false };
  }
  const end = HTML_TO_SIGN.find(([begin]) => begin.test(text))?.[1];
  if (end !== undefined) {
    return { kind: end.source, size: 1, ends: (line) => end.test(line), atOnce: end.test(text) };
  }
  return HTML.test(text) || (!prose && HTML_TAG_ALONE.test(text)) ? { kind: TO_BLANK, size: 1, ends: (line) => line === '', atOnce: false } : undefined;
}

// The line with spaces for its tabs, with a tab stop at every fourth column.
function withoutTabs(line: string): string {
  let added = 0;
  return line.replace(/\t/g, (_tab, at: number) => {
    const width = 4 - ((at + added) % 4);
    added += width - 1;
    return ' '.repeat(width);
  });
}

// The columns before the text of a line.
export function indentOf(line: string): number {
  const flat = withoutTabs(line);
  return flat.length - flat.trimStart().length;
}

// The column at which the text of a list item begins, in a line without tabs. An empty item has it right
// after its marker, and so has one whose text stands far off.
function textColumn(line: string): number {
  const rest = line.trimStart().replace(MARKER, '');
  const text = rest.trimStart();
  const marker = line.length - rest.length;
  const start = line.length - text.length;
  return text === '' || start > marker + 4 ? marker + 1 : start;
}

// The text without the targets of its links and the underscores of an emphasis, which count as letters at
// a word's edge: [owner](README.md)'s, _agreed_.
const plainWords = (text: string): string => text.replace(/\]\([^()\s]*\)/g, ']').replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, ' ');
// The same without all that stands in a link's brackets or in a tag, and with the apostrophes that are
// written as HTML: [owner][o]'s, <b>owner</b>'s, owner&#39;s. It can lack words, so it only adds to the other.
const withoutMarkup = (words: string): string => words.replace(/\](?:\([^()]*\)|\[[^[\]]*\])/g, ']').replace(/<[^<>]*>/g, '').replace(/&(?:#39|#x27|apos|rsquo);/gi, '\'');

// The level of the heading of the decisions section that goes on or begins at a heading.
const sectionAt = (section: number | undefined, level: number, heading: string): number | undefined =>
  (section !== undefined && level > section ? section : /decision/i.test(heading) ? level : undefined);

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
      decisions = sectionAt(decisions, heading[1]!.length, line);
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

// A list item, a paragraph or a heading of a Task. As in Markdown, an item holds what is indented as far as
// its text, nested items, paragraphs and headings, and the prose that goes on with its last paragraph. A
// heading inside an item is a part of the item and also a unit of its own, which comes before the item's.
// A heading stays in a decisions section and with the word decision in it. A paragraph with a line of signs
// under it is a heading. It also stays where the words of the paragraph would keep it, because the writer
// may have meant a rule.
// A block quote in an item is a part of it. In another one each item, paragraph and heading is a unit as
// it is in the text. No heading in a quote ends a section of the text, and none begins the planner's list.
// A code block, fenced or indented, or an HTML block that stands in no item is a unit too, and nothing in
// it is a heading or an item. One that needs an end and has none is no such block: Markdown takes all below
// it into it, and the user's words there would not be found. Where such indented code begins with the marker
// of an item, it is read as that item, because a list can be indented so far by mistake.
// What stands beside an item in Markdown and still looks like a part of it, because it is indented
// deeper than the marker or stands right under the item, is a unit of its own too, and so is a quote or a
// code block right under a paragraph. But where the user decided in the one or the other, or a word of
// approval, waiver or grant is there, all of it is one unit.
export interface PlanUnit {
  // The places of its lines that are not blank. A line with nothing but the sign of a quote is among them
  // only when the quote stands in an item.
  lines: number[];
  // The places in it at which something begins that stands beside its item or paragraph, with the form of
  // that. A rule and a heading have none.
  beside: ReadonlyMap<number, Form | undefined>;
  // What it begins with.
  form: Form;
  // It stands in a decisions section, or it is an item with the heading of one, or a heading that stays.
  decision: boolean;
  // Those of its lines that stand in a decisions section which begins above them.
  within: readonly number[];
  // The number of the planner's list that it is an item of. It can have more beside that item.
  list: number | undefined;
  // It stays word for word in a planner's text. In every text nothingAdded keeps other lines out of it,
  // unless it is a heading.
  fixed: boolean;
}

// An HTML block is code.
type Form = 'item' | 'text' | 'code' | 'heading';

// An item as Markdown reads it, or a paragraph, a code block, a heading or a rule that stands in no item.
interface Block {
  lines: number[];
  // The columns before its first line.
  indent: number;
  decision: boolean;
  // It stands in a decisions section which begins above it.
  within: boolean;
  // What ended the decisions section above it may be no heading.
  doubtful: boolean;
  // The planner's list that it is an item of.
  list: number | undefined;
  // A rule has none, because it is no unit, and a heading has none, because headingOf gets it.
  form: Form | undefined;
  // Of an item, the last sign of its marker, the column of its text, whether nothing stands beside the
  // marker, and the reader of what is in it.
  item?: { kind: string; content: number; alone: boolean; body: Reader };
}

// A text as it is read in Markdown.
export interface PlannerText {
  units: PlanUnit[];
  // The places of the lines that Markdown takes into a block without its end, from its first line on, each
  // with the kind of the outermost one. The units read these lines by their form.
  swallowed: ReadonlyMap<number, string>;
}

export const planUnits = (lines: readonly string[]): PlanUnit[] => readPlannerText(lines).units;

export function readPlannerText(lines: readonly string[]): PlannerText {
  const units: PlanUnit[] = [];
  const swallowed = new Map<number, string>();
  const text = reader({ lines, depth: 0, decisions: false, doubtful: false, item: false, swallowed }, (own, stays, within) => {
    units.push({ lines: own, beside: new Map(), form: 'heading', decision: stays, within: within ? own : [], list: undefined, fixed: stays });
  }, (blocks) => {
    const all = blocks.flatMap((one) => one.lines);
    const decision = blocks.some((one) => one.decision);
    const withinOf = (some: readonly Block[]): number[] => some.flatMap((one) => (one.within ? one.lines : []));
    if (staysByWords(lines, all, decision || blocks.some((one) => one.doubtful))) {
      units.push({ lines: all, beside: new Map(blocks.slice(1).map((one) => [one.lines[0]!, one.form])), form: blocks[0]!.form ?? 'text', decision, within: withinOf(blocks), list: blocks[0]!.list, fixed: true });
    } else {
      units.push(...blocks.flatMap((one) => (one.form === undefined ? [] : [{ lines: one.lines, beside: new Map<number, Form>(), form: one.form, decision: one.decision, within: withinOf([one]), list: one.list, fixed: false }])));
    }
  });
  for (let index = bodyStart(lines); index < lines.length; index += 1) {
    // In Markdown only a space and a tab stand apart from the text of a line.
    text.read(index, withoutTabs(lines[index]!.replace(/[^\S \t]/g, '·')));
  }
  text.end();
  return { units, swallowed };
}

// Whether the words of these lines keep them, in a decision or elsewhere.
function staysByWords(lines: readonly string[], own: readonly number[], decision: boolean): boolean {
  const words = plainWords(own.map((index) => lines[index]!.trim()).join('\n'));
  return PERMISSION.test(words) || (decision && (isUsers(words) || isUsers(withoutMarkup(words))));
}

interface Reader {
  // The next line, without tabs and without what stands before it in a quote or an item.
  read: (index: number, line: string) => void;
  // The next line goes on with the paragraph that the last one is in.
  goOn: (index: number) => void;
  end: () => void;
  // Whether the last line is in a paragraph.
  inProse: () => boolean;
}

// Deeper than this, what begins in items and quotes is read as text.
const MAX_DEPTH = 50;
const TEXT: Reader = { read: () => undefined, goOn: () => undefined, end: () => undefined, inProse: () => true };

// Where a reader reads: in which text, in how many quotes and items, whether they stand in a decisions
// section or in one that may go on, and whether an item is among them. The depth of the text itself is 0.
// swallowed gets the lines of each block without its end.
interface Around { lines: readonly string[]; depth: number; decisions: boolean; doubtful: boolean; item: boolean; swallowed: Map<number, string> }

// Reads the text, or what is in a block quote or an item in it. headingOf gets the lines of each heading
// and whether it stays and is within a decisions section. unitOf gets a paragraph, an item or a code block,
// with what looks like a part of it.
function reader(around: Around, headingOf: (own: number[], stays: boolean, within: boolean) => void, unitOf: (blocks: Block[]) => void): Reader {
  // The level of the heading of the decisions section.
  let section: number | undefined;
  // In a block without its end a line of code such as "# build" can look like a heading that ends the
  // section. So the user's words below it stay as in the section, but the other lines there are free.
  let doubtful = around.doubtful;
  let list: 'none' | 'awaited' | 'open' = 'none';
  let lists = 0;
  // What unitOf gets next.
  let blocks: Block[] = [];
  // The last block, unless a heading, a quote, a fenced code block or HTML beside it ended it, and whether
  // the line above is in a paragraph. For an item its own reader says that.
  let block: Block | undefined;
  let paragraph = false;
  // Whether the line above is not blank.
  let under = false;
  // The quote that the line above is in.
  let quote: Reader | undefined;
  // The fenced code block or the HTML that the line above is in: its lines so far, what under was above it,
  // and what adds it once its end is there.
  let raw: Raw & { lines: Array<[index: number, line: string]>; under: boolean; add: () => void } | undefined;
  // For each kind of them the size of the smallest one that has no end. No other of that size or a
  // greater one begins.
  const endless = new Map<string, number>();
  // Whether the last block is nothing but the target of a link.
  const isTarget = (): boolean => block !== undefined && block.lines.length <= 3 && LINK_TARGET.test(block.lines.map((at) => around.lines[at]!.replace(BEFORE_TEXT, '').trim()).join(' '));
  const inProse = (): boolean => raw === undefined && ((quote ?? block?.item?.body)?.inProse() ?? (paragraph && !isTarget()));
  const close = (): void => {
    blocks.forEach((one) => one.item?.body.end());
    if (blocks.length > 0) {
      unitOf(blocks);
    }
    blocks = [];
    block = undefined;
  };
  const endRaw = (): void => {
    under = raw!.under;
    raw!.add();
    raw = undefined;
  };
  // A line that goes on with the last block, whatever stands in it, and with the paragraph in its item.
  const goOnHere = (index: number): void => {
    block!.lines.push(index);
    block!.item?.body.goOn(index);
  };
  // Whether so many columns are deeper than the marker of the item that is there.
  const isDeeper = (indent: number): boolean => blocks[0]?.item !== undefined && indent > blocks[0].indent;
  // A heading of these lines. With more than one the last is the line of signs.
  const addHeading = (own: number[], level: number, text: string, indent: number): void => {
    const deeper = isDeeper(indent);
    if (!deeper) {
      close();
    }
    const before = around.decisions || section !== undefined;
    const within = around.decisions || (section !== undefined && level > section);
    const swallowed = around.swallowed.has(own[0]!);
    doubtful ||= swallowed && before && !within;
    section = sectionAt(section, level, text);
    list = around.depth === 0 && PLANNER_LIST.test(text) ? 'awaited' : 'none';
    const decision = around.decisions || section !== undefined;
    headingOf(own, decision || ((own.length > 1 || swallowed) && staysByWords(around.lines, own, before || doubtful)), within);
    if (deeper) {
      blocks.push({ lines: own, indent, decision, within, doubtful, list: undefined, form: undefined });
    }
    block = undefined;
    paragraph = false;
  };
  const readLine = (index: number, line: string): void => {
    const text = line.trim();
    const indent = indentOf(line);
    if (raw !== undefined) {
      raw.lines.push([index, line]);
      if (raw.ends(text, indent)) {
        endRaw();
      }
      return;
    }
    if (quote !== undefined) {
      if (indent < 4 && text.startsWith('>')) {
        quote.read(index, unquoted(line));
        return;
      }
      // Prose goes on with the paragraph of the quote without the sign.
      if (text !== '' && quote.inProse() && (indent >= 4 || (![MARKER, PLANNER_HEADING, RULE].some((other) => other.test(text)) && rawAt(text, true) === undefined))) {
        quote.goOn(index);
        return;
      }
      quote.end();
      quote = undefined;
    }
    if (text === '') {
      paragraph = false;
      if (block?.item !== undefined) {
        block.item.body.read(index, '');
        // Below a blank line nothing is in an item that is empty so far.
        block.item.content = block.item.alone && block.lines.length === 1 ? Infinity : block.item.content;
      }
      return;
    }
    if (block?.item !== undefined && indent >= block.item.content) {
      block.lines.push(index);
      block.item.body.read(index, line.slice(block.item.content));
      return;
    }
    const outer = blocks[0]?.item;
    const edge = block?.item === undefined ? 0 : block.indent;
    // An item whose marker is four columns in is code in Markdown. It is read as an item by its form, but
    // a line that is less than four columns in does not go on with it.
    // The title of a link's target can stand under it.
    const titled = quote === undefined && block?.form === 'text' && paragraph && block.lines.length < 3 && LINK_TITLE.test(text) && isTarget();
    const prose = titled || (inProse() && !(indent < 4 && edge >= 4));
    // Under a paragraph or indented code, a line that is four columns in goes on with it, whatever its
    // signs. Under an item that is so far in too, it can be the next item.
    if (indent >= 4 && ((prose && indent > edge) || block?.form === 'code')) {
      goOnHere(index);
      return;
    }
    const decisions = around.decisions || section !== undefined;
    const inner = { ...around, depth: around.depth + 1, decisions, doubtful };
    // Whatever stands beside the items of the planner's list and is no item ends it.
    const endList = (): void => {
      list = list === 'open' ? 'none' : list;
    };
    // Begins a quote, a fenced code block or HTML, and says whether it looks like a part of what is above it.
    const startBeside = (): boolean => {
      const looksInside = outer === undefined ? prose : isDeeper(indent) || under;
      if (!looksInside) {
        close();
      }
      endList();
      block = undefined;
      paragraph = false;
      return looksInside;
    };
    // Four columns in, no signs begin a quote, a fenced code block, HTML, a heading or a rule. The line is
    // code, an item by its form, or goes on with what is above it.
    const near = indent < 4;
    if (near && text.startsWith('>') && inner.depth <= MAX_DEPTH) {
      quote = reader(inner, headingOf, startBeside() ? (more) => void blocks.push(...more) : unitOf);
      quote.read(index, unquoted(line));
      return;
    }
    const begun = near ? rawAt(text, prose) : undefined;
    if (begun !== undefined && begun.size < (endless.get(begun.kind) ?? Infinity)) {
      const own: Array<[number, string]> = [[index, line]];
      raw = { ...begun, lines: own, under, add: () => {
        startBeside();
        blocks.push({ lines: own.filter(([, one]) => one.trim() !== '').map(([at]) => at), indent, decision: decisions, within: decisions, doubtful, list: undefined, form: 'code' });
      } };
      if (begun.atOnce) {
        endRaw();
      }
      return;
    }
    const heading = near ? PLANNER_HEADING.exec(text) : null;
    if (heading !== null) {
      addHeading([index], heading[1]!.length, text, indent);
      return;
    }
    const inParagraph = prose && block?.item === undefined;
    if (inParagraph && UNDERLINE.test(text)) {
      // The paragraph is the last block.
      const { lines: own, indent: first } = block!;
      blocks.pop();
      const level = text.startsWith('=') ? 1 : 2;
      addHeading([...own, index], level, ['#'.repeat(level), ...own.map((at) => around.lines[at]!.trim())].join(' '), first);
      return;
    }
    const code = !near && !prose && (around.item || !MARKER.test(text));
    const rule = near && RULE.test(text);
    const marked = !rule && !code && (inParagraph ? INTERRUPTS : MARKER).test(text);
    if (prose && block !== undefined && !marked && !rule) {
      goOnHere(index);
      return;
    }
    const kind = MARKER.exec(text)?.[0].at(-1) ?? '';
    // An item of the same kind that is not nested is the next one of the list.
    const looksInside = outer !== undefined && (marked
      ? list !== 'awaited' && isDeeper(indent) && (indent >= outer.content || kind !== outer.kind)
      : isDeeper(indent) || under);
    if (!looksInside) {
      close();
    }
    if (!marked) {
      endList();
    } else if (list === 'awaited') {
      list = 'open';
      lists += 1;
    }
    const opened: Block = { lines: [index], indent, decision: decisions, within: decisions, doubtful, list: marked && list === 'open' ? lists : undefined, form: rule ? undefined : marked ? 'item' : code ? 'code' : 'text' };
    if (marked) {
      const headingIn = (own: number[], stays: boolean, within: boolean): void => {
        opened.decision ||= stays;
        headingOf(own, stays, within);
      };
      const content = textColumn(line);
      const body = inner.depth <= MAX_DEPTH ? reader({ ...inner, item: true }, headingIn, () => undefined) : TEXT;
      opened.item = { kind, content, alone: MARKER_ALONE.test(text), body };
      body.read(index, line.slice(content));
    }
    blocks.push(opened);
    block = opened;
    paragraph = !rule && !code;
  };
  const read = (index: number, line: string): void => {
    readLine(index, line);
    under = line.trim() !== '';
  };
  return {
    read,
    goOn: (index) => {
      if (quote !== undefined) {
        quote.goOn(index);
      } else {
        goOnHere(index);
      }
      under = true;
    },
    end: () => {
      while (raw !== undefined) {
        const { kind, size, lines, under: before } = raw;
        if (kind === TO_BLANK) {
          endRaw();
          break;
        }
        raw = undefined;
        endless.set(kind, size);
        under = before;
        lines.filter(([index]) => !around.swallowed.has(index)).forEach(([index]) => around.swallowed.set(index, kind));
        lines.forEach(([index, line]) => read(index, line));
      }
      quote?.end();
      close();
    },
    inProse,
  };
}

// A line of a block quote without the sign of the quote.
const unquoted = (line: string): string => line.trimStart().replace(/^> ?/, '');

// A decision that changes only with a word on what is decided instead.
export const isOpenDecision = (unit: PlanUnit): boolean => unit.decision && !unit.fixed && unit.list === undefined;

// The cells of the table that commonPlaces may fill: 32 MB.
const MAX_CELLS = 4_000_000;

interface OldLine { place: number; text: string; fixed: boolean }

// The places of the old lines that also stand among the new ones in the same order: the most of them,
// and the fixed ones before all others. Undefined when too many lines moved to compare them.
export function commonPlaces(old: readonly OldLine[], fresh: readonly string[]): Set<number> | undefined {
  const [oldTexts, freshTexts] = [new Set(old.map((line) => line.text)), new Set(fresh)];
  let left = old.filter((line) => freshTexts.has(line.text));
  let right = fresh.filter((text) => oldTexts.has(text));
  // Equal lines at both ends need no table, unless a fixed line elsewhere has the text of one that is not.
  const fixedTexts = new Set(old.filter((line) => line.fixed).map((line) => line.text));
  const same = (line: OldLine | undefined, text: string | undefined): boolean => line !== undefined && line.text === text && (line.fixed || !fixedTexts.has(line.text));
  let head = 0;
  while (same(left[head], right[head])) {
    head += 1;
  }
  let tail = 0;
  while (tail < Math.min(left.length, right.length) - head && same(left[left.length - 1 - tail], right[right.length - 1 - tail])) {
    tail += 1;
  }
  const common = new Set([...left.slice(0, head), ...left.slice(left.length - tail)].map((line) => line.place));
  left = left.slice(head, left.length - tail);
  right = right.slice(head, right.length - tail);
  const width = right.length + 1;
  if ((left.length + 1) * width > MAX_CELLS) {
    return undefined;
  }
  // A cell holds the greatest weight that the lines from its two places on can have in common.
  const best = new Float64Array((left.length + 1) * width);
  const cell = (index: number, at: number): number => best[index * width + at]!;
  const taken = (index: number, at: number): number => (left[index]!.text === right[at] ? (left[index]!.fixed ? left.length + 1 : 1) + cell(index + 1, at + 1) : 0);
  for (let index = left.length - 1; index >= 0; index -= 1) {
    for (let at = right.length - 1; at >= 0; at -= 1) {
      best[index * width + at] = Math.max(taken(index, at), cell(index + 1, at), cell(index, at + 1));
    }
  }
  for (let index = 0, at = 0; index < left.length && at < right.length;) {
    if (left[index]!.text === right[at] && taken(index, at) === cell(index, at)) {
      common.add(left[index]!.place);
      index += 1;
      at += 1;
    } else if (cell(index + 1, at) === cell(index, at)) {
      index += 1;
    } else {
      at += 1;
    }
  }
  return common;
}

// A line after the edits.
export interface RevisedLine {
  text: string;
  // Its place before the edits. Fresh text has none.
  from?: number;
  // Of fresh text, the decision that its edit corrects.
  corrects?: PlanUnit;
}

// Whether the units of a planner's text that may not change without a word on it still stand after the
// edits, except for the corrected ones. No line of signs made a heading of the text of a decision or of a
// fixed unit. What stood within a decisions section still does. Each unit stands as one, in no item that
// begins above it and with no line of another decision, of another fixed unit or of the correction of one.
// An item still begins with its own marker, prose became no code, and a heading has the same lines. None of
// their lines came into a block without its end, or into one of another kind than before. A fixed unit is
// still fixed, with no line between its own, and what is in its item and what is beside it stay so. A
// decision still counts as one, and it became no item of the planner's list.
export function unitsStand({ units, swallowed }: PlannerText,corrected: ReadonlySet<PlanUnit>, after: readonly RevisedLine[]): boolean {
  const places = new Map(after.map((line, place) => [line.from, place] as const));
  const unitsAt = new Map<number, PlanUnit[]>();
  // The place at which the item or paragraph of a line begins.
  const beginsAt = new Map<number, number>();
  const { units: fresh, swallowed: swallowedNow } = readPlannerText(after.map((line) => line.text));
  for (const unit of fresh) {
    let begin = unit.lines[0]!;
    for (const place of unit.lines) {
      begin = unit.beside.has(place) ? place : begin;
      beginsAt.set(place, begin);
      unitsAt.set(place, [...(unitsAt.get(place) ?? []), unit]);
    }
  }
  // Whose words a line holds. A heading inside an item is the item's, which comes after it in units.
  const owners = new Map(units.filter((unit) => unit.decision || unit.fixed).flatMap((unit) => unit.lines.map((index) => [index, unit] as const)));
  const ownerOf = ({ from: index, corrects }: RevisedLine): PlanUnit | undefined => corrects ?? (index === undefined ? undefined : owners.get(index));
  const headings = new Set(units.filter((unit) => unit.form === 'heading').map((unit) => unit.lines.join()));
  if (fresh.some(({ form, lines }) => form === 'heading' && lines.length > 1 && !headings.has(lines.map((place) => after[place]!.from).join()) && lines.some((place) => ownerOf(after[place]!) !== undefined))) {
    return false;
  }
  const within = new Set(fresh.flatMap((unit) => unit.within));
  return units.filter((unit) => (unit.fixed || isOpenDecision(unit)) && !corrected.has(unit)).every((unit) => {
    const own = unit.lines.map((index) => places.get(index) ?? -1);
    const owner = owners.get(unit.lines[0]!);
    const notSwallowed = own.every((place, index) => [undefined, swallowed.get(unit.lines[index]!)].includes(swallowedNow.get(place)));
    return notSwallowed && unit.within.every((index) => within.has(places.get(index) ?? -1)) && (unitsAt.get(own[0]!) ?? []).some((now) => {
      const begin = now.lines.indexOf(own[0]!);
      const whole = unit.fixed
        ? own.every((place, index) => now.lines[begin + index] === place && (index === 0 || now.beside.has(place) === unit.beside.has(unit.lines[index]!)))
        : own.every((place) => beginsAt.get(place) === beginsAt.get(own[0]!));
      // The form of what its first line stands in there.
      const start = beginsAt.get(own[0]!)!;
      const form = now.beside.has(start) ? now.beside.get(start) : now.form;
      const inOther = form !== unit.form || (unit.form !== 'text' && begin > 0);
      const mixed = now.lines.some((place) => ![undefined, owner].includes(ownerOf(after[place]!)));
      return whole && !inOther && !mixed && (now.fixed || !unit.fixed) && (!unit.decision || (now.decision && (unit.list !== undefined || now.list === undefined)));
    });
  });
}

// Whether no protected item or paragraph holds a line after the edits that it did not hold before, be it
// fresh or from elsewhere in the Task. Protected are the fixed units, and where the last word is not a
// planner's or no planner is known the decisions too; headings are not. A line counts by its place before
// the edits, so a copy of a line of the unit is fresh, and a blank line counts for nothing. Each unit after
// the edits with a line of a protected one counts, also a heading that was made of it.
export function nothingAdded({ units }: PlannerText, lastWord: LastWord, after: readonly RevisedLine[]): boolean {
  const owners = new Map(units.filter((unit) => unit.form !== 'heading' && (unit.fixed || (unit.decision && lastWord !== 'planner'))).flatMap((unit) => unit.lines.map((index) => [index, unit] as const)));
  const ownerOf = ({ from: index }: RevisedLine): PlanUnit | undefined => (index === undefined ? undefined : owners.get(index));
  return planUnits(after.map((line) => line.text)).every((unit) => new Set(unit.lines.map((place) => ownerOf(after[place]!))).size === 1);
}

// The places of the lines that a targeted revision keeps, in the case of the text's last word. In a
// planner's text these are the lines that stay word for word.
export function keptIndexes(task: string, lastWord: LastWord): number[] {
  const lines = linesOf(task);
  if (lastWord === 'unknown') {
    const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
    return lines.slice(0, end).map((_line, index) => index).slice(bodyStart(lines));
  }
  // A heading inside a fixed item can be in two units.
  return lastWord === 'other' ? protectedIndexes(task) : [...new Set(planUnits(lines).filter((unit) => unit.fixed).flatMap((unit) => unit.lines))].sort((a, b) => a - b);
}

// Whether every line that is kept before still stands among the kept ones after, compared trimmed, in
// the same order and each with a line of its own. For a planner's text unitsStand judges instead.
export function staysProtected(before: string, after: string, lastWord: Exclude<LastWord, 'planner'>): boolean {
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
