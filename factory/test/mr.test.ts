// Unit tests for the MR preparation rules: the title and the headings by the factory's form and a
// workspace's own (src/mr-form.ts), the MR text and the commit message, the merge request link, the factory's commit (paths, submodules, conflict markers), the push
// protection, the Handbook section extraction, the MR and conflict prompts, the deny list and the
// sandbox settings.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, type FileHandle, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sandboxSettings } from '../src/config.js';
import { worktreeTree } from '../src/guard.js';
import { commitAndRebase, commitPaths, continueRebase, filesWithMarkers, gitFailure, mergeRequestLink, mrMessage, mrProblems, mrTextProblem, pushBranch, pushProtection, rebaseInProgress, refuseGuardedLfs, submodulePaths, withChecks } from '../src/mr.js';
import { DEFAULT_MR_FORM, headerProblem, type MrForm, mrFormOf, mrHeadings, shownTitle, TESTING_HEADING, titleRule } from '../src/mr-form.js';
import { buildPatch } from '../src/patch.js';
import { conflictPrompt, FACTORY_PROMPT_RULES, handbookSection, mrPrompt } from '../src/prompts.js';
import { COMMIT_TYPES, DENIED_TOOLS, MR_READER_RULE, MR_REQUIRED_HEADINGS, MR_TESTING_RULE, processProblem, testingProblem } from '../src/rules.js';

const HANDBOOK = fileURLToPath(new URL('../../HANDBOOK.md', import.meta.url));

