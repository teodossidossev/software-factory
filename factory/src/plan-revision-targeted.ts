// A targeted plan revision: Codex returns edits and changes of scope: tied to findings, and an answer
// for each finding. The first fault refuses the whole answer. Lines that no edit replaces keep their
// bytes, except for the ending of the last line where the end of the Task changes, and for the scope:
// line where an operation changes it.
import * as z from 'zod/v4';
import type { CodexTask } from './gate.js';
import { commonPlaces, DECIDED_WORDS, indentOf, isOpenDecision, keptIndexes, nothingAdded, PLANNER_KINDS, type PlanUnit, planUnits, PROTECTED_KINDS, readPlannerText, type RevisedLine, showsNothing, staysProtected, unitsStand } from './plan-protection.js';
import { changedScopeLine, type ScopeGrounds, scopePrompt } from './plan-revision-scope.js';
import { issues } from './review.js';
import { SKILL_BLOCKS_LINE } from './skills.js';
import { TASK_DIR } from './task-file.js';
import type { LastWord } from './ticket-history.js';

export const ANSWER_RESULTS = ['fixed', 'dropped', 'waits'] as const;

// Findings are numbered from one, as the prompt lists them.
// decision says what is decided in place of a decision that the edit changes. An answer without the
// field counts as null.
const editSchema = z.strictObject({ findings: z.array(z.int()), old: z.string(), new: z.string(), decision: z.string().nullable().default(null) });
const scopeAddSchema = z.strictObject({ findings: z.array(z.int()), path: z.string() });
const scopeRemoveSchema = z.strictObject({ findings: z.array(z.int()), entry: z.string() });
const answerSchema = z.strictObject({ finding: z.int(), result: z.enum(ANSWER_RESULTS), reason: z.string(), line: z.string().nullable() });
export const targetedOutput = z.strictObject({ edits: z.array(editSchema), scope_add: z.array(scopeAddSchema), scope_remove: z.array(scopeRemoveSchema), answers: z.array(answerSchema) });
export type TargetedOutput = z.infer<typeof targetedOutput>;
export type RevisionAnswer = z.infer<typeof answerSchema>;
type Edit = z.infer<typeof editSchema>;

const closed = (properties: Record<string, unknown>): Record<string, unknown> => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const NUMBERS = { type: 'array', items: { type: 'integer' } };
export const TARGETED_SCHEMA: Record<string, unknown> = closed({
  edits: { type: 'array', items: closed({ findings: NUMBERS, old: { type: 'string' }, new: { type: 'string' }, decision: { type: ['string', 'null'] } }) },
  scope_add: { type: 'array', items: closed({ findings: NUMBERS, path: { type: 'string' } }) },
  scope_remove: { type: 'array', items: closed({ findings: NUMBERS, entry: { type: 'string' } }) },
  answers: { type: 'array', items: closed({ finding: { type: 'integer' }, result: { type: 'string', enum: [...ANSWER_RESULTS] }, reason: { type: 'string' }, line: { type: ['string', 'null'] } }) },
});

const UNUSABLE = 'The revision\'s answer cannot be used: ';

export const targetedTask = (schemaFile: string, outputFile: string): CodexTask<TargetedOutput> => ({
  noun: 'plan revision', schema: TARGETED_SCHEMA, schemaFile, outputFile,
  parse: (json) => {
    const parsed = targetedOutput.safeParse(json);
    return parsed.success ? { ok: true, output: parsed.data } : { ok: false, message: `${UNUSABLE}${issues(parsed.error)}` };
  },
});

const HELD = 'When old holds a protected line, new holds it too, word for word and in the same order.';
const DECIDED = 'every line of a decisions section, its heading included, and every list item or paragraph that holds a quotation or names an approval, a waiver or a grant.';
// That nothing is added to these items and paragraphs, and where a clarification goes instead.
const nothingInto = (units: string): string => `Add no line to ${units}, neither a new one nor one from elsewhere in the Task: none nested in it, none above or below it that goes on with it, indented or not, and none right under it but the next item of its list. A clarification gets an item of its own in the list, or a paragraph of its own with a blank line above and below it and no indentation.`;
const NOT_PLANNERS = nothingInto('an item, a paragraph or a block of a decisions section, or to one anywhere in the Task that names an approval, a waiver or a grant');
const OWN_LIST = 'list under a heading whose whole text is “Decisions taken without asking” (case and a final colon do not count)';

