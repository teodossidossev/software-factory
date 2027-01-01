// Which lines of a plan a revision keeps (src/plan-protection.ts): the units of a planner's text, with
// the planner's own list, the decisions of the user and those that can change; the three cases of whose
// the last word on the text is; and the checks that after the edits every protected line still stands
// protected and no line came into a protected item or paragraph.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commonPlaces, isOpenDecision, keptIndexes, nothingAdded, planUnits, type PlanUnit, protectedIndexes, protectedLines, readPlannerText, type RevisedLine, staysProtected } from '../src/plan-protection.js';
import type { LastWord } from '../src/ticket-history.js';

const HEAD = '---\nticket: R-1\ntitle: Revise me\nbase: main\n---\n';
const plan = (...lines: string[]): string => `${HEAD}\n${lines.join('\n')}\n`;
const LIST = '## Decisions taken without asking';
const kept = (task: string, word: LastWord = 'planner'): string[] => keptIndexes(task, word).map((index) => task.split(/\r?\n/)[index]!);
const linesWhere = (task: string, wanted: (unit: PlanUnit) => boolean): string[] => {
  const lines = task.split(/\r?\n/);
  return planUnits(lines).filter(wanted).flatMap((unit) => unit.lines.map((index) => lines[index]!));
};
// The items of the planner's list that can change, and the decisions that change with a word on it.
const free = (task: string): string[] => linesWhere(task, (unit) => unit.list !== undefined && !unit.fixed);
const open = (task: string): string[] => linesWhere(task, isOpenDecision);
// The units of these lines in a decisions section, without its heading and the headings in it.
const units = (...body: string[]): string[][] => {
  const lines = plan('## Decisions', '', ...body).split('\n');
  return planUnits(lines).filter((unit) => unit.form !== 'heading').map((unit) => unit.lines.map((index) => lines[index]!));
};

test('the planner\'s list: found under a heading of any level with that whole text, whatever its case and with a final colon; no other heading has one', () => {
  for (const heading of [LIST, '# Decisions taken without asking', '### Decisions taken without asking', '###### decisions Taken Without Asking:', '  ## Decisions taken without asking:  ']) {
    const task = plan('## Decisions', '', 'Two rounds.', '', heading, '', '- One module.');
    assert.deepEqual([free(task), open(task)], [['- One module.'], ['Two rounds.']], heading);
  }
  for (const heading of ['## Decisions taken without asking the user', '## Decisions', '## My decisions taken without asking', '## Decisions taken without asking::']) {
    const task = plan('## Decisions', '', '- Two rounds.', '', heading, '', '- One module.');
    assert.deepEqual([free(task), open(task)], [[], ['- Two rounds.', '- One module.']], heading);
  }
  for (const heading of ['**Decisions taken without asking**', 'Decisions taken without asking:']) {
    assert.deepEqual(free(plan('## Decisions', '', '- Two rounds.', '', heading, '', '- One module.')), [], heading);
  }
  // The next heading ends it, also a deeper one; another heading of the name begins a list again.
  assert.deepEqual(free(plan(LIST, '', '- One.', '### Limits', '- Two.', '', '### Decisions taken without asking', '1. Three.')), ['- One.', '1. Three.']);
  assert.deepEqual(kept(plan('# R-1', LIST, '- One.', '', '## Files', '', '- src/a.ts')), [LIST]);
  // CRLF, and a front matter that looks like a list.
  assert.deepEqual(free(`---\r\nticket: R-1\r\n---\r\n${LIST}\r\n\r\n- One.\r\n`), ['- One.']);
});

test('the items: from a marker to the next one that is not indented deeper, with nested items, prose right under it and indented paragraphs after a blank line; the text before and after the list is a decision like the others', () => {
  for (const [name, pad] of [['at the edge', ''], ['indented by two spaces', '  '], ['indented by a tab', '\t']] as const) {
    const item = (...lines: string[]): string[] => lines.map((line) => (line === '' ? '' : `${pad}${line}`));
    const task = plan(LIST, '', 'The planner decided:', '', ...item('- One.', '  More of one.', '  - Nested.', '', '  A paragraph of one.', '* Two.', 'Prose of two.', '', '3) Three.'), '', `${pad}After the list.`, '- Not in the list.', '', '- Not either.');
    assert.deepEqual(free(task), item('- One.', '  More of one.', '  - Nested.', '  A paragraph of one.', '* Two.', 'Prose of two.', '3) Three.'), name);
    assert.deepEqual([kept(task), open(task)], [[LIST], ['The planner decided:', `${pad}After the list.`, '- Not in the list.', '- Not either.']], name);
  }
  // Prose without indentation right under an item belongs to it, also under an indented list.
  assert.deepEqual(free(plan(LIST, '  - One.', 'Prose of one.', '', 'After.')), ['  - One.', 'Prose of one.']);
  // A marker that is indented less than the one before begins an item too, and takes what is nested in it.
  assert.deepEqual([free(plan(LIST, '  - One.', '- Two, as approved.', '  - Nested in two.')), kept(plan(LIST, '  - One.', '- Two, as approved.', '  - Nested in two.'))], [['  - One.'], [LIST, '- Two, as approved.', '  - Nested in two.']]);
});

