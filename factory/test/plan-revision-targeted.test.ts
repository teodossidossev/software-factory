// A targeted plan revision (src/plan-revision-targeted.ts) through runRevision with a fake runCodex
// that answers through the run's own parse: the prompt, the strict answer and its refusals, the
// protected lines by their place, the bytes at the edges of an edit, and redaction after matching.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import type { CodexTask, runCodex } from '../src/gate.js';
import { renderJiraPlan } from '../src/jira-plan.js';
import { type RevisionAnswer, TARGETED_SCHEMA } from '../src/plan-revision-targeted.js';
import type { Workspace } from '../src/registry.js';
import { protectedIndexes, protectedLines } from '../src/plan-protection.js';
import { type CodexCheckSettings, REVISION_SCHEMA, revisionPrompt, type RevisionFinding, type RevisionOutcome, runRevision } from '../src/task-check-codex.js';
import { TASK_DIR } from '../src/task-file.js';
import type { LastWord } from '../src/ticket-history.js';

let temp: string;
let home: string | undefined;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sf-targeted-'));
  // The read-only sandbox reads the Claude settings of the home: an empty one of the test's own.
  home = process.env.HOME;
  process.env.HOME = join(temp, 'home');
  await mkdir(process.env.HOME);
});
after(async () => {
  if (home === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = home;
  }
  await rm(temp, { recursive: true, force: true });
});

const HEAD = '---\nticket: R-1\ntitle: Revise me\nbase: main\n---\n';
const findingsOf = (count: number): RevisionFinding[] => Array.from({ length: count }, (_, index) => ({ kind: 'missing', severity: 'major', where: `## Part ${index + 1}`, problem: `Problem ${index + 1}.`, expected: 'Say which.', checkers: ['claude'] }));
const TOKENS = { input: 100, cached_input: 10, output: 20 };

type Edit = { findings: number[]; old: string; new: string; decision?: string | null };
const edit = (old: string, next: string, ...findings: number[]): Edit => ({ findings: findings.length === 0 ? [1] : findings, old, new: next });
// An edit with the field decision, for the first finding.
const decides = (old: string, next: string, decision: string | null): Edit => ({ ...edit(old, next), decision });
const answer = (finding: number, result: RevisionAnswer['result'], extra: Partial<RevisionAnswer> = {}): RevisionAnswer => ({ finding, result, reason: `Reason ${finding}.`, line: null, ...extra });
const FIXED = [answer(1, 'fixed')];

interface Ran { outcome: RevisionOutcome; prompt: string; schema: Record<string, unknown> }
let runs = 0;
// The two arrays for scope: are empty in an answer that says nothing about either.
const withScope = (output: unknown): unknown => (typeof output === 'object' && output !== null && 'edits' in output && !('scope_add' in output) && !('scope_remove' in output) ? { scope_add: [], scope_remove: [], ...output } : output);
// The text is a planner's, unless the test says whose; null gives the run no case. config holds the
// files of the configuration directory by their path; one with null cannot be read.
async function revise(task: string, output: unknown, { count = 1, targeted = true, token, word = 'planner', config = {} }: { count?: number; targeted?: boolean; token?: string; word?: LastWord | null; config?: Record<string, string | null> } = {}): Promise<Ran> {
  const dir = join(temp, `run-${runs += 1}`);
  for (const [path, text] of Object.entries(config)) {
    await mkdir(dirname(join(dir, 'config', path)), { recursive: true });
    await writeFile(join(dir, 'config', path), text ?? 'Closed.\n', { mode: text === null ? 0o000 : 0o600 });
  }
  const [work, root, stateDir] = [join(dir, 'work'), join(dir, 'check', 'repo'), join(dir, 'state')];
  for (const path of [join(work, TASK_DIR), join(root, TASK_DIR), stateDir]) {
    await mkdir(path, { recursive: true });
  }
  if (token !== undefined) {
    await writeFile(join(stateDir, 'mcp-token'), `${token}\n`, { mode: 0o600 });
  }
  const workspace: Workspace = { name: 'app', readCheckout: work, workCheckout: work };
  const settings: CodexCheckSettings = { gate: { on: true, codexPath: join(temp, 'codex') }, model: 'gpt-x', timeoutMs: 900_000, maxTokens: 10_000 };
  const seen = { prompt: '', schema: {} as Record<string, unknown> };
  const codex = (async <T>(prompt: string, _options: unknown, asked: CodexTask<T>) => {
    Object.assign(seen, { prompt, schema: asked.schema });
    const parsed = asked.parse(withScope(output));
    return parsed.ok ? { ok: true, output: parsed.output, tokens: TOKENS, startedAt: 'a', endedAt: 'b' } : { ok: false, message: parsed.message, tokens: TOKENS, startedAt: 'a', endedAt: 'b' };
  }) as unknown as typeof runCodex;
  const outcome = await runRevision({
    workspace, ticket: 'R-1', task, findings: findingsOf(count), record: { commit: 'c'.repeat(40), output: null }, ...(targeted ? { targeted } : {}), ...(word === null ? {} : { lastWord: word }), stateDir, worktreeRoot: join(dir, 'worktrees'), configDir: join(dir, 'config'), sandbox: true, signal: new AbortController().signal,
    prepare: async () => ({ root, images: [], remove: async () => undefined }),
  }, settings, { findBwrap: () => '/usr/bin/bwrap', runCodex: codex });
  return { outcome, ...seen };
}

async function revised(task: string, edits: Edit[], options: { answers?: RevisionAnswer[]; token?: string; word?: LastWord | null } = {}): Promise<string> {
  const answers = options.answers ?? FIXED;
  const { outcome } = await revise(task, { edits, answers }, { ...options, count: answers.length });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  return outcome.task;
}

async function refusal(task: string, output: unknown, count = 1, word: LastWord | null = 'planner'): Promise<string> {
  const { outcome } = await revise(task, output, { count, word });
  assert.ok(!outcome.ok, JSON.stringify(outcome));
  assert.deepEqual([outcome.kind, outcome.tokens], ['failed', TOKENS]);
  return outcome.error;
}

