// What a failing assertion shows of the tests' fake page (test/support/fake-dom.ts): an element's tag,
// id, class and number, never the page it is linked to.
// The page here has three rows on purpose: were the whole page printed, such a case would take 120 MB
// with them, and many GB on the dashboard.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeDocument, type FakeElement, parseHtml } from './support/fake-dom.js';

const ROWS = '<html><body><ul id="list"><li class="row">same</li><li class="row">same</li><li class="row">same</li></ul></body></html>';
const MAX_MESSAGE = 1_000;

function page(): { document: FakeDocument; rows: FakeElement[] } {
  const document = new FakeDocument();
  parseHtml(document, ROWS);
  const rows = document.querySelectorAll('li.row');
  assert.equal(rows.length, 3);
  return { document, rows };
}

// The message of the assertion that check fails.
function messageOf(check: () => void): string {
  try {
    check();
  } catch (error) {
    assert.ok(error instanceof assert.AssertionError, String(error));
    return error.message;
  }
  return assert.fail('the assertion passed');
}

test('the own enumerable properties of an element are its class, id, number and tag', () => {
  const { document, rows } = page();
  assert.deepEqual(Object.keys(document.createElement('p')).sort(), ['className', 'id', 'serial', 'tagName']);
  assert.deepEqual(Object.keys(rows[0]!).sort(), ['className', 'id', 'serial', 'tagName']);
  assert.equal(document.createElement('p').serial, document.createElement('p').serial - 1);
});

test('a failing assertion on an element, a text node, an event or the document has a short message', () => {
  const { document, rows } = page();
  const row = rows[0]!;
  row.addEventListener('click', () => undefined);
  document.activeElement = row;
  const failing: Array<[string, () => void]> = [
    ['an element', () => assert.equal(row, null)],
    ['a list with an element', () => assert.deepEqual([row], [])],
    ['a text node', () => assert.equal(row.children[0], null)],
    ['an event', () => assert.equal(row.dispatch('click'), null)],
    ['the document', () => assert.equal(document, null)],
  ];
  for (const [what, check] of failing) {
    const message = messageOf(check);
    assert.ok(message.length < MAX_MESSAGE, `${what}: ${message.length} characters`);
  }
  // It still says which element it was.
  const message = messageOf(() => assert.equal(row, null));
  assert.match(message, /className: 'row'/);
  assert.match(message, /tagName: 'LI'/);
  assert.ok(message.includes(`serial: ${row.serial}`), message);
});

test('two different elements that look alike are not deepEqual; an element is deepEqual to itself', () => {
  const [first, second] = page().rows;
  assert.deepEqual([first!.tagName, first!.className, first!.textContent], [second!.tagName, second!.className, second!.textContent]);
  assert.notDeepEqual(first, second);
  assert.deepEqual(first, first);
  assert.deepEqual([first], [first]);
});