test('an item of the planner\'s list is free when no word of approval, waiver or grant and no decision of the user stands anywhere in it: otherwise the whole item is protected, and the next one is not; a quotation alone protects nothing', () => {
  for (const [name, pad] of [['at the edge', ''], ['indented by two spaces', '  ']] as const) {
    const cut = (lines: string[]): [string, string[]] => {
      const item = lines.map((line) => (line === '' ? '' : `${pad}${line}`));
      return [plan(LIST, '', `${pad}- Before.`, ...item, `${pad}- After.`), item.filter((line) => line !== '')];
    };
    for (const lines of [
      ['- One, as “the user said”.', '  More of one.'], ['- The owner wants the short list.'],
      ['- One.', '  - Nested.', '  - The user approved it.'], ['- One.', '', '  Waived on 12 December.'], ['- One.', '  - Nested.', '', '    GRANTED.', '', '  More.'],
      ['- One.', 'The approval stands.'], ['- One, as the', '', '  user has said.'],
    ]) {
      const [task, item] = cut(lines);
      assert.deepEqual([free(task), kept(task)], [[`${pad}- Before.`, `${pad}- After.`], [LIST, ...item]], `${name}: ${lines.join('|')}`);
    }
    const [quoted, item] = cut(['- The page says “Ready first”.', '  And "Nothing here".']);
    assert.deepEqual([free(quoted), kept(quoted)], [[`${pad}- Before.`, ...item, `${pad}- After.`], [LIST]], name);
    // After a blank line prose without indentation is no part of the item, so its word protects only itself.
    const task = plan(LIST, '', `${pad}- One.`, '', 'The approval stands.');
    assert.deepEqual([free(task), kept(task)], [[`${pad}- One.`], [LIST, 'The approval stands.']], name);
  }
});

test('a decision is the user\'s when its item or paragraph names the user or the owner and says that they decided it, in any case and order and over all its lines, or names their yes; other forms of the verbs and other people leave it open', () => {
  const users = [
    ['- The user said: two rounds.'], ['- The owner has chosen the short list.'], ['- The short list was chosen by the owner.'], ['- Two rows, agreed by the user.'],
    ['- The user', '  has a wish.', '', '  It was agreed.'], ['- By the owner\'s yes of 3 December the list is short.'], ['- The user’s “yes” holds.'], ['- By the owner\'s clear yes the list is short.'], ['- By the yes of the owner the list is short.'],
    ...['**owner**\'s', '*owner*’s', '_owner_\'s', '__owner__\'s', '`owner`\'s', '**owner\'s**', '_user\'s_', '[owner](README.md)\'s', '[owner](README.md "He")\'s', '[owner][o]\'s', '<b>owner</b>\'s', 'owner&#39;s'].map((whose) => [`- By the ${whose} yes the list is short.`]),
    ['- By the owner\'s clear, late and twice repeated yes the list is short.'], ['- By the user\'s', '  **yes**.'], ['- By the yes of 3 December, given by the **owner**, the list is short.'], ['- By the yes from our product owner the list is short.'],
    ['- As the _owner_ said: two.'], ['- _The owner said_: two.'], ['- Two, _approved_.'],
    ['- The day that the user has chosen stands first.'], ['- Colours:', '  - Red, as the USER WANTED.', '  - Blue.'], ['The owner confirmed', 'two rows.'],
    ...['decided', 'answered', 'wants', 'chose'].map((verb) => [`- The user ${verb} it.`]),
  ];
  for (const lines of users) {
    const task = plan('## Decisions', '', '- Before.', '', ...lines, '', '- After.');
    assert.deepEqual([kept(task), open(task)], [['## Decisions', ...lines.filter((line) => line !== '')], ['- Before.', '- After.']], lines.join('|'));
  }
  for (const line of ['- The user sees two rows.', '- The user decides in the card.', '- The planner decided it.', '- The users-to-be are agreeable.', '- The user can say yes.', '- Yes opens the user\'s list.', '- The `user_id` is chosen by the page.','- The page says “Ready first”.']) {
    assert.deepEqual([kept(plan('## Decisions', '', line)), open(plan('## Decisions', '', line))], [['## Decisions'], [line]], line);
  }
  // A long row of signs after such words takes no time.
  const began = performance.now();
  for (const row of ['-', '_', '*', ' ', 'a-', 'by ', 'yes by ', 'owner ', 'owner\'']) {
    planUnits(plan('## Decisions', '', `| yes or no by the owner's | ${row.repeat(20_000)} |`, `yes by ${row.repeat(20_000)}`).split('\n'));
  }
  assert.ok(performance.now() - began < 10_000);
  // Two units: neither holds the person and the verb.
  assert.deepEqual(kept(plan('## Decisions', '', '- The user sees it.', '- It was agreed.')), ['## Decisions']);
  // Outside a decisions section only the words of approval, waiver or grant protect, there too the whole item.
  assert.deepEqual(kept(plan('## Notes', '', '- The user said: two.', '- Show “plan revised”.', '- One.', '', '  Approved on 3 December.')), ['- One.', '  Approved on 3 December.']);
  // Each heading in a decisions section is protected, a deeper one too.
  assert.deepEqual(kept(plan('## Decisions', '', '### Limits', '', '- Two.', '', '## Notes', '', 'One.')), ['## Decisions', '### Limits']);
});