test('the mode picks the prompt and the schema: without targeted the prompt, the schema and the answer of a whole Task; with it edits and answers, and the prompt tells a dropped finding from one that waits', async () => {
  const task = `${HEAD}\n# R-1\n\nChange the README.\n`;
  const plain = await revise(task, { task }, { targeted: false });
  assert.deepEqual([plain.outcome, plain.prompt, plain.schema], [{ ok: true, task, tokens: TOKENS }, revisionPrompt('R-1', task, findingsOf(1)), REVISION_SCHEMA]);
  const { outcome, prompt, schema } = await revise(task, { edits: [], answers: [answer(1, 'dropped')] });
  assert.deepEqual([outcome, schema], [{ ok: true, task, answers: [answer(1, 'dropped')], tokens: TOKENS }, TARGETED_SCHEMA]);
  const dropped = prompt.split('\n').find((line) => line.startsWith('- dropped: '))!;
  assert.match(dropped, /does not hold.*stands in the Task already, or the code shows otherwise.*reason says where/);
  const waits = prompt.split('\n').find((line) => line.startsWith('- waits: '))!;
  assert.match(waits, /finding holds.*can lose or delete data, touches security, permissions or money, changes the steps of a workflow or who reviews and decides, or splits the Task.*recorded rules contradict each other.*none of the three sources settles.*a change of a protected line, or of the front matter where the rules for scope: do not answer it/);
  assert.ok(prompt.includes('\n1. [major] [missing] ## Part 1: Problem 1. Expected: Say which. (found by the Claude check)\n'));
  assert.ok(prompt.endsWith(`<task>\n${task}\n</task>`));
  // The other mode's answer is refused by the mode of the launch.
  assert.match(await refusal(task, { task }), /^The revision's answer cannot be used: /);
  assert.match(((await revise(task, { edits: [], answers: [] }, { targeted: false })).outcome as { error: string }).error, /^Codex returned an invalid revision: /);
  // Codex's strict output needs every object closed with all its fields required.
  const objects = (value: unknown): Array<Record<string, unknown>> => (typeof value !== 'object' || value === null ? [] : [...('properties' in value ? [value as Record<string, unknown>] : []), ...Object.values(value).flatMap(objects)]);
  assert.equal(objects(TARGETED_SCHEMA).length, 5);
  assert.deepEqual(TARGETED_SCHEMA.required, ['edits', 'scope_add', 'scope_remove', 'answers']);
  for (const object of objects(TARGETED_SCHEMA)) {
    assert.deepEqual([object.additionalProperties, object.required], [false, Object.keys(object.properties as object)]);
  }
});

test('valid answers: an edit, two edits for one finding, one edit for two findings, a deletion, an insertion by a repeated neighbor, and no edits at all', async () => {
  const task = `${HEAD}\n# R-1\n\nOne.\nTwo.\nThree.\n\nFour.\n`;
  const body = (text: string): string => `${HEAD}\n# R-1\n\n${text}`;
  assert.equal(await revised(task, [edit('Two.', 'Two, in README.md.')]), body('One.\nTwo, in README.md.\nThree.\n\nFour.\n'));
  // In the order of the answer, not of the Task.
  assert.equal(await revised(task, [edit('Four.', '4.'), edit('One.\nTwo.', '1.\n2.')]), body('1.\n2.\nThree.\n\n4.\n'));
  assert.equal(await revised(task, [edit('One.', '1.', 2, 1)], { answers: [answer(2, 'fixed'), answer(1, 'fixed')] }), body('1.\nTwo.\nThree.\n\nFour.\n'));
  assert.equal(await revised(task, [edit('Two.\nThree.', '')]), body('One.\n\nFour.\n'));
  assert.equal(await revised(task, [edit('Two.', 'Two.\n\nTwo and a half.')]), body('One.\nTwo.\n\nTwo and a half.\nThree.\n\nFour.\n'));
  // Adjacent edits do not overlap.
  assert.equal(await revised(task, [edit('One.', '1.'), edit('Two.', '2.')]), body('1.\n2.\nThree.\n\nFour.\n'));
  const none = await revise(task, { edits: [], answers: [answer(1, 'dropped'), answer(2, 'waits', { reason: '  Which file?  ' }), answer(3, 'waits', { line: '  base: main ' })] }, { count: 3 });
  assert.deepEqual(none.outcome, { ok: true, task, answers: [answer(1, 'dropped'), answer(2, 'waits', { reason: 'Which file?' }), answer(3, 'waits', { line: 'base: main' })], tokens: TOKENS });
});

test('the first fault refuses the whole answer, in words that name it: a wrong form, missing, repeated and unknown findings, reasons, lines, results against edits, and edits that do not fit', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.\n\n## Behaviour\n\nOne.\nSame.\n\nSame.\nTwo.\n`;
  const said = 'The revision\'s answer cannot be used: ';
  const one = edit('One.', '1.');
  const cases: Array<[edits: unknown[], answers: unknown[], fault: string | RegExp, count?: number]> = [
    [[one], [answer(1, 'fixed'), answer(2, 'dropped')], 'finding 3 has no answer.', 3],
    [[], [], 'finding 1 has no answer.'],
    [[one], [...FIXED, answer(1, 'dropped')], 'finding 1 has more than one answer.'],
    [[one], [...FIXED, answer(2, 'dropped')], 'finding 2 is not in the list.'],
    [[one], [answer(0, 'fixed')], 'finding 0 is not in the list.'],
    [[edit('One.', '1.', 4)], FIXED, 'finding 4 is not in the list.'],
    [[], [answer(1, 'dropped', { reason: ' ' })], 'the reason of finding 1 is not one line of text.'],
    [[], [answer(1, 'dropped', { reason: 'One\ntwo' })], 'the reason of finding 1 is not one line of text.'],
    [[], [answer(1, 'dropped', { line: '- Two rounds.' })], 'finding 1 names a line and does not wait.'],
    [[], [answer(1, 'waits', { line: 'One.' })], 'the line of finding 1 is neither a protected line nor one of the front matter.'],
    [[], [answer(1, 'waits', { line: '' })], 'the line of finding 1 is neither a protected line nor one of the front matter.'],
    [[{ ...one, findings: [] }], FIXED, 'edit 1 names no finding.'],
    [[edit('One.', '1.', 1, 1)], FIXED, 'edit 1 names finding 1 more than once.'],
    [[one], [answer(1, 'dropped')], 'edit 1 names finding 1, which is not answered as fixed.'],
    [[one], [answer(1, 'waits')], 'edit 1 names finding 1, which is not answered as fixed.'],
    [[one], [answer(1, 'fixed'), answer(2, 'fixed')], 'finding 2 is answered as fixed, and no edit and no change of scope: names it.', 2],
    [[one, edit('', 'New.')], FIXED, 'the old text of edit 2 has no line that is not blank.'],
    [[edit('\n  ', 'New.')], FIXED, 'the old text of edit 1 has no line that is not blank.'],
    [[edit('One.', 'One.')], FIXED, 'edit 1 changes nothing.'],
    [[edit('One', '1')], FIXED, 'the old text of edit 1 does not stand in the Task below its front matter.'],
    [[edit(' One.', '1.')], FIXED, 'the old text of edit 1 does not stand in the Task below its front matter.'],
    [[edit('base: main', 'base: other')], FIXED, 'the old text of edit 1 does not stand in the Task below its front matter.'],
    [[edit('Same.', 'Other.')], FIXED, 'the old text of edit 1 stands in the Task 2 times.'],
    // A final LF would name or add a blank line: the blank line after "Same." stands there.
    [[edit('One.\nSame.\n', '1.\nSame.')], FIXED, 'the old text of edit 1 ends with a line break.'],
    [[edit('One.', '1.\n')], FIXED, 'the new text of edit 1 ends with a line break.'],
    [[edit('One.', '\n')], FIXED, 'the new text of edit 1 ends with a line break.'],
    [[edit('One.\nSame.\n', '1.\nSame.\n')], FIXED, 'the old text of edit 1 ends with a line break.'],
    [[edit('One.', 'One.\r\n1.')], FIXED,'the new text of edit 1 is not whole lines joined with LF.'],
    [[edit('Same.\nTwo.', 'Other.'), edit('Two.', '2.')], FIXED, 'edits 1 and 2 overlap.'],
    [[one, { ...one, new: 'I.' }], FIXED, 'edits 1 and 2 overlap.'],
    // The form. An index can be redacted when a variable of the environment has that digit as its value.
    [[{ ...one, findings: ['1'] }], FIXED, /^edits\.\S+\.findings\.\S+: /],
    [[{ ...one, findings: [1.5] }], FIXED, /^edits\.\S+\.findings\.\S+: /],
    [[{ ...one, extra: true }], FIXED, /^edits\.\S+: /],
    [[one], [{ finding: 1, result: 'fixed', reason: 'Yes.' }], /^answers\.\S+\.line: /],
    [[one], [answer(1, 'solved' as 'fixed')], /^answers\.\S+\.result: /],
  ];
  for (const [edits, answers, fault, count] of cases) {
    const error = await refusal(task, { edits, answers }, count);
    if (typeof fault === 'string') {
      assert.equal(error, `${said}${fault}`);
    } else {
      assert.ok(error.startsWith(said), error);
      assert.match(error.slice(said.length), fault);
    }
  }
  assert.match(await refusal(task, { edits: [] }), /^The revision's answer cannot be used: answers: /);
});

test('the two arrays for scope: are required and may be empty, and their items are strict; an operation names findings as an edit does: known ones, each once, all answered as fixed', async () => {
  const task = `${HEAD.replace('base: main\n', 'base: main\nscope: [src/a.ts]\n')}\n# R-1\n\nOne.\n`;
  const said = 'The revision\'s answer cannot be used: ';
  const dropped = [answer(1, 'dropped')];
  assert.deepEqual((await revise(task, { edits: [], scope_add: [], scope_remove: [], answers: dropped })).outcome, { ok: true, task, answers: dropped, tokens: TOKENS });
  const add = (...findings: number[]) => ({ findings, path: 'src/b.ts' });
  const remove = (...findings: number[]) => ({ findings, entry: 'src/a.ts' });
  const cases: Array<[scope: Record<string, unknown>, answers: RevisionAnswer[], fault: string | RegExp]> = [
    [{ scope_add: [] }, dropped, /^scope_remove: /],
    [{ scope_remove: [] }, dropped, /^scope_add: /],
    [{ scope_add: [{ ...add(1), action: 'create' }], scope_remove: [] }, FIXED, /^scope_add\.\S+: /],
    [{ scope_add: [{ findings: [1] }], scope_remove: [] }, FIXED, /^scope_add\.\S+\.path: /],
    [{ scope_add: [], scope_remove: [{ findings: [1], path: 'src/a.ts' }] }, FIXED, /^scope_remove\.\S+/],
    [{ scope_add: [add()], scope_remove: [] }, FIXED, 'scope_add 1 names no finding.'],
    [{ scope_add: [add(2)], scope_remove: [] }, FIXED, 'finding 2 is not in the list.'],
    [{ scope_add: [], scope_remove: [remove(1, 1)] }, FIXED, 'scope_remove 1 names finding 1 more than once.'],
    [{ scope_add: [add(1)], scope_remove: [] }, dropped, 'scope_add 1 names finding 1, which is not answered as fixed.'],
    [{ scope_add: [], scope_remove: [remove(1)] }, [answer(1, 'waits')], 'scope_remove 1 names finding 1, which is not answered as fixed.'],
    [{ scope_add: [], scope_remove: [] }, FIXED, 'finding 1 is answered as fixed, and no edit and no change of scope: names it.'],
  ];
  for (const [scope, answers, fault] of cases) {
    const error = await refusal(task, { edits: [], answers, ...scope });
    assert.ok(error.startsWith(said), error);
    if (typeof fault === 'string') {
      assert.equal(error, `${said}${fault}`);
    } else {
      assert.match(error.slice(said.length), fault);
    }
  }
});

test('protection belongs to the lines that the scanner picks, by their place, here after another\'s last word: an equal ordinary line elsewhere can be edited, and inside an edit the protected line takes the first place and keeps its bytes', async () => {
  const word = 'other';
  const task =`${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Two rounds.\n- One card.\n`;
  const lines = task.split('\n');
  assert.deepEqual(protectedIndexes(task).map((index) => lines[index]), protectedLines(task));
  assert.deepEqual(protectedIndexes(task), [lines.indexOf('## Decisions'), lines.indexOf('- Two rounds.')]);
  // Outside the edit that would hold the protected one.
  assert.equal(await revised(task, [edit('- Two rounds.\n- One card.', '- Three rounds.\n- One card.')], { word }), task.replace('- Two rounds.\n- One card.', '- Three rounds.\n- One card.'));
  // Inside it: of the two equal lines one is protected, so one of them can go, not both.
  const both = '## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Two rounds.';
  assert.equal(await revised(task, [edit(both, '## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Three rounds.')], { word }), task.replace(both, '## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Three rounds.'));
  const said = 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (a decision, a quotation, an approval, a waiver or a grant).';
  // An equal line that stays elsewhere does not stand for the removed protected one.
  for (const [old, next] of [[both, '## Decisions\n\n## Behaviour'], ...['## Decisions', '- Two rounds.\n\n## Decisions', '## Decisions\n\n- Two rounds, at most.'].map((text) => ['## Decisions\n\n- Two rounds.', text])] as Array<[string, string]>) {
    assert.equal(await refusal(task, { edits: [edit(old, next)], answers: FIXED }, 1, word), said);
  }
  // Compared trimmed: the answer's own indentation is not taken over, and an added line stays.
  const quoted = `${HEAD}\n# R-1\n\n  Show “plan revised” on the card.  \r\nChange it.\n\nLast.\n`;
  assert.equal(await revised(quoted, [edit('  Show “plan revised” on the card.  ', 'Show “plan revised” on the card.\nSee README.md.')], { word }), quoted.replace('card.  \r\n', 'card.  \r\nSee README.md.\r\n'));
  // The first of two equal new lines is the protected one: its ending is CRLF, the ordinary one's LF.
  const twin = `${HEAD}\n# R-1\n\nSame.\n\nSame.\r\nAs “agreed before”.\n`;
  assert.equal(await revised(twin, [edit('Same.\n\nSame.\nAs “agreed before”.', 'Same.\nSame.\nNew.\nAs “agreed before”.')], { word }), `${HEAD}\n# R-1\n\nSame.\r\nSame.\nNew.\nAs “agreed before”.\n`);
  // A line of the front matter or a protected one can be what a finding waits for.
  for (const line of ['title: Revise me', '- Two rounds.', '## Decisions']) {
    assert.deepEqual((await revise(task, { edits: [], answers: [answer(1, 'waits', { line })] }, { word })).outcome, { ok: true, task, answers: [answer(1, 'waits', { line })], tokens: TOKENS });
  }
});

test('the prompt says what may change in each of the three cases, where the answer to a missing choice comes from and goes, and what waits; a run without a case has the one that only adds', async () => {
  const task = `${HEAD}\n# R-1\n\nChange the README.\n`;
  const promptOf = async (word: LastWord | null): Promise<string[]> => (await revise(task, { edits: [], answers: [answer(1, 'dropped')] }, { word })).prompt.split('\n');
  const [planner, other, unknown] = [await promptOf('planner'), await promptOf('other'), await promptOf('unknown')];
  const says = (prompt: string[], words: RegExp): boolean => prompt.some((line) => words.test(line));
  assert.ok(says(planner, /next heading of the same or a higher level\. A paragraph with a line of = or - right under it is a heading too, of level 1 or 2, and a line in a code block or an HTML block is none\. One in an item or a block quote ends no section outside it\./));
  assert.ok(says(planner, /every heading in a decisions section, with the line of = or - under it.*A paragraph with such words stays also where a line of = or - under it makes it a heading/));
  assert.deepEqual([planner, other, unknown].map((prompt) => says(prompt, /Add no line of = or - right under one, and put no such line of the Task into a code block or an HTML block\. Give every code block and HTML block that you write or change its end/)), [true, false, false]);
  assert.ok(says(planner, /planner had the last word.*A decision is one list item or one paragraph in it.*indented as far as its text, nested items and paragraphs included.*indented less is a decision of its own\. In a block quote that stands in no item, each list item and each paragraph is one too\. So is a code block, fenced or indented, or an HTML block that stands in no item/));
  assert.ok(says(planner, /may correct the planner's own choices: the items of the list under a heading whose whole text is “Decisions taken without asking”.*decision null.*A paragraph, a block quote, a code block or an HTML block that stands in none of these items is another decision\. After the first item it ends the list, and so does a rule/));
  assert.ok(says(planner, /goes against a recorded rule, change so far that it agrees with the rule, and no further.*an edit of its own.*field decision holds one line.*which rule the old decision went against, with its file and section\. The factory adds this line/));
  assert.ok(says(planner, /protected lines may not change, also not with a decision.*items of that list included.*user or owner.*decided, said, answered, wants, wanted, chose, chosen, agreed, confirmed;.*the owner's yes.*word of approval, waiver or grant anywhere in it.*every heading in a decisions section.*indented deeper than the marker of a protected item is protected with it.*a block quote, a code block or an HTML block right under a protected item or paragraph\..*A quotation alone protects nothing/));
  assert.ok(says(planner, /^- decision is null, except in an edit that changes or removes a line of a decision/));
  assert.ok(says(planner, /^- line is null, except for .*another line of a decisions section/));
  assert.deepEqual([planner, other, unknown].map((prompt) => says(prompt, /Put no line between two lines of a protected item or paragraph, and leave out no blank line or marker that keeps two decisions apart/)), [true, false, false]);
  assert.ok(says(other, /protected lines may not change: every line of a decisions section/));
  assert.ok(says(other, /planner did not have the last word.*items of the list under .*“Decisions taken without asking”.* are protected too/));
  assert.ok(says(unknown, /only add lines.*every line below the front matter is protected, blank ones too/));
  assert.deepEqual([planner, other, unknown].map((prompt) => [says(prompt, /may correct/), says(prompt, /only add lines/), says(prompt, /For a blank line it is the nearest line of the body above it that is not blank, or below it/)]), [[true, false, false], [false, false, false], [false, true, true]]);
  for (const prompt of [planner, other, unknown]) {
    assert.ok(says(prompt, /^- The front matter .* may not change/));
    assert.ok(says(prompt, /the choice, its reason and the place that the answer comes from as a new item of the first list under .*“Decisions taken without asking”.*directly under the last line of its last item, before any blank line/));
    assert.ok(says(prompt, /Without such a list, add the heading ## Decisions taken without asking with the item under it at the end of the Task/));
    assert.ok(says(prompt, /^- The finding is then fixed/));
    // The three sources in their order.
    const at = prompt.findIndex((line) => /^A missing choice, a technical one or one about what the user sees or does\. The first of these three sources that settles it/.test(line));
    assert.ok(at > 0);
    assert.match(prompt[at + 1]!, /^1\. A recorded rule: an ADR, factory\/HANDBOOK\.md, the rules of the workspace, and for the dashboard factory\/web\/DESIGN\.md\./);
    assert.match(prompt[at + 2]!, /^2\. The picture of the Task/);
    assert.match(prompt[at + 3]!, /^3\. What the product does today/);
    const waits = prompt.find((line) => line.startsWith('- waits: '))!;
    for (const words of [/lose or delete data/, /security, permissions or money/, /steps of a workflow or who reviews and decides/, /splits the Task/, /recorded rules contradict each other/, /none of the three sources settles/, /change of a protected line/, /front matter where the rules for scope: do not answer it/]) {
      assert.match(waits, words);
    }
  }
  // Nothing is added to what is protected, said on the line that says what is protected.
  const own = /A clarification gets an item of its own in the list, or a paragraph of its own with a blank line above and below it and no indentation\./;
  const nothing = /, neither a new one nor one from elsewhere in the Task: none nested in it, none above or below it that goes on with it, indented or not, and none right under it but the next item of its list\. /;
  for (const [prompt, where, units] of [
    [planner, /^- The protected lines may not change, also not with a decision\./, / Add no line to a protected item, paragraph or block/],
    [other, /^- The protected lines may not change: /, / Add no line to an item, a paragraph or a block of a decisions section, or to one anywhere in the Task that names an approval, a waiver or a grant/],
    [unknown, /^- You may only add lines\./, / Add no line to an item, a paragraph or a block of a decisions section, or to one anywhere in the Task that names an approval, a waiver or a grant/],
  ] as const) {
    assert.match(prompt.find((line) => where.test(line))!, new RegExp(`${units.source}${nothing.source}${own.source}${prompt === other ? ' A line that you change in such an item, paragraph or block counts as a new one\\.' : ''}$`));
    assert.equal(prompt.filter((line) => own.test(line)).length, 1);
  }
  for (const prompt of [other, unknown]) {
    assert.ok(says(prompt, /^- decision is null in every edit\.$/));
    assert.ok(!says(prompt, /another line of a decisions section|agrees with the rule/));
  }
  assert.deepEqual(await promptOf(null), unknown);
});

const GONE = 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (a decision, a quotation, an approval, a waiver or a grant).';
const USERS = 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (in a planner\'s text: a decision of the user or the owner, an approval, a waiver, a grant or a heading of a decisions section).';
const UNSAID = 'The revision\'s answer cannot be used: edit 1 changes a decision of the Task, and its field decision does not say what is decided now.';
const FREED = 'The revision\'s answer cannot be used: a protected line of the Task is free after the edits.';
const ADDED = 'The revision\'s answer cannot be used: a line is added to a protected item or paragraph of the Task.';
const SWALLOWED = 'The revision\'s answer cannot be used: the correction of a decision would not show as a list item, because a code block or an HTML block without its end takes it in, or because of its own text.';
const LIST = '## Decisions taken without asking';
const listed = `${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.\n\n${LIST}\n\nThe planner decided:\n\n- One module.\n  It is small.\n- A map, as “the user said”.\n- One test.\n  - It is waived on CI.\n\nFor every workspace.\n\n## Files\n\n- src/a.ts\n`;

test('the planner\'s own choices: after the planner\'s last word an edit of a free item saves without a decision, also of its continuation; an item with the user\'s words or a word of approval and the heading are refused, the text around the list and another decision need a decision; after another\'s last word every item is refused', async () => {
  for (const [old, next] of [['- One module.', '- Two modules.'], ['  It is small.', '  It is small, as the others are.'], ['- One module.\n  It is small.', '']] as const) {
    assert.equal(await revised(listed, [edit(old, next)]), next === '' ? listed.replace(`${old}\n`, '') : listed.replace(old, next));
    assert.equal(await refusal(listed, { edits: [edit(old, next)], answers: FIXED }, 1, 'other'), GONE);
  }
  for (const [said, lines] of [[USERS, ['- A map, as “the user said”.', '- One test.', '  - It is waived on CI.', LIST, '## Decisions']], [UNSAID, ['The planner decided:', 'For every workspace.', '- Two rounds.']]] as const) {
    for (const old of lines) {
      assert.equal(await refusal(listed, { edits: [edit(old, `${old} Changed.`)], answers: FIXED }), said, old);
      assert.equal(await refusal(listed, { edits: [edit(old, `${old} Changed.`)], answers: FIXED }, 1, 'other'), GONE, old);
    }
  }
  // One edit may change several items of this list, and one that holds only the words of a page.
  const own = `${HEAD}\n# R-1\n\n${LIST}\n\n- One module.\n- One test.\n- The button says “Go on”.\n`;
  assert.equal(await revised(own, [decides('- One module.\n- One test.', '- Two modules.\n- Two tests.', null)]), own.replace('One module', 'Two modules').replace('One test', 'Two tests'));
  assert.equal(await revised(own, [decides('- The button says “Go on”.', '- The button says “Retry”.', null)]), own.replace('Go on', 'Retry'));
  const wants = own.replace('- One test.', '- The owner wants the short list.');
  assert.equal(await refusal(wants, { edits: [decides('- One module.\n- The owner wants the short list.', '- Two modules.\n- The long list.', 'The long list, by README.md.')], answers: FIXED }), USERS);
});

test('a finding that waits can name each line of a decisions section of a planner\'s text, and the queue gets that line; another line of the body stays refused', async () => {
  for (const line of ['- Two rounds.', '## Decisions', LIST, 'The planner decided:', '- One module.', 'It is small.', '- One test.', 'For every workspace.', 'base: main']) {
    const { outcome } = await revise(listed, { edits: [], answers: [answer(1, 'waits', { line })] });
    assert.deepEqual(outcome, { ok: true, task: listed, answers: [answer(1, 'waits', { line })], tokens: TOKENS }, line);
  }
  assert.match(await refusal(listed, { edits: [], answers: [answer(1, 'waits', { line: '- src/a.ts' })] }), /neither a protected line nor one of the front matter/);
});

const RULE = 'factory/web/DESIGN.md, The pages and the top bar';
const page = `${HEAD}\n# R-1\n\n## Decisions\n\n- The list shows “Ready” first.\n- Two columns.\n  Both are wide.\n\n## Acceptance\n\n- The page says “Nothing here”.\n`;

test('a decision against a rule changes with the edit\'s field decision, which becomes the last item of the planner\'s list: under its last item and indented as the first, or under a new heading at the end; without the field or with null the answer is refused', async () => {
  const order = decides('- The list shows “Ready” first.', '- The list shows “Working” first.', `“Working” stands first, against “Ready”: ${RULE}.`);
  const changed = page.replace('“Ready” first', '“Working” first');
  const item = `- ${order.decision}`;
  assert.equal(await revised(page, [order]), `${changed}\n${LIST}\n\n${item}\n`);
  // The end of the last line stays as it was, and a blank last line is enough before the heading.
  assert.equal(await revised(page.slice(0, -1), [order]), `${changed}\n${LIST}\n\n${item}`);
  assert.equal(await revised(`${page}\n`, [order]), `${changed}\n${LIST}\n\n${item}\n`);
  assert.equal(await revised(page.replaceAll('\n', '\r\n'), [order]), `${changed}\n${LIST}\n\n${item}\n`.replaceAll('\n', '\r\n'));
  for (const pad of ['', '  ']) {
    const list = `\n${LIST}\n\n${pad}- One.\n${pad}  - Nested.\n\n${pad}  A paragraph of one.\n`;
    for (const after of ['', '\nFor every workspace.\n', '\n## Files\n\n- src/a.ts\n']) {
      assert.equal(await revised(`${page}${list}${after}`, [order]), `${changed}${list}${pad}${item}\n${after}`);
    }
  }
  const [none, missing] = [{ ...order, decision: null }, edit(order.old, order.new)];
  for (const unsaid of [none, missing]) {
    assert.equal(await refusal(page, { edits: [unsaid], answers: FIXED }), UNSAID);
  }
  assert.equal(await refusal(page, { edits: [edit('- Two columns.\n  Both are wide.', '- Two columns.')], answers: FIXED }), UNSAID);
  assert.equal(await refusal(page, { edits: [edit('- Two columns.\n  Both are wide.', '')], answers: FIXED }), UNSAID);
});

test('several decisions: an edit of its own for each gives the items in the order of the decisions, whatever the order of the answer; two edits of one decision give two; null in one of them, or one edit for two decisions, refuses the whole answer', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n1. Two rounds.\n2. One card.\n   It is wide.\n\n   And high.\n3. One row.\n\nA paragraph.\n`;
  const [first, second, third] = [decides('1. Two rounds.', '1. Three rounds.', 'Three rounds.'), decides('2. One card.', '2. Two cards.', 'Two cards.'), decides('   And high.', '   And low.', 'Low cards.')];
  const changed = task.replace('Two rounds', 'Three rounds').replace('One card', 'Two cards').replace('high', 'low');
  assert.equal(await revised(task, [third, second, first]), `${changed}\n${LIST}\n\n- Three rounds.\n- Two cards.\n- Low cards.\n`);
  assert.equal(await refusal(task, { edits: [{ ...second, decision: null }, first], answers: FIXED }), UNSAID);
  const both = 'Three rounds by README.md, two cards by docs/adr/0001.md.';
  for (const [old, next] of [
    ['1. Two rounds.\n2. One card.', '1. Three rounds.\n2. Two cards.'], ['1. Two rounds.\n2. One card.\n   It is wide.', '1. Two rounds.'.replace('Two', 'Three')],
    ['   And high.\n3. One row.', '   And low.\n3. Two rows.'], ['3. One row.\n\nA paragraph.', '3. Two rows.\n\nAnother paragraph.'],
  ] as const) {
    assert.equal(await refusal(task, { edits: [decides(old, next, both)], answers: FIXED }), 'The revision\'s answer cannot be used: edit 1 changes 2 decisions of the Task. Each needs an edit of its own.', old);
  }
  // Lines that are only repeated count for nothing, nor do two lines of one decision.
  assert.equal(await revised(task, [decides('1. Two rounds.\n2. One card.\n   It is wide.\n\n   And high.\n3. One row.', '1. Two rounds.\n2. Two cards.\n   It is wide.\n\n   And low.\n3. One row.', 'Two low cards.')]), `${changed.replace('Three', 'Two')}\n${LIST}\n\n- Two low cards.\n`);
});

test('an edit that changes no such decision is taken with null, and a decision in it counts for nothing: a line beside a decision, an item of the planner\'s list, and a bullet that quotes a page', async () => {
  const task = `${page}\n${LIST}\n\n- One module.\n`;
  for (const [old, next] of [['- Two columns.', '- One row.\n- Two columns.'], ['  Both are wide.', '  Both are wide.\n- One row.'], ['- One module.', '- Two modules.'], ['- The page says “Nothing here”.', '- The page says “No tickets”.']] as const) {
    for (const decision of [null, 'Said for nothing.']) {
      assert.equal(await revised(task, [decides(old, next, decision)]), task.replace(old, next), old);
    }
  }
});

test('what the user or the owner decided, approvals and the headings stay in a planner\'s text, also with a decision; what only the page does can change', async () => {
  const withLine = (line: string): string => `${HEAD}\n# R-1\n\n## Decisions\n\n- Before.\n${line}\n- After.\n`;
  const said = 'Changed, by README.md.';
  for (const line of [
    '- The user said: two rounds.', '- The owner has chosen the short list.', '- The short list was chosen by the owner.', '- Two rows, agreed by the user.',
    '- The user\n  has a wish.\n  It was agreed.', '- The user has a wish.\n\n  It was agreed.', '- By the owner\'s yes of 3 December the list is short.', '- By the **owner**\'s yes of 3 December the list is short.', '- By the owner\'s clear and twice repeated yes the list is short.', '- Approved on 3 December.',
  ]) {
    const task = withLine(line);
    for (const old of line.split('\n').filter((text) => text !== '')) {
      assert.equal(await refusal(task, { edits: [decides(old, `${old} Changed.`, said)], answers: FIXED }), USERS, old);
    }
    // Together with another decision, and left out.
    assert.equal(await refusal(task, { edits: [decides(`- Before.\n${line}`, '- Other.', said)], answers: FIXED }), USERS, line);
    // An edit around it keeps its lines.
    assert.equal(await revised(task, [decides(`- Before.\n${line}\n- After.`, `- Other.\n${line}\n- After.`, said)]), `${task.replace('Before', 'Other')}\n${LIST}\n\n- ${said}\n`, line);
  }
  assert.equal(await refusal(withLine('- One.'), { edits: [decides('## Decisions', '## Notes', said)], answers: FIXED }), USERS);
  for (const line of ['- The user sees two rows.', '- The user decides in the card.']) {
    assert.equal(await revised(withLine(line), [decides(line, '- Three rows.', said)]), `${withLine('- Three rows.')}\n${LIST}\n\n- ${said}\n`);
  }
});

test('a choice that the answer adds and a decision that it corrects stand in one list, the choice first, also when the answer creates the list and names the correction first', async () => {
  const correct = decides('- Two columns.', '- Three columns.', `Three columns: ${RULE}.`);
  const add = decides('- The page says “Nothing here”.', `- The page says “Nothing here”.\n\n${LIST}\n\n- The list is short, as in the picture 1.png.`, null);
  const changed = page.replace('- Two columns.', '- Three columns.');
  assert.equal(await revised(page, [correct, add]), `${changed}\n${LIST}\n\n- The list is short, as in the picture 1.png.\n- ${correct.decision}\n`);
  const task = `${page}\n${LIST}\n\n- One module.\n`;
  assert.equal(await revised(task, [correct, decides('- One module.', '- One module.\n- The list is short, as in the picture 1.png.', null)]), `${changed}\n${LIST}\n\n- One module.\n- The list is short, as in the picture 1.png.\n- ${correct.decision}\n`);
});

test('a decision that is no line of text refuses the whole answer in all three cases, also in an edit that needs none; a good one is trimmed and redacted, and changes nothing in the words for another\'s text', async () => {
  const added = (decision: string | null): Edit => decides('- The page says “Nothing here”.', '- The page says “Nothing here”.\n- One more.', decision);
  for (const decision of ['', '  \t', 'One.\nTwo.', 'One.\rTwo.', 'One.\n']) {
    const said = (number: number): string => `The revision's answer cannot be used: the decision of edit ${number} is not one line of text.`;
    assert.equal(await refusal(page, { edits: [decides('- Two columns.', '- Three columns.', decision)], answers: FIXED }), said(1));
    for (const word of ['planner', 'other', 'unknown'] as const) {
      assert.equal(await refusal(page, { edits: [decides('## Acceptance', '## Acceptance\n\nBoth hold.', null), added(decision)], answers: FIXED }, 1, word), said(2), word);
    }
  }
  assert.match(await refusal(page, { edits: [{ ...added(null), decision: 5 }], answers: FIXED }), /^The revision's answer cannot be used: edits\.\S+\.decision: /);
  const token = 'ab12'.repeat(16);
  assert.equal(await revised(page, [decides('- Two columns.', '- Three columns.', `  Three, by ${token}. `)], { token }), `${page.replace('Two col', 'Three col')}\n${LIST}\n\n- Three, by [redacted].\n`);
  // Missing, null and given: the same result and the same words.
  const every = 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (every line, because no planner is known to have written it).';
  for (const [word, words] of [['other', GONE], ['unknown', every]] as const) {
    for (const field of [{}, { decision: null }, { decision: 'Three columns.' }]) {
      assert.equal(await revised(page, [{ ...edit('- The page says “Nothing here”.', '- The page says “Nothing here”.\n- One more.'), ...field }], { word }), `${page}- One more.\n`);
      assert.equal(await refusal(page, { edits: [{ ...edit('- Two columns.', '- Three columns.'), ...field }], answers: FIXED }, 1, word), words);
    }
  }
});

const MINE = { 'rules/app.md': 'The list is short.\n', 'rules/global.md': 'Write é plainly.\n' };
const NO_EDITS = { edits: [], answers: [answer(1, 'dropped')] };
// The settings of the workspace with a budget for the rules.
const budget = (bytes: number | string): Record<string, string> => ({ 'workflows/app.yaml': `schema_version: 1\nextends: classic\nplanning:\n  rules_max_bytes: ${bytes}\n` });

test('the prompt holds the user\'s own rule files in all three cases, and none without them; without targeted it is the same with rules, unreadable ones too', async () => {
  const task = `${HEAD}\n# R-1\n\nChange the README.\n`;
  for (const word of ['planner', 'other', 'unknown'] as const) {
    const { outcome, prompt } = await revise(task, NO_EDITS, { word, config: MINE });
    assert.ok(outcome.ok);
    assert.ok(prompt.includes('\n### workspace: rules/app.md\n\nThe list is short.\n\n### global: rules/global.md\n\nWrite é plainly.\n</rules>\n\nFindings:\n'), prompt);
    assert.match(prompt, /^1\. A recorded rule: .*own rule files stand in the <rules> block below\.$/m);
    const bare = await revise(task, NO_EDITS, { word });
    assert.deepEqual([bare.outcome.ok, bare.prompt.includes('<rules>')], [true, false]);
    assert.ok((await revise(task, NO_EDITS, { word, config: { 'rules/global.md': 'Mine.\n' } })).prompt.includes('### global: rules/global.md\n\nMine.\n</rules>'));
  }
  const plain = await revise(task, { task }, { targeted: false, config: { ...MINE, ...budget('many'), 'rules/app.md': null } });
  assert.deepEqual([plain.outcome.ok, plain.prompt], [true, revisionPrompt('R-1', task, findingsOf(1))]);
});

test('the budget of the rules: the workflow\'s before the setting, the workspace file first, a cut at a whole character with its line, and what is left out by name; a budget or a file that cannot be read fails the revision before Codex', async (t) => {
  const { SF_RULES_MAX_BYTES: before } = process.env;
  t.after(() => {
    if (before === undefined) {
      delete process.env.SF_RULES_MAX_BYTES;
    } else {
      process.env.SF_RULES_MAX_BYTES = before;
    }
  });
  const task = `${HEAD}\n# R-1\n\nChange the README.\n`;
  const rulesOf = async (config: Record<string, string>): Promise<string> => /<rules>[^]*<\/rules>/.exec((await revise(task, NO_EDITS, { config })).prompt)![0];
  // 19 bytes of the first file leave 7 for the second, which end within its é.
  const cut = /\n### workspace: rules\/app\.md\n\nThe list is short\.\n\n### global: rules\/global\.md\n\nWrite\n\[cut at the budget: 6 of 18 bytes given\]\n<\/rules>$/;
  process.env.SF_RULES_MAX_BYTES = '26';
  assert.match(await rulesOf(MINE), cut);
  process.env.SF_RULES_MAX_BYTES = '5';
  assert.match(await rulesOf({ ...MINE, ...budget(26) }), cut);
  assert.match(await rulesOf(MINE), /\nThe l\n\[cut at the budget: 5 of 19 bytes given\]\n\nNot included, read them if relevant: rules\/global\.md\n<\/rules>$/);

  const fails = async (config: Record<string, string | null>, words: RegExp): Promise<void> => {
    const { outcome, prompt } = await revise(task, NO_EDITS, { config });
    assert.ok(!outcome.ok);
    assert.deepEqual([outcome.kind, prompt], ['failed', '']);
    assert.match(outcome.error, words);
  };
  await fails({ ...MINE, ...budget('many') }, /^The plan revision could not read its rules: The plan check settings of app cannot be read: workflows\/app\.yaml:\d+:\d+: planning\.rules_max_bytes: /);
  process.env.SF_RULES_MAX_BYTES = 'many';
  await fails(MINE, /^The plan revision could not read its rules: SF_RULES_MAX_BYTES /);
  delete process.env.SF_RULES_MAX_BYTES;
  if (process.getuid?.() !== 0) {
    for (const path of ['rules/app.md', 'rules/global.md']) {
      await fails({ ...MINE, [path]: null }, new RegExp(`^The plan revision could not read its rules: The rules file ${path.replace('.', '\\.')} could not be read \\(EACCES\\)\\.$`));
    }
  }
});

test('no planner is known: a new line saves and every line that is there stays, blank ones too; so it is for a run without a case', async () => {
  for (const word of ['unknown', null] as const) {
    assert.equal(await revised(listed, [edit('- src/a.ts', '- src/a.ts\n- src/b.ts')], { word }), listed.replace('- src/a.ts', '- src/a.ts\n- src/b.ts'));
    assert.equal(await revised(listed, [edit('# R-1\n\n## Decisions', '# R-1\n\nNew.\n\n## Decisions')], { word }), listed.replace('# R-1\n', '# R-1\n\nNew.\n'));
    const said = 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (every line, because no planner is known to have written it).';
    for (const [old, next] of [['- src/a.ts', '- src/b.ts'], ['- src/a.ts', ''], ['## Files\n\n- src/a.ts', '## Files\n- src/a.ts'], ['- One module.', '- Two modules.']] as const) {
      assert.equal(await refusal(listed, { edits: [edit(old, next)], answers: FIXED }, 1, word), said);
    }
    assert.equal((await revise(listed, { edits: [], answers: [answer(1, 'waits', { line: '- src/a.ts' })] }, { word })).outcome.ok, true);
  }
});

test('every protected line still stands protected after the edits: an edit that frees one by a heading or a blank line is refused, one that repeats a decision is not', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.\n- One card.\n\n## Notes\n\nThe approval of 12 December\nholds for both.\n\nChange it.\n`;
  const frees = (old: string, next: string, word: LastWord = 'planner'): Promise<string> => refusal(task, { edits: [edit(old, next)], answers: FIXED }, 1, word);
  assert.equal(await frees('- Two rounds.', `#${LIST}\n\n- Two rounds.`), FREED);
  assert.equal(await frees('- Two rounds.', `${LIST}\n\n- Two rounds.`), FREED);
  for (const word of ['planner', 'other'] as const) {
    assert.equal(await frees('- One card.', '## More\n\n- One card.', word), FREED);
    assert.equal(await frees('The approval of 12 December\nholds for both.', 'The approval of 12 December\n\nholds for both.', word), FREED);
    // The decision itself stands; its copy is a line like any other.
    assert.equal(await revised(task, [edit('Change it.', 'Change it.\n- Two rounds.')], { word }), task.replace('Change it.', 'Change it.\n- Two rounds.'));
  }
  const twice = `${HEAD}\n# R-1\n\n## Decisions\n\n- Same.\n- Same.\n- Last.\n`;
  for (const [word, words] of [['planner', UNSAID], ['other', GONE]] as const) {
    assert.equal(await refusal(twice, { edits: [edit('- Same.\n- Same.', '- Same.')], answers: FIXED }, 1, word), words);
    assert.equal(await refusal(twice, { edits: [edit('- Same.\n- Last.', '- Last.\n- Same.')], answers: FIXED }, 1, word), words);
  }
});

const ALL = ['planner', 'other', 'unknown'] as const;
const PHONES = 'On phones use the wide layout instead.';
// Each of these edits in each of these cases of the last word: refused because of the added line, or saved.
const added = async (task: string, old: string, next: string, refused: readonly LastWord[], saved: readonly LastWord[] = []): Promise<void> => {
  for (const word of refused) {
    assert.equal(await refusal(task, { edits: [edit(old, next)], answers: FIXED }, 1, word), ADDED, `${word}: ${next}`);
  }
  for (const word of saved) {
    assert.equal(await revised(task, [edit(old, next)], { word }), task.replace(old, next), `${word}: ${next}`);
  }
};

test('nothing is added to what the user decided, whosever the last word is: an answer that puts a line into the same item, paragraph or table is refused, and the next item or a paragraph of its own saves', async () => {
  const decisions = (...lines: string[]): string => `${HEAD}\n# R-1\n\n## Decisions\n\n${lines.join('\n')}\n\n## Files\n\n- src/a.ts\n`;
  const chose = 'The user chose a compact layout on every screen.';
  for (const marker of ['-', '1.']) {
    const item = `${marker} ${chose}`;
    for (const next of [`${item}\n  - ${PHONES}`, `${item}\n  ${PHONES}`, `${item}\n${PHONES}`, `${item}\n\n  ${PHONES}`]) {
      await added(decisions(item), item, next, ALL);
    }
    for (const next of [`${item}\n${marker} ${PHONES}`, `${item}\n\n${PHONES}`]) {
      await added(decisions(item), item, next, [], ALL);
    }
  }
  for (const next of [`${PHONES}\n${chose}`, `${chose}\n${PHONES}`]) {
    await added(decisions(chose), chose, next, ALL);
    await added(decisions(chose), chose, next.replace('\n', '\n\n'), [], ALL);
  }
  // The same words as a line of the item, and a decision that is told for nothing.
  const wide = decisions(`- ${chose}`, '  It is small.');
  await added(wide, '  It is small.', '  It is small.\n  It is small.', ALL);
  assert.equal(await refusal(wide, { edits: [decides('  It is small.', `  It is small.\n  ${PHONES}`, PHONES)], answers: FIXED }), ADDED);
  // A blank line between them is judged by the other rules alone.
  await added(wide, '  It is small.', '\n  It is small.', [], ALL);
  await added(decisions('| The user chose | compact |', '| --- | --- |', '| Tablets | compact |'), '| Tablets | compact |', '| Tablets | compact |\n| Phones | wide |', ALL);
  // An answer that breaks another rule too is refused in the words of that rule.
  assert.equal(await refusal(wide, { edits: [edit(`- ${chose}`, `- ${chose}\n  ${PHONES}`)], answers: FIXED }), FREED);
});

test('a line comes into an approved item without an edit of it, where a blank line goes; a decision that names no person gets no line where the planner does not have the last word, and an item that only holds a quotation outside the decisions still can', async () => {
  const goal = `${HEAD}\n# R-1\n\n## Goal\n\n- The user approved the compact layout.\n\nThe list is sorted by name.\n`;
  await added(goal, '- The user approved the compact layout.\n\nThe list is sorted by name.', '- The user approved the compact layout.\nThe list is sorted by name.', ['planner', 'other']);
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n- The list has one column.\n\nTwo rounds.\n\n## Files\n\n- “Ready first”\n`;
  await added(task, '- The list has one column.', `- The list has one column.\n  ${PHONES}`, ['other', 'unknown'], ['planner']);
  await added(task, 'Two rounds.', `Two rounds.\n${PHONES}\n===`, ['other', 'unknown']);
  await added(task, '- “Ready first”', `- “Ready first”\n  ${PHONES}`, [], ALL);
  // Beside an approval nested in it, a line of an item is not kept for itself: it can go, but no other comes.
  const layout = `${HEAD}\n# R-1\n\n## Goal\n\n- The layout is compact.\n  - On phones too.\n  - The user approved it.\n`;
  await added(layout, '  - On phones too.', `  - ${PHONES}`, ['other']);
  assert.equal(await revised(layout, [edit('  - On phones too.', '')], { word: 'other' }), layout.replace('  - On phones too.\n', ''));
});

test('a carriage return inside an added line hides no words: refused in each of the three cases', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n- The user chose a compact layout on every screen.\n`;
  for (const word of ALL) {
    for (const hidden of [`- New.\r${PHONES}`, `\r  ${PHONES}`]) {
      assert.equal(await refusal(task, { edits: [edit('- The user chose a compact layout on every screen.', `- The user chose a compact layout on every screen.\n${hidden}`)], answers: FIXED }, 1, word), 'The revision\'s answer cannot be used: the new text of edit 1 is not whole lines joined with LF.', word);
    }
  }
});

test('in a planner\'s text no edit takes a line out of its decision or its section, whatever stands in its decision field: by a heading, a marker or a blank line, nor by a copy elsewhere; an edit that corrects one decision frees no other', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n- First.\n- The user\nagreed to two.\n- The owner said\n\n  it is short.\n- Last\n  of all.\n\n## Notes\n\n- One note.\n\n  It is approved.\n\nChange it.\n`;
  const said = 'Another first, by README.md.';
  for (const [old, next] of [
    ['- The user\nagreed to two.', '- The user\n\nagreed to two.'], ['- The user', '- The user\n- New'], ['- The user', '- The user\n- The owner agreed'],
    ['- The owner said\n\n  it is short.', '- The owner said\n\n- New.\n  it is short.'], ['- The owner said\n\n  it is short.', '- The owner said\n\n## More\n\n  it is short.'],
    ['- The owner said', `### Decisions taken without asking\n\n- The owner said`], ['- The owner said', '## Notes on it\n\n- The owner said'],
    ['- One note.', '- One note.\n\nProse.'], ['- Last', '- Last\n- New'], ['- Last', '## More\n\n- Last'], ['- Last', `${LIST}\n\n- Last`],
    // The copy stands, the decision itself does not.
    ['- Last', '- Last\n  of all.\n\n## More\n\n- New'],
  ] as const) {
    for (const decision of [null, said]) {
      assert.equal(await refusal(task, { edits: [decides(old, next, decision)], answers: FIXED }), FREED, next);
    }
  }
  // A marker above an indented item, or right above a paragraph, takes it into another item.
  const nested = `${HEAD}\n# R-1\n\n## Decisions\n\n  - The user said: two.\n\nThe owner said: one.\n`;
  for (const [old, next] of [['  - The user said: two.', '- Rejected:\n  - The user said: two.'], ['The owner said: one.', '- Rejected:\nThe owner said: one.']] as const) {
    assert.equal(await refusal(nested, { edits: [decides(old, next, null)], answers: FIXED }), FREED, next);
  }
  assert.equal(await refusal(nested, { edits: [decides('The owner said: one.', 'By README.md:\nThe owner said: one.', null)], answers: FIXED }), ADDED);
  assert.equal(await refusal(task, { edits: [decides('- First.', `- Other.\n\n${LIST}`, said)], answers: FIXED }), FREED);
  assert.equal(await refusal(task, { edits: [decides('- First.\n- The user', '- The user\n- First.', said)], answers: FIXED }), FREED);
  assert.equal(await revised(task, [decides('- First.\n- The user', '- Other.\n- The user', said)]), `${task.replace('- First.', '- Other.')}\n${LIST}\n\n- ${said}\n`);
});

test('a heading indented into the user\'s item and what follows it stay with the item, also with a decision; so does the heading in an item that can change', async () => {
  for (const [marker, pad] of [['- ', '  '], ['- ', ' '], ['-\t', '\t'], ['10. ', '    '], ['10. ', '   ']] as const) {
    const task = `${HEAD}\n# R-1\n\n## Decisions\n\n${marker}The owner said:\n\n${pad}### Display\n\n${pad}Use two rows.\n\n${marker}Last.\n`;
    for (const [old, next] of [[`${pad}Use two rows.`, `${pad}Use three rows.`], [`${pad}### Display`, `${pad}### Rows`], [`${pad}### Display\n\n${pad}Use two rows.`, '']] as const) {
      assert.equal(await refusal(task, { edits: [decides(old, next, 'Three rows, by README.md.')], answers: FIXED }), USERS, `${marker}|${pad}|${next}`);
    }
    // The heading does not end the section: the next item is a decision too.
    assert.equal(await refusal(task, { edits: [edit(`${marker}Last.`, `${marker}First.`)], answers: FIXED }), UNSAID);
  }
  const open = `${HEAD}\n# R-1\n\n## Decisions\n\n- The page:\n\n  ### Display\n\n  Two rows.\n\n- Last.\n`;
  const rows = decides('  Two rows.', '  Three rows.', 'Three rows, by README.md.');
  assert.equal(await revised(open, [rows]), `${open.replace('Two rows', 'Three rows')}\n${LIST}\n\n- ${rows.decision}\n`);
  assert.equal(await refusal(open, { edits: [decides('  ### Display', '  ### Rows', 'Rows.')], answers: FIXED }), USERS);
  assert.equal(await refusal(open, { edits: [decides('  Two rows.\n\n- Last.', '  Three rows.\n\n- First.', 'Both.')], answers: FIXED }), 'The revision\'s answer cannot be used: edit 1 changes 2 decisions of the Task. Each needs an edit of its own.');
});

test('a marker alone on its line begins an item, and an empty heading ends a section: neither takes a line of a decision out, and no line comes between the lines of a user\'s decision', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n- The user\n  agreed to two.\n- Two columns.\n  Both are wide.\n\nThe owner said\nit is short.\n`;
  for (const line of ['-', '*', '+', '1.', '2)', '- ', '##']) {
    for (const first of ['- The user', '- Two columns.']) {
      for (const decision of [null, 'Said for nothing.']) {
        assert.equal(await refusal(task, { edits: [decides(first, `${first}\n${line}`, decision)], answers: FIXED }), FREED, `${first}|${line}`);
      }
    }
  }
  for (const [first, line] of [['- The user', '  never'], ['- The user', '  -'], ['- The user', '---'], ['The owner said', '*'], ['The owner said', 'that'], ['The owner said', '***'], ['- Two columns.', '---']] as const) {
    assert.equal(await refusal(task, { edits: [edit(first, `${first}\n${line}`)], answers: FIXED }), FREED, `${first}|${line}`);
  }
  // An empty heading above a decision takes it out of its section, and so does one of signs under its text.
  for (const [old, next] of [['- Two columns.', '##\n\n- Two columns.'], ['- Two columns.', '\nNotes\n=====\n\n- Two columns.'], ['- Two columns.', '\nNotes\n---\n\n- Two columns.'], ['it is short.', 'it is short.\n===']] as const) {
    assert.equal(await refusal(task, { edits: [edit(old, next)], answers: FIXED }), FREED, next);
  }
  const ruled = task.replace('- Two columns.', '\n---\n\n- Two columns.');
  assert.equal(await refusal(ruled, { edits: [edit('  agreed to two.\n\n---', '  agreed to two.\n\nNotes\n---')], answers: FIXED }), FREED);
  // Such signs that stand there do no harm, nor do new ones elsewhere.
  assert.equal(await revised(ruled, [edit('# R-1', '# R-1\n\nNotes\n---')]), ruled.replace('# R-1', '# R-1\n\nNotes\n---'));
});

test('two decisions do not become one: a blank line between two paragraphs stays, also in an edit that corrects one of them; a line can be added to a decision', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\nFirst choice.\n\nSecond choice.\nIt is wide.\n\nThe owner said: three.\n`;
  const said = 'Another choice, by README.md.';
  for (const [old, next] of [
    ['First choice.\n\nSecond choice.', 'First choice.\nSecond choice.'], ['It is wide.\n\nThe owner said: three.', 'It is wide.\nThe owner said: three.'],
    ['First choice.\n\nSecond choice.', 'Another choice.\nSecond choice.'], ['First choice.\n\nSecond choice.\nIt is wide.', 'First choice.\nAnother choice.'], ['First choice.\n\nSecond choice.', 'First choice.\nAnother choice.'],
  ] as const) {
    assert.equal(await refusal(task, { edits: [decides(old, next, said)], answers: FIXED }), FREED, next);
  }
  assert.equal(await refusal(task, { edits: [decides('First choice.\n\nSecond choice.', 'First choice.\nSecond choice.', null)], answers: FIXED }), FREED);
  assert.equal(await revised(task, [decides('First choice.', 'First choice.\nIt is small.', null)]), task.replace('First choice.', 'First choice.\nIt is small.'));
  assert.equal(await revised(task, [decides('First choice.\n\nSecond choice.', 'Another choice.\n\nSecond choice.', said)]), `${task.replace('First', 'Another')}\n${LIST}\n\n- ${said}\n`);
});

test('a blank line takes no line out of its item: one that is not indented as far as the item\'s text goes on with the paragraph above it alone; one that is stays in the item', async () => {
  const under = (...items: string[]): string => `${HEAD}\n# R-1\n\n## Decisions\n\n${items.join('\n')}\n`;
  for (const [first, second] of [['1. The user', ' agreed to two.'], ['1. The user', '  agreed to two.'], ['10. The owner', '   said: two.'], ['- The user', ' agreed to two.'], ['-   The user', '  agreed to two.'], ['1. Two rounds', ' at most.'], ['- Two rounds', 'at most.']] as const) {
    for (const decision of [null, 'Said for nothing.']) {
      const task = under(first, second, '', 'Last.');
      assert.equal(await refusal(task, { edits: [decides(`${first}\n${second}`, `${first}\n\n${second}`, decision)], answers: FIXED }), FREED, `${first}|${second}`);
      assert.equal(await refusal(task, { edits: [decides(second, `\n${second}`, decision)], answers: FIXED }), FREED, `${first}|${second}`);
    }
  }
  for (const [first, second] of [['1. The user', '   agreed to two.'], ['- Two rounds', '  at most.']] as const) {
    const task = under(first, second);
    assert.equal(await revised(task, [edit(second, `\n${second}`)]), task.replace(first, `${first}\n`), first);
  }
  // Words of the user that stand beside the item from the start are kept with it, and stay as far from it.
  const beside = under('1. The user said:', '', ' two rounds.', '', '2. Last.');
  assert.equal(await refusal(beside, { edits: [decides(' two rounds.', ' three rounds.', 'Three.')], answers: FIXED }), USERS);
  for (const [old, next] of [['1. The user said:\n\n two rounds.', '1. The user said:\n two rounds.'], ['1. The user said:', '1. The user said:\n\n never'], ['1. The user said:', '1. The user said:\n2. Three rounds.']] as const) {
    assert.equal(await refusal(beside, { edits: [edit(old, next)], answers: FIXED }), FREED, next);
  }
});

test('two items beside each other are two decisions, also when the second marker is indented, but not as far as the text of the first; a nested item belongs to the decision of its parent', async () => {
  const both = 'The revision\'s answer cannot be used: edit 1 changes 2 decisions of the Task. Each needs an edit of its own.';
  const said = 'Three rounds, by README.md.';
  const task = (first: string, second: string): string => `${HEAD}\n# R-1\n\n## Decisions\n\n${first}Two rounds.\n${second}One card.\n`;
  for (const [first, second] of [['1. ', ' 2. '], ['1. ', '  2. '], ['1. ', '2. '], ['10. ', '   11. '], ['- ', ' - '], ['-   ', '   - '], ['1. ', '  - '], ['\t- ', '\t- ']] as const) {
    const [one, two] = [`${first}Two rounds.`, `${second}One card.`];
    assert.equal(await refusal(task(first, second), { edits: [decides(`${one}\n${two}`, `${first}Three rounds.\n${second}Two cards.`, said)], answers: FIXED }), both, `${first}|${second}`);
    assert.equal(await revised(task(first, second), [decides(one, `${first}Three rounds.`, said), decides(two, `${second}Two cards.`, 'Two cards, by README.md.')]), `${task(first, second).replace('Two', 'Three').replace('One card', 'Two cards')}\n${LIST}\n\n- ${said}\n- Two cards, by README.md.\n`);
  }
  for (const [first, second] of [['1. ', '   1. '], ['1. ', '   - '], ['10. ', '    - '], ['- ', '  - '], ['-   ', '    - '], ['\t- ', '\t  - ']] as const) {
    assert.equal(await revised(task(first, second), [decides(`${first}Two rounds.\n${second}One card.`, `${first}Three rounds.\n${second}Two cards.`, said)]), `${task(first, second).replace('Two', 'Three').replace('One card', 'Two cards')}\n${LIST}\n\n- ${said}\n`, `${first}|${second}`);
  }
  // The user's word holds for its own item, and for a list of another kind that is indented under it.
  const users = `${HEAD}\n# R-1\n\n## Decisions\n\n1. The user said:\n  - Two rounds.\n 2. One card.\n`;
  assert.equal(await refusal(users, { edits: [decides('  - Two rounds.', '  - Three rounds.', said)], answers: FIXED }), USERS);
  assert.equal(await revised(users, [decides(' 2. One card.', ' 2. Two cards.', said)]), `${users.replace('One card', 'Two cards')}\n${LIST}\n\n- ${said}\n`);
});

test('an item stays an item: no edit above it makes it go on with a paragraph, and none puts a part of a decision into an item that it adds; a rule between two decisions is none', async () => {
  const said = 'Three rounds, by README.md.';
  const text = (heading: string, ...lines: string[]): string => `${HEAD}\n# R-1\n\n${heading}\n\n${lines.join('\n')}\n`;
  // Only the number one begins an item right under a paragraph.
  const own = text(LIST, '1. Two rounds.', '2. The user said: two cards.');
  assert.equal(await refusal(own, { edits: [edit('1. Two rounds.', 'Three rounds.')], answers: FIXED }), FREED);
  assert.equal(await revised(own, [edit('1. Two rounds.', '1. Three rounds.')]), own.replace('Two', 'Three'));
  assert.equal(await refusal(text('## Notes', 'Intro.', '', '2. Approved on 3 December.'), { edits: [edit('Intro.\n\n2. Approved on 3 December.', 'Intro.\n2. Approved on 3 December.')], answers: FIXED }), FREED);
  assert.equal(await refusal(text('## Decisions', '2. One card.'), { edits: [edit('2. One card.', 'Intro.\n2. One card.')], answers: FIXED }), FREED);
  // Without its parent the nested item is code in Markdown, and the prose under it a paragraph.
  assert.equal(await refusal(text('## Decisions', '1. Colours:', '    - Red', 'and blue.', '2. The user said: two cards.'), { edits: [decides('1. Colours:\n    - Red', '    - Red', said)], answers: FIXED }), FREED);
  // The line below goes on with the added item, with or without a word that protects.
  const table = text('## Decisions', '1. Show a table', '   with two rows.');
  for (const added of ['  - New item', '  - The approval shows in it']) {
    assert.equal(await refusal(table, { edits: [edit('1. Show a table', `1. Show a table\n${added}`)], answers: FIXED }), FREED, added);
  }
  const ruled = text('## Decisions', '- Two rounds.', '', '---', '', '- One card.');
  assert.equal(await revised(ruled, [edit('- Two rounds.\n\n---', '- Two rounds.')]), ruled.replace('---\n\n- One', '- One'));
  assert.equal(await revised(ruled, [decides('---\n\n- One card.', '- Two cards.', said)]), `${ruled.replace('---\n\n- One card', '- Two cards')}\n${LIST}\n\n- ${said}\n`);
});

test('the planner\'s list ends at a paragraph beside its item: that paragraph and the items after it change with a decision alone, and the correction goes under the last item of the list without taking the paragraph in', async () => {
  const said = 'Three rows, by README.md.';
  const own = (...lines: string[]): string => `${HEAD}\n# R-1\n\n${LIST}\n\n${lines.join('\n')}\n`;
  // The text of the new item begins further in than the paragraph below it.
  for (const [item, pad, marker] of [['1. Use a map.', ' ', '- '], ['1. Use a map.', '  ', '-  '], ['- Use a map.', ' ', '- '], ['10. Use a map.', '   ', '-   '], ['- Use a map.', '', '- ']] as const) {
    const task = own(item, '', `${pad}Show two rows.`, '', '1. Show a card.');
    const name = `${item}|${pad}`;
    for (const [old, next] of [[`${pad}Show two rows.`, `${pad}Show three rows.`], ['1. Show a card.', '1. Show three cards.']] as const) {
      assert.equal(await refusal(task, { edits: [decides(old, next, null)], answers: FIXED }), UNSAID, name);
      assert.equal(await revised(task, [decides(old, next, said)]), task.replace(old, next).replace(item, `${item}\n${marker}${said}`), name);
    }
    assert.equal(await revised(task, [decides(item, `${item} It is small.`, null)]), task.replace(item, `${item} It is small.`), name);
    assert.match(await refusal(task, { edits: [decides(`${pad}Show two rows.\n\n1. Show a card.`, `${pad}Show three rows.\n\n1. Show three cards.`, said)], answers: FIXED }), /edit 1 changes 2 decisions of the Task/, name);
  }
  // Indented as the first item, the new one would be nested in the last.
  const outdented = own('  - One.', '- Two.', '', 'Show two rows.');
  assert.equal(await revised(outdented, [decides('Show two rows.', 'Show three rows.', said)]), outdented.replace('- Two.', `- Two.\n- ${said}`).replace('two rows', 'three rows'));
  // Right under an empty item the paragraph would go on with the new one.
  const empty = own('1.', 'Show two rows.');
  assert.equal(await revised(empty, [decides('Show two rows.', 'Show three rows.', said)]), own('1.', `- ${said}`, '', 'Show three rows.'));
  // Right under HTML that is kept with the last item, it would be a line of the HTML.
  const html = own('- The user said: two.', '<div>', '', 'Show two rows.');
  assert.equal(await revised(html, [decides('Show two rows.', 'Show three rows.', said)]), own('- The user said: two.', '<div>', '', `- ${said}`, '', 'Show three rows.'));
  // A heading that is kept with the last item leaves no place in the list.
  const headed = `${HEAD}\n## Decisions\n\n- Two rows.\n\n${LIST}\n\n- The user said: two.\n\n ## Files\n\n- a.ts\n`;
  assert.match(await refusal(headed, { edits: [decides('- Two rows.', '- Three rows.', said)], answers: FIXED }), /a heading is kept with the last item of the planner's list/);
  // No item can begin so far in that this paragraph stands beside it.
  const far = own('10.   Use a map.', '', '     Show two rows.');
  assert.match(await refusal(far, { edits: [decides('     Show two rows.', '     Show three rows.', said)], answers: FIXED }), /the line below the last item of the planner's list is indented too far/);
  // The user's words beside the item are kept with it.
  const users = own('1. Use a map.', '', ' The user said: two rows.');
  for (const old of ['1. Use a map.', ' The user said: two rows.']) {
    assert.equal(await refusal(users, { edits: [decides(old, `${old} Changed.`, said)], answers: FIXED }), USERS, old);
  }
});

test('in a block quote each list item and each paragraph is a decision of its own, and the user\'s stay; a quote in an item belongs to the item', async () => {
  const said = 'Three rounds, by README.md.';
  const both = 'The revision\'s answer cannot be used: edit 1 changes 2 decisions of the Task. Each needs an edit of its own.';
  const text = (...lines: string[]): string => `${HEAD}\n# R-1\n\n## Decisions\n\n${lines.join('\n')}\n`;
  for (const [first, between, second] of [
    ['> 1. ', '', '> 2. '], ['> - ', '', '> - '], ['>1. ', '', '>2. '], ['> > 1. ', '', '> > 2. '], ['> 1. ', '>\n', '> 2. '], ['> ', '>\n', '> '], ['> 1. ', '', '>  2. '],
    ['> 1. ', '>\n', '>  '], ['> 1. ', '', '2. '], ['1. ', '', '> 2. '], ['Intro.\n> 1. ', '', '> 2. '], ['1. ', '', '> '], ['', '', '> '],
  ] as const) {
    const task = text(`${first}Two rounds.\n${between}${second}One card.`);
    const [one, two] = [`${first}Two rounds.`, `${second}One card.`];
    const name = JSON.stringify([first, between, second]);
    assert.equal(await refusal(task, { edits: [decides(`${one}\n${between}${two}`, `${first}Three rounds.\n${between}${second}Two cards.`, said)], answers: FIXED }), both, name);
    assert.equal(await revised(task, [decides(one, `${first}Three rounds.`, said), decides(two, `${second}Two cards.`, 'Two cards, by README.md.')]), `${task.replace('Two', 'Three').replace('One card', 'Two cards')}\n${LIST}\n\n- ${said}\n- Two cards, by README.md.\n`, name);
  }
  for (const [first, second] of [['> 1. ', '>    - '], ['> 1. ', ''], ['> ', ''], ['> ', '> '], ['1. > 1. ', '   > 2. '], ['1. Rounds:\n   > ', '   > ']] as const) {
    const task = text(`${first}Two rounds.\n${second}One card.`);
    assert.equal(await revised(task, [decides(`${first}Two rounds.\n${second}One card.`, `${first}Three rounds.\n${second}Two cards.`, said)]), `${task.replace('Two', 'Three').replace('One card', 'Two cards')}\n${LIST}\n\n- ${said}\n`, `${first}|${second}`);
  }
  const users = text('> 1. The user', '>    agreed to two.', '> 2. One card.', '>', '> Two rows', '> at most.');
  for (const old of ['> 1. The user', '>    agreed to two.']) {
    assert.equal(await refusal(users, { edits: [decides(old, `${old} Changed.`, said)], answers: FIXED }), USERS, old);
  }
  assert.equal(await revised(users, [decides('> 2. One card.', '> 2. Two cards.', said)]), `${users.replace('One card', 'Two cards')}\n${LIST}\n\n- ${said}\n`);
  // What takes a line out of its item or paragraph, or makes a heading of it, does so in a quote too.
  for (const [old, next] of [['> 1. The user', '> 1. The user\n> 2. New'], ['> 1. The user', '> 1. The user\n>\n> New'], ['> 1. The user', '> 1. The user\n\nNew'], ['> 1. The user', '> 1. The user\n> ## New'], ['> Two rows', '> Two rows\n>'], ['> at most.', '> at most.\n> ==='], ['> 2. One card.\n>', '> 2. One card.']] as const) {
    assert.equal(await refusal(users, { edits: [edit(old, next)], answers: FIXED }), FREED, next);
  }
  // A heading in the quote ends no section: what follows it is a decision, in the quote and below it.
  const headed = text('> ## Notes', '>', '> Two rounds.', '', 'One card.');
  for (const old of ['> Two rounds.', 'One card.']) {
    assert.equal(await refusal(headed, { edits: [edit(old, `${old} Changed.`)], answers: FIXED }), UNSAID, old);
  }
  // A paragraph that is kept with the quote under it becomes no part of an item above it.
  const kept = text('Two rounds.', '> 1. The user agreed.');
  assert.equal(await refusal(kept, { edits: [edit('Two rounds.', 'New\n> - New\nTwo rounds.')], answers: FIXED }), FREED);
  assert.equal(await refusal(kept, { edits: [edit('Two rounds.', 'New\nTwo rounds.')], answers: FIXED }), ADDED);
  assert.equal(await revised(kept, [edit('Two rounds.', 'New\n\nTwo rounds.')]), kept.replace('Two', 'New\n\nTwo'));
  // A quote right under the words that name the user is kept with them.
  for (const lines of [['The user said:', '> two rounds.'], ['1. The user said:', '> two rounds.'], ['1. The user said:', '', ' > two rounds.']]) {
    const old = lines.at(-1)!;
    assert.equal(await refusal(text(...lines), { edits: [decides(old, old.replace('two', 'three'), said)], answers: FIXED }), USERS, lines.join('|'));
  }
});

test('a code block between the decisions ends neither their section nor their count, whatever stands in it; it is a decision of its own, and no edit puts the user\'s words into one', async () => {
  const said = 'Three rounds, by README.md.';
  const code = ['```bash', '# build', '- npm run build', '', '---', '```'];
  for (const pad of ['', '  ', '> ']) {
    const block = code.map((line) => `${pad}${line}`.trimEnd());
    const task = `${HEAD}\n# R-1\n\n## Decisions\n\n1. Run this:\n\n${block.join('\n')}\n2. The owner decided: no cache.\n3. Two rounds.\n4. One card.\n`;
    assert.equal(await refusal(task, { edits: [decides('2. The owner decided: no cache.', '2. A cache.', said)], answers: FIXED }), USERS, pad);
    assert.match(await refusal(task, { edits: [decides('3. Two rounds.\n4. One card.', '3. Three rounds.\n4. Two cards.', said)], answers: FIXED }), /edit 1 changes 2 decisions of the Task/, pad);
    assert.equal(await refusal(task, { edits: [edit(block[1]!, `${pad}# build it`)], answers: FIXED }), UNSAID, pad);
    assert.equal(await revised(task, [decides(block[1]!, `${pad}# build it`, said)]), `${task.replace('# build', '# build it')}\n${LIST}\n\n- ${said}\n`, pad);
    assert.equal(await revised(task, [edit(block[2]!, `${block[2]}\n${pad}===`)]), task.replace(block[2]!, `${block[2]}\n${pad}===`), pad);
  }
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\nThe user said: two.\n\nOne card.\n`;
  for (const old of ['The user said: two.', 'One card.']) {
    assert.equal(await refusal(task, { edits: [edit(old, `\`\`\`\n${old}\n\`\`\``)], answers: FIXED }), FREED, old);
  }
});

test('indented code and an HTML block between the decisions end neither their section nor their count, whatever stands in them; each is a decision of its own, and no edit puts the user\'s words into one', async () => {
  const said = 'Another build, by README.md.';
  for (const block of [
    ['    # build', '    npm run build'], ['\t# build', '\tnpm run build'], ['    # build', '', '    npm run build', '    ---', '    - two'], ['>     # build', '>     npm run build'],
    ['<!--', '# build', '', '- npm run build', '-->'], ['<pre>', '# build', '', 'npm run build', '</pre>'], ['<div>', '# build', 'npm run build', '</div>'],
  ]) {
    const task = `${HEAD}\n# R-1\n\n## Decisions\n\n${block.join('\n')}\n\n- The owner decided: no cache.\n- Two rounds.\n`;
    const [title, run] = [block.find((line) => line.includes('# build'))!, block.find((line) => line.includes('npm'))!];
    for (const decision of [null, said]) {
      assert.equal(await refusal(task, { edits: [decides('- The owner decided: no cache.', '- A cache.', decision)], answers: FIXED }), USERS, title);
    }
    assert.equal(await refusal(task, { edits: [edit('- Two rounds.', '- Three rounds.')], answers: FIXED }), UNSAID, title);
    assert.equal(await refusal(task, { edits: [edit(run, `${run} --all`)], answers: FIXED }), UNSAID, title);
    // Both lines are one decision.
    const both = block.slice(block.indexOf(title), block.indexOf(run) + 1).join('\n');
    const next = both.replace('# build', '# all').replace(run, `${run} --all`);
    assert.equal(await revised(task, [decides(both, next, said)]), `${task.replace(both, next)}\n${LIST}\n\n- ${said}\n`, title);
  }
  // Under code that is indented a paragraph is another decision, and a decisions heading in code begins no section.
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n    npm run build\nOne card.\n\n## Notes\n\n    ${LIST}\n\n- The user sees two rows.\n`;
  assert.match(await refusal(task, { edits: [decides('    npm run build\nOne card.', '    npm run all\nTwo cards.', said)], answers: FIXED }), /edit 1 changes 2 decisions of the Task/);
  assert.equal(await revised(task, [edit('- The user sees two rows.', '- The user sees three rows.')]), task.replace('two rows', 'three rows'));
  const plain = `${HEAD}\n# R-1\n\n## Decisions\n\nThe user said: two.\n\nOne card.\n`;
  for (const old of ['The user said: two.', 'One card.']) {
    for (const next of [`    Code.\n\n    More.\n${old}\n---`, `<!--\n${old}\n-->`, `<div>\n${old}`]) {
      assert.equal(await refusal(plain, { edits: [edit(old, next)], answers: FIXED }), FREED, next);
    }
  }
});

test('a correction that a code block or an HTML comment without its end would take in refuses the answer: under the new heading and under the last item of the planner\'s list; an answer that closes the block saves', async () => {
  const said = 'The check runs, by README.md.';
  const run = '```sh\nnpm run build\n```';
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n${run}\n`;
  // The edit takes the end of the block away, or opens another one.
  for (const [old, next] of [
    ['npm run build\n```', 'npm run check'], ['npm run build\n```', 'npm run check\n``'], [run, '~~~sh\nnpm run check\n```'], [run, '<!--\nnpm run check'], [run, '<pre>\nnpm run check'],
  ] as const) {
    assert.equal(await refusal(task, { edits: [decides(old, next, said)], answers: FIXED }), SWALLOWED, next);
  }
  // An end that stands in the correction itself does not help.
  assert.equal(await refusal(task, { edits: [decides(run, '<!--\nnpm run check', `${said} -->`)], answers: FIXED }), SWALLOWED);
  assert.equal(await revised(task, [decides('npm run build\n```', 'npm run check\n```', said)]), `${task.replace('build', 'check')}\n${LIST}\n\n- ${said}\n`);
  // The planner's list stands below the block, which had no end before either.
  const open = `${HEAD}\n# R-1\n\n\`\`\`sh\nnpm run build\n\n## Decisions\n\n- Two rounds.\n\n${LIST}\n\n- One module.\n`;
  const three = decides('- Two rounds.', '- Three rounds.', said);
  assert.equal(await refusal(open, { edits: [three], answers: FIXED }), SWALLOWED);
  assert.equal(await revised(open, [edit('npm run build', 'npm run build\n```'), three]), `${open.replace('npm run build', 'npm run build\n```').replace('Two', 'Three')}- ${said}\n`);
  // A block without an end inside the last item, or below the list, takes no correction in.
  for (const [before, below] of [['  ```sh\n  npm test\n', ''], ['', '\n## Build\n\n```sh\nnpm test\n']] as const) {
    const list = `${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.\n\n${LIST}\n\n- One module.\n${before}`;
    assert.equal(await revised(`${list}${below}`, [three]), `${list.replace('Two', 'Three')}- ${said}\n${below}`, below);
  }
  // Its own text can keep it from showing as an item too.
  for (const decision of ['---', '```sh', '<!-- Three.', '<!-- Three. -->', '[ADR 6]: docs/adr/0006-workflow-engine.md']) {
    assert.equal(await refusal(page, { edits: [decides('- Two columns.', '- Three columns.', decision)], answers: FIXED }), SWALLOWED, decision);
  }
});

