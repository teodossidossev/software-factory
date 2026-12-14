// The spec headers of Cypress's run mode read from an e2e command's output (src/cypress-progress.ts):
// bytes and escape sequences cut across chunks, both streams at once, lines without their end yet,
// counts that do not hold, repeated specs and long lines of other output.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CypressSpec, CypressProgress } from '../src/cypress-progress.js';

const reader = (): { progress: CypressProgress; specs: CypressSpec[] } => {
  const specs: CypressSpec[] = [];
  return { progress: new CypressProgress((spec) => specs.push(spec)), specs };
};
const header = (spec: string, n: number, m: number): string => `  Running:  ${spec}${' '.repeat(20)}(${n} of ${m})\n`;

test('CypressProgress: a header split inside a UTF-8 character and inside an escape sequence still counts', () => {
  const { progress, specs } = reader();
  const bytes = Buffer.from(`\u001b[90m  Running:  \u001b[0mcypress/e2e/вход ✓.cy.ts${' '.repeat(10)}\u001b[90m(1 of 81)\u001b[39m\n`);
  const inCharacter = bytes.indexOf(Buffer.from('в')) + 1;
  const inEscape = bytes.indexOf(Buffer.from('\u001b[0m')) + 2;
  for (const [from, to] of [[0, inEscape], [inEscape, inCharacter], [inCharacter, bytes.length]] as const) {
    progress.push(bytes.subarray(from, to), 'stdout');
  }
  assert.deepEqual(specs, [{ n: 1, m: 81, spec: 'cypress/e2e/вход ✓.cy.ts' }]);
});

test('CypressProgress: every byte on its own, a spec name with spaces, CR and LF both end a line', () => {
  const { progress, specs } = reader();
  for (const byte of Buffer.from(`${header('a b/c (1 of 2) d.cy.ts', 1, 3).replace('\n', '\r')}${header('x.cy.ts', 2, 3)}`)) {
    progress.push(Buffer.from([byte]), 'stdout');
  }
  assert.deepEqual(specs, [{ n: 1, m: 3, spec: 'a b/c (1 of 2) d.cy.ts' }, { n: 2, m: 3, spec: 'x.cy.ts' }]);
});

test('CypressProgress: OSC and character set escapes are removed too', () => {
  const { progress, specs } = reader();
  progress.push(Buffer.from(`\u001b]0;title\u0007\u001b(B  Running:  a.cy.ts  (1 of 1)\u001b(B\n`), 'stdout');
  assert.deepEqual(specs, [{ n: 1, m: 1, spec: 'a.cy.ts' }]);
});

test('CypressProgress: stdout and stderr interleaved keep their own lines', () => {
  const { progress, specs } = reader();
  progress.push(Buffer.from('  Running:  one.cy'), 'stdout');
  progress.push(Buffer.from('noise without its end'), 'stderr');
  progress.push(Buffer.from('.ts  (1 of 2)\n  Running:  '), 'stdout');
  progress.push(Buffer.from(' and its end\n  Running:  err.cy.ts  (2 of 2)\n'), 'stderr');
  progress.push(Buffer.from('two.cy.ts  (2 of 2)\n'), 'stdout');
  assert.deepEqual(specs, [{ n: 1, m: 2, spec: 'one.cy.ts' }, { n: 2, m: 2, spec: 'err.cy.ts' }]);
});

test('CypressProgress: a header without its line end waits for it', () => {
  const { progress, specs } = reader();
  progress.push(Buffer.from('  Running:  a.cy.ts  (1 of 2)'), 'stdout');
  assert.deepEqual(specs, []);
  progress.push(Buffer.from('\n'), 'stdout');
  assert.deepEqual(specs, [{ n: 1, m: 2, spec: 'a.cy.ts' }]);
});

test('CypressProgress: counts that are not positive integers with N ≤ M, and other lines, count nothing', () => {
  const { progress, specs } = reader();
  const lines = [
    header('a.cy.ts', 0, 3), header('a.cy.ts', 4, 3), '  Running:  a.cy.ts  (-1 of 3)\n', '  Running:  a.cy.ts  (1.5 of 3)\n', '  Running:  a.cy.ts  (1 of 3.0)\n',
    `  Running:  a.cy.ts  (1 of ${'9'.repeat(20)})\n`, '  Running:  (1 of 3)\n', 'Not Running:  a.cy.ts  (1 of 3)\n', '  Running:  a.cy.ts  (1 of 3) after\n', '  Running: a.cy.ts (1 von 3)\n',
  ];
  progress.push(Buffer.from(lines.join('')), 'stdout');
  assert.deepEqual(specs, []);
  progress.push(Buffer.from(header('a.cy.ts', 3, 3)), 'stdout');
  assert.deepEqual(specs, [{ n: 3, m: 3, spec: 'a.cy.ts' }]);
});

test('CypressProgress: the largest safe counts count, and a repeated N counts once, on either stream', () => {
  const { progress, specs } = reader();
  const most = Number.MAX_SAFE_INTEGER;
  progress.push(Buffer.from(header('a.cy.ts', 1, 2) + header('again.cy.ts', 1, 2)), 'stdout');
  progress.push(Buffer.from(header('a.cy.ts', 1, 2) + header('b.cy.ts', most, most)), 'stderr');
  assert.deepEqual(specs, [{ n: 1, m: 2, spec: 'a.cy.ts' }, { n: most, m: most, spec: 'b.cy.ts' }]);
});

test('CypressProgress: a long line of other output is dropped, a long header and long leading white space still count', () => {
  const { progress, specs } = reader();
  const long = 'x'.repeat(10_000);
  progress.push(Buffer.from(long), 'stdout');
  progress.push(Buffer.from(`${long} Running:  a.cy.ts  (1 of 3)\n`), 'stdout');
  progress.push(Buffer.from(`${' \u001b[0m'.repeat(3_000)}Running:  b.cy.ts  (2 of 3)\n`), 'stdout');
  const spec = `${'d/'.repeat(5_000)}c.cy.ts`;
  for (const piece of [`  Running:  ${spec.slice(0, 7_000)}`, `${spec.slice(7_000)}  (3 of 3)\n`]) {
    progress.push(Buffer.from(piece), 'stdout');
  }
  assert.deepEqual(specs, [{ n: 2, m: 3, spec: 'b.cy.ts' }, { n: 3, m: 3, spec }]);
});