test('a heading indented into an item belongs to it and leaves the section as it is; one that is indented less than the item\'s text begins a section too; a marker alone begins an item, but inside a paragraph only one that Markdown takes for a marker there', () => {
  // The item of the owner goes on under the heading, and the section after it.
  const owner = ['- The owner said:', '', '  ## Display', '', '  Two rows.'];
  const task = plan('## Decisions', '', ...owner, '', '- Last.');
  assert.deepEqual([kept(task), open(task)], [['## Decisions', ...owner.filter((line) => line !== '')], ['- Last.']]);
  // A decisions heading inside an item makes that item a decision, and nothing after it.
  assert.deepEqual(kept(plan('## Notes', '', '- One.', '', '  ### Decisions', '', '  The user said: two.', '', '- The user said: three.')), ['- One.', '  ### Decisions', '  The user said: two.']);
  assert.deepEqual(kept(plan('## Notes', '', '- One.', '', ' ## Decisions', '', '- The user said: three.')), [' ## Decisions', '- The user said: three.']);
  // Nested in an item, the heading of the planner's list opens none.
  assert.deepEqual(free(plan('## Decisions', '', '- One.', `  ${LIST}`, '', '- Two.')), []);
  for (const [marker, more] of [['-', '  more'], ['*', '  more'], ['+', '  more'], ['7.', '   more'], ['7)', '   more']] as const) {
    assert.deepEqual(units('- One.', marker, more, 'Prose.'), [['- One.'], [marker, more, 'Prose.']], marker);
  }
  // Each of these is one paragraph: the user's words go on over it.
  for (const line of ['*', '1.', '2026. Two rows.']) {
    assert.deepEqual(kept(plan('## Decisions', '', 'The user agreed in', line, 'and more.')), ['## Decisions', 'The user agreed in', line, 'and more.'], line);
  }
  assert.deepEqual(kept(plan('## Decisions', '', 'The user agreed:', '1. Two rows.')), ['## Decisions', 'The user agreed:']);
});

test('what is in an item stands as far in as the item\'s text, or goes on with its last paragraph; the rest is a decision of its own, but one with the item where the user decided in either', () => {
  for (const [lines, expected] of [
    // Under the text, short of it, and short of it after a blank line.
    [['1. One.', '   - Nested.', '', '   More.'], [['1. One.', '   - Nested.', '   More.']]],
    [['1. One', ' goes on.', ' 2. Two.', '  3. Three.'], [['1. One', ' goes on.'], [' 2. Two.'], ['  3. Three.']]],
    [['1. One.', '', '  Beside.', '', '   Beside too.', '', '2. Two.'], [['1. One.'], ['  Beside.'], ['   Beside too.'], ['2. Two.']]],
    // The text of an item can stand far off, after a tab, or on the next line, but not below a blank one.
    [['-    One.', '', '   Beside.', '', '     In it.'], [['-    One.'], ['   Beside.'], ['     In it.']]],
    [['-\tOne.', '', '    In it.'], [['-\tOne.', '    In it.']]],
    [['-      One.', '', '  In it.'], [['-      One.', '  In it.']]],
    [['1.', '  Beside.'], [['1.'], ['  Beside.']]],
    [['-', '', '  Beside.'], [['-'], ['  Beside.']]],
    // Only a paragraph goes on without indentation: not an empty item, and not a heading.
    [['-', 'Beside.'], [['-'], ['Beside.']]],
    [['- One.', '', '  #### Part', 'Beside.'], [['- One.', '  #### Part'], ['Beside.']]],
    [['- One', '  ---', 'Beside.'], [['- One', '  ---'], ['Beside.']]],
    // A rule ends the item or paragraph that it does not stand in, and is no unit.
    [['- One.', '---', '  Beside.'], [['- One.'], ['  Beside.']]],
    [['One.', '* * *', 'Two.'], [['One.'], ['Two.']]],
    [['- One.', '', '  ***', '  In it.'], [['- One.', '  ***', '  In it.']]],
    // An item four columns in is code in Markdown: it is read as an item, but no prose goes on with it.
    [['    - One.', 'Beside.', '2. Goes on.'], [['    - One.'], ['Beside.', '2. Goes on.']]],
    // Four columns in, a marker or a heading under a paragraph is a part of it.
    [['   - One', '    - goes on.'], [['   - One', '    - goes on.']]],
    [['One', '    - goes', '    #### on.'], [['One', '    - goes', '    #### on.']]],
  ] as const) {
    assert.deepEqual(units(...lines), expected, lines.join('|'));
  }
  for (const lines of [['1. The user said:', '', '  two.'], ['1. By the planner.', '', '  The user said: two.'], ['1. The user said:', '  - two', '  - and two.'], ['-', '', '  The user said: two.'], ['- The user said:', '  -', 'two.']]) {
    assert.deepEqual(kept(plan('## Decisions', '', ...lines, '', 'Last.')), ['## Decisions', ...lines.filter((line) => line !== '')], lines.join('|'));
  }
  // The heading of the planner's list begins it, also where it stands beside an item.
  assert.deepEqual(free(plan('## Decisions', '', '1. One.', '', ` ${LIST}`, '', ' - Two.')), [' - Two.']);
});