test('an edit that leaves a code block or an HTML comment without its end above another decision is refused, with and without a decision; where the block had no end before, the decisions below it are still found and can stay', async () => {
  const said = 'The check runs, by README.md.';
  const run = '```sh\nnpm run build\n```';
  for (const item of ['- The user said: two rounds.', '- Two rounds.', '## Other decisions', '> - Two rounds.']) {
    const task = `${HEAD}\n# R-1\n\n${LIST}\n\n- One module.\n\n## Decisions\n\n${run}\n\n${item}\n`;
    for (const next of ['```sh\nnpm run check', '<!--\nnpm run check']) {
      assert.equal(await refusal(task, { edits: [decides(run, next, said)], answers: FIXED }), FREED, `${item}|${next}`);
    }
    // The planner's list can change without a decision, and an open block in one of its items ends with the item.
    for (const next of ['```', '~~~', '<!--', '<pre>']) {
      assert.equal(await refusal(task, { edits: [edit('- One module.', `- One module.\n\n${next}`)], answers: FIXED }), FREED, `${item}|${next}`);
      assert.equal(await revised(task, [edit('- One module.', `- One module.\n  ${next}`)]), task.replace('One module.', `One module.\n  ${next}`), `${item}|${next}`);
    }
  }
  // Inside a quote and inside an item too.
  for (const [old, next] of [['> - Two rounds.', '> ```\n> - Two rounds.'], ['  Both are wide.', '  ```\n  Both are wide.']] as const) {
    const task = `${HEAD}\n# R-1\n\n## Decisions\n\n> - Two rounds.\n\n- Two columns.\n\n  Both are wide.\n`;
    assert.equal(await refusal(task, { edits: [edit(old, next)], answers: FIXED }), FREED, next);
  }
  const open = `${HEAD}\n# R-1\n\n\`\`\`sh\nnpm run build\n\n## Decisions\n\n- The user said: two rounds.\n- One card.\n\n## Notes\n\nOne.\n`;
  assert.equal(await revised(open, [edit('One.', 'Two.')]), open.replace('One.', 'Two.'));
  assert.equal(await refusal(open, { edits: [decides('- The user said: two rounds.', '- Three rounds.', said)], answers: FIXED }), USERS);
  assert.equal(await refusal(open, { edits: [edit('- One card.', '- Two cards.')], answers: FIXED }), UNSAID);
  // Text that shows as code there does not go into a comment.
  assert.equal(await refusal(open, { edits: [edit('```sh', '<!--')], answers: FIXED }), FREED);
  // A line that looks like a heading in such a block frees none of the user's words below it.
  for (const lines of ['```sh\n# build', '<!--\n# build', '```sh\nbuild\n===', '- Run:\n\n```sh\n# build\n## all']) {
    const task = `${HEAD}\n# R-1\n\n## Decisions\n\n${lines}\nnpm run build\n\n- The user said: two rounds.\n\n> The owner agreed.\n\n## Files\n\n- src/a.ts\n`;
    for (const [old, next] of [['- The user said: two rounds.', '- One round.'], ['> The owner agreed.', '> Nobody agreed.'], ['- The user said: two rounds.\n\n> The owner agreed.', '']] as const) {
      for (const decision of [null, said]) {
        assert.equal(await refusal(task, { edits: [decides(old, next, decision)], answers: FIXED }), USERS, `${lines}|${old}`);
      }
    }
    assert.equal(await revised(task, [edit('- src/a.ts', '- src/b.ts')]), task.replace('a.ts', 'b.ts'), lines);
  }
});

