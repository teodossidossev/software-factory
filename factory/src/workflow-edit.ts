// Edit workflow YAML without reformatting it. Use parsed offsets to splice the source.
// Reparse changed text to catch unintended changes. The overlay validates the resulting workflow.
import { isDeepStrictEqual } from 'node:util';
import { type CST, isAlias, isMap, isScalar, isSeq, LineCounter, type Node, type Pair, parseDocument, Parser, type YAMLMap, type YAMLSeq } from 'yaml';
import type { Path } from './workflow-graph.js';
import { ID_PATTERN, MODEL_PATTERN } from './workflow-schema.js';

export const WORKFLOW_VALUE_PATTERN = new RegExp(
  `^(?:steps\\.${ID_PATTERN.source.slice(1, -1)}\\.(?:model|effort|enabled|findings)|planning\\.(?:task_check\\.(?:enabled|executor|(?:claude|codex)\\.(?:model|effort))|plan_revision\\.(?:model|effort|enabled|rounds)))$`,
);
export type WorkflowValue = string | number | boolean;
// A step before Implement comes last in insert_before, one after a step into insert_after.
export type WorkflowNewStep = { id: string; skill: string } & ({ before: string; after?: undefined } | { after: string; before?: undefined });
export type WorkflowEdit = { content: string } | { refused: string };
// previous is the value of extends that stood in the text. line is where a person has to change it.
export type WorkflowBaseEdit = { content: string; previous: string } | { refused: string; line: number };

const IN_YAML = 'Change it in the YAML:';
const CANNOT = `${IN_YAML} this value cannot be changed alone here.`;
const CANNOT_STEP = `${IN_YAML} this step cannot be changed alone here.`;
const MODEL_NAME = 'A model\'s name starts with a letter or a digit, has only letters, digits and . _ : / -, and may end in one part in square brackets.';

// line is where the edit of the base stopped, for a caller that names it apart from the message. The
// other edits name a line in the message alone and leave it at 1.
class Refused extends Error {
  readonly line: number;

  constructor(message: string, line = 1) {
    super(message);
    this.line = line;
  }
}

type Entry = { map: YAMLMap; pair: Pair; item: CST.CollectionItem };
type Json = { [key: string]: unknown };

const isMapping = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const lineStart = (text: string, offset: number): number => text.lastIndexOf('\n', offset - 1) + 1 || (text.charCodeAt(0) === 0xfeff ? 1 : 0);
// A block scalar can end at the start of the next line. Advancing again would skip that line.
function nextLine(text: string, offset: number): number {
  if (offset > 0 && text[offset - 1] === '\n') {
    return offset;
  }
  const end = text.indexOf('\n', offset);
  return end === -1 ? text.length : end + 1;
}

// Quote strings that YAML would read differently.
function written(value: WorkflowValue): string {
  if (typeof value !== 'string') {
    return String(value);
  }
  const plain = parseDocument(`- ${value}`);
  try {
    return plain.errors.length === 0 && isDeepStrictEqual(plain.toJS(), [value]) ? value : JSON.stringify(value);
  } catch { // An unresolved YAML alias throws. Quote the string.
    return JSON.stringify(value);
  }
}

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

// Pass null to remove the override.
export function changeWorkflowText(content: string, at: string, value: WorkflowValue | null): WorkflowEdit {
  if (!WORKFLOW_VALUE_PATTERN.test(at)) {
    return { refused: CANNOT };
  }
  if (value !== null && at.endsWith('.model') && !(typeof value === 'string' && MODEL_PATTERN.test(value))) {
    return { refused: MODEL_NAME };
  }
  return edited(() => change(content, at, value));
}

const BY_HAND = 'Change extends in this file by hand.';

// Change the value of extends at the root and no other byte. The root can be a block or in brackets,
// the value plain or quoted. This is no place of the form, so WORKFLOW_VALUE_PATTERN does not have it.
export function changeWorkflowBase(content: string, base: string): WorkflowBaseEdit {
  try {
    return withBase(content, base);
  } catch (error) {
    if (error instanceof Refused) {
      return { refused: BY_HAND, line: error.line };
    }
    throw error;
  }
}