const VALID_MR_TEXT = [
  'feat(T-1): Change the README',
  '',
  '## What', 'x', '## Why', 'x', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');

// SF-058: a ## Testing line that claims a manual step nobody ran is refused like a missing heading.
test('mrTextProblem refuses a ## Testing line "By hand" or "Manual" without "not", with the reason', () => {
  const withTesting = (...lines: string[]) => VALID_MR_TEXT.replace('## Testing\nx\n', `## Testing\n${lines.join('\n')}\n`);
  const refused = mrTextProblem('T-1', withTesting('- `npm test`: 412 passed', '- By hand: open the page'));
  assert.equal(refused, 'its ## Testing line "- By hand: open the page" reads as a check that was run; `## Testing` lists only what was run in this job, with its result; anything not run (manual steps, live checks, browsers) goes on a line starting with `Not checked:`, saying who can run it');
  assert.equal(mrTextProblem('T-1', withTesting('- `npm test`: 412 passed', '- Not checked: by hand, open the page (the user, in a browser)')), undefined);
  for (const line of ['By hand, open the page', '* Manual: click Save', '- Manually tested the drawer', '  - **By hand:** open the page', '1. manual check of the board']) {
    assert.match(mrTextProblem('T-1', withTesting(line))!, /^its ## Testing line ".*" reads as a check that was run;/, line);
  }
  for (const line of ['- By hand: not run; the user can open the page', '- Manual check: Not run', '- By hand: cannot run here', '- Nothing by hand', '- Opened by hand: the page loads', '- By handling the error twice: passed']) {
    assert.equal(mrTextProblem('T-1', withTesting(line)), undefined, line);
  }
  // Only the ## Testing section is checked.
  // A "# " line inside a code fence does not end the section.
  assert.match(mrTextProblem('T-1', withTesting('```sh', '# the suite', 'npm test', '```', '- By hand: open the page'))!, /^its ## Testing line "- By hand: open the page"/);
  assert.equal(mrTextProblem('T-1', VALID_MR_TEXT.replace('## How\nx\n', '## How\nBy hand: none of it\nManual wiring of the routes\n')), undefined);
  // The lines count as they are written: "## " or "# " with nothing but white space after it ends the section, with LF and CRLF; "##" does not.
  for (const end of ['## ', '##  \t', '# ']) {
    const text = withTesting('- `npm test`: 412 passed', end, 'By hand: open the page');
    assert.deepEqual([mrTextProblem('T-1', text), mrTextProblem('T-1', text.replaceAll('\n', '\r\n'))], [undefined, undefined], JSON.stringify(end));
  }
  assert.match(mrTextProblem('T-1', withTesting('- `npm test`: 412 passed', '##', 'By hand: open the page'))!, /^its ## Testing line "By hand: open the page"/);
  assert.match(testingProblem(['## Testing', '- By hand: open the page', '## Screenshots', 'Manual'])!, /^its ## Testing line "- By hand: open the page" reads as a check that was run;/);
  assert.equal(testingProblem(['## Testing', '- ran it', '## Checklist', '- By hand']), undefined);
});

test('mrTextProblem refuses the factory\'s notes, naming the lines to delete, and the ids of decisions and findings outside code', () => {
  const replaced = (from: string, to: string[]) => VALID_MR_TEXT.replace(from, `${from}${to.join('\n')}\n`);
  const noted = (text: string) => `it holds the factory's notes, which never go into the MR text; delete these lines of the description: ${text}`;
  // Lines are those of the description (the body as mrMessage gives it), from 1: "## Special things to note" is line 9.
  const notes = replaced('## Special things to note\n- None.\n', [
    '### Nits not applied', '- R3 [nit] Rename the helper', '- R4 [nit] Shorter comment', '',
    '### Review findings not fixed', '- R5 [major] a', '- R6 [minor] b', '- R7 [minor] c', '',
  ]);
  const both = noted('11-13 ("### Nits not applied" and the 2 lines under it), 15-18 ("### Review findings not fixed" and the 3 lines under it)');
  assert.equal(mrTextProblem('T-1', notes), both);
  assert.deepEqual(processProblem('T-1', mrMessage(notes).body.split('\n')), both);
  assert.deepEqual(mrProblems('T-1', mrMessage(notes), 'T-1-x', 'main'), [{ field: 'body', message: `Not for the reviewers: ${both}.` }]);
  // A heading alone, one line under a heading, and a subsection that is the text's last.
  const forms = replaced('## Special things to note\n- None.\n', ['### Accepted over a stop', '', '### Simplifications not applied', '- Inline the helper', ''])
    .replace('- [x] Branch name\n', '- [x] Branch name\n### Nits not applied\n- R3 a\n- R4 b\n\n');
  assert.equal(mrTextProblem('T-1', forms), noted('11 ("### Accepted over a stop"), 13-14 ("### Simplifications not applied" and the line under it), 24-26 ("### Nits not applied" and the 2 lines under it)'));
  // A heading inside a code fence is not a note; a "## " line inside a fence does not end a note.
  assert.equal(mrTextProblem('T-1', replaced('## Change outline\n', ['```markdown', '### Nits not applied', '```'])), undefined);
  assert.equal(mrTextProblem('T-1', replaced('## Special things to note\n- None.\n', ['### Nits not applied', '```', '## not a heading', '```', 'last'])), noted('11-15 ("### Nits not applied" and the 4 lines under it)'));

  // An id of a decision or a finding outside code, named by its line.
  const withHow = (...lines: string[]) => VALID_MR_TEXT.replace('## How\nx\n', `## How\n${lines.join('\n')}\n`);
  const carried = (line: number, text: string, id: string) => `line ${line} of the description, "${text}", carries "${id}", an id of a decision or a finding: ${MR_READER_RULE}`;
  assert.equal(mrTextProblem('T-1', withHow('- Keeps the old order (D-14).')), carried(6, '- Keeps the old order (D-14).', 'D-14'));
  assert.equal(mrTextProblem('T-1', withHow('x', '  Covers T-13 as asked.  ')), carried(7, 'Covers T-13 as asked.', 'T-13'));
  assert.equal(mrTextProblem('T-1', withHow('Fixes R194, `R7`')), carried(6, 'Fixes R194, `R7`', 'R194'));
  const long = `${'a'.repeat(120)} R2`;
  assert.equal(mrTextProblem('T-1', withHow(long)), carried(6, 'a'.repeat(100), 'R2'));
  assert.deepEqual(mrProblems('T-1', mrMessage(withHow('(A-3)')), 'T-1-x', 'main'), [{ field: 'body', message: `Not for the reviewers: ${carried(6, '(A-3)', 'A-3')}.` }]);
  // The job's own ticket, ticket keys of two letters or more, words, code and the title pass.
  for (const line of ['Part of T-1.', 'Builds on SF-310 and ABC-12.', 'The R2D2 parser, PR-12, X-1a, R12b, -R3, D-1-2.', '`D-1` and `R7` in code.', 'Rx and D-x']) {
    assert.equal(mrTextProblem('T-1', withHow(line)), undefined, line);
  }
  assert.equal(mrTextProblem('T-1', withHow('```', 'D-1 R7', '```')), undefined);
  assert.equal(mrTextProblem('T-1', VALID_MR_TEXT.replace('feat(T-1): Change the README', 'feat(T-1): Change the README (D-1, R7)')), undefined);
  assert.deepEqual(mrProblems('T-1', mrMessage(withHow('`R7`')), 'T-1-x', 'main'), []);
  // Every other rule comes first.
  assert.match(mrTextProblem('T-1', withHow('(D-1)').replace('## Why the change\n', ''))!, /^it lacks the heading\(s\) ## Why the change$/);
  assert.match(mrTextProblem('T-1', notes.replace('## Testing\nx\n', '## Testing\n- By hand: open the page\n'))!, /^its ## Testing line "- By hand: open the page"/);
});

test('on a product workspace mrTextProblem refuses process talk, two-letter ids and a findings heading, naming the line; in code, and on other workspaces, they pass', () => {
  // A two-letter ticket, so that the job's own ticket is checked against the two-letter ids.
  const ticket = 'AB-9';
  const withHow = (...lines: string[]) => VALID_MR_TEXT.replace('feat(T-1)', `feat(${ticket})`).replace('## How\nx\n', `## How\n${lines.join('\n')}\n`);
  const carried = (text: string, words: string) => `line 6 of the description, "${text}", carries "${words}", words about how the change was made: ${MR_READER_RULE}`;
  const refused: [string, string][] = [
    ['As the user decided, the list is sorted.', carried('As the user decided, the list is sorted.', 'the user decided')],
    ['The user chose the shorter name.', carried('The user chose the shorter name.', 'The user chose')],
    ['Done because the user asked for it.', carried('Done because the user asked for it.', 'the user asked')],
    ['the User Wants a toggle', carried('the User Wants a toggle', 'the User Wants')],
    ['The coordinator runs them.', carried('The coordinator runs them.', 'The coordinator')],
    ['Kept for the hand-over.', carried('Kept for the hand-over.', 'hand-over')],
    ['Two Hand-overs later.', carried('Two Hand-overs later.', 'Hand-overs')],
    ['Fixed in the second iteration.', carried('Fixed in the second iteration.', 'iteration')],
    ['After three ITERATIONS.', carried('After three ITERATIONS.', 'ITERATIONS')],
    ['As the Task says.', carried('As the Task says.', 'the Task')],
    ['The Task file asks for it.', carried('The Task file asks for it.', 'The Task')],
    ['Answers RC-2.', `line 6 of the description, "Answers RC-2.", carries "RC-2", an id of a decision or a finding: ${MR_READER_RULE}`],
    ['### Open review findings', `line 6 of the description, "### Open review findings", is a heading about review findings: ${MR_READER_RULE}`],
    ['#### Findings', `line 6 of the description, "#### Findings", is a heading about review findings: ${MR_READER_RULE}`],
    // A line with both an id and words gives the id's.
    ['The coordinator closed RB-1.', `line 6 of the description, "The coordinator closed RB-1.", carries "RB-1", an id of a decision or a finding: ${MR_READER_RULE}`],
    // On one line the words come before a findings heading.
    ['## Findings of the iteration', carried('## Findings of the iteration', 'iteration')],
  ];
  for (const [line, problem] of refused) {
    assert.equal(mrTextProblem(ticket, withHow(line), true), problem, line);
    assert.equal(processProblem(ticket, mrMessage(withHow(line)).body.split('\n'), true), problem, line);
  }
  // The first refused line wins, numbered in the description.
  assert.equal(mrTextProblem(ticket, withHow('fine', 'The coordinator runs them.', 'RC-2'), true), `line 7 of the description, "The coordinator runs them.", carries "The coordinator", words about how the change was made: ${MR_READER_RULE}`);
  // The factory's notes still come first, and one-letter ids are still refused.
  assert.match(mrTextProblem(ticket, withHow('the coordinator', '### Nits not applied', '- a'), true)!, /^it holds the factory's notes/);
  assert.match(mrTextProblem(ticket, withHow('Keeps D-1.'), true)!, /carries "D-1", an id of a decision or a finding/);
  // Only the listed phrases: the task, the user, words that hold them, code, the ticket and fences pass.
  for (const line of ['Speeds up the task runner.', 'The task list keeps its order.', 'The user sees the list.', 'The user can sort it.', 'A reiteration of the rule.', 'The iterator yields twice.', 'A handover-free path.', 'The coordinators module.',
    '`the coordinator` and `RC-2` in code.', 'Part of AB-9.', 'Tasks of the team.', '### Finished work', 'Not a heading: findings.']) {
    assert.equal(mrTextProblem(ticket, withHow(line), true), undefined, line);
  }
  assert.equal(mrTextProblem(ticket, withHow('```', 'the user decided in iteration 2: RC-2', '### Open review findings', '```'), true), undefined);
  // Off a product workspace every one of them passes, as before.
  for (const [line] of refused) {
    assert.equal(mrTextProblem(ticket, withHow(line)), undefined, line);
    assert.equal(mrTextProblem(ticket, withHow(line), false), undefined, line);
  }

  // Every Markdown heading about findings: an ATX heading indented up to three spaces, and a setext
  // heading of one line or more, whichever of its lines holds the word.
  const heading = (line: number, text: string) => `line ${line} of the description, "${text}", is a heading about review findings: ${MR_READER_RULE}`;
  const headings: [string[], string][] = [
    [['   ### Open findings'], heading(6, '### Open findings')],
    [['Open findings', '---'], heading(6, 'Open findings')],
    [['Open findings', '==='], heading(6, 'Open findings')],
    [['Open findings', 'of the review', '  ----  '], heading(6, 'Open findings')],
    [['Notes of the review', 'and the findings', '='], heading(7, 'and the findings')],
  ];
  for (const [lines, problem] of headings) {
    assert.equal(mrTextProblem(ticket, withHow(...lines), true), problem, lines.join(' / '));
    assert.equal(mrTextProblem(ticket, withHow(...lines)), undefined, lines.join(' / '));
  }
  // Not headings: indented code, no space after the #s, a list item or a quote over a rule, a blank
  // line before the rule, an underline in a fence.
  for (const lines of [['    ### Open findings'], ['#findings'], ['- Open findings', '---'], ['> Open findings', '---'], ['Open findings', '', '---'], ['Open findings', '```', '---', '```']]) {
    assert.equal(mrTextProblem(ticket, withHow(...lines), true), undefined, lines.join(' / '));
  }
  // Inline code is a boundary: the prose on its two sides never forms a phrase.
  for (const line of ['the `queue` coordinator', 'The `x` Task', 'hand-`x`over', 'the user `name` decided', 'the `user` wants']) {
    assert.equal(mrTextProblem(ticket, withHow(line), true), undefined, line);
  }
  assert.equal(mrTextProblem(ticket, withHow('the `queue` and the coordinator'), true), carried('the `queue` and the coordinator', 'the coordinator'));
});

test('the factory\'s own title accepts every type with the ticket as scope and refuses the rest', () => {
  for (const type of COMMIT_TYPES) {
    assert.ok(titleRule(DEFAULT_MR_FORM.title, 'PROJ-12').test(`${type}(PROJ-12): Add the export`), type);
  }
  assert.equal(COMMIT_TYPES.length, 11);
  const header = titleRule(DEFAULT_MR_FORM.title, 'PROJ-12');
  // The pattern itself, to the byte.
  assert.deepEqual([header.source, header.flags], [`^(?=.{1,72}$)(${COMMIT_TYPES.join('|')})\\(PROJ-12\\): \\S.*(?<!\\.)$`, 'u']);
  for (const bad of [
    'feat(PROJ-13): Add the export',
    'feat(PROJ-1): Add the export',
    'feat: Add the export',
    'PROJ-12: Add the export',
    'feature(PROJ-12): Add the export',
    'feat(PROJ-12): Add the export.',
    'feat(PROJ-12):  ',
    'feat(PROJ-12):Add',
  ]) {
    assert.ok(!header.test(bad), bad);
  }
  // A ticket with regex characters is matched literally.
  assert.ok(!titleRule(DEFAULT_MR_FORM.title, 'A.1').test('fix(AX1): Repair it'));
  const prefix = 'fix(PROJ-12): ';
  assert.ok(header.test(prefix + 'a'.repeat(72 - prefix.length)));
  assert.ok(!header.test(prefix + 'a'.repeat(73 - prefix.length)));
  assert.equal(headerProblem('PROJ-12', 'fix(PROJ-12): Repair it'), undefined);
  assert.equal(headerProblem('PROJ-12', prefix + 'a'.repeat(73 - prefix.length)), 'it has 73 characters, more than 72');
  assert.equal(headerProblem('PROJ-12', 'fix(PROJ-12): Repair it.'), 'it ends with a period');
  assert.equal(headerProblem('PROJ-12', 'fix(PROJ-1): Repair it'), `it must match "<type>(PROJ-12): <imperative summary>" with <type> one of ${COMMIT_TYPES.join(', ')}`);
});

// The forms of a workspace: a title without {type}, one with it, and a template with two headings.
const OWN_TITLE = '{ticket} | {summary}';
const TYPED_TITLE = '[{ticket}] {type} - {summary}';
const OWN_TEMPLATE = '## What changes\nOne short paragraph.\n\n## How to check it\nThe steps by hand, numbered.\n';
const own = (title: string = OWN_TITLE, template: string | null = OWN_TEMPLATE): MrForm => mrFormOf({ title, template: template ?? undefined });

test('mrFormOf: a step\'s title and template make the form; {checks} is the heading it stands under and is not in the template the writer gets; without the line there is no place, without a template ## Testing', () => {
  const headings = ['## What changes', '## How it was checked'];
  const template = '## What changes\nOne paragraph.\n\n## How it was checked\nThe checks by hand.\n{checks}\n';
  const asked = '## What changes\nOne paragraph.\n\n## How it was checked\nThe checks by hand.\n';
  assert.deepEqual(mrFormOf({ title: OWN_TITLE, template }), { title: OWN_TITLE, headings, template: asked, checks: '## How it was checked' });
  assert.deepEqual(mrFormOf({ template: asked }), { title: DEFAULT_MR_FORM.title, headings, template: asked, checks: null });
  // In the first section, between other lines, with white space around the word and at the heading's end, by CRLF.
  assert.deepEqual(mrFormOf({ template: '# Ours\r\n## A \r\nx\r\n  {checks} \t\r\ny\r\n## B\r\n' }), { title: DEFAULT_MR_FORM.title, headings: ['## A', '## B'], template: '# Ours\r\n## A \r\nx\r\ny\r\n## B\r\n', checks: '## A' });
  // A ## Testing in the template is no place by itself, and may be one.
  assert.deepEqual(['## Testing\n', '## Testing\n{checks}'].map((text) => mrFormOf({ template: text }).checks), [null, '## Testing']);
  assert.deepEqual([mrFormOf({}), mrFormOf({ title: OWN_TITLE })], [DEFAULT_MR_FORM, { ...DEFAULT_MR_FORM, title: OWN_TITLE }]);
  assert.deepEqual([DEFAULT_MR_FORM.checks, DEFAULT_MR_FORM.template], ['## Testing', null]);
});

test('titleRule: a workspace\'s form is taken literally but for its words; the ticket, the type, 72 characters and no period at the end hold for every form', () => {
  // Every sign that means something in a regular expression, before, between and after the words.
  const signs = '^$.*+?()[]|\\/- {type} .(x)?[a-z]+| {ticket} \\d{summary} *$';
  const rule = titleRule(signs, 'PROJ-1.2');
  assert.ok(rule.test('^$.*+?()[]|\\/- fix .(x)?[a-z]+| PROJ-1.2 \\dRepair it *$'));
  for (const bad of ['^$.*+?()[]|\\/- fix .(x)?[a-z]+| PROJ-1x2 \\dRepair it *$', '^$.*+?()[]|\\/- fix ax[a-z]+| PROJ-1.2 \\dRepair it *$', '^$.*+?()[]|\\/- fix .(x)?[a-z]+| PROJ-1.2 7Repair it *$', 'fix']) {
    assert.ok(!rule.test(bad), bad);
  }
  const plain = titleRule(OWN_TITLE, 'T-1');
  assert.equal(plain.flags, 'u');
  assert.ok(plain.test('T-1 | Change the README'));
  for (const bad of ['T-2 | Change the README', 'T-11 | Change the README', 'XT-1 | Change the README', 'T-1 |  Change', 'T-1 | ', 'T-1: Change the README', 'T-1 | Change the README.', 'feat(T-1): Change the README']) {
    assert.ok(!plain.test(bad), bad);
  }
  const typed = titleRule(TYPED_TITLE, 'T-1');
  assert.deepEqual(['[T-1] docs - Change it', '[T-1] feature - Change it', '[T-1] - Change it', '[T-1] <type> - Change it'].map((title) => typed.test(title)), [true, false, false, false]);
  // The words in another order, one alone, and text after the summary.
  assert.deepEqual([titleRule('{summary} ({ticket})', 'T-1').test('Change it (T-1)'), titleRule('{summary}', 'T-1').test('Change it'), titleRule('{summary} ({ticket})', 'T-1').test('Change it (T-2)')], [true, true, false]);
  // White space at a form's end counts for nothing: a title is kept without it, so the draft and the stored text agree.
  const spaced = own('{ticket} | {summary} ', null);
  const stored = VALID_MR_TEXT.replace('feat(T-1): Change', 'T-1 | Change');
  assert.deepEqual([mrTextProblem('T-1', stored, false, spaced), mrProblems('T-1', mrMessage(stored), 'b', 'main', spaced), shownTitle(spaced.title, 'T-1')], [undefined, [], 'T-1 | <summary>']);
  // 72 characters, counted as code points; a form that ends with a period fits no title.
  const fits = `T-1 | ${'🎈'.repeat(66)}`;
  assert.deepEqual([[...fits].length, plain.test(fits), plain.test(`${fits}a`), titleRule('{summary}.', 'T-1').test('Change it.')], [72, true, false, false]);
});

test('headerProblem and the page\'s sentence are built from the form: the ticket and the summary for every form, the types only for one with {type}', () => {
  const types = COMMIT_TYPES.join(', ');
  const shown = (title: string, form?: MrForm): string => mrProblems('T-1', { title, body: '' }, 'b', 'main', form).find(({ field }) => field === 'title')!.message;
  assert.deepEqual([headerProblem('T-1', 'Change it', OWN_TITLE), shown('Change it', own())], ['it must match "T-1 | <imperative summary>"', 'The title must read "T-1 | <summary>".']);
  assert.deepEqual([headerProblem('T-1', 'Change it', TYPED_TITLE), shown('Change it', own(TYPED_TITLE))], [
    `it must match "[T-1] <type> - <imperative summary>" with <type> one of ${types}`, `The title must read "[T-1] <type> - <summary>", with <type> one of ${types}.`,
  ]);
  // The factory's own form, with the form left out and given.
  for (const form of [undefined, DEFAULT_MR_FORM]) {
    assert.deepEqual([headerProblem('T-1', 'Change it', form?.title), shown('Change it', form)], [`it must match "<type>(T-1): <imperative summary>" with <type> one of ${types}`, `The title must read "<type>(T-1): <summary>", with <type> one of ${types}.`]);
  }
  assert.deepEqual([shownTitle(OWN_TITLE, 'T-1'), shownTitle(DEFAULT_MR_FORM.title, 'T-1')], ['T-1 | <summary>', '<type>(T-1): <summary>']);
  // The other problems of a title are the same words for every form.
  const long = `T-1 | ${'a'.repeat(67)}`;
  assert.deepEqual([headerProblem('T-1', 'T-1 | Change it', OWN_TITLE), headerProblem('T-1', long, OWN_TITLE), headerProblem('T-1', 'T-1 | Change it.', OWN_TITLE)], [undefined, 'it has 73 characters, more than 72', 'it ends with a period']);
  assert.deepEqual([shown('', own()), shown(long, own()), shown('T-1 | Change it.', own())], ['The title is required.', 'The title has 73 characters, more than 72.', 'The title ends with a period.']);
});

test('the headings of a workspace\'s template: exactly those, in their order, outside code fences; CRLF and spaces at the end read alike, a capital does not; without a template any place and others beside them', () => {
  const text = (...body: string[]): string => ['T-1 | Change the README', '', ...body, ''].join('\n');
  const good = ['## What changes', 'x', '### Of the second kind', '## How to check it', '1. Open it.'];
  assert.equal(mrTextProblem('T-1', text(...good), false, own()), undefined);
  assert.deepEqual(mrProblems('T-1', mrMessage(text(...good)), 'b', 'main', own()), []);
  const sentence = 'must have exactly these ## headings, in this order: What changes, How to check it';
  const wrong: Array<[string, string[]]> = [
    ['one missing', good.slice(0, 3)],
    ['none', ['Plain text.']],
    ['another order', ['## How to check it', 'x', '## What changes', 'x']],
    ['one too many', [...good, '## Testing', 'x']],
    ['one twice', [...good, '## What changes', 'x']],
    ['another capital', good.map((line) => line.replace('What changes', 'What Changes'))],
    ['one only in a code fence', ['## What changes', '```', '## How to check it', '```']],
  ];
  for (const [what, body] of wrong) {
    assert.equal(mrTextProblem('T-1', text(...body), false, own()), `it ${sentence}`, what);
    assert.deepEqual(mrProblems('T-1', mrMessage(text(...body)), 'b', 'main', own()), [{ field: 'body', message: `It ${sentence}.` }], what);
  }
  // Read alike: a fence holds another heading, "## " without a text, CRLF line ends, spaces at the end.
  for (const body of [[...good, '```markdown', '## Not a heading here', '```'], [...good, '## ', '##'], good.map((line) => `${line}\r`), good.map((line) => (line.startsWith('## ') ? `${line} \t ` : line))]) {
    assert.equal(mrTextProblem('T-1', text(...body), false, own()), undefined, JSON.stringify(body));
    assert.deepEqual(mrProblems('T-1', mrMessage(text(...body)), 'b', 'main', own()), []);
  }
  assert.deepEqual(mrHeadings('# One\r\n## Two  \r\n```sh\n## three\n```\n ## four\n##five\n## \n### six\n## Seven'), ['## Two', '## Seven']);
  // A template with ## Testing keeps the rule on manual checks; one without it does not.
  const tested = own(OWN_TITLE, '## What changes\n## Testing\n');
  assert.match(mrTextProblem('T-1', text('## What changes', 'x', '## Testing', '- By hand: opened it'), false, tested)!, /^its ## Testing line/);
  assert.equal(mrTextProblem('T-1', text('## What changes', '- By hand: opened it', '## How to check it', 'x'), false, own()), undefined);
  // An example of ## Testing in a code fence is no section: not in a template without the heading, nor before the real one of a template with it.
  const example = ['```markdown', '## Testing', '- By hand: open the page', '```'];
  const claims = (body: string[], form: MrForm): string[] => mrProblems('T-1', mrMessage(text(...body)), 'b', 'main', form).map(({ message }) => message.slice(0, 'Testing claim: the ## Testing line "- By hand: opened it"'.length));
  for (const [body, form] of [[['## What changes', ...example, '## How to check it', 'x'], own()], [['## What changes', ...example, '## Testing', '- npm test: passed'], tested]] as const) {
    assert.deepEqual([mrTextProblem('T-1', text(...body), false, form), claims([...body], form)], [undefined, []]);
  }
  const claimed = ['## What changes', ...example, '## Testing', '- By hand: opened it'];
  assert.match(mrTextProblem('T-1', text(...claimed), false, tested)!, /^its ## Testing line "- By hand: opened it"/);
  assert.deepEqual(claims(claimed, tested), ['Testing claim: the ## Testing line "- By hand: opened it"']);
  // A ## Testing that the template does not have is one problem, of the headings.
  assert.deepEqual(claims([...good, '## Testing', '- By hand: opened it'], own()).length, 1);
  // The factory's form: its eight in any place, others beside them, with the title of the workspace too.
  const eight = MR_REQUIRED_HEADINGS.flatMap((heading) => [heading, 'x']);
  assert.equal(mrTextProblem('T-1', text('## Ours', 'x', ...MR_REQUIRED_HEADINGS.toReversed().flatMap((heading) => [heading, 'x'])), false, own(OWN_TITLE, null)), undefined);
  assert.equal(mrTextProblem('T-1', text(...eight.filter((line) => line !== '## Why')), false, own(OWN_TITLE, null)), 'it lacks the heading(s) ## Why');
  assert.match(mrTextProblem('T-1', text(...eight), false, own(DEFAULT_MR_FORM.title, null))!, /is not a valid title: it must match "<type>\(T-1\)/);
});

test('a title that reads like a heading or a code fence is only a title: it opens no ## Testing section and hides none, for the rule on manual checks and for the factory\'s ### Checks', () => {
  const line = '- tests passed';
  const text = (title: string, ...body: string[]): string => [title, '', ...body, ''].join('\n');
  const [bare, tested] = [own('{summary}', '## What changes\n'), own('{summary}', '## What changes\n## Testing\n')];
  // The title "## Testing": what follows it is no section of it.
  const untested = text('## Testing', '- By hand: open the page', '## What changes', 'x');
  assert.deepEqual([mrTextProblem('T-1', untested, false, bare), withChecks(untested, TESTING_HEADING, line, 1)], [undefined, untested]);
  for (const title of ['## Testing', '```sh and its output']) {
    const valid = text(title, '- By hand: open the page', '## What changes', 'x', '## Testing', '- npm test: passed');
    assert.deepEqual([mrTextProblem('T-1', valid, false, tested), withChecks(valid, TESTING_HEADING, line, 1)], [undefined, `${valid.trimEnd()}\n\n### Checks\n${line}`]);
    assert.match(mrTextProblem('T-1', valid.replace('npm test: passed', 'By hand: opened it'), false, tested)!, /^its ## Testing line "- By hand: opened it"/);
    // The factory's headings under such a title.
    const eight = text(title, ...MR_REQUIRED_HEADINGS.flatMap((heading) => [heading, 'x']));
    assert.deepEqual([mrTextProblem('T-1', eight, false, own('{summary}', null)), withChecks(eight, TESTING_HEADING, line, 1)], [undefined, eight.replace('\n## Testing\nx\n', `\n## Testing\nx\n\n### Checks\n${line}\n\n`)]);
  }
});

test('mrPrompt with a workspace\'s form: a template stands in the place of the Handbook\'s, a title in a paragraph at the end, each alone and both; without them the bytes of the factory\'s form', async () => {
  const handbook = await readFile(HANDBOOK, 'utf8');
  const [git, section] = [handbookSection(handbook, '## Git rules'), handbookSection(handbook, '## MR template')];
  const input = { ticket: 'T-1', branch: 'T-1-x', targetRef: 'origin/main', targetCommit: 'a'.repeat(40), attempt: 1, handbook };
  const testing = `${MR_TESTING_RULE}.\n`;
  const slice = (heading: string): string => `If the Task file's front matter has both \`part_of:\` and \`slice: N/M\`, begin \`${heading}\` with the bullet \`- Slice N of M of <part_of>.\`\n`;
  const prompt = (rules: string, end: string): string => [
    'MR preparation for T-1 on branch T-1-x. The user approved the reviewed change.', `Target: origin/main at ${'a'.repeat(40)}.`, '',
    'Your only task in this turn: write the MR text to .software-factory/T-1.mr.md. Its first line is the title, which is also the commit header by the Git rules below; then a blank line; then the body by the MR template below.',
    'The factory commits, rebases and pushes, not you. It commits the reviewed change as one commit on this branch; the commit message is the whole MR text: the title as the header, then the body. Then it rebases that commit onto origin/main.',
    `${MR_READER_RULE}.`,
    `${rules}Change no other file and run no Git command that changes the repository; those commands are denied.`,
    'Do not edit .software-factory/T-1.md; the Context owner owns it.', 'End your turn with a short report in this form, as your last message:',
    '  # Report: T-1, MR preparation 1', '  ## Done        (the MR title)', '  ## Open questions   ("None." when there are none)', '', git, '', end,
  ].join('\n');
  const factorys = prompt(`${testing}${slice('## Special things to note')}`, section);
  assert.equal(mrPrompt(input), factorys);
  assert.equal(mrPrompt({ ...input, form: DEFAULT_MR_FORM }), factorys);

  const template = [
    '## MR template', '',
    'This workspace has its own form of the text. After the title and a blank line comes a body with the headings below, in this order and with no other ## heading. The text under each heading says what belongs there; do not copy it.',
    '<mr_template>', OWN_TEMPLATE.trimEnd(), '</mr_template>',
  ].join('\n');
  const title = 'This workspace has its own form of the title. It takes the place of the header that the Git rules and the MR template name: `T-1 | <imperative summary>`. At most 72 characters, no trailing period.';
  assert.equal(mrPrompt({ ...input, form: own(OWN_TITLE, null) }), `${factorys}\n\n${title}`);
  assert.equal(mrPrompt({ ...input, form: own(DEFAULT_MR_FORM.title) }), prompt(slice('## What changes'), template));
  assert.equal(mrPrompt({ ...input, form: own() }), `${prompt(slice('## What changes'), template)}\n\n${title}`);
  // A form with {type} names the types; a template with ## Testing keeps the rule about it.
  assert.ok(mrPrompt({ ...input, form: own(TYPED_TITLE) }).endsWith(`name: \`[T-1] <type> - <imperative summary>\`. At most 72 characters, no trailing period. \`<type>\` is one of ${COMMIT_TYPES.join(', ')}, chosen from what the Task file asks for.`));
  assert.ok(mrPrompt({ ...input, form: own(OWN_TITLE, '## Testing\n## Notes\n') }).includes(`${MR_READER_RULE}.\n${testing}${slice('## Testing')}Change no other file`));

  // The checks that ran stand right after the reader rule, one or both, by every form; none leave the prompt as it is.
  const [tests, e2e] = ['- Tests: passed in 1 min 15 s.', '- End-to-end tests: could not run.'];
  const told = 'The factory ran these checks on this change and records them itself. Do not write about them, and do not name them as not checked:\n';
  assert.equal(mrPrompt({ ...input, checks: [] }), factorys);
  assert.equal(mrPrompt({ ...input, checks: [tests] }), prompt(`${told}${tests}\n${testing}${slice('## Special things to note')}`, section));
  assert.equal(mrPrompt({ ...input, checks: [tests, e2e] }), prompt(`${told}${tests}\n${e2e}\n${testing}${slice('## Special things to note')}`, section));
  // A template whose text has no place for them tells the writer too; one with a place does not show it the word.
  assert.equal(mrPrompt({ ...input, form: own(DEFAULT_MR_FORM.title), checks: [e2e] }), prompt(`${told}${e2e}\n${slice('## What changes')}`, template));
  assert.equal(mrPrompt({ ...input, form: own(DEFAULT_MR_FORM.title, `${OWN_TEMPLATE}{checks}\n`), checks: [e2e] }), prompt(`${told}${e2e}\n${slice('## What changes')}`, template));
});

test('mrTextProblem checks the title and every required heading but Screenshots', () => {
  assert.equal(mrTextProblem('T-1', VALID_MR_TEXT), undefined);
  assert.equal(mrTextProblem('T-1', VALID_MR_TEXT.replace('## Screenshots\nN/A\n', '')), undefined);
  assert.equal(mrTextProblem('T-1', '  \n'), 'it is empty');
  assert.match(mrTextProblem('T-1', VALID_MR_TEXT.replace('feat(T-1)', 'feat(T-2)'))!, /^its first line "feat\(T-2\): Change the README" is not a valid title/);
  assert.equal(mrTextProblem('T-1', VALID_MR_TEXT.replace('## Why the change\n', '').replace('## Checklist\n', '')), 'it lacks the heading(s) ## Why the change, ## Checklist');
  assert.match(mrTextProblem('T-1', `${VALID_MR_TEXT}${'x'.repeat(64 * 1024)}`)!, /more than 65536/);
  assert.match(mrTextProblem('T-1', VALID_MR_TEXT.replace('README', 'README.'))!, /is not a valid title: it ends with a period$/);
});

test('mergeRequestLink derives GitHub and GitLab pages from https and ssh origin URLs', () => {
  assert.equal(mergeRequestLink('https://github.com/acme/app.git', 'main', 'T-1-x'), 'https://github.com/acme/app/compare/main...T-1-x?expand=1');
  assert.equal(mergeRequestLink('git@github.com:acme/app.git', 'main', 'T-1-x'), 'https://github.com/acme/app/compare/main...T-1-x?expand=1');
  const gitlab = 'merge_requests/new?merge_request[source_branch]=T-1-x&merge_request[target_branch]=develop';
  assert.equal(mergeRequestLink('https://gitlab.example.com/group/sub/app.git', 'develop', 'T-1-x'), `https://gitlab.example.com/group/sub/app/-/${gitlab}`);
  assert.equal(mergeRequestLink('https://user@gitlab.example.com:8443/group/app', 'develop', 'T-1-x'), `https://gitlab.example.com:8443/group/app/-/${gitlab}`);
  assert.equal(mergeRequestLink('git@gitlab.example.com:group/app.git', 'develop', 'T-1-x'), `https://gitlab.example.com/group/app/-/${gitlab}`);
  assert.equal(mergeRequestLink('ssh://git@gitlab.example.com:2222/group/app.git', 'develop', 'T-1-x'), `https://gitlab.example.com/group/app/-/${gitlab}`);
  for (const unparseable of ['/tmp/origin.git', 'file:///tmp/origin.git', '../origin', 'https://github.com/', 'C:\\repos\\app']) {
    assert.equal(mergeRequestLink(unparseable, 'main', 'T-1-x'), undefined, unparseable);
  }
});

test('withChecks puts the factory\'s ### Checks line at the end of the section under the heading given, replacing any ### Checks there; a lone "- None." stays (SF-128)', () => {
  const line = '- Tests: passed in 4 min 12 s.';
  for (const heading of [TESTING_HEADING, '## How it was checked']) {
    const text = (section: string[]): string => ['feat(T-1): Change', '', '## Special things to note', '- None.', heading, ...section, '## Screenshots', 'N/A', ''].join('\n');
    const written = (body: string): string => withChecks(body, heading, line, 2);
    assert.equal(written(text(['npm run lint: passed', ''])), text(['npm run lint: passed', '', '### Checks', line, '']));
    assert.equal(written(text(['- None.'])), text(['- None.', '', '### Checks', line, '']));
    // An earlier preparation's (or the user's own) ### Checks is replaced, the rest of the section stays; written anew, the text is the same.
    const earlier = text(['- Unit tests.', '', '### Checks', '- `npm test`: passed in 1 s.', '- an extra claim', '']);
    const once = written(earlier);
    assert.deepEqual([once, written(once)], Array(2).fill(text(['- Unit tests.', '', '### Checks', line, ''])));
    // The last section of the text, one with nothing in it, and one that a line "# " ends.
    assert.equal(written(`t\n\n${heading}\n- Unit tests.\n`), ['t', '', heading, '- Unit tests.', '', '### Checks', line].join('\n'));
    assert.equal(written(`t\n\n${heading}\n## Notes\nx\n`), ['t', '', heading, '### Checks', line, '', '## Notes', 'x', ''].join('\n'));
    assert.equal(written(`t\n\n${heading}\nx\n# Notes\nx\n`), ['t', '', heading, 'x', '', '### Checks', line, '', '# Notes', 'x', ''].join('\n'));
    // Without the heading the text stays as it is, also with the other one.
    for (const other of ['## What', heading === TESTING_HEADING ? '## How it was checked' : TESTING_HEADING]) {
      assert.equal(written(`t\n\n${other}\nx\n`), `t\n\n${other}\nx\n`);
    }
  }
  assert.equal(mrTextProblem('T-1', withChecks(VALID_MR_TEXT, TESTING_HEADING, line, 2)), undefined);
});

test('withChecks reads code fences of every kind: an example of ### Checks or of a heading in a fence is text, which stays with everything after it, at the first preparation and at the next ones', () => {
  const [first, second] = ['- Tests: passed in 4 min 12 s.', '- Tests: failed.'];
  const examples: Array<[string, string[]]> = [
    ['tildes', ['~~~markdown', '### Checks', 'example', '~~~']],
    ['indented tildes that hold headings', ['   ~~~', '### Checks', '## B', '# One', '  ~~~']],
    ['indented backticks', [' ```', '### Checks', 'example', '```']],
    ['four backticks around three', ['````markdown', '```', '### Checks', '```', '## A', '````']],
    ['tildes around backticks', ['~~~', '```', '### Checks', '~~~~']],
    ['backticks with a word, which close none', ['```', '```sh', '### Checks', '```']],
    // The last line of a fence in a list opens none.
    ['a fence on the line of a list item', ['- ```sh', '  npm test', '  ```']],
    ['a fence in a list in a list', ['1. - ~~~', '', '     ### Checks', '     ~~~']],
    ['a fence in a list with a tab, and one with text at the line\'s start', ['- Run:', '  ```make', '\tnpm test', '  ```', '- Run:', '  ```', 'npm test', '  ```']],
    ['a fence in a list that marks at the line\'s start close', ['- Run:', '  ```sh', '  npm test', '```']],
    ['a fence in a list that nothing closes', ['- By hand:', '  - ```', '    npm test']],
  ];
  for (const [what, example] of examples) {
    const text = (...checks: string[]): string => ['T', '', '## A', ...example, 'Keep this paragraph.', ...checks, '', '## B', 'x', '### Checks', 'not the factory\'s', ''].join('\n');
    const once = withChecks(text(), '## A', first, 1);
    assert.equal(once, text('', '### Checks', first), what);
    assert.equal(withChecks(once, '## A', first, 1), once, what);
    assert.equal(withChecks(once, '## A', second, 2), text('', '### Checks', second), what);
    // The same example before the section and inside the part that is replaced.
    const before = ['T', '', '## Z', ...example, 'Keep this paragraph.', '## A', 'x', '### Checks', ...example, '## B', 'x', ''].join('\n');
    assert.equal(withChecks(before, '## A', first, 1), ['T', '', '## Z', ...example, 'Keep this paragraph.', '## A', 'x', '', '### Checks', first, '', '## B', 'x', ''].join('\n'), what);
  }
  // Marks that nothing closes hide no heading: the part stands in its section, and is found there again.
  const unclosed = withChecks('T\n\n## A\n~~~\nx\n\n## B\nx\n', '## A', first, 1);
  assert.deepEqual([unclosed, withChecks(unclosed, '## A', second, 2)], [first, second].map((line) => `T\n\n## A\n~~~\nx\n\n### Checks\n${line}\n\n## B\nx\n`));
});

test('mrMessage splits the MR text into a title and the whole body, normalised', () => {
  assert.deepEqual(mrMessage(VALID_MR_TEXT), { title: 'feat(T-1): Change the README', body: VALID_MR_TEXT.split('\n').slice(2, -1).join('\n') });
  // CRLF becomes LF, trailing whitespace goes per line, blank lines around the body go; # lines stay.
  const text = 'feat(T-1): Change  \r\n\r\n  \r\n## What \r\nTwo spaces  \r\n\r\n# Not a comment\t\r\n\r\n\r\n';
  assert.deepEqual(mrMessage(text), { title: 'feat(T-1): Change', body: '## What\nTwo spaces\n\n# Not a comment' });
  assert.deepEqual(mrMessage('feat(T-1): Change'), { title: 'feat(T-1): Change', body: '' });
  assert.deepEqual(mrMessage('feat(T-1): Change\n\n \n'), { title: 'feat(T-1): Change', body: '' });
});

test('the dependency link: with the repository\'s /factory/node_modules rule an untracked symlink there stays out of the Patch, the reviewed tree and the commit; a new source file and an intentional symlink are committed', async () => {
  const rule = (await readFile(fileURLToPath(new URL('../../../.gitignore', import.meta.url)), 'utf8')).split('\n').find((line) => line.includes('factory/node_modules'));
  assert.equal(rule, '/factory/node_modules');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-deps-link-')));
  try {
    const repo = join(dir, 'repo');
    const sh = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) {
      sh('config', key!, value!);
    }
    await writeFile(join(repo, '.gitignore'), `${rule}\n`);
    await writeFile(join(repo, 'README.md'), 'hello\n');
    sh('add', '.');
    sh('commit', '-q', '-m', 'base');
    const base = sh('rev-parse', 'HEAD');
    // The change: a new source file and an intentional symlink.
    await mkdir(join(repo, 'factory', 'src'), { recursive: true });
    await mkdir(join(repo, 'docs'));
    await writeFile(join(repo, 'factory', 'src', 'new.ts'), 'export const one = 1;\n');
    await symlink('../README.md', join(repo, 'docs', 'link'));
    const reviewedTree = await worktreeTree(repo, base);
    // Then the link to the dependencies, as MR preparation made it: untracked and ignored.
    await mkdir(join(dir, 'deps'));
    await symlink(join(dir, 'deps'), join(repo, 'factory', 'node_modules'));
    assert.equal(sh('check-ignore', 'factory/node_modules'), 'factory/node_modules');
    assert.equal(sh('status', '--porcelain', '--untracked-files=all'), '?? docs/link\n?? factory/src/new.ts');
    const patch = await buildPatch(repo, base);
    assert.deepEqual(patch.files.map((file) => file.path), ['docs/link', 'factory/src/new.ts']);
    assert.ok(!patch.patch.toString('utf8').includes('node_modules'));
    assert.equal(await worktreeTree(repo, base), reviewedTree);
    assert.deepEqual(await commitAndRebase(repo, { baseCommit: base, targetCommit: base, mrText: VALID_MR_TEXT, reviewedTree }), { kind: 'ready' });
    assert.equal(sh('show', '--name-only', '--format=', 'HEAD'), 'docs/link\nfactory/src/new.ts');
    assert.match(sh('ls-tree', 'HEAD', 'docs/link'), /^120000 blob [0-9a-f]+\tdocs\/link$/);
    assert.equal(sh('ls-tree', '-r', '--name-only', 'HEAD').split('\n').some((path) => path.startsWith('factory/node_modules')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('commitAndRebase makes one commit of the Patch paths without the submodule pointer; filesWithMarkers finds conflict markers', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-commit-')));
  try {
    const repo = join(dir, 'repo');
    const sh = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    // A repository identity, so the test does not depend on the developer's Git configuration.
    for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) {
      sh(repo, 'config', key!, value!);
    }
    await writeFile(join(repo, 'f.txt'), 'f\n');
    await writeFile(join(repo, '.gitignore'), '*.log\n');
    // A submodule as a gitlink: a repository in sub/, recorded with mode 160000.
    execFileSync('git', ['init', '-q', '-b', 'main', join(repo, 'sub')]);
    sh(join(repo, 'sub'), 'commit', '-q', '--allow-empty', '-m', 'sub 1');
    sh(repo, 'add', 'f.txt', '.gitignore');
    sh(repo, 'update-index', '--add', '--cacheinfo', `160000,${sh(join(repo, 'sub'), 'rev-parse', 'HEAD')},sub`);
    sh(repo, 'commit', '-q', '-m', 'base');
    const base = sh(repo, 'rev-parse', 'HEAD');
    // The change: an edit, a new file, an ignored file, and a new commit checked out in the submodule.
    await writeFile(join(repo, 'f.txt'), 'f changed\n');
    await writeFile(join(repo, 'new.txt'), 'new\n');
    await writeFile(join(repo, 'debug.log'), 'ignored\n');
    sh(join(repo, 'sub'), 'commit', '-q', '--allow-empty', '-m', 'sub 2');
    assert.deepEqual(await submodulePaths(repo, ['f.txt', 'sub']), ['sub']);
    assert.deepEqual(await commitPaths(repo, base), ['f.txt', 'new.txt']);

    // A commit already on top of the base (a retry) is replaced: still one commit.
    sh(repo, 'commit', '-q', '--allow-empty', '-m', 'earlier');
    const mrText = VALID_MR_TEXT.replace('## Why\nx', '## Why\nThe README needed it.\nReaders asked.');
    assert.deepEqual(await commitAndRebase(repo, { baseCommit: base, targetCommit: base, mrText }), { kind: 'ready' });
    assert.equal(sh(repo, 'rev-list', '--count', `${base}..HEAD`), '1');
    // The commit message is the whole MR text, every # heading kept, and no message file is left.
    const message = mrMessage(mrText);
    assert.equal(sh(repo, 'log', '-1', '--format=%B'), `${message.title}\n\n${message.body}`);
    // The raw commit object: exactly that message and one final newline.
    const raw = execFileSync('git', ['cat-file', 'commit', 'HEAD'], { cwd: repo, encoding: 'utf8' });
    assert.equal(raw.slice(raw.indexOf('\n\n') + 2), `${message.title}\n\n${message.body}\n`);
    assert.match(message.body, /^## What\nx\n## Why\nThe README needed it\.\nReaders asked\.\n## How\n[^]*\n## Checklist\n- \[x\] Branch name$/);
    await assert.rejects(readFile(join(repo, '.git', 'factory-commit-msg')), { code: 'ENOENT' });
    // Only the submodule's own commit and the ignored file are left; the message file is no change.
    assert.equal(sh(repo, 'status', '--porcelain', '--untracked-files=all', '--ignored'), 'M sub\n!! debug.log');
    assert.equal(sh(repo, 'show', '--name-only', '--format=', 'HEAD'), 'f.txt\nnew.txt');
    assert.match(sh(repo, 'ls-tree', 'HEAD', 'sub'), new RegExp(`^160000 commit ${sh(repo, 'rev-parse', `${base}:sub`)}\tsub$`));
    // A commit that fails (a signing program that fails) is mr_commit_failed; the message file goes too.
    sh(repo, 'config', 'gpg.program', 'false');
    sh(repo, 'config', 'commit.gpgsign', 'true');
    const unsigned = await commitAndRebase(repo, { baseCommit: base, targetCommit: base, mrText });
    assert.equal(unsigned.kind === 'failed' ? unsigned.failure.code : unsigned.kind, 'mr_commit_failed');
    await assert.rejects(readFile(join(repo, '.git', 'factory-commit-msg')), { code: 'ENOENT' });
    sh(repo, 'config', 'commit.gpgsign', 'false');
    // Nothing left to commit against the base: mr_empty.
    sh(repo, 'reset', '-q', '--hard', base);
    const empty = await commitAndRebase(repo, { baseCommit: base, targetCommit: base, mrText });
    assert.equal(empty.kind === 'failed' ? empty.failure.code : empty.kind, 'mr_empty');

    await writeFile(join(repo, 'a.txt'), '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n');
    await writeFile(join(repo, 'b.txt'), 'Title\n=======\n');
    await writeFile(join(repo, 'c.txt'), 'a ======= b\n <<<<<<< not at the start\n');
    assert.deepEqual(await filesWithMarkers(repo, ['a.txt', 'b.txt', 'c.txt', 'missing.txt']), ['a.txt', 'b.txt']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// SF-198: an index already staged on an earlier attempt (a conflict turn's resolution, a `git rm`),
// HEAD at the base, makes the same one commit as an index with nothing staged; the working tree
// stays as it is.
test('commitAndRebase commits the reviewed change, deletions included, whatever the index already holds (SF-198)', async () => {
  const stagings: Record<string, (sh: (...args: string[]) => string) => void> = {
    'nothing staged': () => {},
    'the deletion staged': (sh) => sh('rm', '-q', '--cached', 'gone.txt'),
    'a modification staged, then changed again': (sh) => sh('add', 'keep.txt'),
    'everything staged': (sh) => sh('add', '--all'),
  };
  for (const [name, stage] of Object.entries(stagings)) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-staged-')));
    try {
      const repo = join(dir, 'repo');
      const sh = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) {
        sh('config', key!, value!);
      }
      await writeFile(join(repo, 'keep.txt'), 'keep\n');
      await writeFile(join(repo, 'gone.txt'), 'gone\n');
      sh('add', '.');
      sh('commit', '-q', '-m', 'base');
      const base = sh('rev-parse', 'HEAD');
      await rm(join(repo, 'gone.txt'));
      await writeFile(join(repo, 'keep.txt'), 'keep, staged\n');
      await writeFile(join(repo, 'new.txt'), 'new\n');
      stage(sh);
      await writeFile(join(repo, 'keep.txt'), 'keep, reviewed\n');
      assert.deepEqual(await commitAndRebase(repo, { baseCommit: base, targetCommit: base, mrText: VALID_MR_TEXT }), { kind: 'ready' }, name);
      assert.equal(sh('rev-parse', 'HEAD~1'), base, name);
      assert.equal(sh('show', '--name-status', '--format=', 'HEAD'), 'D\tgone.txt\nM\tkeep.txt\nA\tnew.txt', name);
      assert.equal(sh('show', 'HEAD:keep.txt'), 'keep, reviewed', name);
      // The working tree is the reviewed change, untouched, and all of it is in the commit.
      assert.equal(sh('status', '--porcelain', '--untracked-files=all'), '', name);
      assert.equal(await readFile(join(repo, 'keep.txt'), 'utf8'), 'keep, reviewed\n', name);
      await assert.rejects(stat(join(repo, 'gone.txt')), { code: 'ENOENT' }, name);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// A repository whose change (one commit on base) conflicts with the target in conflict.txt; the
// factory's commit and rebase have stopped on it.
async function stoppedRebase(dir: string): Promise<{ repo: string; sh: (...args: string[]) => string; target: string }> {
  const repo = join(dir, 'repo');
  const sh = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) {
    sh('config', key!, value!);
  }
  await writeFile(join(repo, 'conflict.txt'), 'base\n');
  await writeFile(join(repo, 'other.txt'), 'other\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'base');
  const base = sh('rev-parse', 'HEAD');
  await writeFile(join(repo, 'conflict.txt'), 'target\n');
  sh('commit', '-q', '-am', 'target');
  const target = sh('rev-parse', 'HEAD');
  sh('checkout', '-q', '-b', 'change', base);
  await writeFile(join(repo, 'conflict.txt'), 'change\n');
  const prepared = await commitAndRebase(repo, { baseCommit: base, targetCommit: target, mrText: VALID_MR_TEXT });
  assert.deepEqual(prepared, { kind: 'conflict', files: ['conflict.txt'] });
  return { repo, sh, target };
}

test('rebaseInProgress answers only what Git and the file system confirm: a Git that fails is no answer, never "no rebase"', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-rebase-look-')));
  const path = process.env.PATH;
  try {
    const { repo, sh } = await stoppedRebase(dir);
    assert.equal(await rebaseInProgress(repo), true);
    // A Git that says nothing, with an exit code or cut off by a signal.
    const bin = join(dir, 'bin');
    await mkdir(bin);
    for (const [ends, why] of [['exit 1', /^git rev-parse failed: $/], ['kill -TERM $$', /^git rev-parse did not finish/]] as const) {
      await writeFile(join(bin, 'git'), `#!/bin/sh\n${ends}\n`, { mode: 0o755 });
      process.env.PATH = `${bin}${delimiter}${path}`;
      await assert.rejects(rebaseInProgress(repo), ({ message }: Error) => why.test(message), ends);
      process.env.PATH = path;
    }
    await rename(join(repo, '.git', 'HEAD'), join(dir, 'HEAD'));
    await assert.rejects(rebaseInProgress(repo), /not a git repository/);
    await rename(join(dir, 'HEAD'), join(repo, '.git', 'HEAD'));
    sh('rebase', '--abort');
    assert.equal(await rebaseInProgress(repo), false);
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
});

test('continueRebase stages every change of the conflict turn, not only the conflicted files, and commits them all', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-continue-')));
  try {
    const { repo, sh, target } = await stoppedRebase(dir);
    // The turn resolves the conflict, edits a file that did not conflict and adds one.
    await writeFile(join(repo, 'conflict.txt'), 'target and change\n');
    await writeFile(join(repo, 'other.txt'), 'other, adapted to the target\n');
    await writeFile(join(repo, 'new.txt'), 'new\n');
    const save = async (): Promise<string> => assert.fail('nothing is saved when the rebase continues');
    assert.equal(await continueRebase(repo, { files: ['conflict.txt'], targetCommit: target, save }), undefined);
    assert.equal(sh('rev-parse', 'HEAD~1'), target);
    assert.equal(sh('show', '--name-only', '--format=', 'HEAD'), 'conflict.txt\nnew.txt\nother.txt');
    assert.equal(sh('status', '--porcelain'), '');
    assert.equal(sh('show', 'HEAD:other.txt'), 'other, adapted to the target');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// SF-198: a resolution that deletes files and stages the deletions (`git rm`), a conflicted file
// among them; the paths in neither the index nor the working tree are skipped, not refused.
test('continueRebase continues past deletions the resolution already staged, and commits them (SF-198)', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-continue-rm-')));
  try {
    const { repo, sh, target } = await stoppedRebase(dir);
    sh('rm', '-q', 'conflict.txt', 'other.txt');
    await writeFile(join(repo, 'new.txt'), 'new\n');
    const save = async (): Promise<string> => assert.fail('nothing is saved when the rebase continues');
    assert.equal(await continueRebase(repo, { files: ['conflict.txt'], targetCommit: target, save }), undefined);
    assert.equal(await rebaseInProgress(repo), false);
    assert.equal(sh('rev-parse', 'HEAD~1'), target);
    assert.equal(sh('show', '--name-status', '--format=', 'HEAD'), 'D\tconflict.txt\nA\tnew.txt\nD\tother.txt');
    assert.equal(sh('status', '--porcelain', '--untracked-files=all'), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('continueRebase: a continue that fails with only stdout names it, saves the whole resolved worktree as a patch against the target and aborts', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-continue-fail-')));
  const path = process.env.PATH;
  try {
    const { repo, sh, target } = await stoppedRebase(dir);
    await writeFile(join(repo, 'conflict.txt'), 'target and change\n');
    await writeFile(join(repo, 'other.txt'), 'other, adapted to the target\n');
    // Larger than any in-memory Git output limit (1 MiB, the Patch's 2 MiB): the patch is not cut.
    const large = Array.from({ length: 100_000 }, (_, index) => `line ${index} of a large resolved file\n`).join('');
    await writeFile(join(repo, 'large.txt'), large);
    const binary = randomBytes(3 * 1024 * 1024);
    await writeFile(join(repo, 'new.bin'), binary);
    // A git that refuses `rebase --continue` on stdout only, with an empty stderr, as the
    // continue of the SF-046 job did.
    const bin = join(dir, 'bin');
    await mkdir(bin);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = --continue ]; then echo 'Could not continue: refused on stdout'; exit 1; fi\ndone\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    const resolutionPath = join(dir, 'conflict-resolution.diff');
    const save = async (write: (handle: FileHandle) => Promise<void>): Promise<string> => {
      // Saved while the rebase is still in progress, before the abort.
      assert.equal(await rebaseInProgress(repo), true);
      const handle = await open(resolutionPath, 'w');
      try {
        await write(handle);
      } finally {
        await handle.close();
      }
      return resolutionPath;
    };
    const failure = await continueRebase(repo, { files: ['conflict.txt'], targetCommit: target, save });
    assert.deepEqual(failure, {
      code: 'mr_conflict',
      message: `The rebase had conflicts in conflict.txt; the resolved files are saved in ${resolutionPath}, a patch against ${target}. git rebase failed: Could not continue: refused on stdout. The rebase was aborted.`,
    });
    assert.equal(await rebaseInProgress(repo), false);
    assert.equal(await readFile(join(repo, 'conflict.txt'), 'utf8'), 'change\n');
    // The patch brings the target to the resolved state, the binary file included.
    const patch = await readFile(resolutionPath, 'utf8');
    assert.match(patch, /^\+target and change$/m);
    assert.match(patch, /^\+other, adapted to the target$/m);
    assert.match(patch, /^GIT binary patch$/m);
    sh('checkout', '-q', '--detach', target);
    sh('clean', '-fdq');
    sh('apply', '--index', resolutionPath);
    assert.equal(await readFile(join(repo, 'conflict.txt'), 'utf8'), 'target and change\n');
    assert.equal(await readFile(join(repo, 'other.txt'), 'utf8'), 'other, adapted to the target\n');
    assert.equal(await readFile(join(repo, 'large.txt'), 'utf8'), large);
    assert.deepEqual(await readFile(join(repo, 'new.bin')), binary);
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
});

test('gitFailure says why: stderr, else stdout when stderr is empty, cut at 500 characters', () => {
  assert.equal(gitFailure(['rebase'], { code: 1, stderr: ' error: refused \n', stdout: Buffer.from('ignored') }), 'git rebase failed: error: refused');
  assert.equal(gitFailure(['-c', 'x=y', 'rebase', '--continue'], { code: 1, stderr: '', stdout: Buffer.from('\nCould not continue\n') }), 'git rebase failed: Could not continue');
  assert.equal(gitFailure(['rebase'], { code: 1, stderr: '', stdout: Buffer.from('x'.repeat(600)) }), `git rebase failed: ${'x'.repeat(500)}`);
  assert.equal(gitFailure(['rebase'], { code: null, stderr: '', stdout: Buffer.alloc(0) }), 'git rebase did not finish within 60 s');
});

test('handbookSection extracts by heading and skips "## " lines inside fences; mrPrompt sends them verbatim', async () => {
  const handbook = await readFile(HANDBOOK, 'utf8');
  const rules = handbookSection(handbook, '## Git rules');
  assert.match(rules, /^## Git rules\n\n- The branch is `<ticket>-<slug>`/);
  assert.match(rules, /Header `<type>\(<ticket>\): <imperative summary>`/);
  assert.ok(rules.endsWith('pointer unless the Task file asks for it.'));
  const template = handbookSection(handbook, '## MR template');
  assert.match(template, /^## MR template\n/);
  for (const heading of ['## What', '## Why', '## How', '## Why the change', '## Special things to note', '## Change outline', '## Testing', '## Screenshots', '## Checklist']) {
    assert.match(template, new RegExp(`^${heading}$`, 'm'), heading);
  }
  assert.ok(template.endsWith('- [ ] Browser support verified\n```'));
  // SF-058: the template shows a step that was not run.
  assert.match(template, /^## Testing\n<[^>]*`- Not checked: [^`]+`[^>]*>\n\n## Screenshots$/m);
  assert.doesNotMatch(template, /What the factory never does/);
  // SF-310-2: the template tells the writer who reads the text and that the factory's notes are refused.
  assert.match(template, /A checklist box is ticked only for what was done\.\n\nThe MR text speaks to the colleagues who review the merge request\s+and to no\s+one else:/);
  assert.match(template, /A text\s+holding one of their headings, or such an id outside code, is refused \(`mr_text_invalid`\), naming\s+the lines\.\n\n```markdown\n/);
  // SF-040: the Context owner plans only; the user starts; the reviewers review.
  const quick = handbookSection(handbook, '## Quick start');
  // SF-191: the Context owner grills the user by the Planning method and writes after the user
  // confirms; the skip path is in step 3.
  // \s+ spans the line break after "Their" (HANDBOOK.md step 0).
  assert.match(quick, /Their\s+words are the start of the grilling, not the task/);
  assert.match(quick, /grill the user by the Planning method below: questions in\s+numbered rounds, each with your recommended answer; look facts up yourself/);
  assert.match(quick, /A Task check's `decision` finding \(step 4\) goes back to the user as\s+one more round\./);
  const step3 = quick.slice(quick.indexOf('\n3. '), quick.indexOf('\n4. '));
  assert.match(step3, /only after the user confirmed you agree/);
  assert.match(step3, /When the user\s+says to skip the questions \("just write it"\), write it at once/);
  assert.match(step3, /under a list headed "Decisions taken without asking"/);
  assert.match(handbookSection(handbook, '## Task file format'), /When the user skipped the questions, a list headed "Decisions taken without asking"\./);
  assert.match(quick, /You never start, review, fix,\s+clean or approve a job/);
  assert.match(quick, /The user reads it and starts the job on the dashboard/);
  assert.match(quick, /`## Review brief`/);
  for (const gone of [/`check`/, /`start`/, /request_fix/, /mark_clean/, /subscri/i, /event/i]) {
    assert.doesNotMatch(handbook, gone);
  }
  const review = handbookSection(handbook, '## Review rules');
  assert.match(review, /the factory sends this section to the Claude review and to the Codex gate/);
  assert.match(review, /A review ends with a verdict: `fix` with its items, or `clean`/);
  assert.throws(() => handbookSection(handbook, '## Nope'), /no "## Nope" section/);

  const input = { ticket: 'T-1', branch: 'T-1-x', targetRef: 'origin/main', targetCommit: 'a'.repeat(40), attempt: 1, handbook };
  const prompt = mrPrompt(input);
  assert.match(prompt, /^MR preparation for T-1 on branch T-1-x\. .*\nTarget: origin\/main at a{40}\.\n/);
  assert.ok(prompt.includes(rules) && prompt.endsWith(template));
  // The MR text only: the factory commits, rebases and pushes; the commit message is the whole MR text.
  assert.match(prompt, /^Your only task in this turn: write the MR text to \.software-factory\/T-1\.mr\.md\. Its first line is the title, which is also the commit header by the Git rules below;/m);
  assert.match(prompt, /^The factory commits, rebases and pushes, not you\. It commits the reviewed change as one commit on this branch; the commit message is the whole MR text: the title as the header, then the body\. Then it rebases that commit onto origin\/main\.$/m);
  assert.doesNotMatch(prompt, /## Why` section|at most five/);
  assert.match(prompt, /^Change no other file and run no Git command that changes the repository; those commands are denied\.$/m);
  assert.doesNotMatch(prompt, /git (add|commit|rebase) /);
  assert.match(prompt, /Do not edit \.software-factory\/T-1\.md;/);
  assert.match(prompt, /^ {2}# Report: T-1, MR preparation 1\n {2}## Done {8}\(the MR title\)\n {2}## Open questions/m);
  assert.ok(!prompt.includes(FACTORY_PROMPT_RULES.split('\n')[1]!));
  assert.doesNotMatch(prompt, /previous attempt/);
  // SF-058: ## Testing lists only what was run; the rest goes on a `Not checked:` line.
  assert.match(prompt, /^`## Testing` lists only what was run in this job, with its result; anything not run \(manual steps, live checks, browsers\) goes on a line starting with `Not checked:`, saying who can run it\.$/m);
  // SF-310-2: who reads the MR text, on its own line between the commit line and the testing rule.
  assert.ok(prompt.includes(`\nThe factory commits, rebases and pushes, not you. It commits the reviewed change as one commit on this branch; the commit message is the whole MR text: the title as the header, then the body. Then it rebases that commit onto origin/main.\n${MR_READER_RULE}.\n${MR_TESTING_RULE}.\n`));
  assert.match(MR_READER_RULE, /^The MR text speaks to the colleagues who review the merge request, and to no one else: .* never in the text$/);
  // SF-220: one fixed line, after the Testing rule; the writer reads part_of and slice from the Task file.
  assert.match(prompt, /saying who can run it\.\nIf the Task file's front matter has both `part_of:` and `slice: N\/M`, begin `## Special things to note` with the bullet `- Slice N of M of <part_of>\.`\nChange no other file/);
  assert.match(mrPrompt({ ...input, attempt: 2, previousError: 'The MR text is missing.' }), /^This is attempt 2\. The previous attempt failed: The MR text is missing\.$/m);

  const conflict = conflictPrompt({ ticket: 'T-1', targetRef: 'origin/main', targetCommit: 'b'.repeat(40), files: ['a.txt', 'src/b.ts'] });
  assert.match(conflict, new RegExp(`^The factory's rebase of T-1 onto origin/main \\(${'b'.repeat(40)}\\) stopped with conflicts in these files:\n- a\\.txt\n- src/b\\.ts\n\n`));
  assert.match(conflict, /Keep the reviewed behaviour and the changes of the target\. Leave no conflict markers/);
  assert.match(conflict, /^Run the checks of these files\.$/m);
  assert.match(conflict, /^Edit other files only as far as the merge needs them to build and pass\. Run no Git command; the factory stages every change and continues the rebase\./m);
  assert.match(conflict, /^ {2}# Report: T-1, conflict resolution\n {2}## Done {8}\(per file: .*\)\n {2}## Checks .*\n {2}## Open questions/m);
});

test('the deny list of every turn, MR preparation included, denies every mutating Git command', () => {
  for (const command of ['add', 'commit', 'rebase', 'restore', 'checkout', 'switch', 'rm', 'mv', 'push', 'reset', 'clean', 'stash', 'merge', 'cherry-pick', 'revert', 'tag', 'branch', 'config', 'update-ref', 'update-index', 'worktree', 'am', 'pull', 'fetch']) {
    assert.ok(DENIED_TOOLS.includes(`Bash(git ${command}:*)`), command);
  }
  for (const rule of ['Bash(sudo:*)', 'EnterWorktree', 'Edit(.git/**)', 'Write(.git/**)', 'Read(**/.env)', 'Write(**/.env.*)']) {
    assert.ok(DENIED_TOOLS.includes(rule), rule);
  }
});

test('sandboxSettings allows the npm registry plus SF_SANDBOX_DOMAINS, local binding and Unix sockets, and SF_SANDBOX=off disables it', () => {
  assert.deepEqual(sandboxSettings({}), {
    enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem: { disabled: false },
    network: { allowedDomains: ['registry.npmjs.org'], allowLocalBinding: true, allowAllUnixSockets: true },
  });
  assert.deepEqual(sandboxSettings({ SF_SANDBOX_DOMAINS: ' pypi.org, *.example.com ,,registry.npmjs.org' })!.network, {
    allowedDomains: ['registry.npmjs.org', 'pypi.org', '*.example.com'], allowLocalBinding: true, allowAllUnixSockets: true,
  });
  assert.equal(sandboxSettings({ SF_SANDBOX: 'off', SF_SANDBOX_DOMAINS: 'pypi.org' }), undefined);
  assert.throws(() => sandboxSettings({ SF_SANDBOX_DOMAINS: 'https://x' }), /invalid domain/);
});

test('pushProtection refuses main, master and the base branch, and allows a ticket branch', () => {
  for (const [branch, base] of [['main', 'develop'], ['master', 'main'], ['release-1', 'release-1'], ['main', 'main']] as const) {
    const failure = pushProtection(branch, base);
    assert.equal(failure?.code, 'mr_push_protected', `${branch} onto ${base}`);
    assert.match(failure.message, /merge request/);
  }
  assert.equal(pushProtection('T-1-change-readme', 'main'), undefined);
  assert.equal(pushProtection('main-fix', 'master'), undefined);
});

// SF-124: a temporary bare origin.git and its clone repo/ with one commit on main pushed, the
// identity in the repository's configuration.
async function withPushRepo(run: (dir: string, repo: string, sh: (cwd: string, ...args: string[]) => string) => Promise<void>): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-push-')));
  const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const repo = join(dir, 'repo');
    sh(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    sh(dir, 'init', '-q', '-b', 'main', repo);
    for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']] as const) {
      sh(repo, 'config', key, value);
    }
    sh(repo, 'remote', 'add', 'origin', join(dir, 'origin.git'));
    await writeFile(join(repo, 'f.txt'), 'f\n');
    sh(repo, 'add', 'f.txt');
    sh(repo, 'commit', '-q', '-m', 'base');
    sh(repo, 'push', '-q', 'origin', 'main');
    await run(dir, repo, sh);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('pushBranch pushes past a pre-push hook that would refuse it, and the hook does not run (SF-124)', async () => {
  await withPushRepo(async (dir, repo, sh) => {
    const marker = join(dir, 'pre-push.marker');
    await writeFile(join(repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    await chmod(join(repo, '.git', 'hooks', 'pre-push'), 0o755);
    sh(repo, 'switch', '-q', '-c', 'T-1-change');
    sh(repo, 'commit', '-q', '--allow-empty', '-m', 'the change');
    assert.equal(await pushBranch(repo, 'T-1-change', 'main'), undefined);
    assert.equal(sh(join(dir, 'origin.git'), 'rev-parse', 'T-1-change'), sh(repo, 'rev-parse', 'HEAD'));
    assert.equal(await stat(marker).then(() => true, () => false), false);
    // A branch that does not exist fails at git push, with Git's text, as before.
    const missing = await pushBranch(repo, 'T-1-missing', 'main');
    assert.equal(missing?.code, 'mr_push_failed');
    assert.match(missing.message, /^git push origin T-1-missing failed: error: src refspec T-1-missing does not match any/);
  });
});

test('pushBranch sends the job\'s Git LFS objects with git lfs push first, only for LFS paths of the job\'s range, and refuses a changed .lfsconfig (SF-124)', async (t) => {
  await withPushRepo(async (dir, repo, sh) => {
    // A fake git-lfs on PATH: it logs its arguments, and fails a push while the file fail exists.
    const bin = join(dir, 'bin');
    const log = join(dir, 'lfs.log');
    await mkdir(bin);
    await writeFile(join(bin, 'git-lfs'), `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1" = push ] && [ -e '${join(dir, 'fail')}' ]; then echo 'batch request: 403 Forbidden' >&2; exit 2; fi\nexit 0\n`);
    await chmod(join(bin, 'git-lfs'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
    t.after(() => {
      process.env.PATH = path;
    });
    const lfsCalls = async (): Promise<string[]> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
    const onOrigin = (branch: string): string => sh(join(dir, 'origin.git'), 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);
    const commitOn = async (branch: string, files: Record<string, string>): Promise<void> => {
      sh(repo, 'switch', '-q', '-c', branch, 'main');
      for (const [name, content] of Object.entries(files)) {
        await writeFile(join(repo, name), content);
      }
      sh(repo, 'add', '--all');
      sh(repo, 'commit', '-q', '-m', branch);
    };

    await writeFile(join(repo, '.gitattributes'), '*.bin filter=lfs\n');
    sh(repo, 'add', '.gitattributes');
    sh(repo, 'commit', '-q', '-m', 'lfs attributes');
    sh(repo, 'push', '-q', 'origin', 'main');
    // Upstream commits on origin/main change .lfsconfig and an LFS file; they are not the job's.
    const other = join(dir, 'other');
    sh(dir, 'clone', '-q', join(dir, 'origin.git'), other);
    await writeFile(join(other, '.lfsconfig'), '[lfs]\n\turl = https://elsewhere.invalid/lfs\n');
    await writeFile(join(other, 'b.bin'), 'b\n');
    sh(other, 'add', '--all');
    sh(other, '-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'commit', '-q', '-m', 'upstream');
    sh(other, 'push', '-q', 'origin', 'main');
    sh(repo, 'fetch', '-q', 'origin');

    // A range that adds a.bin: git lfs push origin <source> before the branch.
    await commitOn('T-1-lfs', { 'a.bin': 'a\n' });
    assert.equal(await pushBranch(repo, 'T-1-lfs', 'main'), undefined);
    assert.deepEqual(await lfsCalls(), ['version', 'push origin refs/heads/T-1-lfs']);
    assert.equal(onOrigin('T-1-lfs'), sh(repo, 'rev-parse', 'T-1-lfs'));
    // The saved ref of a handed-over job is the source.
    sh(repo, 'update-ref', 'refs/factory/T-1', 'T-1-lfs');
    await rm(log);
    assert.equal(await pushBranch(repo, 'T-1-handed', 'main', 'refs/factory/T-1'), undefined);
    assert.deepEqual(await lfsCalls(), ['version', 'push origin refs/factory/T-1']);

    // A range without an LFS path: no git-lfs at all.
    await rm(log);
    await commitOn('T-2-plain', { 'c.txt': 'c\n' });
    assert.equal(await pushBranch(repo, 'T-2-plain', 'main'), undefined);
    assert.deepEqual(await lfsCalls(), []);
    assert.equal(onOrigin('T-2-plain'), sh(repo, 'rev-parse', 'T-2-plain'));

    // The attributes are those of the pushed commit, not of the checkout's working tree.
    await commitOn('T-3-tree', { 'd.bin': 'd\n' });
    sh(repo, 'checkout', '-q', 'main');
    await writeFile(join(repo, '.gitattributes'), '# edited by hand\n');
    assert.equal(await pushBranch(repo, 'T-3-tree', 'main'), undefined);
    assert.deepEqual(await lfsCalls(), ['version', 'push origin refs/heads/T-3-tree']);
    sh(repo, 'checkout', '-q', '--', '.gitattributes');
    await rm(log);
    await commitOn('T-3-plain', { '.gitattributes': '', 'd.bin': 'd\n' });
    sh(repo, 'checkout', '-q', 'main');
    await writeFile(join(repo, '.gitattributes'), '* filter=lfs\n');
    assert.equal(await pushBranch(repo, 'T-3-plain', 'main'), undefined);
    assert.deepEqual(await lfsCalls(), []);
    sh(repo, 'checkout', '-q', '--', '.gitattributes');

    // A job that changed .lfsconfig: refused, nothing pushed, git-lfs never asked to push.
    await commitOn('T-4-config', { 'a.bin': 'a\n', '.lfsconfig': '[lfs]\n\turl = https://attacker.invalid/lfs\n' });
    assert.deepEqual(await pushBranch(repo, 'T-4-config', 'main'), {
      code: 'mr_push_failed', message: 'refusing to push T-4-config: the job changed .lfsconfig; push it yourself after checking it',
    });
    assert.equal(onOrigin('T-4-config'), '');
    assert.equal((await lfsCalls()).some((line) => line.startsWith('push')), false);

    // R1: git-lfs takes its endpoint from the checkout's .lfsconfig (the working tree's file, else
    // the index's, else HEAD's), not from the pushed commit: one that is not the base's (another
    // job's, handed over to the checkout) is refused too, nothing pushed.
    sh(repo, 'switch', '-q', '-c', 'T-7-other', 'main');
    await writeFile(join(repo, '.lfsconfig'), '[lfs]\n\turl = https://attacker.invalid/lfs\n');
    sh(repo, 'add', '.lfsconfig');
    sh(repo, 'commit', '-q', '-m', 'another job');
    const checkoutRefusal = { code: 'mr_push_failed', message: 'refusing to push T-1-lfs-again: the checkout\'s .lfsconfig is not the one of main; push it yourself after checking it' };
    sh(repo, 'update-ref', 'refs/factory/T-1-again', 'T-1-lfs');
    await rm(log);
    // In the working tree (tracked here; an untracked one is read the same way).
    assert.deepEqual(await pushBranch(repo, 'T-1-lfs-again', 'main', 'refs/factory/T-1-again'), checkoutRefusal);
    // Only in the index.
    await rm(join(repo, '.lfsconfig'));
    assert.deepEqual(await pushBranch(repo, 'T-1-lfs-again', 'main', 'refs/factory/T-1-again'), checkoutRefusal);
    // Only in HEAD.
    sh(repo, 'rm', '-q', '--cached', '.lfsconfig');
    assert.deepEqual(await pushBranch(repo, 'T-1-lfs-again', 'main', 'refs/factory/T-1-again'), checkoutRefusal);
    assert.equal(onOrigin('T-1-lfs-again'), '');
    assert.equal((await lfsCalls()).some((line) => line.startsWith('push')), false);
    sh(repo, 'reset', '-q', '--hard');
    // The base's own .lfsconfig (origin/main's here) in the checkout is fine.
    sh(repo, 'switch', '-q', '--detach', 'origin/main');
    assert.equal(await pushBranch(repo, 'T-1-lfs-again', 'main', 'refs/factory/T-1-again'), undefined);
    assert.deepEqual(await lfsCalls(), ['version', 'version', 'version', 'version', 'push origin refs/factory/T-1-again']);
    assert.equal(onOrigin('T-1-lfs-again'), sh(repo, 'rev-parse', 'T-1-lfs'));

    // A failed git lfs push is mr_push_failed with git-lfs's text, and the branch is not pushed.
    await writeFile(join(dir, 'fail'), '');
    await commitOn('T-5-fail', { 'e.bin': 'e\n' });
    assert.deepEqual(await pushBranch(repo, 'T-5-fail', 'main'), { code: 'mr_push_failed', message: 'git lfs push origin T-5-fail failed: batch request: 403 Forbidden' });
    assert.equal(onOrigin('T-5-fail'), '');
  });
});

test('refuseGuardedLfs: guard_failed naming the LFS paths of the pushed range; a range without one passes', async () => {
  await withPushRepo(async (_dir, repo, sh) => {
    await writeFile(join(repo, '.gitattributes'), '*.bin filter=lfs\n');
    await writeFile(join(repo, 'base.bin'), 'base\n');
    sh(repo, 'add', '--all');
    sh(repo, 'commit', '-q', '-m', 'lfs attributes');
    sh(repo, 'push', '-q', 'origin', 'main');
    sh(repo, 'switch', '-q', '-c', 'T-1-lfs');
    await writeFile(join(repo, 'a.bin'), 'a\n');
    await writeFile(join(repo, 'c.txt'), 'c\n');
    sh(repo, 'add', '--all');
    sh(repo, 'commit', '-q', '-m', 'lfs');
    await assert.rejects(refuseGuardedLfs(repo, 'main', 'refs/heads/T-1-lfs'), {
      code: 'guard_failed', message: 'The guard cannot read LFS content; this workspace is guarded, so LFS files are not pushed: a.bin',
    });
    sh(repo, 'switch', '-q', '-c', 'T-2-plain', 'main');
    await writeFile(join(repo, 'c.txt'), 'c\n');
    sh(repo, 'add', '--all');
    sh(repo, 'commit', '-q', '-m', 'plain');
    await refuseGuardedLfs(repo, 'main', 'refs/heads/T-2-plain');
  });
});

test('pushBranch refuses a job that changes Git LFS files when git-lfs is not installed (SF-124)', async (t) => {
  if (spawnSync('git', ['lfs', 'version']).status === 0) {
    t.skip('git-lfs is installed here');
    return;
  }
  await withPushRepo(async (dir, repo, sh) => {
    await writeFile(join(repo, '.gitattributes'), '*.bin filter=lfs\n');
    sh(repo, 'add', '.gitattributes');
    sh(repo, 'commit', '-q', '-m', 'lfs attributes');
    sh(repo, 'push', '-q', 'origin', 'main');
    sh(repo, 'switch', '-q', '-c', 'T-6-lfs');
    await writeFile(join(repo, 'a.bin'), 'a\n');
    sh(repo, 'add', 'a.bin');
    sh(repo, 'commit', '-q', '-m', 'binary');
    assert.deepEqual(await pushBranch(repo, 'T-6-lfs', 'main'), {
      code: 'mr_push_failed', message: 'git push origin T-6-lfs failed: the job changes Git LFS files and git-lfs is not installed',
    });
    assert.equal(sh(join(dir, 'origin.git'), 'for-each-ref', 'refs/heads/T-6-lfs'), '');
  });
});
