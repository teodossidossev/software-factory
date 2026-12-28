// A targeted plan revision: Codex returns edits and changes of scope: tied to findings, and an answer
// for each finding. The first fault refuses the whole answer. Lines that no edit replaces keep their
// bytes, except for the ending of the last line where the end of the Task changes, and for the scope:
// line where an operation changes it.
import * as z from 'zod/v4';
import type { CodexTask } from './gate.js';
import { keptIndexes, PROTECTED_KINDS, staysProtected } from './plan-protection.js';
import { changedScopeLine, type ScopeGrounds, scopePrompt } from './plan-revision-scope.js';
import { issues } from './review.js';
import { SKILL_BLOCKS_LINE } from './skills.js';
import { TASK_DIR } from './task-file.js';
import type { LastWord } from './ticket-history.js';

export const ANSWER_RESULTS = ['fixed', 'dropped', 'waits'] as const;

// Findings are numbered from one, as the prompt lists them.
const editSchema = z.strictObject({ findings: z.array(z.int()), old: z.string(), new: z.string() });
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
  edits: { type: 'array', items: closed({ findings: NUMBERS, old: { type: 'string' }, new: { type: 'string' } }) },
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
const OWN_LIST = 'list under a heading whose whole text is “Decisions taken without asking” (case and a final colon do not count)';

// What the edits may change, in the case of the text's last word.
const MAY_CHANGE: Record<LastWord, readonly string[]> = {
  planner: [
    `- The planner had the last word on this text. So where a finding needs it, you may correct the planner's own technical choices: the items of the ${OWN_LIST}. An item is all that stands under its marker, nested items and indented paragraphs included. One that holds a quotation or a word of approval, waiver or grant anywhere in it is protected as a whole.`,
    `- The protected lines may not change. Apart from those items they are ${DECIDED} The list's heading and the text before and after the list are protected too. ${HELD}`,
    '- Take no other decision back and reword none.',
  ],
  other: [
    `- The protected lines may not change: ${DECIDED} ${HELD}`,
    `- The planner did not have the last word on this text. So the items of the ${OWN_LIST} are protected too.`,
    '- Take no decision back and reword none.',
  ],
  unknown: [
    `- You may only add lines. No planner is known to have written this text, so every line below the front matter is protected, blank ones too. ${HELD}`,
    '- Take no decision back, also not by a line that you add.',
  ],
};