test('a heading that a line of signs makes of the text above it is one like the others: a decisions heading and its section are protected, and another ends the section', async () => {
  const said = 'Three rounds, by README.md.';
  for (const [heading, signs] of [['Decisions', '---------'], ['Decisions', '==='], ['  Decisions', '  -'], ['The decisions of', 'this plan\n---']] as const) {
    const task = `${HEAD}\nIntro.\n\n${heading}\n${signs}\n\n- The user said: two rounds.\n- One card.\n\nFiles\n${signs.split('\n').at(-1)!}\n\n- The user sees two rows.\n`;
    for (const decision of [null, said]) {
      for (const [old, next] of [
        ['- The user said: two rounds.', '- Three rounds.'], [`${heading}\n${signs}`, `Notes\n${signs}`], [`${heading}\n${signs}`, heading], [`${heading}\n${signs}`, ''], [`${heading}\n${signs}`, '## Decisions'],
      ] as const) {
        assert.equal(await refusal(task, { edits: [decides(old, next, decision)], answers: FIXED }), USERS, `${heading}|${next}`);
      }
      // Its lines stay, but not as this heading.
      for (const next of [`${heading}\n\n${signs}`, `Notes\n${heading}\n${signs}`, `- New\n${heading}\n${signs}`, `<!--\n${heading}\n${signs}\n-->`]) {
        assert.equal(await refusal(task, { edits: [decides(`${heading}\n${signs}`, next, decision)], answers: FIXED }), FREED, `${heading}|${next}`);
      }
    }
    assert.equal(await refusal(task, { edits: [edit('- One card.', '- Two cards.')], answers: FIXED }), UNSAID, heading);
    assert.equal(await revised(task, [decides('- One card.', '- Two cards.', said)]), `${task.replace('One card', 'Two cards')}\n${LIST}\n\n- ${said}\n`, heading);
    // The next one ends the section, and can change.
    assert.equal(await revised(task, [edit('- The user sees two rows.', '- The user said: three.'), edit('Files', 'Paths')]), task.replace('sees two rows', 'said: three').replace('Files', 'Paths'), heading);
  }
  // The planner's list has such a heading too. Right under an empty item, the next heading stays one.
  const own = `${HEAD}\n## Decisions\n\n- Two rounds.\n\nDecisions taken without asking\n---\n\n- One module.\n-\nFiles\n---\n`;
  assert.equal(await revised(own, [edit('- One module.', '- Two modules.')]), own.replace('One module', 'Two modules'));
  assert.equal(await revised(own, [decides('- Two rounds.', '- Three rounds.', said)]), own.replace('Two', 'Three').replace('-\nFiles', `-\n- ${said}\n\nFiles`));
  // The user's words right above such a line stay, although they end the section as a heading.
  const above = `${HEAD}\n## Decisions\n\nThe user said: two.\n---\n\nApproved by all.\n---\n`;
  for (const old of ['The user said: two.', 'Approved by all.']) {
    assert.equal(await refusal(above, { edits: [decides(old, 'Three.', said)], answers: FIXED }), USERS, old);
  }
  // Under the target of a link the line is a rule, which ends no section. Nor does what only looks like a heading.
  for (const lines of ['[plan]: README.md\n---', '[plan]: <the plan.md>\n---', '[plan]:\n  README.md\n---', '[plan]: README.md\n"The plan"\n---', '# build', ' # build', '<img alt="a > b">\n# build']) {
    const link = `${HEAD}\n## Decisions\n\n${lines}\n\n- The owner decided: no cache.\n`;
    assert.equal(await refusal(link, { edits: [edit('- The owner decided: no cache.', '- A cache.')], answers: FIXED }), USERS, lines);
  }
});