// What the edits may change, in the case of the text's last word.
const MAY_CHANGE: Record<LastWord, readonly string[]> = {
  planner: [
    '- The planner had the last word on this text. A decisions section goes from a heading that holds the word decision to the next heading of the same or a higher level. A paragraph with a line of = or - right under it is a heading too, of level 1 or 2, and a line in a code block or an HTML block is none. One in an item or a block quote ends no section outside it. A decision is one list item or one paragraph in it. An item holds, as in Markdown, what is indented as far as its text, nested items and paragraphs included, and the lines that go on with its last paragraph. A marker or a paragraph after a blank line that is indented less is a decision of its own. In a block quote that stands in no item, each list item and each paragraph is one too. So is a code block, fenced or indented, or an HTML block that stands in no item.',
    `- Where a finding needs it, you may correct the planner's own choices: the items of the ${OWN_LIST}. Their edits have the decision null. A paragraph, a block quote, a code block or an HTML block that stands in none of these items is another decision. After the first item it ends the list, and so does a rule (---): the items below it are other decisions too.`,
    '- Another decision that goes against a recorded rule, change so far that it agrees with the rule, and no further. Give each such decision an edit of its own. Its field decision holds one line, without a list marker: what is decided now, and which rule the old decision went against, with its file and section. The factory adds this line to that list, so do not add it yourself.',
    `- The protected lines may not change, also not with a decision. They are: each decision, items of that list included, that holds the word user or owner and also one of these: ${DECIDED_WORDS.join(', ')}; or that names the user's or the owner's yes; each list item, paragraph, code block or HTML block of the Task with a word of approval, waiver or grant anywhere in it; and every heading in a decisions section, with the line of = or - under it. What is indented deeper than the marker of a protected item is protected with it, except for the next item of its list, and so is a block quote, a code block or an HTML block right under a protected item or paragraph. Where the words that protect stand in such a part, the item or paragraph above it is protected too. A paragraph with such words stays also where a line of = or - under it makes it a heading. A quotation alone protects nothing. ${HELD} ${nothingInto('a protected item, paragraph or block')}`,
    '- Take no other decision back and reword none.',
  ],
  other: [
    `- The protected lines may not change: ${DECIDED} ${HELD} ${NOT_PLANNERS} A line that you change in such an item, paragraph or block counts as a new one.`,
    `- The planner did not have the last word on this text. So the items of the ${OWN_LIST} are protected too.`,
    '- Take no decision back and reword none.',
  ],
  unknown: [
    `- You may only add lines. No planner is known to have written this text, so every line below the front matter is protected, blank ones too. ${HELD} ${NOT_PLANNERS}`,
    '- Take no decision back, also not by a line that you add.',
  ],
};