test('a paragraph, a rule or a quote beside an item of the planner\'s list is no item of it and ends it; with the user\'s words in it the item stays too', () => {
  for (const beside of [[' Beside.'], ['  Beside.'], [' ---'], ['> Beside.'], [' > - Beside.']]) {
    const task = plan(LIST, '', '1. One.', '', ...beside, '', '2. Two.');
    assert.deepEqual([kept(task), free(task), open(task)], [[LIST], ['1. One.'], [...beside.filter((line) => line !== ' ---'), '2. Two.']], beside.join('|'));
  }
  const task = plan(LIST, '', '1. One.', '', ' The user said: two.', '', '2. Two.');
  assert.deepEqual([kept(task), free(task), open(task)], [[LIST, '1. One.', ' The user said: two.'], [], ['2. Two.']]);
  // An item of another kind beside one goes on with the list. A quote before the list is no part of it.
  assert.deepEqual(free(plan(LIST, '', '> - Quoted.', '', '1. One.', ' - Two.')), ['1. One.', ' - Two.']);
});

test('a block quote that stands in no item is read as the text is, each item and paragraph for itself; its headings are protected in a decisions section and end none', () => {
  for (const [lines, expected] of [
    [['> 1. One.', '> 2. Two', '>    goes on.', '>', '>  Beside.'], [['> 1. One.'], ['> 2. Two', '>    goes on.'], ['>  Beside.']]],
    [['> One', 'goes on.', '- Two.'], [['> One', 'goes on.'], ['- Two.']]],
    [['> One', '>', 'Two.'], [['> One'], ['Two.']]],
    [['> One', '    > goes on.', '', '> Two.'], [['> One', '    > goes on.'], ['> Two.']]],
    [['> > - One', '> > - Two', '> goes on.', '> - Three.'], [['> > - One'], ['> > - Two', '> goes on.'], ['> - Three.']]],
    // A tab after the sign, and one after the marker.
    [['>\t- One.', '>', '> -\tTwo', '>', '>   goes on.'], [['>\t- One.'], ['> -\tTwo', '>   goes on.']]],
    // A quote in an item is a part of it, but one that is indented less than the item's text is not.
    [['- One:', '  > - Two', 'goes on.', '', '  > Three.'], [['- One:', '  > - Two', 'goes on.', '  > Three.']]],
    [['- > # One', 'Two.'], [['- > # One'], ['Two.']]],
    [['1. One.', '  > Two.'], [['1. One.'], ['  > Two.']]],
    // An item in an item can be empty: no prose goes on with it.
    [['- One.', '  - Two.', '  1.', 'Three.'], [['- One.', '  - Two.', '  1.'], ['Three.']]],
  ] as const) {
    assert.deepEqual(units(...lines), expected, lines.join('|'));
  }
  assert.deepEqual(kept(plan('## Decisions', '', '> ## Notes', '> Two.', '', 'The user said: one.')), ['## Decisions', '> ## Notes', 'The user said: one.']);
  assert.deepEqual(kept(plan('## Notes', '', '> ## Decisions', '> The user said: one.', '', 'The user said: two.')), ['> ## Decisions', '> The user said: one.']);
  // Of very many signs the last ones are text.
  const deep = ['>', '> ', '- ', '1. ', '> - '].map((sign) => `${sign.repeat(20_000)}deep`);
  assert.deepEqual(planUnits(plan('## Decisions', '', ...deep.flatMap((line) => [line, ''])).split('\n')).length, 1 + deep.length);
});