test('a decisions heading that an edit adds in an item or beside it does not stand for the section that another one ends; a carriage return in a line is refused', async () => {
  for (const item of ['- The owner decided: no cache.', '- The cache is off.']) {
    const task = `${HEAD}\n## Decisions\n\n${item}\n`;
    for (const next of [`# Build\n\n${item}\n\n  ## Decisions`, `# Build\n\n${item}\n ## Decisions`, `## Rejected\n\n${item}\n\n  ### No decision`]) {
      assert.equal(await refusal(task, { edits: [edit(item, next)], answers: FIXED }), FREED, next);
    }
    assert.equal(await refusal(task, { edits: [edit(item, `New.\r# Build\n\n${item}`)], answers: FIXED }), 'The revision\'s answer cannot be used: the new text of edit 1 is not whole lines joined with LF.');
  }
  // So it is for a heading in the section that holds the word itself.
  const task = `${HEAD}\n## Decisions\n\n### Other decisions\n\nOne.\n`;
  assert.equal(await refusal(task, { edits: [edit('### Other decisions', '## Notes\n\n### Other decisions')], answers: FIXED }), FREED);
});

test('an edit over very many decisions: one that repeats them and adds a line saves; one whose lines cannot be matched within the limit is refused before any table is made', async () => {
  const many = Array.from({ length: 25_000 }, (_, index) => `- ${index}`);
  const task = `${HEAD}\n## Decisions\n\n${many.join('\n')}\n`;
  const added = [...many.slice(0, 12_000), '- New.', ...many.slice(12_000)];
  assert.equal(await revised(task, [edit(many.join('\n'), added.join('\n'))]), `${HEAD}\n## Decisions\n\n${added.join('\n')}\n`);
  assert.equal(await refusal(task, { edits: [edit(many.join('\n'), many.toReversed().join('\n'))], answers: FIXED }), 'The revision\'s answer cannot be used: edit 1 moves too many lines of the Task\'s decisions to compare them.');
});

