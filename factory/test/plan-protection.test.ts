// Which lines of a plan a revision keeps (src/plan-protection.ts): the planner's list and its items,
// the three cases of whose the last word on the text is, and the check that every protected line still
// stands protected after the edits.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keptIndexes, protectedIndexes, protectedLines, staysProtected } from '../src/plan-protection.js';
import type { LastWord } from '../src/ticket-history.js';

const HEAD = '---\nticket: R-1\ntitle: Revise me\nbase: main\n---\n';
const plan = (...lines: string[]): string => `${HEAD}\n${lines.join('\n')}\n`;
const LIST = '## Decisions taken without asking';
const kept = (task: string, word: LastWord = 'planner'): string[] => keptIndexes(task, word).map((index) => task.split(/\r?\n/)[index]!);
// What only the case of a planner's text frees.
const free = (task: string): string[] => {
  const now = new Set(keptIndexes(task, 'planner'));
  return protectedIndexes(task).filter((index) => !now.has(index)).map((index) => task.split(/\r?\n/)[index]!);
};

test('the planner\'s list: found under a heading of any level with that whole text, whatever its case and with a final colon; no other heading has one', () => {
  for (const heading of [LIST, '# Decisions taken without asking', '### Decisions taken without asking', '###### decisions Taken Without Asking:', '  ## Decisions taken without asking:  ']) {
    assert.deepEqual(free(plan('## Decisions', '', '- Two rounds.', '', heading, '', '- One module.')), ['- One module.'], heading);
  }
  for (const heading of ['## Decisions taken without asking the user', '## Decisions', '## My decisions taken without asking', '## Decisions taken without asking::', '**Decisions taken without asking**', 'Decisions taken without asking:']) {
    assert.deepEqual(free(plan('## Decisions', '', '- Two rounds.', '', heading, '', '- One module.')), [], heading);
  }
  // The next heading ends it, also a deeper one; another heading of the name begins a list again.
  assert.deepEqual(free(plan(LIST, '', '- One.', '### Limits', '- Two.', '', '### Decisions taken without asking', '1. Three.')), ['- One.', '1. Three.']);
  assert.deepEqual(kept(plan('# R-1', LIST, '- One.', '', '## Files', '', '- src/a.ts')), [LIST]);
  // CRLF, and a front matter that looks like a list.
  assert.deepEqual(free(`---\r\nticket: R-1\r\n---\r\n${LIST}\r\n\r\n- One.\r\n`), ['- One.']);
});

test('the items: from a marker to the next one that is not indented deeper than the first, with nested items, prose right under it and indented paragraphs after a blank line; the text before and after the list stays protected', () => {
  for (const [name, pad] of [['at the edge', ''], ['indented by two spaces', '  '], ['indented by a tab', '\t']] as const) {
    const item = (...lines: string[]): string[] => lines.map((line) => (line === '' ? '' : `${pad}${line}`));
    const task = plan(LIST, '', 'The planner decided:', '', ...item('- One.', '  More of one.', '  - Nested.', '', '  A paragraph of one.', '* Two.', 'Prose of two.', '', '3) Three.'), '', `${pad}After the list.`, '- Not in the list.', '', '- Not either.');
    assert.deepEqual(free(task), item('- One.', '  More of one.', '  - Nested.', '  A paragraph of one.', '* Two.', 'Prose of two.', '3) Three.'), name);
    assert.deepEqual(kept(task), [LIST, 'The planner decided:', `${pad}After the list.`, '- Not in the list.', '- Not either.'], name);
  }
  // Prose without indentation right under an item belongs to it, also under an indented list.
  assert.deepEqual(free(plan(LIST, '  - One.', 'Prose of one.', '', 'After.')), ['  - One.', 'Prose of one.']);
  // A marker that is indented less than the first one begins an item too.
  assert.deepEqual(kept(plan(LIST, '  - One.', '- Two, as “agreed”.', '  - Nested in none.')), [LIST, '- Two, as “agreed”.']);
});

