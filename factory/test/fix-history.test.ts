// Unit tests for the Fix history (src/fix-history.ts) and appendFix (src/task-file.ts): the saved
// Fix files and their staged inputs, the migration of a Task file's legacy Fix sections, the
// rendered Task text within its cap, and the retry of an append.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { appliedFixHeadings, fixHeadings, type FixStage, markdownLines, parseFixPath, renderFixTask, savedFixText, withoutPointerSuffixes } from '../src/fix-history.js';
import { guardFixCount } from '../src/guard.js';
import { type Job, JobStore } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { appendFix, MAX_TASK_BYTES, writeTask } from '../src/task-file.js';

const BASE = '---\nticket: T-1\ntitle: T\nbase: main\n---\n\n# T-1: T\n';
const RUN = '2026-12-13T10:00:00.000Z';
const OLD = '2026-11-01T10:00:00.000Z';

let temp: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-fix-history-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// A workspace with its own state directory, the Task file written with text.
async function setup(name: string, text = BASE): Promise<{ workspace: Workspace; jobs: JobStore }> {
  const repo = join(temp, name);
  execFileSync('git', ['init', '-q', repo]);
  const jobs = new JobStore(join(temp, `${name}-state`));
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  await writeTask(workspace, 'T-1', text, jobs);
  return { workspace, jobs };
}

function jobOf(extra: Partial<Job> = {}): Job {
  return {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null,
    worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'awaiting_review',
    iteration: 1, session_id: null, mr: null, created_at: RUN, updated_at: RUN, ...extra,
  };
}

const stage = (extra: Partial<FixStage> = {}): FixStage => ({ ledger: null, action: 'fix', by: 'factory', counts: {}, ...extra });
const taskOf = (workspace: Workspace): Promise<string> => readFile(join(workspace.workCheckout, '.software-factory', 'T-1.md'), 'utf8');
const isCode = (code: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === code;
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

test('appendFix saves the exact Fix with its staged inputs and renders earlier Fixes as pointer lines', async () => {
  const { workspace, jobs } = await setup('exact');
  const recorded: Array<{ sha: string; by: string }> = [];
  const first = await appendFix(workspace, jobs, jobOf(), { fix: 1, content: 'Do X.\n\n```\n## Fix 7 in a fence\n```', stage: stage({ counts: { stalled_fixes: 1 } }), record: async (sha, saved) => void recorded.push({ sha, by: saved.by }) });
  const full1 = '## Fix 1\n\nDo X.\n\n```\n## Fix 7 in a fence\n```\n';
  assert.deepEqual(first, { text: `${BASE}\n\n${full1}`, fullFix: full1, visibility: 'full' });
  assert.equal(await taskOf(workspace), first.text);
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'iteration', n: 1 }), full1);
  assert.deepEqual(await jobs.readFixLedger('app', 'T-1', 1), stage({ counts: { stalled_fixes: 1 } }));
  // The index is published even without a legacy section.
  assert.deepEqual(await jobs.readLegacyFixIndex('app', 'T-1'), []);
  assert.equal(recorded.length, 1);

  const second = await appendFix(workspace, jobs, jobOf({ iteration: 2, last_applied_fix: { n: 1, visibility: 'full' } }), { fix: 2, content: 'Do Y.', title: 'Simplify', stage: stage({ by: 'you' }), record: async (sha, saved) => void recorded.push({ sha, by: saved.by }) });
  assert.equal(second.text, `${BASE}\n\n## Fix 1 (full text: iterations/001/fix.md in job ${RUN})\n\n## Fix 2: Simplify\n\nDo Y.\n`);
  assert.equal(second.fullFix, '## Fix 2: Simplify\n\nDo Y.\n');
  assert.deepEqual(recorded.map((row) => row.by), ['factory', 'you']);
  // The saved body of Fix 1 is untouched, and the stream reads it from there.
  assert.equal(await savedFixText(jobs, 'app', 'T-1', 1), full1);
  // Pointer lines read as the headings they point to; fixHeadings sees them, not the fenced one.
  assert.deepEqual(fixHeadings(second.text).map((head) => head.n), [1, 2]);
  assert.equal(withoutPointerSuffixes(second.text), `${BASE}\n\n## Fix 1\n\n## Fix 2: Simplify\n\nDo Y.\n`);
});

