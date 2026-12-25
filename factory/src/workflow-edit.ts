// One value of a workspace's workflow file changed in its text: a step's model, effort or switch, one
// of the plan check's or one of the plan revision's. Only that value's line changes, with the keys
// above it that it is the first or the last to need: the rest of the text stays byte for byte, its
// comments, its order and its line ends too. A function of the text alone; the text is not checked as
// a workflow here, nor whether the value fits its place (src/workflow-overlay.ts does that with the
// result).
//
// The places come from the parsed document, the changes are made in the text: the value replaced
// with its quotes, a missing key added after the last entry of the block it belongs to (a block of
// the first level at the end of the file), a value given back by removing its line and then each key
// above it that has nothing left. A comment at the end of a removed line stays as a line of its own.
// The result is parsed again, and refused unless this value is all that differs. What cannot be
// changed this way is refused with a sentence for the person, a line in it counted from one.
//
// workflowPlaces says of each line of such a text which key it belongs to.
import { isDeepStrictEqual } from 'node:util';
import { type CST, isAlias, isMap, isScalar, isSeq, LineCounter, type Node, type Pair, parseDocument, Parser, type YAMLMap } from 'yaml';
import type { Path } from './workflow-graph.js';
import { ID_PATTERN, MODEL_PATTERN } from './workflow-schema.js';

// Where such a value stands: steps.<step>.model, .effort or .enabled, planning.task_check.enabled or
// .executor, planning.task_check.<claude|codex>.model or .effort, planning.plan_revision.model,
// .effort, .enabled or .rounds.
export const WORKFLOW_VALUE_PATTERN = new RegExp(
  `^(?:steps\\.${ID_PATTERN.source.slice(1, -1)}\\.(?:model|effort|enabled)|planning\\.(?:task_check\\.(?:enabled|executor|(?:claude|codex)\\.(?:model|effort))|plan_revision\\.(?:model|effort|enabled|rounds)))$`,
);
// Such a value: a name or a word, a number, on (true) or off (false).
export type WorkflowValue = string | number | boolean;

const IN_YAML = 'Change it in the YAML:';
const CANNOT = `${IN_YAML} this value cannot be changed alone here.`;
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

// The text with one value changed (null: given back), or the sentence that says why not.
export function changeWorkflowText(content: string, at: string, value: WorkflowValue | null): { content: string } | { refused: string } {
  if (!WORKFLOW_VALUE_PATTERN.test(at)) {
    return { refused: CANNOT };
  }
  if (value !== null && at.endsWith('.model') && !(typeof value === 'string' && MODEL_PATTERN.test(value))) {
    return { refused: MODEL_NAME };
  }
  try {
    return { content: change(content, at, value) };
  } catch (error) {
    if (error instanceof Refused) {
      return { refused: error.message };
    }
    throw error;
  }
}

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

function change(text: string, at: string, value: WorkflowValue | null): string {
  const { contents, value: before, line } = parsed(text);
  const path = pathOf(before, at);
  const way: Entry[] = [];
  let node: unknown = contents;
  // The tokens before the node: where its anchor or tag stands.
  let props: CST.SourceToken[] = [...new Parser().parse(text)].find((token) => token.type === 'document')?.start ?? [];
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

// The value's place in the file: a step the file adds is in its entry of insert_after, every other
// one under steps.
function pathOf(root: unknown, at: string): Path {
  const keys = at.split('.');
  const inserts = isMapping(root) && Array.isArray(root.insert_after) ? (root.insert_after as unknown[]) : [];
  const own = keys[0] !== 'steps' ? [] : inserts.flatMap((insert, index) => (isMapping(insert) && isMapping(insert.step) && insert.step.id === keys[1] ? [index] : []));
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

// Refuses a node on the way that is an alias, has an anchor or a tag, or is a {…} or […].
function plainly(node: unknown, props: readonly CST.SourceToken[], line: (offset: number) => number): void {
  const prop = props.find((token) => token.type === 'anchor' || token.type === 'tag');
  const start = (node as Node | null)?.range?.[0] ?? 0;
  if (isAlias(node) || prop !== undefined) {
    throw new Refused(`${IN_YAML} line ${line(prop?.offset ?? start)} uses an anchor, an alias or a tag.`);
  }
  if ((node as Node | null)?.srcToken?.type === 'flow-collection') {
    throw new Refused(`${IN_YAML} line ${line(start)} holds several values at once.`);
  }
}

// A key's value that is not there at all (an explicit null is a value).
const isEmpty = (node: unknown): boolean => isScalar(node) && node.value === null && node.source === '';
const colon = ({ item }: Entry): number => item.sep!.find((token) => token.type === 'map-value-ind')!.offset;

// The column of an entry's key, counted from zero.
function column(text: string, pair: Pair): number {
  const start = (pair.key as Node).range![0];
  return start - lineStart(text, start);
}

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
// before it, the last with the value; with the line end of the line before.
function added(text: string, place: number, indent: number, step: number, keys: Path, value: WorkflowValue): string {
  const lines = keys.map((key, index) => `${' '.repeat(indent + index * step)}${written(String(key))}:${index === keys.length - 1 ? ` ${written(value)}` : ''}`);
  const eol = /\r?\n$/.exec(text.slice(0, place))?.[0];
  if (eol === undefined) {
    const other = /\r?\n/.exec(text)?.[0] ?? '\n';
    return `${text.slice(0, place)}${lines.map((item) => `${other}${item}`).join('')}${text.slice(place)}`;
  }
  return `${text.slice(0, place)}${lines.map((item) => `${item}${eol}`).join('')}${text.slice(place)}`;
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
// at the same indent. The last line without a line end takes the one before it along.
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
  const head = text.slice(0, from);
  return `${eol === '' ? head.replace(/\r?\n$/, '') : head}${text.slice(to)}`;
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