// The caller supplies the sentence about the tools and the numbered findings, which both modes share.
// rules is the block with the user's own rule files, which lie outside the checkout, or empty.
export function targetedPrompt(ticket: string, task: string, { lastWord, tools, findings, scope: grounds, skills = '', rules = '' }: {
  lastWord: LastWord; tools: string; findings: readonly string[]; scope: Pick<ScopeGrounds, 'expected' | 'sensitive'>; skills?: string | undefined; rules?: string;
}): string {
  const scope = scopePrompt(task, lastWord, grounds);
  const planners = lastWord === 'planner';
  return [
    `You revise the Task file of ticket ${ticket}: you answer each finding of its plan check below (the Claude check and the Codex check), and you change only what a finding names. An Implementer, or the steps of its workflow where it has none, carries the Task out afterwards without a design decision of their own.`,
    tools,
    '',
    'Edits:',
    '- Return edits, not the Task. A line that no finding needs changed stays as it is.',
    '- old is one or more whole consecutive lines of the Task below its front matter, copied exactly, indentation included. They must stand there exactly once, and at least one of them is not blank. new is what stands in their place.',
    '- Join the lines of old and of new with \\n, with no \\n at the end. An empty new deletes the lines. To insert a line, repeat a neighboring line in old and in new.',
    '- Keep old as short as it can be and still stand there once. Edits do not overlap, and each one changes something.',
    '- findings holds the numbers of the findings that the edit answers: at least one, each once. Several edits may name one finding.',
    `- decision is null${planners ? ', except in an edit that changes or removes a line of a decision that may change only with it (see “What you may change”). An edit that only adds a line has null' : ' in every edit'}.`,
    '',
    'The scope: line of the front matter:',
    ...scope.rules,
    '',
    'Answers: give every finding exactly one, with its number, a result, a reason of one line, and a line.',
    '- fixed: your edits, scope_add or scope_remove resolve it. At least one item of these arrays names it. None names a finding with another result.',
    '- dropped: the finding does not hold. What it misses stands in the Task already, or the code shows otherwise. The reason says where. Never drop a finding that holds.',
    '- waits: the finding holds, and a person decides it. That is so when its answer can lose or delete data, touches security, permissions or money, changes the steps of a workflow or who reviews and decides, or splits the Task, whatever the three sources below say. It is also so when recorded rules contradict each other, when none of the three sources settles the question, also where you could guess it, and when the answer needs a change of a protected line, or of the front matter where the rules for scope: do not answer it. That a user sees or does something else is alone no reason to wait. The reason says what is to decide.',
    `- line is null, except for a finding that waits because of a protected line${planners ? ', another line of a decisions section' : ''} or a line of the front matter: then it is that line, word for word. ${scope.waitsOn}${lastWord === 'unknown' ? ' For a blank line it is the nearest line of the body above it that is not blank, or below it where none stands above.' : ''}`,
    '',
    'What you may change:',
    `- The front matter (the leading block between the --- lines) may not change${scope.allowed ? ', except for its scope: line through scope_add and scope_remove' : ''}.`,
    ...MAY_CHANGE[lastWord],
    `- After the edits every protected line${planners ? ', and every decision that you do not change,' : ''} still stands where it ${planners ? 'stood' : 'is protected'}. So add no heading, list marker or blank line that takes one out of its section, its paragraph or its item.${planners ? ' Add no line of = or - right under one, and put no such line of the Task into a code block or an HTML block. Give every code block and HTML block that you write or change its end: without it the block goes on over the decisions below it and over the line that the factory adds. Put no line between two lines of a protected item or paragraph, and leave out no blank line or marker that keeps two decisions apart.' : ''}`,
    '',
    'A missing choice, a technical one or one about what the user sees or does. The first of these three sources that settles it gives the answer:',
    `1. A recorded rule: an ADR, factory/HANDBOOK.md, the rules of the workspace, and for the dashboard factory/web/DESIGN.md. Read those that the repository has, its AGENTS.md or CLAUDE.md with the files it links to among them.${rules === '' ? '' : ' The user\'s own rule files stand in the <rules> block below.'}`,
    '2. The picture of the Task.',
    '3. What the product does today, as the code shows it.',
    'Then:',
    `- Write the choice, its reason and the place that the answer comes from as a new item of the first ${OWN_LIST}: directly under the last line of its last item, before any blank line that follows, and indented as the first item is. The edit has the decision null.`,
    '- Without such a list, add the heading ## Decisions taken without asking with the item under it at the end of the Task.',
    '- The finding is then fixed. Add no other decision.',
    '',
    'Also:',
    '- Refer to the repository\'s files by repository-relative paths only, never by an absolute path or a path outside the repository.',
    '- Comply with the repository\'s architecture decision records (ADRs), and add no requirement of your own.',
    '- Answer with JSON matching the output schema: edits, scope_add, scope_remove and answers.',
    '',
    ...(skills === '' ? [] : [SKILL_BLOCKS_LINE, skills, '']),
    ...(rules === '' ? [] : [rules, '']),
    'Findings:',
    ...findings,
    '',
    `The Task file (${TASK_DIR}/${ticket}.md):`,
    '<task>',
    task,
    '</task>',
  ].join('\n');
}