test('the first append migrates legacy sections: exact bytes, reset duplicates, fences, resolved and unresolved pointers and footers', async () => {
  const repo = 'legacy';
  const jobs = new JobStore(join(temp, `${repo}-state`));
  // An archived job of the ticket whose saved Fixes the Task points to.
  await jobs.write(jobOf({ created_at: OLD, state: 'pushed' }));
  await jobs.writeFix('app', 'T-1', { kind: 'iteration', n: 1 }, '## Fix 1: Guard\n\nOld full.\n');
  await jobs.writeFix('app', 'T-1', { kind: 'iteration', n: 3 }, '## Fix 3\n\nOld cut, whole.\nSecond line.\n');
  await jobs.archive('app', 'T-1');
  const plain1 = '## Fix 1\n\nFirst.\n~~~\n## Fix 9 inside a tilde fence\n~~~\n';
  const plain2 = '## Fix 1\n\nAgain, after a reset.\n';
  const legacy = [
    plain1,
    plain2,
    `## Fix 1: Guard (full text: iterations/001/fix.md in job ${OLD})`,
    `## Fix 3\n\nOld cut,\n\nFull Fix: iterations/003/fix.md in job ${OLD}\n`,
    `## Fix 2: Gone (full text: iterations/002/fix.md in job ${OLD})`,
    `## Fix 4\n\nPart\n\nFull Fix: iterations/004/fix.md in job 2025-01-01T00:00:00.000Z\n`,
  ];
  const { workspace } = await setup(repo, [BASE, ...legacy].join('\n\n'));
  const result = await appendFix(workspace, jobs, jobOf(), { fix: 1, content: 'New.', stage: stage() });
  assert.deepEqual(await jobs.readLegacyFixIndex('app', 'T-1'), [
    { ordinal: 1, n: 1, title: null, source: null, unresolved: false },
    { ordinal: 2, n: 1, title: null, source: null, unresolved: false },
    { ordinal: 3, n: 1, title: 'Guard', source: { run: OLD, path: 'iterations/001/fix.md' }, unresolved: false },
    { ordinal: 4, n: 3, title: null, source: { run: OLD, path: 'iterations/003/fix.md' }, unresolved: false },
    { ordinal: 5, n: 2, title: 'Gone', source: { run: OLD, path: 'iterations/002/fix.md' }, unresolved: true },
    { ordinal: 6, n: 4, title: null, source: { run: '2025-01-01T00:00:00.000Z', path: 'iterations/004/fix.md' }, unresolved: true },
  ]);
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'legacy', ordinal: 1, n: 1 }), plain1);
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'legacy', ordinal: 2, n: 1 }), plain2);
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'legacy', ordinal: 3, n: 1 }), '## Fix 1: Guard\n\nOld full.\n');
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'legacy', ordinal: 4, n: 3 }), '## Fix 3\n\nOld cut, whole.\nSecond line.\n');
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'legacy', ordinal: 5, n: 2 }), undefined);
  assert.equal(result.text, [
    BASE,
    `## Fix 1 (full text: legacy-fixes/001-fix-1.md in job ${RUN})`,
    `## Fix 1 (full text: legacy-fixes/002-fix-1.md in job ${RUN})`,
    `## Fix 1: Guard (full text: legacy-fixes/003-fix-1.md in job ${RUN})`,
    `## Fix 3 (full text: legacy-fixes/004-fix-3.md in job ${RUN})`,
    `## Fix 2: Gone (full text: iterations/002/fix.md in job ${OLD})`,
    `## Fix 4 (full text: iterations/004/fix.md in job 2025-01-01T00:00:00.000Z)`,
    '## Fix 1\n\nNew.\n',
  ].join('\n\n'));
  // The stream's Fix 3 is the newest resolved capture; Fix 2 has none; Fix 1 is the job's own.
  assert.equal(await savedFixText(jobs, 'app', 'T-1', 3), '## Fix 3\n\nOld cut, whole.\nSecond line.\n');
  assert.equal(await savedFixText(jobs, 'app', 'T-1', 2), undefined);
  assert.equal(await savedFixText(jobs, 'app', 'T-1', 1), '## Fix 1\n\nNew.\n');
  // The Guard count reads original headings: the inherited Guard counts, the staged Fix 1 does not yet.
  const staged = jobOf();
  assert.equal(guardFixCount(await appliedFixHeadings(jobs, staged, result.text)), 1);
  assert.equal((await appliedFixHeadings(jobs, staged, result.text)).split('\n').length, 6);
  assert.equal((await appliedFixHeadings(jobs, { ...staged, last_applied_fix: { n: 1, visibility: 'full' } }, result.text)).split('\n').length, 7);
});