function withBase(text: string, base: string): { content: string; previous: string } {
  const { contents, value: before, line } = parsed(text);
  const pair = isMap(contents) ? contents.items.find((item) => isScalar(item.key) && item.key.value === 'extends') : undefined;
  const at = line((pair?.key as Node | undefined)?.range?.[0] ?? contents?.range?.[0] ?? 0);
  const node = pair?.value;
  if (!isScalar(node) || typeof node.value !== 'string' || node.anchor !== undefined || node.tag !== undefined || node.srcToken === undefined || node.srcToken.type === 'block-scalar') {
    throw new Refused(BY_HAND, at);
  }
  const [start, end] = node.range!;
  try {
    return { content: checked(`${text.slice(0, start)}${written(base)}${text.slice(end)}`, before, ['extends'], base), previous: node.value };
  } catch (error) {
    throw error instanceof Refused ? new Refused(BY_HAND, at) : error;
  }
}

// row has the IDs of the steps that stand in the row of a new step after Implement. The new entry goes
// behind the last one of this file that puts one of them there.
export const addWorkflowStep = (content: string, step: WorkflowNewStep, row: readonly string[] = []): WorkflowEdit => edited(() => withStep(content, step, row));

export const removeWorkflowStep = (content: string, id: string): WorkflowEdit => edited(() => withoutStep(content, id));

// Parse for source offsets. Parser diagnostics use one-based line numbers.
function parsed(text: string): { contents: Node | null; value: unknown; line: (offset: number) => number } {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, keepSourceTokens: true });
  const line = (offset: number): number => lines.linePos(offset).line;
  const error = [...doc.errors, ...doc.warnings.filter((warning) => warning.code !== 'TAG_RESOLVE_FAILED')][0];
  if (error !== undefined) {
    throw new Refused(`${IN_YAML} the file has an error on line ${line(error.pos[0])}.`, line(error.pos[0]));
  }
  try {
    return { contents: doc.contents, value: doc.toJS(), line };
  } catch { // YAML conversion can fail on an unresolved alias. Refuse the edit.
    throw new Refused(CANNOT);
  }
}

const rootProps = (text: string): CST.SourceToken[] => [...new Parser().parse(text)].find((token) => token.type === 'document')?.start ?? [];