test('a code block is one unit with all that stands in it, or a part of its item; one that has no end is read as the text around it', () => {
  for (const [lines, expected] of [
    [['One.', '```', '- a', '', '# b', '```', 'Two.'], [['One.'], ['```', '- a', '# b', '```'], ['Two.']]],
    [['~~~~ yaml', '~~~', '```', '~~~~~', '- One.'], [['~~~~ yaml', '~~~', '```', '~~~~~'], ['- One.']]],
    [['- One:', '  ```', '  # a', '  ```', 'Two.'], [['- One:', '  ```', '  # a', '  ```'], ['Two.']]],
    [['1. One:', '', '```', 'a', '```', '2. Two.', '3. Three.'], [['1. One:'], ['```', 'a', '```'], ['2. Two.'], ['3. Three.']]],
    [['> ```', '> - a', '> ```', '> - One.'], [['> ```', '> - a', '> ```'], ['> - One.']]],
    // No code block: a sign in the words behind the signs, and signs without an end.
    [['```a`', '- One.', '```'], [['```a`'], ['- One.', '```']]],
    [['- One.', '```', '- Two.', '- Three.'], [['- One.', '```'], ['- Two.'], ['- Three.']]],
  ] as const) {
    assert.deepEqual(units(...lines), expected, lines.join('|'));
  }
  // A heading in it is none, in an item too; without its end the text after it is read by its form.
  assert.deepEqual(kept(plan('## Decisions', '', '- Run:', '  ```', '  # build', '  ```', '', '```', '## Notes', '```', '', '- The user said: two.')), ['## Decisions', '- The user said: two.']);
  assert.deepEqual(kept(plan('## Notes', '', '```', 'a', '', '## Decisions', '', '- The user said: two.')), ['## Decisions', '- The user said: two.']);
  assert.deepEqual(kept(plan('## Decisions', '', '- One:', '  ```', '  # part', '- Two.')), ['## Decisions', '  # part']);
  // The user's words keep a code block right under them.
  assert.deepEqual(kept(plan('## Decisions', '', 'The owner said:', '```', 'npm run build', '```', '', 'Last.')), ['## Decisions', 'The owner said:', '```', 'npm run build', '```']);
  assert.deepEqual(kept(plan('## Decisions', '', '1. The owner said: two.', '', '```', 'npm run build', '```')), ['## Decisions', '1. The owner said: two.']);
  // Very many beginnings without an end take no time.
  const began = performance.now();
  planUnits(plan('## Decisions', '', ...Array.from({ length: 40_000 }, (_, index) => `\`\`\`${index}`)).split('\n'));
  assert.ok(performance.now() - began < 5_000);
});

test('indented code and an HTML block are one unit with all that stands in them; a list that is indented as far as code is still read as items', () => {
  for (const [lines, expected] of [
    [['One.', '', '    # a', '', '    - b', '      > c', 'Two.'], [['One.'], ['    # a', '    - b', '      > c'], ['Two.']]],
    [['10. One.', '', '   Beside.', '', '    In it.'], [['10. One.'], ['   Beside.'], ['    In it.']]],
    [['>     # a', '>', '>     b', '> Two.'], [['>     # a', '>     b'], ['> Two.']]],
    [['\t- One.', '\t# more', '\t- Two.'], [['\t- One.', '\t# more'], ['\t- Two.']]],
    // To its own sign, over blank lines too, or to a blank line.
    [['<!-- a -->', 'One.', '<!--', '- b', '', '# c -->', '- Two.'], [['<!-- a -->'], ['One.'], ['<!--', '- b', '# c -->'], ['- Two.']]],
    [['<Script>', '', '- a', '</script> b', 'One.'], [['<Script>', '- a', '</script> b'], ['One.']]],
    [['One', '<details>', '# a', '```', '', '- Two.'], [['One'], ['<details>', '# a', '```'], ['- Two.']]],
    [['<x-y z="1">', '# a', '', 'One', '<x-y>', 'goes on.'], [['<x-y z="1">', '# a'], ['One', '<x-y>', 'goes on.']]],
    [['> <div>', '> - a', 'One.'], [['> <div>', '> - a'], ['One.']]],
    // No HTML block: words behind the tag, a link, and a beginning without its end. That one hides no code block below it.
    [['<b>One</b>', '- Two.'], [['<b>One</b>'], ['- Two.']]],
    [['<https://example.org/>', '- Two.'], [['<https://example.org/>'], ['- Two.']]],
    [['<!--', '- One.', '', '```', '# a', '```', '- Two.'], [['<!--'], ['- One.'], ['```', '# a', '```'], ['- Two.']]],
  ] as const) {
    assert.deepEqual(units(...lines), expected, lines.join('|'));
  }
  // No heading in them ends or begins a section; one in the code of an item is no heading either.
  for (const lines of [['    ## Notes'], ['<!--', '## Notes', '-->'], ['- One.', '', '      ## Notes']]) {
    assert.deepEqual(kept(plan('## Decisions', '', ...lines, '', '- The user said: two.')), ['## Decisions', '- The user said: two.'], lines.join('|'));
    assert.deepEqual(kept(plan('## Notes', '', ...lines.map((line) => line.replace('Notes', 'Decisions')), '', '- The user said: two.')), [], lines.join('|'));
  }
  assert.deepEqual(kept(plan('## Decisions', '', '<!-- The user said: two. -->', '', '    The owner agreed', '', '    to three.')), ['## Decisions', '<!-- The user said: two. -->', '    The owner agreed', '    to three.']);
  // Very many beginnings without an end take no time.
  const began = performance.now();
  planUnits(plan(...Array.from({ length: 40_000 }, (_, index) => ['<!--', '<?', '<pre>', '```', '<![CDATA[', '<x'][index % 6]!)).split('\n'));
  planUnits(plan(...Array.from({ length: 400 }, (_, index) => '~'.repeat(500 - index))).split('\n'));
  assert.ok(performance.now() - began < 5_000);
});

