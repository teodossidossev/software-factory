// One value of a workspace's workflow file changed in its text: a step's model, effort, switch or what
// becomes of its findings, one of the plan check's or one of the plan revision's. Only that value's
// line changes, with the keys above it that it is the first or the last to need: the rest of the text
// stays byte for byte, its comments, its order and its line ends too. A function of the text alone;
// the text is not checked as a workflow here, nor whether the value fits its place
// (src/workflow-overlay.ts does that with the result).
//
// The places come from the parsed document, the changes are made in the text: the value replaced
// with its quotes, a missing key added after the last entry of the block it belongs to (a block of
// the first level at the end of the file), a value given back by removing its line and then each key
// above it that has nothing left. A comment at the end of a removed line stays as a line of its own.
// The result is parsed again, and refused unless this value is all that differs. What cannot be
// changed this way is refused with a sentence for the person, a line in it counted from one.
//
// A whole step that the file adds is added and removed the same way: addWorkflowStep puts its entry
// first in insert_after, removeWorkflowStep takes its lines out, from the dash to the last value. The
// comments between those lines go along; one above or below them stays.
//
// workflowPlaces says of each line of such a text which key it belongs to.
import { isDeepStrictEqual } from 'node:util';
import { type CST, isAlias, isMap, isScalar, isSeq, LineCounter, type Node, type Pair, parseDocument, Parser, type YAMLMap, type YAMLSeq } from 'yaml';
import type { Path } from './workflow-graph.js';
import { ID_PATTERN, MODEL_PATTERN } from './workflow-schema.js';

// Where such a value stands: steps.<step>.model, .effort, .enabled or .findings,
// planning.task_check.enabled or .executor, planning.task_check.<claude|codex>.model or .effort,
// planning.plan_revision.model, .effort, .enabled or .rounds.
export const WORKFLOW_VALUE_PATTERN = new RegExp(
  `^(?:steps\\.${ID_PATTERN.source.slice(1, -1)}\\.(?:model|effort|enabled|findings)|planning\\.(?:task_check\\.(?:enabled|executor|(?:claude|codex)\\.(?:model|effort))|plan_revision\\.(?:model|effort|enabled|rounds)))$`,
);
// Such a value: a name or a word, a number, on (true) or off (false).
export type WorkflowValue = string | number | boolean;
// A step to add: the step it comes right after, its ID and the one skill that Claude reads the change by.
export type WorkflowNewStep = { after: string; id: string; skill: string };
// The text changed, or the sentence that says why not.
export type WorkflowEdit = { content: string } | { refused: string };

const IN_YAML = 'Change it in the YAML:';
const CANNOT = `${IN_YAML} this value cannot be changed alone here.`;
const CANNOT_STEP = `${IN_YAML} this step cannot be changed alone here.`;
const MODEL_NAME = 'A model\'s name starts with a letter or a digit, has only letters, digits and . _ : / -, and may end in one part in square brackets.';

// A refusal's sentence on its way out of the walk.
class Refused extends Error {}

type Entry = { map: YAMLMap; pair: Pair; item: CST.CollectionItem };
type Json = { [key: string]: unknown };

const isMapping = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const lineStart = (text: string, offset: number): number => text.lastIndexOf('\n', offset - 1) + 1 || (text.charCodeAt(0) === 0xfeff ? 1 : 0);
// The start of the line after the one an offset is in, or the text's end; the offset itself where a
// line starts there already (a block text ends with its last line break).
function nextLine(text: string, offset: number): number {
  if (offset > 0 && text[offset - 1] === '\n') {
    return offset;
  }
  const end = text.indexOf('\n', offset);
  return end === -1 ? text.length : end + 1;
}

// A value as YAML reads it back: a number, true and false as such; a word plain, or in quotes where
// the plain form is something else.
function written(value: WorkflowValue): string {
  if (typeof value !== 'string') {
    return String(value);
  }
  const plain = parseDocument(`- ${value}`);
  try {
    return plain.errors.length === 0 && isDeepStrictEqual(plain.toJS(), [value]) ? value : JSON.stringify(value);
  } catch { // "*name": an alias that names nothing
    return JSON.stringify(value);
  }
}