// Its message is a finished sentence for the attempt and the user.
export class UnusableAnswer extends Error {
  constructor(fault: string) {
    super(`${UNUSABLE}${fault}`);
  }
}
const refuse = (fault: string): never => {
  throw new UnusableAnswer(fault);
};

interface Line extends RevisedLine {
  eol: string;
}

function linesOf(task: string): Line[] {
  const parts = task.split(/(\r?\n)/);
  const lines: Line[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    lines.push({ text: parts[index]!, eol: parts[index + 1] ?? '', from: index / 2 });
  }
  return lines.at(-1)!.text === '' ? lines.slice(0, -1) : lines;
}

// The index of the first line below the front matter.
function bodyStart(lines: readonly Line[]): number {
  return lines[0]?.text === '---' ? lines.findIndex((line, index) => index > 0 && line.text === '---') + 1 : 0;
}

const isBlank = (text: string): boolean => text.trim() === '';
const isOneLine = (text: string): boolean => !isBlank(text) && !/[\r\n]/.test(text);

export function hasBody(task: string): boolean {
  const lines = linesOf(task);
  return lines.slice(bodyStart(lines)).some((line) => !isBlank(line.text));
}

function checkAnswers({ edits, scope_add: add, scope_remove: remove, answers }: TargetedOutput, count: number, mayWaitOn: ReadonlySet<string>): void {
  const known = (finding: number): void => void (finding >= 1 && finding <= count || refuse(`finding ${finding} is not in the list.`));
  const given = new Map<number, RevisionAnswer>();
  for (const answer of answers) {
    const { finding, result, reason, line } = answer;
    known(finding);
    if (given.has(finding)) {
      refuse(`finding ${finding} has more than one answer.`);
    }
    if (!isOneLine(reason)) {
      refuse(`the reason of finding ${finding} is not one line of text.`);
    }
    if (line !== null && result !== 'waits') {
      refuse(`finding ${finding} names a line and does not wait.`);
    }
    if (line !== null && !mayWaitOn.has(line.trim())) {
      refuse(`the line of finding ${finding} is neither a protected line nor one of the front matter.`);
    }
    given.set(finding, answer);
  }
  for (let finding = 1; finding <= count; finding += 1) {
    if (!given.has(finding)) {
      refuse(`finding ${finding} has no answer.`);
    }
  }
  for (const [index, { decision }] of edits.entries()) {
    if (decision !== null && !isOneLine(decision)) {
      refuse(`the decision of edit ${index + 1} is not one line of text.`);
    }
  }
  const named = new Set<number>();
  for (const [kind, items] of [['edit', edits], ['scope_add', add], ['scope_remove', remove]] as const) {
    for (const [index, { findings }] of items.entries()) {
      const what = `${kind} ${index + 1}`;
      if (findings.length === 0) {
        refuse(`${what} names no finding.`);
      }
      for (const finding of findings) {
        known(finding);
        if (findings.indexOf(finding) !== findings.lastIndexOf(finding)) {
          refuse(`${what} names finding ${finding} more than once.`);
        }
        if (given.get(finding)!.result !== 'fixed') {
          refuse(`${what} names finding ${finding}, which is not answered as fixed.`);
        }
        named.add(finding);
      }
    }
  }
  for (const { finding, result } of answers) {
    if (result === 'fixed' && !named.has(finding)) {
      refuse(`finding ${finding} is answered as fixed, and no edit and no change of scope: names it.`);
    }
  }
}

interface Placed {
  edit: Edit;
  number: number;
  start: number;
  end: number;
}