test('a line of signs under a paragraph makes a heading of the whole paragraph: it stays in a decisions section, begins and ends one by its level, and stands beside the marker of an item too', () => {
  const user = '- The user said: two.';
  assert.deepEqual(kept(plan('Decisions', '-', '', user, '', 'Notes', '===', '', user)), ['Decisions', '-', user]);
  // Of the second level, and so deeper than one of the first.
  assert.deepEqual(kept(plan('Decisions', '===', '', 'Limits', '---', '', user, '', 'Notes', '===', '', user)), ['Decisions', '===', 'Limits', '---', user]);
  assert.deepEqual(kept(plan('All the', '  decisions', '  ---', '', user)), ['All the', '  decisions', '  ---', user]);
  assert.deepEqual(kept(plan('## Decisions', '', 'Notes', '---', '', user)), ['## Decisions']);
  // The planner's list begins under it.
  const own = plan('Decisions taken', 'without asking:', '---', '', '- One.', '', 'Beside.');
  assert.deepEqual([free(own), open(own), kept(own)], [['- One.'], ['Beside.'], ['Decisions taken', 'without asking:', '---']]);
  // The lines that go on without indentation are lines of the heading too.
  const long = plan('## Notes', '', '- One.', '', '  Decisions', 'of all', '  ---').split('\n');
  assert.deepEqual(planUnits(long).filter((unit) => unit.form === 'heading' && unit.fixed).map((unit) => unit.lines.map((index) => long[index])), [['  Decisions', 'of all', '  ---']]);
  // Inside an item and beside one, and in a quote.
  assert.deepEqual(kept(plan('## Notes', '', '- One.', '', '  Decisions', '  ---', '', '  The user said: two.', '', user)), ['- One.', '  Decisions', '  ---', '  The user said: two.']);
  assert.deepEqual(kept(plan('## Notes', '', '- ## Decisions', '', '  The user said: two.')), ['- ## Decisions', '  The user said: two.']);
  assert.deepEqual(kept(plan('## Notes', '', '1. One.', '', ' Decisions', ' ---', '', user)), [' Decisions', ' ---', user]);
  assert.deepEqual(kept(plan('## Notes', '', '> Decisions', '> ---', '> The user said: two.', '', user)), ['> Decisions', '> ---', '> The user said: two.']);
  // No heading: under a blank line, an item, a quote or the target of a link, or four columns in.
  for (const lines of [['One.', '', '---'], ['- One.', '---'], ['> One.', '==='], ['[a]: README.md', '---'], ['[a]: README.md', '==='], ['One.', '    ---']]) {
    assert.deepEqual(kept(plan('## Decisions', '', ...lines, '', user)), ['## Decisions', user], lines.join('|'));
  }
  assert.deepEqual(units('[a]: README.md', '2. Two.', '[b]: with words', '3. goes on.'), [['[a]: README.md'], ['2. Two.', '[b]: with words'], ['3. goes on.']]);
  // The words of the user or of approval stay, also where the heading ends the section.
  assert.deepEqual(kept(plan('## Decisions', '', 'The user said', 'two.', '---', '', 'What the user wanted', '---', '', 'Approved.', '---')), ['## Decisions', 'The user said', 'two.', '---', 'Approved.', '---']);
});

test('the three cases: a planner\'s text keeps the headings of its decisions sections, another\'s has what is protected in every revision, and an unknown one keeps every line of the body, blank ones too', () => {
  const task = plan('# R-1', '', '## Decisions', '', '- Two rounds.', '', LIST, '', '- One module.', '', '## Files', '', '- src/a.ts');
  assert.deepEqual(kept(task, 'planner'), ['## Decisions', LIST]);
  assert.deepEqual(kept(task, 'other'), ['## Decisions', '- Two rounds.', LIST, '- One module.']);
  assert.deepEqual(kept(plan('Show “plan revised”.'), 'other'), ['Show “plan revised”.']);
  assert.deepEqual(keptIndexes(task, 'other'), protectedIndexes(task));
  assert.deepEqual(protectedLines(task), ['## Decisions', '- Two rounds.', LIST, '- One module.']);
  assert.deepEqual(kept(task, 'unknown'), task.slice(HEAD.length).split('\n').slice(0, -1));
  // The ending of the last line is no line of its own; a blank last line is one.
  assert.deepEqual(kept('One.\r\n\r\nTwo.', 'unknown'), ['One.', '', 'Two.']);
  assert.deepEqual(kept('One.\n\n', 'unknown'), ['One.', '']);
});