// What an edit gives: its text, or the sentence it was refused with.
function edited(edit: () => string): WorkflowEdit {
  try {
    return { content: edit() };
  } catch (error) {
    if (error instanceof Refused) {
      return { refused: error.message };
    }
    throw error;
  }
}

// The text with one value changed (null: given back), or the sentence that says why not.
export function changeWorkflowText(content: string, at: string, value: WorkflowValue | null): WorkflowEdit {
  if (!WORKFLOW_VALUE_PATTERN.test(at)) {
    return { refused: CANNOT };
  }
  if (value !== null && at.endsWith('.model') && !(typeof value === 'string' && MODEL_PATTERN.test(value))) {
    return { refused: MODEL_NAME };
  }
  return edited(() => change(content, at, value));
}

// The text with a step added by which Claude reads the change: the first entry of insert_after, or that
// block at the end of the file. A text without any key takes it too.
export const addWorkflowStep = (content: string, step: WorkflowNewStep): WorkflowEdit => edited(() => withStep(content, step));

// The text without the step that it adds under this ID, and without insert_after where nothing else is in
// it. Whether the entry is a step of the job, a message after the merge or a step with the plan check the
// text alone does not say: src/workflow-overlay.ts refuses the last two (insertedAs).
export const removeWorkflowStep = (content: string, id: string): WorkflowEdit => edited(() => withoutStep(content, id));

// The document of a text and its value; the parser's defaults are what the loader reads with
// (src/workflow-source.ts parseSource). An error is refused with its line.
function parsed(text: string): { contents: Node | null; value: unknown; line: (offset: number) => number } {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, keepSourceTokens: true });
  const line = (offset: number): number => lines.linePos(offset).line;
  const error = [...doc.errors, ...doc.warnings.filter((warning) => warning.code !== 'TAG_RESOLVE_FAILED')][0];
  if (error !== undefined) {
    throw new Refused(`${IN_YAML} the file has an error on line ${line(error.pos[0])}.`);
  }
  try {
    return { contents: doc.contents, value: doc.toJS(), line };
  } catch { // an alias that names nothing: the loader refuses the file
    throw new Refused(CANNOT);
  }
}

// The tokens before a text's first node: where its anchor or tag stands.
const rootProps = (text: string): CST.SourceToken[] => [...new Parser().parse(text)].find((token) => token.type === 'document')?.start ?? [];

function change(text: string, at: string, value: WorkflowValue | null): string {
  const { contents, value: before, line } = parsed(text);
  const path = pathOf(before, at);
  const way: Entry[] = [];
  let node: unknown = contents;
  // The tokens before the node: where its anchor or tag stands.
  let props = rootProps(text);
  for (const [depth, key] of path.entries()) {
    if (value === null && !isAlias(node) && !has(before, path)) {
      return text;
    }
    plainly(node, props, line);
    if (isSeq(node) && typeof key === 'number') {
      props = (node.srcToken as CST.BlockSequence).items[key]?.start ?? [];
      node = node.items[key];
      continue;
    }
    const above = way.at(-1);
    if (isEmpty(node) && above !== undefined) {
      const inner = column(text, above.pair) + unit(text, way);
      return checked(added(text, nextLine(text, colon(above) + 1), inner, unit(text, way), path.slice(depth), value!), before, path, value);
    }
    if (!isMap(node)) {
      throw new Refused(CANNOT);
    }
    const map = node as YAMLMap;
    const pair = map.items.find((item) => isScalar(item.key) && item.key.value === key);
    if (pair === undefined) {
      const last = map.items.at(-1);
      if (last === undefined) {
        throw new Refused(CANNOT);
      }
      const place = depth === 0 ? endOfBlocks(text, nextLine(text, endOf(last))) : nextLine(text, endOf(last));
      return checked(added(text, place, column(text, last), unit(text, way, map), path.slice(depth), value!), before, path, value);
    }
    const item = pair.srcToken as CST.CollectionItem;
    if (item.start.some((token) => token.type === 'explicit-key-ind')) {
      throw new Refused(CANNOT);
    }
    plainly(pair.key, item.start, line);
    way.push({ map, pair, item });
    props = item.sep ?? [];
    node = pair.value;
  }
  plainly(node, props, line);
  if (!isScalar(node)) {
    throw new Refused(CANNOT);
  }
  const [start, end] = node.range!;
  if (node.srcToken?.type === 'block-scalar' || text.slice(start, end).includes('\n')) {
    throw new Refused(`${IN_YAML} the value on line ${line(start)} stands on several lines.`);
  }
  const entry = way.at(-1)!;
  if (value === null) {
    return checked(removed(text, way, start, end), before, path, null);
  }
  const after = colon(entry) + 1;
  const next = isEmpty(node) ? `${text.slice(0, after)} ${written(value)}${text.slice(after)}` : `${text.slice(0, start)}${written(value)}${text.slice(end)}`;
  return checked(next, before, path, value);
}