function place(lines: readonly Line[], from: number, edit: Edit, number: number): Placed {
  const old = edit.old.split('\n');
  if (old.every(isBlank)) {
    refuse(`the old text of edit ${number} has no line that is not blank.`);
  }
  if (edit.new === edit.old) {
    refuse(`edit ${number} changes nothing.`);
  }
  for (const [field, text] of [['old', edit.old], ['new', edit.new]] as const) {
    if (text.endsWith('\n')) {
      refuse(`the ${field} text of edit ${number} ends with a line break.`);
    }
  }
  if (/\r(?:\n|$)/.test(edit.new)) {
    refuse(`the new text of edit ${number} is not whole lines joined with LF.`);
  }
  const starts: number[] = [];
  for (let start = from; start + old.length <= lines.length; start += 1) {
    if (old.every((text, index) => lines[start + index]!.text === text)) {
      starts.push(start);
    }
  }
  if (starts.length !== 1) {
    refuse(starts.length === 0 ? `the old text of edit ${number} does not stand in the Task below its front matter.` : `the old text of edit ${number} stands in the Task ${starts.length} times.`);
  }
  return { edit, number, start: starts[0]!, end: starts[0]! + old.length };
}

// The lines that an edit keeps: the fixed ones, and those of open decisions that it only repeats. And
// the open decision of a planner's text of which it changes or removes a line.
interface Kept {
  kept: ReadonlySet<number>;
  changed?: PlanUnit;
}

function keptBy(lines: readonly Line[], units: readonly PlanUnit[], fixed: ReadonlySet<number>, { edit, number, start, end }: Placed): Kept {
  const openAt = new Map(units.filter(isOpenDecision).flatMap((unit) => unit.lines.filter((index) => index >= start && index < end).map((index) => [index, unit] as const)));
  if (openAt.size === 0) {
    return { kept: fixed };
  }
  const held = lines.slice(start, end).map((line, index) => ({ place: start + index, text: line.text.trim(), fixed: fixed.has(start + index) })).filter((line) => line.fixed || openAt.has(line.place));
  const common = commonPlaces(held, edit.new === '' ? [] : edit.new.split('\n').map((text) => text.trim())) ?? refuse(`edit ${number} moves too many lines of the Task's decisions to compare them.`);
  if (held.some((line) => line.fixed && !common.has(line.place))) {
    // The fixed lines do not stand in the new text in their order, so replaced() refuses the edit.
    return { kept: fixed };
  }
  const changed = new Set([...openAt].filter(([index]) => !common.has(index)).map(([, unit]) => unit));
  if (changed.size > 1) {
    refuse(`edit ${number} changes ${changed.size} decisions of the Task. Each needs an edit of its own.`);
  }
  const [one] = changed;
  if (one !== undefined && edit.decision === null) {
    refuse(`edit ${number} changes a decision of the Task, and its field decision does not say what is decided now.`);
  }
  return { kept: new Set([...fixed, ...common]), ...(one === undefined ? {} : { changed: one }) };
}

const NO_ITEM = 'the correction of a decision would not show as a list item, because a code block or an HTML block without its end takes it in, or because of its own text.';