test('the first append keeps an untitled inherited pointer untitled, resolved or not', async () => {
  const repo = 'untitled';
  const jobs = new JobStore(join(temp, `${repo}-state`));
  await jobs.write(jobOf({ created_at: OLD, state: 'pushed' }));
  await jobs.writeFix('app', 'T-1', { kind: 'iteration', n: 1 }, '## Fix 1\n\nOld, untitled.\n');
  await jobs.archive('app', 'T-1');
  const legacy = [`## Fix 1 (full text: iterations/001/fix.md in job ${OLD})`, `## Fix 2 (full text: iterations/002/fix.md in job ${OLD})`];
  const { workspace } = await setup(repo, [BASE, ...legacy].join('\n\n'));
  const result = await appendFix(workspace, jobs, jobOf(), { fix: 1, content: 'New.', stage: stage() });
  assert.deepEqual(await jobs.readLegacyFixIndex('app', 'T-1'), [
    { ordinal: 1, n: 1, title: null, source: { run: OLD, path: 'iterations/001/fix.md' }, unresolved: false },
    { ordinal: 2, n: 2, title: null, source: { run: OLD, path: 'iterations/002/fix.md' }, unresolved: true },
  ]);
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'legacy', ordinal: 1, n: 1 }), '## Fix 1\n\nOld, untitled.\n');
  assert.equal(result.text, [
    BASE,
    `## Fix 1 (full text: legacy-fixes/001-fix-1.md in job ${RUN})`,
    `## Fix 2 (full text: iterations/002/fix.md in job ${OLD})`,
    '## Fix 1\n\nNew.\n',
  ].join('\n\n'));
  assert.doesNotMatch(result.text, /: \(full text: /u);
  // The original headings the Guard count reads are untitled too.
  assert.equal(await appliedFixHeadings(jobs, jobOf(), result.text), '## Fix 1\n## Fix 2');
});

test('before the first append the Guard count reads the Task headings with pointer suffixes cut', async () => {
  const { jobs } = await setup('guard-before');
  const task = `${BASE}\n\n## Fix 1: Guard (full text: iterations/001/fix.md in job ${OLD})\n\n## Fix 2: Guard\n\nBody.\n\n\`\`\`\n## Fix 3: Guard\n\`\`\`\n`;
  assert.equal(guardFixCount(await appliedFixHeadings(jobs, jobOf(), task)), 2);
});

test('the append writes the legacy captures, the index, the staged inputs and the Fix in that order, each before the Task', async () => {
  const { workspace, jobs } = await setup('order', `${BASE}\n\n## Fix 1\n\nOld.\n`);
  const dir = jobs.dir('app', 'T-1');
  const seen: string[] = [];
  jobs.setBeforeChange(async () => {
    const files = ['legacy-fixes/001-fix-1.md', 'legacy-fixes/index.json', 'iterations/002/fix-ledger.json', 'iterations/002/fix.md'];
    const present = await Promise.all(files.map((file) => exists(join(dir, file))));
    seen.push(`${present.map((flag) => (flag ? 1 : 0)).join('')}${(await taskOf(workspace)).includes('New.') ? 'T' : '-'}`);
  });
  await appendFix(workspace, jobs, jobOf({ iteration: 2 }), { fix: 2, content: 'New.', stage: stage() });
  assert.deepEqual(seen, ['0000-', '1000-', '1100-', '1110-']);
  assert.match(await taskOf(workspace), /New\.\n$/);
});