// The entries of insert_after, and the numbers of those that add a step under this ID.
const insertsOf = (root: unknown): unknown[] => (isMapping(root) && Array.isArray(root.insert_after) ? (root.insert_after as unknown[]) : []);
const insertsAs = (root: unknown, id: string | undefined): number[] =>
  insertsOf(root).flatMap((insert, index) => (isMapping(insert) && isMapping(insert.step) && insert.step.id === id ? [index] : []));

// What the entry of insert_after with this ID says of its place, of a text that removeWorkflowStep takes it
// out of: the name in after, and the step's action. later: the IDs of the steps that the entries below it
// add, which the workflow does not have yet when this entry gets its place.
export function insertedAs(content: string, id: string): { after: string; step: { id: string; action: string }; later: string[] } {
  const { value } = parsed(content);
  const inserts = insertsOf(value);
  const index = insertsAs(value, id)[0]!;
  const { after, step } = inserts[index] as { after: unknown; step: Json };
  const later = inserts.slice(index + 1).flatMap((insert) => (isMapping(insert) && isMapping(insert.step) ? [String(insert.step.id)] : []));
  return { after: String(after), step: { id, action: String(step.action) }, later };
}

// The key insert_after of a text's first level with its value, null where the text has none; refused
// where the text, that key or its value is written in a way that no entry can be put in or taken out of
// line by line. An empty text has none either.
function insertsIn(text: string, contents: Node | null): Entry | null {
  if (contents === null || (isEmpty(contents) && isPlain(contents, rootProps(text)))) {
    return null;
  }
  if (!isMap(contents) || !isPlain(contents, rootProps(text))) {
    throw new Refused(CANNOT_STEP);
  }
  const map = contents as YAMLMap;
  const pair = map.items.find((item) => isScalar(item.key) && item.key.value === 'insert_after');
  if (pair === undefined) {
    return null;
  }
  const item = pair.srcToken as CST.CollectionItem;
  if (item.start.some((token) => token.type === 'explicit-key-ind') || !isPlain(pair.key, item.start) || !isPlain(pair.value, item.sep ?? []) || !(isSeq(pair.value) || isEmpty(pair.value))) {
    throw new Refused(CANNOT_STEP);
  }
  return { map, pair, item };
}

// The place of an entry's dash.
const dashOf = (list: YAMLSeq, index: number): number => (list.srcToken as CST.BlockSequence).items[index]!.start.find((token) => token.type === 'seq-item-ind')!.offset;