test('an added choice saves in each of the three cases: under the last item of the first list with all that belongs to it, also before protected prose, and without a list under the new heading at the end', async () => {
  const end = '- One.\n  - Nested.\n\n  A paragraph of one.';
  for (const word of ['planner', 'other', 'unknown'] as const) {
    for (const after of ['', '\nFor every workspace, as approved.\n', '\n## Files\n\n- src/a.ts\n']) {
      const task = `${HEAD}\n# R-1\n\n${LIST}\n\n${end}\n${after}`;
      assert.equal(await revised(task, [edit('  A paragraph of one.', '  A paragraph of one.\n- A map, because the code has one.')], { word }), `${HEAD}\n# R-1\n\n${LIST}\n\n${end}\n- A map, because the code has one.\n${after}`, `${word}: ${after}`);
    }
    // The last item may be a protected one.
    assert.equal(await revised(listed, [edit('  - It is waived on CI.', '  - It is waived on CI.\n- A map.')], { word }), listed.replace('waived on CI.\n', 'waived on CI.\n- A map.\n'));
    const none = `${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.`;
    assert.equal(await revised(none, [edit('- Two rounds.', `- Two rounds.\n\n${LIST}\n\n- A map.`)], { word }), `${none}\n\n${LIST}\n\n- A map.`);
  }
  // Below the blank line the new item would take in the prose that is protected.
  const task = `${HEAD}\n# R-1\n\n${LIST}\n\n- One.\n\nFor every workspace.\n`;
  assert.equal(await refusal(task, { edits: [edit('For every workspace.', '- Two.\nFor every workspace.')], answers: FIXED }), FREED);
});