// Adds the items under the last item of the planner's first list, indented as its first one, or under a
// new heading at the end. A last item that is indented less gives the indentation, because the new ones
// would be nested in it otherwise. What has to stay with the last item stays above them, with a blank line
// between, because an HTML block goes on to one. What else stands below it becomes no part of them: their
// text begins further in than the line below does, and where that line is right below and begins a unit
// that is no item, a blank line comes before it. An answer with an item that would still not show is refused.
function withItems(lines: readonly Line[], items: readonly string[]): Line[] {
  if (items.length === 0) {
    return [...lines];
  }
  const units = planUnits(lines.map((line) => line.text));
  const first = units.find((unit) => unit.list !== undefined);
  const last = first && units.findLast((unit) => unit.list === first.list);
  if (last !== undefined && units.some((unit) => unit.form === 'heading' && last.beside.has(unit.lines[0]!))) {
    refuse('a heading is kept with the last item of the planner\'s list, so the correction of a decision has no place under that item.');
  }
  const at = last === undefined ? lines.length : last.lines.at(-1)! + 1;
  const eol = lines[at - 1]?.eol || lines[at - 2]?.eol || '\n';
  const [start = '', end = ''] = [first, last].map((unit) => unit && lines[unit.lines[0]!]!.text);
  const model = indentOf(end) < indentOf(start) ? end : start;
  const below = lines.slice(at).find((line) => !isBlank(line.text))?.text ?? '';
  const gap = Math.max(1, indentOf(below) - indentOf(model));
  if (gap > 4) {
    // Behind more than four spaces the text of an item would not begin further in.
    refuse('the line below the last item of the planner\'s list is indented too far to add the correction of a decision above it.');
  }
  const head = last !== undefined ? (last.beside.size > 0 ? [''] : []) : [...(isBlank(lines.at(-1)?.text ?? '') ? [] : ['']), '## Decisions taken without asking', ''];
  const foot = units.some((unit) => unit.lines[0] === at && unit.form !== 'item') ? [''] : [];
  const added = [...head, ...items.map((item) => `${/^\s*/.exec(model)![0]}-${' '.repeat(gap)}${item}`), ...foot];
  const result = [...lines.slice(0, at), ...added.map((text) => ({ text, eol })), ...lines.slice(at)];
  const { units: after, swallowed } = readPlannerText(result.map((line) => line.text));
  const begun = new Set(after.filter((unit) => unit.form === 'item').map((unit) => unit.lines[0]!));
  const stands = (item: string, index: number): boolean => {
    const own = at + head.length + index;
    return begun.has(own) && !swallowed.has(own) && !showsNothing(item);
  };
  if (!items.every(stands)) {
    refuse(NO_ITEM);
  }
  return result;
}

// Protected lines take their places first. The ordinary lines then reuse the bytes of an equal
// original, each original once. What is left is fresh text, redacted run by run. It names the decision
// that the edit corrects.
function replaced(lines: readonly Line[], { kept: guarded, changed: corrects }: Kept, what: string, { edit, number, start, end }: Placed, redact: (text: string) => string): Line[] {
  const texts = edit.new === '' ? [] : edit.new.split('\n');
  const trimmed = texts.map((text) => text.trim());
  const reused = new Map<number, Line>();
  const ordinary: Line[] = [];
  let from = 0;
  for (let index = start; index < end; index += 1) {
    const line = lines[index]!;
    if (!guarded.has(index)) {
      ordinary.push(line);
      continue;
    }
    const at = trimmed.indexOf(line.text.trim(), from);
    if (at < 0) {
      refuse(`edit ${number} drops, changes or moves a protected line of the Task (${what}).`);
    }
    reused.set(at, line);
    from = at + 1;
  }
  // Equal lines are together, and the last of them is the first in the Task.
  const equal = new Map<string, Line[]>();
  for (const line of ordinary.toReversed()) {
    const others = equal.get(line.text);
    if (others === undefined) {
      equal.set(line.text, [line]);
    } else {
      others.push(line);
    }
  }
  for (const [at, text] of texts.entries()) {
    const same = reused.has(at) ? undefined : equal.get(text)?.pop();
    if (same !== undefined) {
      reused.set(at, same);
    }
  }
  const eol = lines[start]!.eol || lines[start - 1]?.eol || '\n';
  const result: Line[] = [];
  for (let at = 0; at < texts.length; at += 1) {
    const line = reused.get(at);
    if (line !== undefined) {
      result.push(line);
      continue;
    }
    const first = at;
    while (at + 1 < texts.length && !reused.has(at + 1)) {
      at += 1;
    }
    result.push(...redact(texts.slice(first, at + 1).join('\n')).split('\n').map((text) => ({ text, eol, ...(corrects === undefined ? {} : { corrects }) })));
  }
  return result;
}

export interface TargetedRevision {
  task: string;
  answers: RevisionAnswer[];
}