test('the lines that an edit repeats: the most of them in one order, with the fixed ones before all others', () => {
  const common = (old: string[], fresh: string[], fixed: string[] = []): number[] => [...commonPlaces(old.map((text, place) => ({ place, text, fixed: fixed.includes(text) })), fresh)!].sort((a, b) => a - b);
  assert.deepEqual(common(['a', 'b', 'c'], ['a', 'new', 'c']), [0, 2]);
  assert.deepEqual(common(['a', 'b', 'c'], ['b', 'c', 'a']), [1, 2]);
  assert.deepEqual(common(['a', 'b', 'c'], ['b', 'c', 'a'], ['a']), [0]);
  assert.deepEqual(common(['a', 'same', 'b', 'same'], ['a', 'same']), [0, 1]);
  assert.deepEqual(common(['a', 'a'], ['a']), [0]);
  assert.deepEqual([common(['a'], []), common([], ['a'])], [[], []]);
  // Of two equal lines the fixed one is found, at either end.
  const twins = (fixed: number, fresh: string[]): number[] => [...commonPlaces(['a', 'a'].map((text, place) => ({ place, text, fixed: place === fixed })), fresh)!];
  assert.deepEqual([twins(0, ['a']), twins(1, ['a'])], [[0], [1]]);
  // Many lines: with one added they are all found, in another order they are too many to compare.
  const many = Array.from({ length: 25_000 }, (_, place) => ({ place, text: `${place}`, fixed: place % 2 === 0 }));
  const texts = many.map((line) => line.text);
  assert.equal(commonPlaces(many, [...texts.slice(0, 9), 'new', '', ...texts.slice(9)])!.size, many.length);
  assert.equal(commonPlaces(many, texts.toReversed()), undefined);
});

test('after the edits the protected lines stand among the protected ones, in their order and each with a line of its own', () => {
  const user = plan('# R-1', '', '## Decisions', '', '- Two rounds.', '- One card.', '', '## Notes', '', 'The approval of 12 December', 'holds for both.', '', 'Change it.');
  const stays = (before: string, from: string, to: string, word: 'other' | 'unknown' = 'other'): boolean => {
    const after = before.replace(from, to);
    assert.notEqual(after, before);
    return staysProtected(before, after, word);
  };
  for (const word of ['other', 'unknown'] as const) {
    assert.equal(staysProtected(user, user, word), true);
    assert.equal(stays(user, '- One card.', '- One card.\n- One row.', word), true);
    // Compared trimmed.
    assert.equal(stays(user, '- One card.', '  - One card.', word), true);
    // A repeated decision elsewhere does no harm while the decision stands.
    assert.equal(stays(user, 'Change it.', 'Change it.\n- Two rounds.', word), true);
    // Left out, reworded, in the other order, or standing only where nothing protects it.
    assert.equal(stays(user, '- One card.\n', '', word), false);
    assert.equal(stays(user, '- One card.', '- One card, at most.', word), false);
    assert.equal(stays(user, '- Two rounds.\n- One card.', '- One card.\n- Two rounds.', word), false);
  }
  assert.equal(stays(user, 'Change it.', 'Change that.'), true);
  // A heading that closes the decisions, and a blank line that cuts the approval off its second line.
  assert.equal(stays(user, '- One card.', '## Other\n- One card.'), false);
  assert.equal(stays(user, 'December\nholds', 'December\n\nholds'), false);
  assert.equal(stays(plan('## Decisions', '- Same.', '- Same.'), '- Same.\n', ''), false);
  assert.equal(stays(plan('## Decisions', '- Same.', '## Notes', '- Same.'), '- Same.\n', ''), false);
  assert.equal(stays(user, 'Change it.', 'Change that.', 'unknown'), false);
  assert.equal(stays(user, 'Change it.', 'Change it.\nAnd that.', 'unknown'), true);
  assert.equal(stays(user, '\n\n## Notes', '\n## Notes', 'unknown'), false);
  // The planner's heading over the user's decisions frees them only in a planner's text.
  assert.equal(stays(user, '- Two rounds.', '### Decisions taken without asking\n- Two rounds.'), true);
});

const ALL = ['planner', 'other', 'unknown'] as const;
const PHONES = 'On phones use the wide layout instead.';
const original = (task: string): RevisedLine[] => task.split('\n').map((text, from) => ({ text, from }));
// The cases of the last word in which these lines may come above and below the one line of the Task that
// has this text.
const mayAdd = (task: string, line: string, below: string[], above: string[] = []): LastWord[] => {
  const before = original(task);
  const at = before.findIndex(({ text }) => text === line);
  assert.ok(at >= 0, line);
  const fresh = (lines: string[]): RevisedLine[] => lines.map((text) => ({ text }));
  const after = [...before.slice(0, at), ...fresh(above), before[at]!, ...fresh(below), ...before.slice(at + 1)];
  return ALL.filter((word) => nothingAdded(readPlannerText(task.split('\n')), word, after));
};