test('bytes: lines that stay keep theirs, each repeated line its own; a new line takes the ending of the first old line, or the one before it; the Task ends as it ended', async () => {
  const mixed = `${HEAD}\n# R-1\r\n\r\nA.\r\nB.\nA.\nC.\r\nD.`;
  const start = `${HEAD}\n# R-1\r\n\r\n`;
  // The two equal lines give their own endings in their order.
  assert.equal(await revised(mixed, [edit('A.\nB.\nA.\nC.', 'A.\nNew.\nA.\nC.')]), `${start}A.\r\nNew.\r\nA.\nC.\r\nD.`);
  assert.equal(await revised(mixed, [edit('B.\nA.', 'A.\nNew.')]), `${start}A.\r\nA.\nNew.\nC.\r\nD.`);
  // The unterminated last line: new lines take the ending before it, and it takes its neighbor's.
  assert.equal(await revised(mixed, [edit('D.', 'D.\nE.')]), `${start}A.\r\nB.\nA.\nC.\r\nD.\r\nE.`);
  assert.equal(await revised(mixed, [edit('C.\nD.', 'D.\nC.')]), `${start}A.\r\nB.\nA.\nD.\r\nC.`);
  assert.equal(await revised(mixed, [edit('D.', 'E.')]), `${start}A.\r\nB.\nA.\nC.\r\nE.`);
  // A deleted unterminated suffix: only the ending of the line that is last then goes.
  assert.equal(await revised(mixed, [edit('D.', '')]), `${start}A.\r\nB.\nA.\nC.`);
  assert.equal(await revised(mixed, [edit('D.', ''), edit('C.', 'New.')]), `${start}A.\r\nB.\nA.\nNew.`);
  assert.equal(await revised(`${start}A.\r\n\r\nD.`, [edit('D.', '')]), `${start}A.\r\n`);
  // A terminated Task keeps its last ending, also when its last lines go.
  assert.equal(await revised(`${start}A.\r\nD.\n`, [edit('D.', '')]), `${start}A.\r\n`);
  assert.equal(await revised(`${start}A.\r\nD.\n`, [edit('D.', 'D.\nE.')]), `${start}A.\r\nD.\nE.\n`);
});