function withStep(text: string, { after, id, skill }: WorkflowNewStep): string {
  const { contents, value: before } = parsed(text);
  const found = insertsIn(text, contents);
  const root = isMap(contents) ? contents as YAMLMap : undefined;
  const last = root?.items.at(-1);
  // The columns of the block's key, of the dash and of the keys after it, and how far the step's own are
  // indented from there: an entry that is there shows them.
  const list = found !== null && isSeq(found.pair.value) ? found.pair.value : null;
  const first = list?.items[0];
  const entry = isMap(first) && first.srcToken?.type !== 'flow-collection' && first.items.length > 0 ? first as YAMLMap : undefined;
  const step = unit(text, found === null ? [] : [found], entry ?? root);
  const key = found !== null ? column(text, found.pair) : last === undefined ? 0 : column(text, last);
  const dash = list === null ? key + step : columnAt(text, dashOf(list, 0));
  const inner = entry === undefined ? dash + 2 : column(text, entry.items[0]!);
  const field = ' '.repeat(inner + step);
  const lines = [
    `${' '.repeat(dash)}-${' '.repeat(Math.max(1, inner - dash - 1))}after: ${written(after)}`, `${' '.repeat(inner)}step:`,
    `${field}id: ${written(id)}`, `${field}executor: claude`, `${field}action: skill`, `${field}skills: [${written(skill)}]`, `${field}optional: true`,
  ];
  // Right after the key's line, so that a comment above the entry that was the first stays with it.
  const next = found !== null ? withLines(text, nextLine(text, colon(found) + 1), lines)
    : withLines(text, endOfBlocks(text, last === undefined ? 0 : nextLine(text, endOf(last))), [`${' '.repeat(key)}insert_after:`, ...lines]);
  const added = { after, step: { id, executor: 'claude', action: 'skill', skills: [skill], optional: true } };
  return checkedStep(next, { ...(isMapping(before) ? before : {}), insert_after: [added, ...insertsOf(before)] });
}

function withoutStep(text: string, id: string): string {
  const { contents, value: before } = parsed(text);
  const found = insertsIn(text, contents);
  const [index, ...others] = insertsAs(before, id);
  if (found === null || index === undefined || others.length > 0) {
    throw new Refused(CANNOT_STEP);
  }
  const list = found.pair.value as YAMLSeq;
  const entry = list.items[index] as Node;
  const dash = dashOf(list, index);
  const from = lineStart(text, dash);
  const step = !isMap(entry) || !isPlain(entry, (list.srcToken as CST.BlockSequence).items[index]!.start) ? undefined
    : (entry as YAMLMap).items.find((item) => isScalar(item.key) && item.key.value === 'step');
  if (step === undefined || !isPlain(step.value, (step.srcToken as CST.CollectionItem).sep ?? []) || text.slice(from, dash).trim() !== '') {
    throw new Refused(CANNOT_STEP);
  }
  const left = insertsOf(before).filter((_, at) => at !== index);
  const { insert_after: _all, ...rest } = before as Json;
  const next = cut(text, from, nextLine(text, endOf(entry)));
  return checkedStep(left.length > 0 ? next : withoutLine(next, (found.pair.key as Node).range![0], colon(found) + 1), left.length > 0 ? { ...rest, insert_after: left } : rest);
}

// The changed text, once it parses to what is expected of it; one without any key left says nothing.
function checkedStep(text: string, expected: Json): string {
  let after: unknown;
  try {
    after = parsed(text).value;
  } catch (error) {
    throw error instanceof Refused ? new Refused(CANNOT_STEP) : error;
  }
  if (!isDeepStrictEqual(after ?? {}, expected)) {
    throw new Refused(CANNOT_STEP);
  }
  return text;
}

// The value's place in the file: a step the file adds is in its entry of insert_after, every other
// one under steps.
function pathOf(root: unknown, at: string): Path {
  const keys = at.split('.');
  const own = keys[0] !== 'steps' ? [] : insertsAs(root, keys[1]);
  if (own.length > 1) {
    throw new Refused(CANNOT);
  }
  return own.length === 1 ? ['insert_after', own[0]!, 'step', keys[2]!] : keys;
}

// The place each line of a text belongs to, one entry for each line split at \n: the last key at or
// above the line, the first where several stand on one line, null above the first key. A place is the
// key's dotted path, an entry of a list by its number; an entry of insert_after is the step it puts
// in, its after and step lines too (steps.<step>, steps.<step>.effort), wherever its id stands. A
// text that cannot be read has no places: null for every line.
export function workflowPlaces(content: string): Array<string | null> {
  const places: Array<string | null> = content.split('\n').map(() => null);
  let contents: Node | null;
  let line: (offset: number) => number;
  try {
    ({ contents, line } = parsed(content));
  } catch (error) {
    if (error instanceof Refused) {
      return places;
    }
    throw error;
  }
  const own = new Map<number, string>();
  keyPlaces(contents, '', (offset, place) => {
    const at = line(offset) - 1;
    if (!own.has(at)) {
      own.set(at, place);
    }
  });
  let last: string | null = null;
  return places.map((_, index) => (last = own.get(index) ?? last));
}