function change(text: string, at: string, value: WorkflowValue | null): string {
  const { contents, value: before, line } = parsed(text);
  const path = pathOf(before, at);
  const way: Entry[] = [];
  let node: unknown = contents;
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

// The lists of a settings file whose entries put a step into the workflow.
const LISTS = ['insert_before', 'insert_after'] as const;
export type InsertList = (typeof LISTS)[number];
type Inserted = { list: InsertList; index: number };

const insertsOf = (root: unknown, list: InsertList): unknown[] => (isMapping(root) && Array.isArray(root[list]) ? (root[list] as unknown[]) : []);
const stepIdOf = (insert: unknown): unknown => (isMapping(insert) && isMapping(insert.step) ? insert.step.id : undefined);
const insertsAs = (root: unknown, id: string | undefined): Inserted[] =>
  LISTS.flatMap((list) => insertsOf(root, list).flatMap((insert, index) => (stepIdOf(insert) === id ? [{ list, index }] : [])));

// The entry of this text that inserts the step, or undefined when none or more than one does.
export function insertedStep(content: string, id: string): (Inserted & { action: string }) | undefined {
  const { value } = parsed(content);
  const [found, ...others] = insertsAs(value, id);
  return found === undefined || others.length > 0 ? undefined : { ...found, action: String((insertsOf(value, found.list)[found.index] as { step: Json }).step.action) };
}

// A missing list returns null. A block that cannot be edited by line is refused.
function insertsIn(text: string, contents: Node | null, name: InsertList): Entry | null {
  if (contents === null || (isEmpty(contents) && isPlain(contents, rootProps(text)))) {
    return null;
  }
  if (!isMap(contents) || !isPlain(contents, rootProps(text))) {
    throw new Refused(CANNOT_STEP);
  }
  const map = contents as YAMLMap;
  const pair = map.items.find((item) => isScalar(item.key) && item.key.value === name);
  if (pair === undefined) {
    return null;
  }
  const item = pair.srcToken as CST.CollectionItem;
  if (item.start.some((token) => token.type === 'explicit-key-ind') || !isPlain(pair.key, item.start) || !isPlain(pair.value, item.sep ?? []) || !(isSeq(pair.value) || isEmpty(pair.value))) {
    throw new Refused(CANNOT_STEP);
  }
  return { map, pair, item };
}

const dashOf = (list: YAMLSeq, index: number): number => (list.srcToken as CST.BlockSequence).items[index]!.start.find((token) => token.type === 'seq-item-ind')!.offset;

// Behind an entry and the comments under it that stand deeper than its dash, also over blank lines. A
// comment above the next entry stays with that one.
function placeBehind(text: string, list: YAMLSeq, index: number): number {
  const dash = columnAt(text, dashOf(list, index));
  let place = nextLine(text, endOf(list.items[index] as Node));
  for (let deeper = true; deeper;) {
    const comment = /^(?:[ \t]*\r?\n)*( *)#/.exec(text.slice(place));
    deeper = comment !== null && comment[1]!.length > dash;
    place = deeper ? nextLine(text, place + comment![0].length) : place;
  }
  return place;
}

function withStep(text: string, { after, before: ahead, id, skill }: WorkflowNewStep, row: readonly string[]): string {
  const { contents, value: before } = parsed(text);
  const [name, side, anchor] = ahead === undefined ? ['insert_after', 'after', after] as const : ['insert_before', 'before', ahead] as const;
  const found = insertsIn(text, contents, name);
  const inserts = insertsOf(before, name);
  const at = name === 'insert_before' ? inserts.length : inserts.findLastIndex((insert) => row.some((step) => step === stepIdOf(insert))) + 1;
  const root = isMap(contents) ? contents as YAMLMap : undefined;
  const last = root?.items.at(-1);
  // Match the existing entry's indentation, including the space after its dash.
  const list = found !== null && isSeq(found.pair.value) ? found.pair.value : null;
  const first = list?.items[0];
  const entry = isMap(first) && first.srcToken?.type !== 'flow-collection' && first.items.length > 0 ? first as YAMLMap : undefined;
  const step = unit(text, found === null ? [] : [found], entry ?? root);
  const key = found !== null ? column(text, found.pair) : last === undefined ? 0 : column(text, last);
  const dash = list === null ? key + step : columnAt(text, dashOf(list, 0));
  const inner = entry === undefined ? dash + 2 : column(text, entry.items[0]!);
  const field = ' '.repeat(inner + step);
  const lines = [
    `${' '.repeat(dash)}-${' '.repeat(Math.max(1, inner - dash - 1))}${side}: ${written(anchor)}`, `${' '.repeat(inner)}step:`,
    `${field}id: ${written(id)}`, `${field}executor: claude`, `${field}action: skill`, `${field}skills: [${written(skill)}]`, `${field}optional: true`,
  ];
  // At the front insert above the first entry's leading comment so it stays with that entry.
  const next = found !== null ? withLines(text, list === null || at === 0 ? nextLine(text, colon(found) + 1) : placeBehind(text, list, at - 1), lines)
    : withLines(text, endOfBlocks(text, last === undefined ? 0 : nextLine(text, endOf(last))), [`${' '.repeat(key)}${name}:`, ...lines]);
  const added = { [side]: anchor, step: { id, executor: 'claude', action: 'skill', skills: [skill], optional: true } };
  return checkedStep(next, { ...(isMapping(before) ? before : {}), [name]: inserts.toSpliced(at, 0, added) });
}

// Remove comments inside the entry with it. Keep comments above and below it.
function withoutStep(text: string, id: string): string {
  const { contents, value: before } = parsed(text);
  const [entryAt, ...others] = insertsAs(before, id);
  if (entryAt === undefined || others.length > 0) {
    throw new Refused(CANNOT_STEP);
  }
  const { list: name, index } = entryAt;
  const found = insertsIn(text, contents, name);
  if (found === null) {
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
  const left = insertsOf(before, name).filter((_, at) => at !== index);
  const { [name]: _all, ...rest } = before as Json;
  const next = cut(text, from, nextLine(text, endOf(entry)));
  return checkedStep(left.length > 0 ? next : withoutLine(next, (found.pair.key as Node).range![0], colon(found) + 1), left.length > 0 ? { ...rest, [name]: left } : rest);
}

// An empty document counts as an empty map when checking a step edit.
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

function pathOf(root: unknown, at: string): Path {
  const keys = at.split('.');
  const own = keys[0] !== 'steps' ? [] : insertsAs(root, keys[1]);
  if (own.length > 1) {
    throw new Refused(CANNOT);
  }
  return own.length === 1 ? [own[0]!.list, own[0]!.index, 'step', keys[2]!] : keys;
}

// Each line takes its first key's path or inherits the preceding line's path.
// Lines before the first key are null. A refused parse makes every line null.
// Paths use list indexes. An insert with a step ID uses steps.<id>, including its before or after key.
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

function keyPlaces(node: unknown, above: string, found: (offset: number, place: string) => void): void {
  const inside = (key: string | number): string => (above === '' ? String(key) : `${above}.${key}`);
  if (isSeq(node)) {
    for (const [index, item] of node.items.entries()) {
      const step: unknown = LISTS.some((list) => list === above) && isMap(item) ? item.get('step') : undefined;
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

// An explicit YAML null counts as a value.
const isEmpty = (node: unknown): boolean => isScalar(node) && node.value === null && node.source === '';
const colon = ({ item }: Entry): number => item.sep!.find((token) => token.type === 'map-value-ind')!.offset;

const columnAt = (text: string, offset: number): number => offset - lineStart(text, offset);
const column = (text: string, pair: Pair): number => columnAt(text, (pair.key as Node).range![0]);

// End at the last value so comments on later lines stay outside a step's removal range.
function endOf(entry: Pair | Node): number {
  const node = 'key' in entry ? (entry.value ?? entry.key) as Node : entry;
  const items: unknown[] = (isMap(node) || isSeq(node)) && node.srcToken?.type !== 'flow-collection' ? node.items : [];
  const last = items.at(-1) as Pair | Node | undefined;
  return last === undefined ? node.range![1] : endOf(last);
}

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

// Insert before the YAML document terminator, if present.
function endOfBlocks(text: string, from: number): number {
  const close = /^\.\.\.(?=\s|$)/m.exec(text.slice(from));
  return close === null ? text.length : from + close.index;
}

const added = (text: string, place: number, indent: number, step: number, keys: Path, value: WorkflowValue): string =>
  withLines(text, place, keys.map((key, index) => `${' '.repeat(indent + index * step)}${written(String(key))}:${index === keys.length - 1 ? ` ${written(value)}` : ''}`));

// Use the preceding line's ending, or the document's first at the start. Default to LF.
function withLines(text: string, place: number, lines: readonly string[]): string {
  const [head, tail] = [text.slice(0, place), text.slice(place)];
  const other = /\r?\n/.exec(text)?.[0] ?? '\n';
  const eol = /\r?\n$/.exec(head)?.[0] ?? (place <= lineStart(text, 0) ? other : undefined);
  return `${head}${lines.map((item) => (eol === undefined ? `${other}${item}` : `${item}${eol}`)).join('')}${tail}`;
}

// Removing an unterminated last line also removes the preceding line ending.
function cut(text: string, from: number, to: number): string {
  const head = text.slice(0, from);
  return `${/\n$/.test(text.slice(from, to)) ? head : head.replace(/\r?\n$/, '')}${text.slice(to)}`;
}

// Remove from the bottom up so earlier source offsets remain valid.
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

// Keep a trailing comment on its own line at the original indent.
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

// Use own keys so a step named constructor cannot resolve to an inherited property.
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