test('the guards on the finished text: nothing left below the front matter, a changed Jira request and a NUL are no usable Task', async () => {
  const unusable = 'The revision is not a usable Task file: ';
  const task = `${HEAD}\nOne.\n\nTwo.`;
  assert.equal(await refusal(task, { edits: [edit('One.\n\nTwo.', '')], answers: FIXED }), `${unusable}nothing is left below its front matter.`);
  assert.equal(await refusal(task, { edits: [edit('One.', '  '), edit('Two.', '')], answers: FIXED }), `${unusable}nothing is left below its front matter.`);
  assert.match(await refusal(task, { edits: [edit('One.', 'A\0B')], answers: FIXED }), new RegExp(`^${unusable}`));
  const jira = `${renderJiraPlan('R-1', 'example.atlassian.net', 'main', { title: 'Revise me', request: 'The issue.\n', jira_points: { issue: 'R-1', raw: 4, points: 5 } })}\n## Notes\n\nChange the README.\n`;
  assert.equal(await refusal(jira, { edits: [edit('The issue.', 'The issue, revised.')], answers: FIXED }), `${unusable}Restore the last imported Jira fields and try again.`);
  assert.equal(await revised(jira, [edit('Change the README.', 'Change README.md.')]), jira.replace('Change the README.', 'Change README.md.'));
});

test('redaction comes after matching: fresh text and the answers lose a secret, lines that stay keep their bytes, and an edit can name a line that holds one', async () => {
  const token = 'ab12'.repeat(16);
  const task = `${HEAD}\n# R-1\n\nOld ${token}.\nKeep ${token}.\nLast.\n`;
  const answers = [answer(1, 'fixed', { reason: `Took ${token} out.` })];
  const { outcome } = await revise(task, { edits: [edit(`Old ${token}.\nKeep ${token}.`, `New ${token}.\nKeep ${token}.\nMore ${token}.`)], answers }, { token });
  assert.deepEqual(outcome, { ok: true, task: `${HEAD}\n# R-1\n\nNew [redacted].\nKeep ${token}.\nMore [redacted].\nLast.\n`, answers: [answer(1, 'fixed', { reason: 'Took [redacted] out.' })], tokens: TOKENS });
  const quoted = `${HEAD}\n# R-1\n\nShow “${token}”.\n`;
  const waits = await revise(quoted, { edits: [], answers: [answer(1, 'waits', { line: `Show “${token}”.` })] }, { token, word: 'other' });
  assert.deepEqual(waits.outcome, { ok: true, task: quoted, answers: [answer(1, 'waits', { line: 'Show “[redacted]”.' })], tokens: TOKENS });
});