test('an item is free only when no quotation and no word of approval, waiver or grant stands anywhere in it: the whole item is protected then, and the next one is not', () => {
  for (const [name, pad] of [['at the edge', ''], ['indented by two spaces', '  ']] as const) {
    for (const lines of [
      ['- One, as “the user said”.', '  More of one.'], ['- One is "said so".', '  More of one.'],
      ['- One.', '  - Nested.', '  - The user approved it.'], ['- One.', '', '  Waived on 12 December.'], ['- One.', '  - Nested.', '', '    GRANTED.', '', '  More.'],
      ['- One.', 'The approval stands.'], ['- One, as “the', '', '  user said”.'],
    ]) {
      const item = lines.map((line) => (line === '' ? '' : `${pad}${line}`));
      const task = plan(LIST, '', `${pad}- Before.`, ...item, `${pad}- After.`);
      assert.deepEqual([free(task), kept(task)], [[`${pad}- Before.`, `${pad}- After.`], [LIST, ...item.filter((line) => line !== '')]], `${name}: ${lines.join('|')}`);
    }
    // After a blank line prose without indentation is no part of the item, so its word protects only itself.
    const task = plan(LIST, '', `${pad}- One.`, '', 'The approval stands.');
    assert.deepEqual([free(task), kept(task)], [[`${pad}- One.`], [LIST, 'The approval stands.']], name);
  }
});

test('the three cases: a planner\'s text frees its items, another\'s has what is protected in every revision, and an unknown one keeps every line of the body, blank ones too', () => {
  const task = plan('# R-1', '', '## Decisions', '', '- Two rounds.', '', LIST, '', '- One module.', '', '## Files', '', '- src/a.ts');
  assert.deepEqual(kept(task, 'planner'), ['## Decisions', '- Two rounds.', LIST]);
  assert.deepEqual(kept(task, 'other'), ['## Decisions', '- Two rounds.', LIST, '- One module.']);
  assert.deepEqual(keptIndexes(task, 'other'), protectedIndexes(task));
  assert.deepEqual(protectedLines(task), ['## Decisions', '- Two rounds.', LIST, '- One module.']);
  assert.deepEqual(kept(task, 'unknown'), task.slice(HEAD.length).split('\n').slice(0, -1));
  // The ending of the last line is no line of its own; a blank last line is one.
  assert.deepEqual(kept('One.\r\n\r\nTwo.', 'unknown'), ['One.', '', 'Two.']);
  assert.deepEqual(kept('One.\n\n', 'unknown'), ['One.', '']);
});

test('after the edits the protected lines stand among the protected ones, in their order and each with a line of its own', () => {
  const user = plan('# R-1', '', '## Decisions', '', '- Two rounds.', '- One card.', '', '## Notes', '', 'The approval of 12 December', 'holds for both.', '', 'Change it.');
  const stays = (before: string, from: string, to: string, word: LastWord = 'planner'): boolean => {
    const after = before.replace(from, to);
    assert.notEqual(after, before);
    return staysProtected(before, after, word);
  };
  for (const word of ['planner', 'other', 'unknown'] as const) {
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
  for (const word of ['planner', 'other'] as const) {
    assert.equal(stays(user, 'Change it.', 'Change that.', word), true);
    // A heading that closes the decisions, and a blank line that cuts the approval off its second line.
    assert.equal(stays(user, '- One card.', '## Other\n- One card.', word), false);
    assert.equal(stays(user, 'December\nholds', 'December\n\nholds', word), false);
    assert.equal(stays(plan('## Decisions', '- Same.', '- Same.'), '- Same.\n', '', word), false);
    assert.equal(stays(plan('## Decisions', '- Same.', '## Notes', '- Same.'), '- Same.\n', '', word), false);
  }
  assert.equal(stays(user, 'Change it.', 'Change that.', 'unknown'), false);
  assert.equal(stays(user, 'Change it.', 'Change it.\nAnd that.', 'unknown'), true);
  assert.equal(stays(user, '\n\n## Notes', '\n## Notes', 'unknown'), false);
  // The planner's heading over the user's decisions would free them, only in the case that frees.
  assert.equal(stays(user, '- Two rounds.', '### Decisions taken without asking\n- Two rounds.'), false);
  assert.equal(stays(user, '- Two rounds.', '### Decisions taken without asking\n- Two rounds.', 'other'), true);
  // Protected prose after the list that an item takes in.
  const list = plan(LIST, '', '- One.', '', 'For every workspace.');
  assert.equal(stays(list, '- One.\n\n', '- One.\n\n- Two.\n'), false);
  assert.equal(stays(list, '- One.\n\n', '- One.\n- Two.\n\n'), true);
});