// The caller supplies the sentence about the tools and the numbered findings, which both modes share.
export function targetedPrompt(ticket: string, task: string, { lastWord, tools, findings, scope: grounds, skills = '' }: {
  lastWord: LastWord; tools: string; findings: readonly string[]; scope: Pick<ScopeGrounds, 'expected' | 'sensitive'>; skills?: string | undefined;
}): string {
  const scope = scopePrompt(task, lastWord, grounds);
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
    '',
    'The scope: line of the front matter:',
    ...scope.rules,
    '',
    'Answers: give every finding exactly one, with its number, a result, a reason of one line, and a line.',
    '- fixed: your edits, scope_add or scope_remove resolve it. At least one item of these arrays names it. None names a finding with another result.',
    '- dropped: the finding does not hold. What it misses stands in the Task already, or the code shows otherwise. The reason says where. Never drop a finding that holds.',
    '- waits: the finding holds, and a person decides it. That is so when its answer would change what the user sees or does, would split the Task, or needs a change to a protected line or to the front matter that is not allowed here. It is also so when a choice is missing that neither the code nor a recorded rule settles, also where you could guess it, and when you cannot tell whose a decision is. The reason says what is to decide.',
    `- line is null, except for a finding that waits because of a protected line or a line of the front matter: then it is that line, word for word. ${scope.waitsOn}${lastWord === 'unknown' ? ' For a blank line it is the nearest line of the body above it that is not blank, or below it where none stands above.' : ''}`,
    '',
    'What you may change:',
    `- The front matter (the leading block between the --- lines) may not change${scope.allowed ? ', except for its scope: line through scope_add and scope_remove' : ''}.`,
    ...MAY_CHANGE[lastWord],
    '- After the edits every protected line still stands where it is protected. So add no heading, list marker or blank line that takes one out of its section, its paragraph or its item.',
    '',
    'A missing technical choice, when the code or a recorded rule gives the answer:',
    `- Write the choice and its reason as a new item of the first ${OWN_LIST}: directly under the last line of its last item, before any blank line that follows, and indented as the first item is.`,
    '- Without such a list, add the heading ## Decisions taken without asking with the item under it at the end of the Task.',
    '- The finding is then fixed. Add no other decision.',
    '',
    'Also:',
    '- Refer to the repository\'s files by repository-relative paths only, never by an absolute path or a path outside the repository.',
    '- Comply with the repository\'s architecture decision records (ADRs), and add no requirement of your own.',
    '- Answer with JSON matching the output schema: edits, scope_add, scope_remove and answers.',
    '',
    ...(skills === '' ? [] : [SKILL_BLOCKS_LINE, skills, '']),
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

interface Line {
  text: string;
  eol: string;
}

function linesOf(task: string): Line[] {
  const parts = task.split(/(\r?\n)/);
  const lines: Line[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    lines.push({ text: parts[index]!, eol: parts[index + 1] ?? '' });
  }
  return lines.at(-1)!.text === '' ? lines.slice(0, -1) : lines;
}

// The index of the first line below the front matter.
function bodyStart(lines: readonly Line[]): number {
  return lines[0]?.text === '---' ? lines.findIndex((line, index) => index > 0 && line.text === '---') + 1 : 0;
}

const isBlank = (text: string): boolean => text.trim() === '';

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
    if (isBlank(reason) || /[\r\n]/.test(reason)) {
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

// Protected lines take their places first. The ordinary lines then reuse the bytes of an equal
// original, each original once. What is left is fresh text, redacted run by run.
function replaced(lines: readonly Line[], guarded: ReadonlySet<number>, what: string, { edit, number, start, end }: Placed, redact: (text: string) => string): Line[] {
  const texts = edit.new === '' ? [] : edit.new.split('\n');
  const reused = new Map<number, Line>();
  const ordinary: Line[] = [];
  let from = 0;
  for (let index = start; index < end; index += 1) {
    const line = lines[index]!;
    if (!guarded.has(index)) {
      ordinary.push(line);
      continue;
    }
    const at = texts.findIndex((text, place) => place >= from && text.trim() === line.text.trim());
    if (at < 0) {
      refuse(`edit ${number} drops, changes or moves a protected line of the Task (${what}).`);
    }
    reused.set(at, line);
    from = at + 1;
  }
  for (const [at, text] of texts.entries()) {
    const same = reused.has(at) ? -1 : ordinary.findIndex((line) => line.text === text);
    if (same >= 0) {
      reused.set(at, ordinary.splice(same, 1)[0]!);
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
    result.push(...redact(texts.slice(first, at + 1).join('\n')).split('\n').map((text) => ({ text, eol })));
  }
  return result;
}

export interface TargetedRevision {
  task: string;
  answers: RevisionAnswer[];
}

// lastWord picks the protected lines, before the edits and after them. Throws UnusableAnswer on the
// first fault. Redaction comes after matching, so an edit can name a line that redaction changes.
export async function applyTargeted(task: string, lastWord: LastWord, output: TargetedOutput, grounds: ScopeGrounds, redact: (text: string) => string): Promise<TargetedRevision> {
  const lines = linesOf(task);
  const from = bodyStart(lines);
  const guarded = keptIndexes(task, lastWord);
  const what = lastWord === 'unknown' ? 'every line, because no planner is known to have written it' : PROTECTED_KINDS;
  const mayWaitOn = new Set([...lines.slice(1, Math.max(1, from - 1)), ...guarded.map((index) => lines[index]!)].map((line) => line.text.trim()).filter((text) => text !== ''));
  checkAnswers(output, grounds.findings.length, mayWaitOn);
  const scope = await changedScopeLine(task, lastWord, output, grounds);
  if (scope !== undefined && 'fault' in scope) {
    throw new UnusableAnswer(scope.fault);
  }
  const placed = output.edits.map((edit, index) => place(lines, from, edit, index + 1)).sort((a, b) => a.start - b.start);
  const kept = new Set(guarded);
  const result: Line[] = [];
  let next = 0;
  for (const [index, item] of placed.entries()) {
    const before = placed[index - 1];
    if (before !== undefined && item.start < before.end) {
      refuse(`edits ${Math.min(before.number, item.number)} and ${Math.max(before.number, item.number)} overlap.`);
    }
    result.push(...lines.slice(next, item.start), ...replaced(lines, kept, what, item, redact));
    next = item.end;
  }
  result.push(...lines.slice(next));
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
  if (!staysProtected(task, revised, lastWord)) {
    refuse('a protected line of the Task is free after the edits.');
  }
  // A finding that waits on the scope: line shows it as the saved Task has it.
  const shown = (line: string): string => (line.trim() === scope?.before ? scope.after : line.trim());
  return {
    task: revised,
    answers: output.answers.map((answer) => ({ ...answer, reason: redact(answer.reason.trim()), line: answer.line === null ? null : redact(shown(answer.line)) })),
  };
}
