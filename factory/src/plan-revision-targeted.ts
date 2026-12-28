// A targeted plan revision: Codex returns edits tied to findings and an answer for each finding.
// The first fault refuses the whole answer. Lines that no edit replaces keep their bytes,
// except for the ending of the last line where the end of the Task changes.
import * as z from 'zod/v4';
import type { CodexTask } from './gate.js';
import { issues } from './review.js';
import { SKILL_BLOCKS_LINE } from './skills.js';
import { TASK_DIR } from './task-file.js';

export const ANSWER_RESULTS = ['fixed', 'dropped', 'waits'] as const;

// Findings are numbered from one, as the prompt lists them.
const editSchema = z.strictObject({ findings: z.array(z.int()), old: z.string(), new: z.string() });
const answerSchema = z.strictObject({ finding: z.int(), result: z.enum(ANSWER_RESULTS), reason: z.string(), line: z.string().nullable() });
export const targetedOutput = z.strictObject({ edits: z.array(editSchema), answers: z.array(answerSchema) });
export type TargetedOutput = z.infer<typeof targetedOutput>;
export type RevisionAnswer = z.infer<typeof answerSchema>;
type Edit = z.infer<typeof editSchema>;

const closed = (properties: Record<string, unknown>): Record<string, unknown> => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const TARGETED_SCHEMA: Record<string, unknown> = closed({
  edits: { type: 'array', items: closed({ findings: { type: 'array', items: { type: 'integer' } }, old: { type: 'string' }, new: { type: 'string' } }) },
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

// The caller supplies the sentence about the tools and the numbered findings, which both modes share.
export function targetedPrompt(ticket: string, task: string, { tools, findings, skills = '' }: { tools: string; findings: readonly string[]; skills?: string | undefined }): string {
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
    'Answers: give every finding exactly one, with its number, a result, a reason of one line, and a line.',
    '- fixed: your edits resolve it. At least one edit names it. No edit names a finding with another result.',
    '- dropped: the finding does not hold. What it misses stands in the Task already, or the code shows otherwise. The reason says where. Never drop a finding that holds.',
    '- waits: the finding holds, and it needs a change to a protected line or to the front matter, or a choice that the Task does not make. A person decides it; the reason says what is to decide.',
    '- line is null, except for a finding that waits because of a protected line or a line of the front matter: then it is that line, word for word.',
    '',
    'What you may not change:',
    '- The front matter (the leading block between the --- lines).',
    '- The protected lines: every line of a decisions section, its heading included, and every list item or paragraph that holds a quotation or names an approval, a waiver or a grant. When old holds a protected line, new holds it too, word for word and in the same order.',
    '- The decisions. Add no decision, take none back and reword none. Where a choice is missing, the finding waits, also where you could guess the choice.',
    '',
    'Also:',
    '- Refer to the repository\'s files by repository-relative paths only, never by an absolute path or a path outside the repository.',
    '- Comply with the repository\'s architecture decision records (ADRs), and add no requirement of your own.',
    '- Answer with JSON matching the output schema: edits and answers.',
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

function checkAnswers({ edits, answers }: TargetedOutput, count: number, mayWaitOn: ReadonlySet<string>): void {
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
  for (const [index, { findings }] of edits.entries()) {
    if (findings.length === 0) {
      refuse(`edit ${index + 1} names no finding.`);
    }
    for (const finding of findings) {
      known(finding);
      if (findings.indexOf(finding) !== findings.lastIndexOf(finding)) {
        refuse(`edit ${index + 1} names finding ${finding} more than once.`);
      }
      if (given.get(finding)!.result !== 'fixed') {
        refuse(`edit ${index + 1} names finding ${finding}, which is not answered as fixed.`);
      }
      named.add(finding);
    }
  }
  for (const { finding, result } of answers) {
    if (result === 'fixed' && !named.has(finding)) {
      refuse(`finding ${finding} is answered as fixed and no edit names it.`);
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
function replaced(lines: readonly Line[], guarded: ReadonlySet<number>, { edit, number, start, end }: Placed, redact: (text: string) => string): Line[] {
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
      refuse(`edit ${number} drops, changes or moves a protected line of the Task (a decision, a quotation, an approval, a waiver or a grant).`);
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

// guarded holds the indexes of the protected lines in the Task's lines. Throws UnusableAnswer on
// the first fault. Redaction comes after matching, so an edit can name a line that redaction changes.
export function applyTargeted(task: string, guarded: readonly number[], output: TargetedOutput, count: number, redact: (text: string) => string): TargetedRevision {
  const lines = linesOf(task);
  const from = bodyStart(lines);
  const mayWaitOn = new Set([...lines.slice(1, Math.max(1, from - 1)), ...guarded.map((index) => lines[index]!)].map((line) => line.text.trim()).filter((text) => text !== ''));
  checkAnswers(output, count, mayWaitOn);
  const placed = output.edits.map((edit, index) => place(lines, from, edit, index + 1)).sort((a, b) => a.start - b.start);
  const kept = new Set(guarded);
  const result: Line[] = [];
  let next = 0;
  for (const [index, item] of placed.entries()) {
    const before = placed[index - 1];
    if (before !== undefined && item.start < before.end) {
      refuse(`edits ${Math.min(before.number, item.number)} and ${Math.max(before.number, item.number)} overlap.`);
    }
    result.push(...lines.slice(next, item.start), ...replaced(lines, kept, item, redact));
    next = item.end;
  }
  result.push(...lines.slice(next));
  // Only the source's last line can lack an ending. Followed by another line, it takes that one's.
  const ended = result.map((line, index) => (line.eol === '' && index < result.length - 1 ? { ...line, eol: result[index + 1]!.eol } : line));
  // The Task ends as before: with an ending, or without one when its last line had none.
  const last = ended.at(-1)!;
  ended[ended.length - 1] = { ...last, eol: lines.at(-1)!.eol === '' ? '' : last.eol };
  return {
    task: ended.map((line) => line.text + line.eol).join(''),
    answers: output.answers.map((answer) => ({ ...answer, reason: redact(answer.reason.trim()), line: answer.line === null ? null : redact(answer.line.trim()) })),
  };
}