test('a retry before and after the Task write takes the saved pair whatever it is given; once applied the Fix is refused', async () => {
  const { workspace, jobs } = await setup('retry');
  const saved = stage({ ledger: [], counts: { gate_fixes: 1, least_open: 2 }, note: { by: 'rule' } });
  // The pair was committed (fix.md written), then the process stopped before the Task write.
  await jobs.writeLegacyFixIndex('app', 'T-1', []);
  await jobs.writeFixLedger('app', 'T-1', 1, saved);
  await jobs.writeFix('app', 'T-1', { kind: 'iteration', n: 1 }, '## Fix 1\n\nSaved.\n');
  const records: FixStage[] = [];
  const retried = await appendFix(workspace, jobs, jobOf(), { fix: 1, content: 'Regenerated.', title: 'Other', stage: stage({ by: 'you' }), record: async (_sha, held) => void records.push(held) });
  assert.deepEqual(retried, { text: `${BASE}\n\n## Fix 1\n\nSaved.\n`, fullFix: '## Fix 1\n\nSaved.\n', visibility: 'full' });
  assert.deepEqual(await jobs.readFixLedger('app', 'T-1', 1), saved);
  assert.deepEqual(records, [saved]);
  // After the Task write: the same text, one section, nothing changed.
  const again = await appendFix(workspace, jobs, jobOf(), { fix: 1, content: 'Third.', stage: stage({ action: 'tests' }) });
  assert.deepEqual(again, retried);
  assert.equal((await taskOf(workspace)).match(/^## Fix /gmu)?.length, 1);
  assert.deepEqual(await jobs.readFixLedger('app', 'T-1', 1), saved);
  // Applied (marked with the transition): another append at iteration 1 is refused, nothing written.
  await assert.rejects(appendFix(workspace, jobs, jobOf({ last_applied_fix: { n: 1, visibility: 'full' } }), { fix: 1, content: 'Fourth.', stage: stage() }), isCode('invalid_state'));
  assert.equal(await taskOf(workspace), retried.text);
});

test('staged inputs without their fix.md commit nothing: the next append writes its own', async () => {
  const { workspace, jobs } = await setup('uncommitted');
  await jobs.writeFixLedger('app', 'T-1', 1, stage({ by: 'you' }));
  const result = await appendFix(workspace, jobs, jobOf(), { fix: 1, content: 'Fresh.', stage: stage({ counts: { gate_stalled: 3 } }) });
  assert.equal(result.fullFix, '## Fix 1\n\nFresh.\n');
  assert.deepEqual(await jobs.readFixLedger('app', 'T-1', 1), stage({ counts: { gate_stalled: 3 } }));
});

test('appendFix refuses content the old append refused, before anything is written', async () => {
  const { workspace, jobs } = await setup('refused');
  for (const content of ['', 'a\0b', 'x'.repeat(64 * 1024 + 1)]) {
    await assert.rejects(appendFix(workspace, jobs, jobOf(), { fix: 1, content, stage: stage() }), isCode('invalid_content'));
  }
  assert.equal(await jobs.readLegacyFixIndex('app', 'T-1'), undefined);
  assert.equal(await taskOf(workspace), BASE);
  // Exactly 64 KiB is taken.
  assert.equal((await appendFix(workspace, jobs, jobOf(), { fix: 1, content: 'x'.repeat(64 * 1024), stage: stage() })).visibility, 'full');
});

test('a long history stays within the Task cap: the latest Fix whole, the earlier ones as pointers, every Fix saved whole', async () => {
  const { workspace, jobs } = await setup('long');
  const body = (n: number): string => `${String(n).repeat(59_999)}`;
  let last;
  for (let n = 1; n <= 6; n += 1) {
    last = await appendFix(workspace, jobs, jobOf({ iteration: n, ...(n > 1 ? { last_applied_fix: { n: n - 1, visibility: 'full' as const } } : {}) }), { fix: n, content: body(n), stage: stage() });
    assert.ok(Buffer.byteLength(last.text) <= MAX_TASK_BYTES);
    assert.equal(last.visibility, 'full');
  }
  // The six Fixes together are over the old cap; the Task holds five pointers and Fix 6.
  assert.ok(6 * 60_000 > MAX_TASK_BYTES);
  assert.equal(last!.text.match(/^## Fix \d+ \(full text: /gmu)?.length, 5);
  for (let n = 1; n <= 6; n += 1) {
    assert.equal(await jobs.readFix('app', 'T-1', { kind: 'iteration', n }), `## Fix ${n}\n\n${body(n)}\n`);
  }
});

test('a Fix that does not fit beside a large base is cut at a complete line with a footer, or left out with the base alone', async () => {
  const filler = (bytes: number): string => `${'a'.repeat(99)}\n`.repeat(Math.floor(bytes / 100));
  const content = Array.from({ length: 300 }, (_, index) => `line ${index} ${'b'.repeat(90)}`).join('\n');
  const cut = await setup('cut', `${BASE}${filler(MAX_TASK_BYTES - 10_000)}`);
  const result = await appendFix(cut.workspace, cut.jobs, jobOf(), { fix: 1, content, stage: stage() });
  assert.equal(result.visibility, 'cut');
  assert.ok(Buffer.byteLength(result.text) <= MAX_TASK_BYTES);
  assert.match(result.text, new RegExp(`\\n\\nFull Fix: iterations/001/fix\\.md in job ${RUN.replace(/\./gu, '\\.')}\\n$`, 'u'));
  const shown = result.text.slice(result.text.indexOf('## Fix 1\n'), result.text.lastIndexOf('\n\nFull Fix:') + 1);
  assert.ok(result.fullFix.startsWith(shown) && shown.endsWith('\n') && shown.length < result.fullFix.length);
  assert.equal(await cut.jobs.readFix('app', 'T-1', { kind: 'iteration', n: 1 }), `## Fix 1\n\n${content}\n`);

  // 40 bytes left: less than the heading with the footer.
  const base = `${BASE}${'a'.repeat(MAX_TASK_BYTES - Buffer.byteLength(BASE) - 41)}\n`;
  const omitted = await setup('omitted', base);
  const none = await appendFix(omitted.workspace, omitted.jobs, jobOf(), { fix: 1, content, stage: stage() });
  assert.deepEqual([none.text, none.visibility], [base, 'omitted']);
  assert.equal(await taskOf(omitted.workspace), base);
});

test('renderFixTask: all when it fits to the byte, oldest pointers dropped, the reservation the smaller of the Fix and its heading with the footer', () => {
  const base = 'B\n';
  const pointers = ['## Fix 1 (full text: iterations/001/fix.md in job R)', '## Fix 2 (full text: iterations/002/fix.md in job R)'];
  const full = '## Fix 3\n\nbody\n';
  const all = [base, ...pointers, full].join('\n\n');
  assert.deepEqual(renderFixTask(base, pointers, full, 'Full Fix: iterations/003/fix.md in job R', Buffer.byteLength(all)), { text: all, visibility: 'full' });
  // One byte less: the oldest pointer goes, the Fix stays whole.
  assert.deepEqual(renderFixTask(base, pointers, full, 'Full Fix: iterations/003/fix.md in job R', Buffer.byteLength(all) - 1), { text: [base, pointers[1], full].join('\n\n'), visibility: 'full' });
  // A tiny Fix with a long footer reserves the Fix itself: dropped pointers make room for it whole.
  const tiny = renderFixTask(base, pointers, full, `Full Fix: iterations/003/fix.md in job ${'R'.repeat(500)}`, Buffer.byteLength(`${base}\n\n${full}`));
  assert.deepEqual(tiny, { text: `${base}\n\n${full}`, visibility: 'full' });
  // Without room for the reservation even with no pointer: the base alone.
  assert.deepEqual(renderFixTask(base, pointers, full, 'Full Fix: x', Buffer.byteLength(base) + 3), { text: base, visibility: 'omitted' });
});

test('renderFixTask cuts at the longest complete line outside fences; an overlong multibyte line goes whole', () => {
  const footer = 'Full Fix: iterations/001/fix.md in job R';
  const after = (section: string): string => `B\n\n\n${section}`;
  const head = '## Fix 1\n\nshort\n';
  const wide = `${'é'.repeat(100)}\n`;
  const full = `${head}${wide}after\n`;
  // Room for the heading, "short" and the footer, and half the wide line.
  const max = Buffer.byteLength(after(`${head}\n${footer}\n`)) + 100;
  const cut = renderFixTask('B\n', [], full, footer, max);
  assert.deepEqual(cut, { text: after(`${head}\n${footer}\n`), visibility: 'cut' });
  // A fence the room would end inside is left out with what follows it.
  const fenced = `## Fix 1\n\nbefore\n~~~\ncode one\n${'code two\n'.repeat(20)}~~~\nafter fence\n`;
  const room = Buffer.byteLength(after(`## Fix 1\n\nbefore\n~~~\ncode one\n\n${footer}\n`));
  assert.deepEqual(renderFixTask('B\n', [], fenced, footer, room), { text: after(`## Fix 1\n\nbefore\n\n${footer}\n`), visibility: 'cut' });
  // Only the heading fits: heading and footer.
  const bare = renderFixTask('B\n', [], full, footer, Buffer.byteLength(after(`## Fix 1\n\n${footer}\n`)));
  assert.deepEqual(bare, { text: after(`## Fix 1\n\n${footer}\n`), visibility: 'cut' });
});

test('markdownLines: backtick and tilde fences close only on their own kind and length', () => {
  const text = '~~~\n```\n## Fix 1\n~~~\n## Fix 2\n````js\n```\n## Fix 3\n````\n## Fix 4 tail';
  assert.deepEqual(fixHeadings(text).map((head) => head.n), [2, 4]);
  assert.deepEqual(markdownLines('```\nx').map((line) => line.closed), [false, false]);
  // An unsafe or zero number is no Fix heading.
  assert.deepEqual(fixHeadings('## Fix 0\n## Fix 99999999999999999999\n## Fix 9007199254740991').map((head) => head.n), [9007199254740991]);
});

test('parseFixPath takes only the paths fixPath gives', () => {
  assert.deepEqual(parseFixPath('iterations/001/fix.md'), { kind: 'iteration', n: 1 });
  assert.deepEqual(parseFixPath('iterations/1000/fix.md'), { kind: 'iteration', n: 1000 });
  assert.deepEqual(parseFixPath('legacy-fixes/012-fix-3.md'), { kind: 'legacy', ordinal: 12, n: 3 });
  for (const path of ['iterations/1/fix.md', 'iterations/0001/fix.md', '../iterations/001/fix.md', 'legacy-fixes/001-fix-0.md', 'legacy-fixes/000-fix-1.md', 'iterations/001/fix.md\n', 'iterations/001/report.md']) {
    assert.equal(parseFixPath(path), undefined, path);
  }
});

test('the Fix files refuse a link or a non-plain entry at every component', async () => {
  for (const layout of ['iterations', 'iterations/001', 'iterations/001/fix.md', 'legacy-fixes']) {
    const jobs = new JobStore(join(temp, `links-${layout.replace(/\//gu, '-')}`));
    const dir = jobs.dir('app', 'T-1');
    const elsewhere = join(temp, `elsewhere-${layout.replace(/\//gu, '-')}`);
    await mkdir(join(elsewhere, '001'), { recursive: true });
    await writeFile(join(elsewhere, 'fix.md'), 'outside');
    await mkdir(join(dir, layout, '..'), { recursive: true });
    await symlink(layout.endsWith('.md') ? join(elsewhere, 'fix.md') : elsewhere, join(dir, layout));
    const address = layout === 'legacy-fixes' ? { kind: 'legacy' as const, ordinal: 1, n: 1 } : { kind: 'iteration' as const, n: 1 };
    await assert.rejects(jobs.readFix('app', 'T-1', address), isCode('forbidden_path'), layout);
    await assert.rejects(jobs.writeFix('app', 'T-1', address, 'x'), isCode('forbidden_path'), layout);
    assert.equal(await readFile(join(elsewhere, 'fix.md'), 'utf8'), 'outside');
  }
  // A missing file reads as undefined; an invalid staged file is job_invalid.
  const jobs = new JobStore(join(temp, 'links-plain'));
  assert.equal(await jobs.readFix('app', 'T-1', { kind: 'iteration', n: 1 }), undefined);
  assert.equal(await jobs.readFixLedger('app', 'T-1', 1), undefined);
  await mkdir(join(jobs.dir('app', 'T-1'), 'iterations', '001'), { recursive: true });
  await writeFile(join(jobs.dir('app', 'T-1'), 'iterations', '001', 'fix-ledger.json'), '{"ledger":null}');
  await assert.rejects(jobs.readFixLedger('app', 'T-1', 1), isCode('job_invalid'));
});
