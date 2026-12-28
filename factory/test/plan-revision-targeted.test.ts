// A targeted plan revision (src/plan-revision-targeted.ts) through runRevision with a fake runCodex
// that answers through the run's own parse: the prompt, the strict answer and its refusals, the
// protected lines by their place, the bytes at the edges of an edit, and redaction after matching.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

type Edit = { findings: number[]; old: string; new: string };
const edit = (old: string, next: string, ...findings: number[]): Edit => ({ findings: findings.length === 0 ? [1] : findings, old, new: next });
const answer = (finding: number, result: RevisionAnswer['result'], extra: Partial<RevisionAnswer> = {}): RevisionAnswer => ({ finding, result, reason: `Reason ${finding}.`, line: null, ...extra });
const FIXED = [answer(1, 'fixed')];

interface Ran { outcome: RevisionOutcome; prompt: string; schema: Record<string, unknown> }
let runs = 0;
// The two arrays for scope: are empty in an answer that says nothing about either.
const withScope = (output: unknown): unknown => (typeof output === 'object' && output !== null && 'edits' in output && !('scope_add' in output) && !('scope_remove' in output) ? { scope_add: [], scope_remove: [], ...output } : output);
// The text is a planner's, unless the test says whose; null gives the run no case.
async function revise(task: string, output: unknown, { count = 1, targeted = true, token, word = 'planner' }: { count?: number; targeted?: boolean; token?: string; word?: LastWord | null } = {}): Promise<Ran> {
  const dir = join(temp, `run-${runs += 1}`);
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
  assert.match(waits, /finding holds.*change what the user sees or does, would split the Task, or needs a change to a protected line or to the front matter.*a choice is missing that neither the code nor a recorded rule settles/);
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

test('protection belongs to the lines that the scanner picks, by their place: an equal ordinary line elsewhere can be edited, and inside an edit the protected line takes the first place and keeps its bytes', async () => {
  const task = `${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Two rounds.\n- One card.\n`;
  const lines = task.split('\n');
  assert.deepEqual(protectedIndexes(task).map((index) => lines[index]), protectedLines(task));
  assert.deepEqual(protectedIndexes(task), [lines.indexOf('## Decisions'), lines.indexOf('- Two rounds.')]);
  // Outside the edit that would hold the protected one.
  assert.equal(await revised(task, [edit('- Two rounds.\n- One card.', '- Three rounds.\n- One card.')]), task.replace('- Two rounds.\n- One card.', '- Three rounds.\n- One card.'));
  // Inside it: of the two equal lines one is protected, so one of them can go, not both.
  const both = '## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Two rounds.';
  assert.equal(await revised(task, [edit(both, '## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Three rounds.')]), task.replace(both, '## Decisions\n\n- Two rounds.\n\n## Behaviour\n\n- Three rounds.'));
  const said = 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (a decision, a quotation, an approval, a waiver or a grant).';
  assert.equal(await refusal(task, { edits: [edit(both, '## Decisions\n\n## Behaviour')], answers: FIXED }), said);
  // An equal line that stays elsewhere does not stand for the removed protected one.
  assert.equal(await refusal(task, { edits: [edit('## Decisions\n\n- Two rounds.', '## Decisions')], answers: FIXED }), said);
  assert.equal(await refusal(task, { edits: [edit('## Decisions\n\n- Two rounds.', '- Two rounds.\n\n## Decisions')], answers: FIXED }), said);
  assert.equal(await refusal(task, { edits: [edit('## Decisions\n\n- Two rounds.', '## Decisions\n\n- Two rounds, at most.')], answers: FIXED }), said);
  // Compared trimmed: the answer's own indentation is not taken over, and an added line stays.
  const quoted = `${HEAD}\n# R-1\n\n  Show “plan revised” on the card.  \r\nChange it.\n\nLast.\n`;
  assert.equal(await revised(quoted, [edit('  Show “plan revised” on the card.  ', 'Show “plan revised” on the card.\nSee README.md.')]), quoted.replace('card.  \r\n', 'card.  \r\nSee README.md.\r\n'));
  // The first of two equal new lines is the protected one: its ending is CRLF, the ordinary one's LF.
  const twin = `${HEAD}\n# R-1\n\nSame.\n\nSame.\r\nAs “agreed before”.\n`;
  assert.equal(await revised(twin, [edit('Same.\n\nSame.\nAs “agreed before”.', 'Same.\nSame.\nNew.\nAs “agreed before”.')]), `${HEAD}\n# R-1\n\nSame.\r\nSame.\nNew.\nAs “agreed before”.\n`);
  // A line of the front matter or a protected one can be what a finding waits for.
  for (const line of ['title: Revise me', '- Two rounds.', '## Decisions']) {
    assert.deepEqual((await revise(task, { edits: [], answers: [answer(1, 'waits', { line })] })).outcome, { ok: true, task, answers: [answer(1, 'waits', { line })], tokens: TOKENS });
  }
});

test('the prompt says what may change in each of the three cases, where a missing technical choice goes and what waits; a run without a case has the one that only adds', async () => {
  const task = `${HEAD}\n# R-1\n\nChange the README.\n`;
  const promptOf = async (word: LastWord | null): Promise<string[]> => (await revise(task, { edits: [], answers: [answer(1, 'dropped')] }, { word })).prompt.split('\n');
  const [planner, other, unknown] = [await promptOf('planner'), await promptOf('other'), await promptOf('unknown')];
  const says = (prompt: string[], words: RegExp): boolean => prompt.some((line) => words.test(line));
  assert.ok(says(planner, /planner had the last word.*may correct.*items of the list under a heading whose whole text is “Decisions taken without asking”.*word of approval, waiver or grant anywhere in it is protected as a whole/));
  assert.ok(says(planner, /protected lines may not change\. Apart from those items .*every line of a decisions section.*text before and after the list are protected too/));
  assert.ok(says(other, /protected lines may not change: every line of a decisions section/));
  assert.ok(says(other, /planner did not have the last word.*items of the list under .*“Decisions taken without asking”.* are protected too/));
  assert.ok(says(unknown, /only add lines.*every line below the front matter is protected, blank ones too/));
  assert.deepEqual([planner, other, unknown].map((prompt) => [says(prompt, /may correct/), says(prompt, /only add lines/), says(prompt, /For a blank line it is the nearest line of the body above it that is not blank, or below it/)]), [[true, false, false], [false, false, false], [false, true, true]]);
  for (const prompt of [planner, other, unknown]) {
    assert.ok(says(prompt, /^- The front matter .* may not change/));
    assert.ok(says(prompt, /choice and its reason as a new item of the first list under .*“Decisions taken without asking”.*directly under the last line of its last item, before any blank line/));
    assert.ok(says(prompt, /Without such a list, add the heading ## Decisions taken without asking with the item under it at the end of the Task/));
    assert.ok(says(prompt, /^- The finding is then fixed/));
    assert.ok(says(prompt, /^- waits: .*cannot tell whose a decision is/));
  }
  assert.deepEqual(await promptOf(null), unknown);
});

const GONE = 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (a decision, a quotation, an approval, a waiver or a grant).';
const FREED = 'The revision\'s answer cannot be used: a protected line of the Task is free after the edits.';
const LIST = '## Decisions taken without asking';
const listed = `${HEAD}\n# R-1\n\n## Decisions\n\n- Two rounds.\n\n${LIST}\n\nThe planner decided:\n\n- One module.\n  It is small.\n- A map, as “the user said”.\n- One test.\n  - It is waived on CI.\n\nFor every workspace.\n\n## Files\n\n- src/a.ts\n`;

test('the planner\'s own choices: after the planner\'s last word an edit of a free item saves, also of its continuation; an item with a quotation or a word of approval, the heading, the text around the list and another decision are refused; after another\'s last word every item is', async () => {
  for (const [old, next] of [['- One module.', '- Two modules.'], ['  It is small.', '  It is small, as the others are.'], ['- One module.\n  It is small.', '']] as const) {
    assert.equal(await revised(listed, [edit(old, next)]), next === '' ? listed.replace(`${old}\n`, '') : listed.replace(old, next));
    assert.equal(await refusal(listed, { edits: [edit(old, next)], answers: FIXED }, 1, 'other'), GONE);
  }
  for (const old of ['- A map, as “the user said”.', '- One test.', '  - It is waived on CI.', LIST, 'The planner decided:', 'For every workspace.', '- Two rounds.', '## Decisions']) {
    assert.equal(await refusal(listed, { edits: [edit(old, `${old} Changed.`)], answers: FIXED }), GONE, old);
    assert.deepEqual((await revise(listed, { edits: [], answers: [answer(1, 'waits', { line: old.trim() })] })).outcome.ok, true, old);
  }
  // A free item is no line that a finding waits for; in the other cases it is.
  const waits = { edits: [], answers: [answer(1, 'waits', { line: '- One module.' })] };
  assert.match(await refusal(listed, waits), /neither a protected line nor one of the front matter/);
  assert.equal((await revise(listed, waits, { word: 'other' })).outcome.ok, true);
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
  assert.equal(await refusal(twice, { edits: [edit('- Same.\n- Same.', '- Same.')], answers: FIXED }), GONE);
  assert.equal(await refusal(twice, { edits: [edit('- Same.\n- Last.', '- Last.\n- Same.')], answers: FIXED }), GONE);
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
  const waits = await revise(quoted, { edits: [], answers: [answer(1, 'waits', { line: `Show “${token}”.` })] }, { token });
  assert.deepEqual(waits.outcome, { ok: true, task: quoted, answers: [answer(1, 'waits', { line: 'Show “[redacted]”.' })], tokens: TOKENS });
});