// lastWord picks the protected lines, before the edits and after them. In a planner's text each edit that
// changes another decision gives an item of the planner's list, in the order of the decisions.
// Throws UnusableAnswer on the first fault. Redaction comes after matching, so an edit can name a line
// that redaction changes.
export async function applyTargeted(task: string, lastWord: LastWord, output: TargetedOutput, grounds: ScopeGrounds, redact: (text: string) => string): Promise<TargetedRevision> {
  const lines = linesOf(task);
  const from = bodyStart(lines);
  const guarded = keptIndexes(task, lastWord);
  const before = readPlannerText(lines.map((line) => line.text));
  // Only in a planner's text does an edit change a decision with its field decision.
  const units = lastWord === 'planner' ? before.units : [];
  const what = { planner: PLANNER_KINDS, other: PROTECTED_KINDS, unknown: 'every line, because no planner is known to have written it' }[lastWord];
  const nameable = [...guarded, ...units.filter((unit) => unit.decision).flatMap((unit) => unit.lines)];
  const mayWaitOn = new Set([...lines.slice(1, Math.max(1, from - 1)), ...nameable.map((index) => lines[index]!)].map((line) => line.text.trim()).filter((text) => text !== ''));
  checkAnswers(output, grounds.findings.length, mayWaitOn);
  const scope = await changedScopeLine(task, lastWord, output, grounds);
  if (scope !== undefined && 'fault' in scope) {
    throw new UnusableAnswer(scope.fault);
  }
  // In Markdown a carriage return ends a line, also without LF, so what follows it would escape planUnits.
  const broken = output.edits.findIndex((edit) => /\r[^\n]/.test(edit.new));
  if (broken >= 0) {
    refuse(`the new text of edit ${broken + 1} is not whole lines joined with LF.`);
  }
  const placed = output.edits.map((edit, index) => place(lines, from, edit, index + 1)).sort((a, b) => a.start - b.start);
  const fixed = new Set(guarded);
  const changed = new Set<PlanUnit>();
  const items: string[] = [];
  const edited: Line[] = [];
  let next = 0;
  for (const [index, item] of placed.entries()) {
    const above = placed[index - 1];
    if (above !== undefined && item.start < above.end) {
      refuse(`edits ${Math.min(above.number, item.number)} and ${Math.max(above.number, item.number)} overlap.`);
    }
    const by = keptBy(lines, units, fixed, item);
    edited.push(...lines.slice(next, item.start), ...replaced(lines, by, what, item, redact));
    if (by.changed !== undefined) {
      changed.add(by.changed);
      items.push(redact(item.edit.decision!.trim()));
    }
    next = item.end;
  }
  edited.push(...lines.slice(next));
  const result = withItems(edited, items);
  // Only the source's last line can lack an ending. Followed by another line, it takes that one's.
  const ended = result.map((line, index) => (line.eol === '' && index < result.length - 1 ? { ...line, eol: result[index + 1]!.eol } : line));
  // The Task ends as before: with an ending, or without one when its last line had none.
  const last = ended.at(-1)!;
  ended[ended.length - 1] = { ...last, eol: lines.at(-1)!.eol === '' ? '' : last.eol };
  // No edit reaches the front matter, so its lines keep their places.
  if (scope !== undefined) {
    const at = lines.findIndex((line) => line.text === scope.before);
    ended[at] = { ...ended[at]!, text: scope.after };
  }
  const revised = ended.map((line) => line.text + line.eol).join('');
  if (!(lastWord === 'planner' ? unitsStand(before, changed, ended) : staysProtected(task, revised, lastWord))) {
    refuse('a protected line of the Task is free after the edits.');
  }
  if (!nothingAdded(before, lastWord, ended)) {
    refuse('a line is added to a protected item or paragraph of the Task.');
  }
  // A finding that waits on the scope: line shows it as the saved Task has it.
  const shown = (line: string): string => (line.trim() === scope?.before ? scope.after : line.trim());
  return {
    task: revised,
    answers: output.answers.map((answer) => ({ ...answer, reason: redact(answer.reason.trim()), line: answer.line === null ? null : redact(shown(answer.line)) })),
  };
}