// Every key below a node in the order of the text, with its place; above: the node's own place.
function keyPlaces(node: unknown, above: string, found: (offset: number, place: string) => void): void {
  const inside = (key: string | number): string => (above === '' ? String(key) : `${above}.${key}`);
  if (isSeq(node)) {
    for (const [index, item] of node.items.entries()) {
      const step: unknown = above === 'insert_after' && isMap(item) ? item.get('step') : undefined;
      const id: unknown = isMap(step) ? step.get('id') : undefined;
      if (typeof id !== 'string') {
        keyPlaces(item, inside(index), found);
        continue;
      }
      for (const pair of (item as YAMLMap).items) {
        found((pair.key as Node).range![0], `steps.${id}`);
        keyPlaces(pair.value, `steps.${id}`, found);
      }
    }
  } else if (isMap(node)) {
    for (const pair of node.items) {
      const key = pair.key as Node | null;
      const place = isScalar(key) ? inside(String(key.value)) : above;
      if (isScalar(key)) {
        found(key.range![0], place);
      }
      keyPlaces(pair.value, place, found);
    }
  }
}

// Whether the document has the key at a path, whatever its value.
function has(root: unknown, path: Path): boolean {
  let value = root;
  for (const key of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) {
      return false;
    }
    value = (value as Json)[key];
  }
  return true;
}

const markOf = (props: readonly CST.SourceToken[]): CST.SourceToken | undefined => props.find((token) => token.type === 'anchor' || token.type === 'tag');
const inBrackets = (node: unknown): boolean => (node as Node | null)?.srcToken?.type === 'flow-collection';

// Refuses a node on the way that is an alias, has an anchor or a tag, or is a {…} or […].
function plainly(node: unknown, props: readonly CST.SourceToken[], line: (offset: number) => number): void {
  const prop = markOf(props);
  const start = (node as Node | null)?.range?.[0] ?? 0;
  if (isAlias(node) || prop !== undefined) {
    throw new Refused(`${IN_YAML} line ${line(prop?.offset ?? start)} uses an anchor, an alias or a tag.`);
  }
  if (inBrackets(node)) {
    throw new Refused(`${IN_YAML} line ${line(start)} holds several values at once.`);
  }
}
const isPlain = (node: unknown, props: readonly CST.SourceToken[]): boolean => !isAlias(node) && markOf(props) === undefined && !inBrackets(node);

// A key's value that is not there at all (an explicit null is a value).
const isEmpty = (node: unknown): boolean => isScalar(node) && node.value === null && node.source === '';
const colon = ({ item }: Entry): number => item.sep!.find((token) => token.type === 'map-value-ind')!.offset;

// The column of a place, and of an entry's key, counted from zero.
const columnAt = (text: string, offset: number): number => offset - lineStart(text, offset);
const column = (text: string, pair: Pair): number => columnAt(text, (pair.key as Node).range![0]);

// Where an entry's last value ends, without what follows it on its line.
function endOf(entry: Pair | Node): number {
  const node = 'key' in entry ? (entry.value ?? entry.key) as Node : entry;
  const items: unknown[] = (isMap(node) || isSeq(node)) && node.srcToken?.type !== 'flow-collection' ? node.items : [];
  const last = items.at(-1) as Pair | Node | undefined;
  return last === undefined ? node.range![1] : endOf(last);
}

// How far a key's entries are indented from it: as a neighbour's are, the nearest block's first; two
// spaces where no block on the way shows it.
function unit(text: string, way: readonly Entry[], map?: YAMLMap): number {
  for (const block of [...(map === undefined ? [] : [map]), ...way.map((entry) => entry.map).reverse()]) {
    for (const pair of [...block.items].reverse()) {
      const inner = isMap(pair.value) && pair.value.srcToken?.type !== 'flow-collection' ? pair.value.items[0] : undefined;
      if (inner !== undefined) {
        return column(text, inner as Pair) - column(text, pair);
      }
    }
  }
  return 2;
}