test('no line comes into what the user decided: an item gets none nested, indented or right under it, nor one indented after a blank line; a paragraph none right above or below it; the next item and a paragraph after a blank line are units of their own', () => {
  for (const marker of ['-', '1.']) {
    const item = `${marker} The user chose a compact layout on every screen.`;
    for (const task of [plan('## Decisions', '', item), plan('## Decisions', '', '- Before.', item, '', 'Last.')]) {
      for (const added of [[`  - ${PHONES}`], [`   - ${PHONES}`], [`  ${PHONES}`], [PHONES], ['', `  ${PHONES}`], ['', ` ${PHONES}`], [`> ${PHONES}`], ['', '  ## Phones']]) {
        assert.deepEqual(mayAdd(task, item, added), [], `${item}|${added.join('|')}`);
      }
      for (const added of [[`${marker} ${PHONES}`], ['', PHONES], ['', '## Phones', '', PHONES]]) {
        assert.deepEqual(mayAdd(task, item, added), ALL, `${item}|${added.join('|')}`);
      }
      assert.deepEqual(mayAdd(task, item, [], [`${marker} ${PHONES}`]), ALL, item);
    }
  }
  const paragraph = 'The user chose a compact layout on every screen.';
  const task = plan('## Decisions', '', paragraph);
  assert.deepEqual([mayAdd(task, paragraph, [PHONES]), mayAdd(task, paragraph, [], [PHONES])], [[], []]);
  assert.deepEqual([mayAdd(task, paragraph, ['', PHONES]), mayAdd(task, paragraph, [], [PHONES, ''])], [ALL, ALL]);
  // A table is read as prose.
  const row = '| The user chose | a compact layout |';
  assert.deepEqual(mayAdd(plan('## Decisions', '', row, '| --- | --- |', '| Tablets | compact |'), '| Tablets | compact |', ['| Phones | wide |']), []);
});

test('a line counts as new by where it comes from: a copy of a line of the item and one from elsewhere in the Task are refused, its own lines and blank ones between them are not', () => {
  const task = plan('## Decisions', '', '- The user chose a compact layout.', '  It is small.', '', '## Notes', '', '  It is wide.');
  assert.deepEqual(mayAdd(task, '  It is small.', ['  It is small.']), []);
  assert.deepEqual(mayAdd(task, '  It is small.', [], ['']), ALL);
  const lines = original(task);
  const [small, wide] = ['  It is small.', '  It is wide.'].map((text) => lines.findIndex((line) => line.text === text)) as [number, number];
  const moved = [...lines.slice(0, small + 1), lines[wide]!, ...lines.slice(small + 1, wide), ...lines.slice(wide + 1)];
  const without = lines.toSpliced(small, 1);
  for (const word of ALL) {
    const judged = (after: RevisedLine[]): boolean => nothingAdded(readPlannerText(task.split('\n')), word, after);
    assert.deepEqual([judged(moved), judged(without), judged(lines)], [false, true, true], word);
  }
  // A blank line that goes lets the paragraph below it go on with the item.
  const goal = plan('## Goal', '', '- The user approved the compact layout.', '', 'The list is sorted by name.');
  const joined = original(goal).filter(({ from }, index, all) => from === undefined || all[index - 1]?.text !== '- The user approved the compact layout.');
  assert.equal(joined.length, original(goal).length - 1);
  assert.deepEqual(ALL.filter((word) => nothingAdded(readPlannerText(goal.split('\n')), word, joined)), []);
});

test('what gets no line in each case: in a planner\'s text the units that stay word for word; in the two others each item and paragraph of a decisions section too, also one that becomes a heading, but none outside it that only holds a quotation', () => {
  const task = plan('## Decisions', '', '- The list has one column.', '', 'Two rounds.', '', '## Files', '', '- “Ready first”', '- One file.', '- As approved.');
  assert.deepEqual(mayAdd(task, '- The list has one column.', [`  ${PHONES}`]), ['planner']);
  assert.deepEqual(mayAdd(task, 'Two rounds.', [PHONES]), ['planner']);
  for (const added of [[PHONES, '==='], ['===']]) {
    assert.deepEqual(mayAdd(task, 'Two rounds.', added), ['planner'], added.join('|'));
  }
  for (const line of ['- “Ready first”', '- One file.']) {
    assert.deepEqual(mayAdd(task, line, [`  ${PHONES}`]), ALL, line);
  }
  assert.deepEqual(mayAdd(task, '- As approved.', [`  ${PHONES}`]), []);
  // A heading is none of these units, but the item that it stands in is one.
  assert.deepEqual(mayAdd(task, '## Decisions', [PHONES]), ALL);
  assert.deepEqual(mayAdd(plan('## Notes', '', '- One.', '', '  ### Decisions'), '  ### Decisions', ['', `  ${PHONES}`]), ['planner']);
});