// Where a block of the first level is added: the end of the text, or the closing ... after the last
// entry (from: the line after it).
function endOfBlocks(text: string, from: number): number {
  const close = /^\.\.\.(?=\s|$)/m.exec(text.slice(from));
  return close === null ? text.length : from + close.index;
}

// The text with the keys added at the start of a line (or at the text's end), each inside the one
// before it, the last with the value.
const added = (text: string, place: number, indent: number, step: number, keys: Path, value: WorkflowValue): string =>
  withLines(text, place, keys.map((key, index) => `${' '.repeat(indent + index * step)}${written(String(key))}:${index === keys.length - 1 ? ` ${written(value)}` : ''}`));

// The text with lines put in at the start of a line, or at the text's end; with the line end of the
// line before, at the very start of a text with that of its first line.
function withLines(text: string, place: number, lines: readonly string[]): string {
  const [head, tail] = [text.slice(0, place), text.slice(place)];
  const other = /\r?\n/.exec(text)?.[0] ?? '\n';
  const eol = /\r?\n$/.exec(head)?.[0] ?? (place <= lineStart(text, 0) ? other : undefined);
  return `${head}${lines.map((item) => (eol === undefined ? `${other}${item}` : `${item}${eol}`)).join('')}${tail}`;
}

// The text without its lines from one line's start to another's. The last line without a line end
// takes the one before it along.
function cut(text: string, from: number, to: number): string {
  const head = text.slice(0, from);
  return `${/\n$/.test(text.slice(from, to)) ? head : head.replace(/\r?\n$/, '')}${text.slice(to)}`;
}

// The text without the value's line and without the line of each key above it that has nothing left,
// from the last line up, so the places before it hold.
function removed(text: string, way: readonly Entry[], start: number, end: number): string {
  const entry = way.at(-1)!;
  const keyOf = ({ pair }: Entry): number => (pair.key as Node).range![0];
  const after = colon(entry) + 1;
  const apart = text.slice(after, start).includes('\n');
  let next = apart && start !== end ? withoutLine(text, start, end) : text;
  next = withoutLine(next, keyOf(entry), apart || start === end ? after : end);
  for (let index = way.length - 1; index > 0 && way[index]!.map.items.length === 1; index -= 1) {
    next = withoutLine(next, keyOf(way[index - 1]!), colon(way[index - 1]!) + 1);
  }
  return next;
}

// The text without the line of what stands between start and end; a comment after it stays as a line
// at the same indent.
function withoutLine(text: string, start: number, end: number): string {
  const from = lineStart(text, start);
  const to = nextLine(text, end);
  const eol = /\r?\n$/.exec(text.slice(from, to))?.[0] ?? '';
  const comment = text.slice(end, to - eol.length).trimStart();
  if (text.slice(from, start).trim() !== '' || (comment !== '' && !comment.startsWith('#'))) {
    throw new Refused(CANNOT);
  }
  if (comment !== '') {
    return `${text.slice(0, start)}${comment}${eol}${text.slice(to)}`;
  }
  return cut(text, from, to);
}

// The changed text, once it parses to what the text before says with this one value changed.
function checked(text: string, before: unknown, path: Path, value: WorkflowValue | null): string {
  let after: unknown;
  try {
    after = parsed(text).value;
  } catch (error) {
    throw error instanceof Refused ? new Refused(CANNOT) : error;
  }
  if (!isDeepStrictEqual(after, expected(structuredClone(before), path, value))) {
    throw new Refused(CANNOT);
  }
  return text;
}

// The document's value with the value at a path set, or (null) removed with every mapping it leaves
// empty. Only the document's own keys are read: a step may be named as what every object inherits
// (constructor), which the document does not hold.
function expected(root: unknown, path: Path, value: WorkflowValue | null): unknown {
  const [key, ...rest] = path as [string | number, ...Array<string | number>];
  const owner = (root ?? {}) as Json;
  if (rest.length === 0 && value !== null) {
    owner[key] = value;
    return owner;
  }
  const inner = rest.length === 0 ? undefined : expected(Object.hasOwn(owner, key) ? owner[key] : undefined, rest, value);
  if (value === null && (inner === undefined || Object.keys(inner as object).length === 0)) {
    delete owner[key];
  } else {
    owner[key] = inner;
  }
  return owner;
}
