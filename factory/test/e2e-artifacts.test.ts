// The e2e runner's reporter contract (src/e2e-artifacts.ts): the private artifact folder made and
// removed (folders the runner made unreadable too, never through a link); the collection of
// summary.txt, exclusions.json, screenshots.json and the PNGs it declares, each a regular file
// directly in the folder within its bound and the attempt's total, every other file left unread;
// one omission per file not kept with its fixed reason (traversal, links, FIFOs, malformed reports,
// bad or duplicate basenames, missing PNGs, invalid signatures, invalid UTF-8, both byte limits),
// the files valid on their own kept; and the sanitizing before storage: withholding and redaction
// of the summary, the labels and the exclusions, the bound again after redaction, the PNG bytes
// exactly as read.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  collectArtifacts, type E2eArtifacts, EXCLUSIONS_FILE, makeArtifactFolder, MAX_ARTIFACT_ENTRIES, MAX_ARTIFACT_TEXT_BYTES, MAX_ARTIFACT_TOTAL_BYTES, MAX_SCREENSHOT_BYTES,
  MAX_SPEC_CHARS, PNG_SIGNATURE, removeArtifactFolder, sanitizeArtifacts, SCREENSHOTS_FILE, SETUP_FAILED, SUMMARY_FILE,
} from '../src/e2e-artifacts.js';
import { Redactor } from '../src/redact.js';
import type { ResultOmission } from '../src/review-results.js';

const SECRET = 'fake-secret-value-0123456789';
const HOME = '/home/someone';
const scrub = new Redactor({ cwd: '/wt/T-1', env: { ANTHROPIC_FAKE_SECRET: SECRET }, home: HOME });

let root: string;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'sf-e2e-artifacts-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

let count = 0;
// A fresh artifact folder in a run directory of its own.
async function folder(): Promise<string> {
  count += 1;
  const dir = join(root, `run-${count}`);
  await mkdir(dir, { mode: 0o700 });
  const made = await makeArtifactFolder(dir);
  assert.ok(made !== undefined);
  return made;
}

// A PNG of size bytes: the signature, then pixels of fill.
const png = (size = 64, fill = 0x2a): Buffer => Buffer.concat([PNG_SIGNATURE, Buffer.alloc(size - PNG_SIGNATURE.length, fill)]);
const manifest = (entries: unknown): string => JSON.stringify(entries);
const omission = (kind: ResultOmission['kind'], reason: ResultOmission['reason']): ResultOmission => ({ kind, reason });

test('the artifact folder: a private 0700 child of the run directory, never one that exists; its removal takes what the runner left, unreadable folders too, and nothing through a link', { skip: process.getuid?.() === 0 ? 'root reads anything' : false }, async () => {
  const dir = join(root, 'setup');
  await mkdir(dir, { mode: 0o700 });
  const made = await makeArtifactFolder(dir);
  assert.equal(made, join(dir, 'artifacts'));
  assert.equal((await stat(made)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(made), []);
  // Made again: it exists, so no folder (the run goes on without it).
  assert.equal(await makeArtifactFolder(dir), undefined);
  // A run directory that takes no new folder.
  const locked = join(root, 'locked');
  await mkdir(locked, { mode: 0o500 });
  assert.equal(await makeArtifactFolder(locked), undefined);
  assert.deepEqual(SETUP_FAILED, { screenshots: [], omissions: [omission('artifacts', 'write failed')] });

  // The runner's leftovers: nested folders, one unreadable and one unsearchable, a FIFO, a link out.
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'keep.txt'), 'keep');
  await mkdir(join(made, 'a', 'b'), { recursive: true });
  await writeFile(join(made, 'a', 'b', 'video.mp4'), 'v');
  await chmod(join(made, 'a', 'b'), 0o000);
  await mkdir(join(made, 'c'));
  await writeFile(join(made, 'c', 'x'), 'x');
  await chmod(join(made, 'c'), 0o300);
  execFileSync('mkfifo', [join(made, 'pipe')]);
  await symlink(outside, join(made, 'out'));
  await chmod(made, 0o500);
  await removeArtifactFolder(made);
  assert.deepEqual(await readdir(dir), []);
  assert.deepEqual(await readdir(outside), ['keep.txt']);
  // Gone already: nothing to do.
  await removeArtifactFolder(made);
});

test('collection: an empty folder is no report and no omission; a full report is read whole, each PNG byte for byte by its position, and no other file is read', async () => {
  const empty = await folder();
  assert.deepEqual(await collectArtifacts(empty), { screenshots: [], omissions: [] });

  const dir = await folder();
  const first = png(200, 0x01);
  const second = png(300, 0xfe);
  await writeFile(join(dir, SUMMARY_FILE), '12 passing, 2 failing\n');
  await writeFile(join(dir, EXCLUSIONS_FILE), JSON.stringify(['flaky.cy.ts › waits', 'known.cy.ts']));
  await writeFile(join(dir, SCREENSHOTS_FILE), manifest([{ spec: 'login.cy.ts › shows an error', file: 'login-1.png' }, { spec: 'form.cy.ts', file: 'form_2.png' }]));
  await writeFile(join(dir, 'login-1.png'), first);
  await writeFile(join(dir, 'form_2.png'), second);
  // A FIFO a read would wait on forever: never opened, as no video or other file is.
  execFileSync('mkfifo', [join(dir, 'video.mp4')]);
  const collected = await collectArtifacts(dir);
  assert.deepEqual(collected, {
    summary: '12 passing, 2 failing\n', exclusions: ['flaky.cy.ts › waits', 'known.cy.ts'], omissions: [],
    screenshots: [{ index: 1, spec: 'login.cy.ts › shows an error', png: first }, { index: 2, spec: 'form.cy.ts', png: second }],
  });
});

test('collection: each file not kept is one omission with its fixed reason, and every file valid on its own is kept', async () => {
  const dir = await folder();
  const outside = join(root, 'outside-summary.txt');
  await writeFile(outside, 'outside the folder\n');
  await symlink(outside, join(dir, SUMMARY_FILE));
  await writeFile(join(dir, EXCLUSIONS_FILE), '["a", ');
  await writeFile(join(dir, 'ok.png'), png());
  await writeFile(join(dir, 'bad-signature.png'), Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]));
  await writeFile(join(dir, 'short.png'), PNG_SIGNATURE.subarray(0, 7));
  await symlink(join(dir, 'ok.png'), join(dir, 'linked.png'));
  await mkdir(join(dir, 'folder.png'));
  execFileSync('mkfifo', [join(dir, 'pipe.png')]);
  await writeFile(join(dir, `${'a'.repeat(64)}.png`), png());
  await writeFile(join(dir, `${'b'.repeat(65)}.png`), png());
  await writeFile(join(dir, 'last.png'), png(80, 0x07));
  const long = 'x'.repeat(MAX_SPEC_CHARS);
  await writeFile(join(dir, SCREENSHOTS_FILE), manifest([
    { spec: 's1', file: 'ok.png' },
    { spec: 's2', file: '../ok.png' },
    { spec: 's3', file: '/etc/passwd.png' },
    { spec: 's4', file: 'linked.png' },
    { spec: 's5', file: 'folder.png' },
    { spec: 's6', file: 'pipe.png' },
    { spec: 's7', file: 'missing.png' },
    { spec: 's8', file: 'bad-signature.png' },
    { spec: 's9', file: 'short.png' },
    { spec: 's10', file: 'ok.png' },
    { spec: 's11', file: '_lead.png' },
    { spec: 's12', file: 'name with space.png' },
    { spec: 's13', file: 'video.mp4' },
    { spec: 's14', file: `${'b'.repeat(65)}.png` },
    { spec: `${long}y`, file: 'last.png' },
    { spec: 3, file: 'last.png' },
    'not an object',
    { spec: long, file: `${'a'.repeat(64)}.png` },
    { spec: 'last', file: 'last.png' },
  ]));
  const collected = await collectArtifacts(dir);
  assert.deepEqual(collected.screenshots.map((shot) => [shot.index, shot.spec.length > 20 ? `${shot.spec.length} chars` : shot.spec]), [[1, 's1'], [18, `${MAX_SPEC_CHARS} chars`], [19, 'last']]);
  assert.deepEqual(collected.screenshots[2]!.png, png(80, 0x07));
  assert.equal('summary' in collected, false);
  assert.equal('exclusions' in collected, false);
  assert.deepEqual(collected.omissions, [
    omission('summary', 'unsafe path'), omission('exclusions', 'invalid'),
    omission('screenshot', 'unsafe path'), omission('screenshot', 'unsafe path'), omission('screenshot', 'unsafe path'), omission('screenshot', 'unsafe path'),
    omission('screenshot', 'unsafe path'), omission('screenshot', 'invalid'), omission('screenshot', 'invalid'), omission('screenshot', 'invalid'),
    omission('screenshot', 'invalid'), omission('screenshot', 'invalid'), omission('screenshot', 'invalid'), omission('screenshot', 'invalid'),
    omission('screenshot', 'invalid'), omission('screenshot', 'invalid'), omission('screenshot', 'invalid'), omission('screenshot', 'invalid'),
  ]);
});

test('collection: malformed reports, wrong shapes, more than 50 entries and invalid UTF-8 are invalid; exactly 50 entries are kept', async () => {
  const cases: Array<[Record<string, string | Buffer>, Partial<E2eArtifacts>]> = [
    [{ [SUMMARY_FILE]: Buffer.from([0x61, 0xff, 0x62]) }, { omissions: [omission('summary', 'invalid')] }],
    [{ [EXCLUSIONS_FILE]: Buffer.from([0x5b, 0xc3, 0x5d]) }, { omissions: [omission('exclusions', 'invalid')] }],
    [{ [EXCLUSIONS_FILE]: '{"spec": "a"}' }, { omissions: [omission('exclusions', 'invalid')] }],
    [{ [EXCLUSIONS_FILE]: '["a", 1]' }, { omissions: [omission('exclusions', 'invalid')] }],
    [{ [EXCLUSIONS_FILE]: JSON.stringify(['y'.repeat(MAX_SPEC_CHARS + 1)]) }, { omissions: [omission('exclusions', 'invalid')] }],
    [{ [EXCLUSIONS_FILE]: JSON.stringify(Array.from({ length: MAX_ARTIFACT_ENTRIES + 1 }, (_, n) => `s${n}`)) }, { omissions: [omission('exclusions', 'invalid')] }],
    [{ [EXCLUSIONS_FILE]: '[]' }, { exclusions: [], omissions: [] }],
    [{ [SCREENSHOTS_FILE]: 'not json' }, { omissions: [omission('screenshot', 'invalid')] }],
    [{ [SCREENSHOTS_FILE]: '{"spec": "a", "file": "a.png"}' }, { omissions: [omission('screenshot', 'invalid')] }],
    [{ [SCREENSHOTS_FILE]: Buffer.from([0x5b, 0xff, 0x5d]) }, { omissions: [omission('screenshot', 'invalid')] }],
    [{ [SCREENSHOTS_FILE]: manifest(Array.from({ length: MAX_ARTIFACT_ENTRIES + 1 }, (_, n) => ({ spec: `s${n}`, file: `f${n}.png` }))) }, { omissions: [omission('screenshot', 'invalid')] }],
    // A summary with a BOM and characters of every width.
    [{ [SUMMARY_FILE]: '﻿é ✓ 𝄞\n' }, { summary: 'é ✓ 𝄞\n', omissions: [] }],
  ];
  for (const [files, expected] of cases) {
    const dir = await folder();
    for (const [name, data] of Object.entries(files)) {
      await writeFile(join(dir, name), data);
    }
    assert.deepEqual(await collectArtifacts(dir), { screenshots: [], ...expected }, JSON.stringify(Object.keys(files)));
  }
  const full = await folder();
  const entries = Array.from({ length: MAX_ARTIFACT_ENTRIES }, (_, n) => ({ spec: `spec ${n}`, file: `shot-${n}.png` }));
  await writeFile(join(full, SCREENSHOTS_FILE), manifest(entries));
  await writeFile(join(full, EXCLUSIONS_FILE), JSON.stringify(entries.map((entry) => entry.spec)));
  for (const entry of entries) {
    await writeFile(join(full, entry.file), png());
  }
  const collected = await collectArtifacts(full);
  assert.deepEqual([collected.screenshots.length, collected.screenshots.at(-1)!.index, collected.exclusions?.length, collected.omissions], [MAX_ARTIFACT_ENTRIES, MAX_ARTIFACT_ENTRIES, MAX_ARTIFACT_ENTRIES, []]);
});

test('collection: a text file at its bound is kept and one byte past is too large; a PNG likewise; the attempt\'s 8 MiB counts the manifests, and a PNG past it is too large while a later one that fits is kept', async () => {
  const dir = await folder();
  await writeFile(join(dir, SUMMARY_FILE), 'a'.repeat(MAX_ARTIFACT_TEXT_BYTES));
  await writeFile(join(dir, EXCLUSIONS_FILE), `[${' '.repeat(MAX_ARTIFACT_TEXT_BYTES - 1)}]`.slice(0, MAX_ARTIFACT_TEXT_BYTES + 1));
  await writeFile(join(dir, 'exact.png'), png(MAX_SCREENSHOT_BYTES));
  await writeFile(join(dir, 'over.png'), png(MAX_SCREENSHOT_BYTES + 1));
  await writeFile(join(dir, SCREENSHOTS_FILE), manifest([{ spec: 'exact', file: 'exact.png' }, { spec: 'over', file: 'over.png' }]));
  const bounded = await collectArtifacts(dir);
  assert.equal(bounded.summary?.length, MAX_ARTIFACT_TEXT_BYTES);
  assert.deepEqual(bounded.screenshots.map((shot) => [shot.spec, shot.png.length]), [['exact', MAX_SCREENSHOT_BYTES]]);
  assert.deepEqual(bounded.omissions, [omission('exclusions', 'too large'), omission('screenshot', 'too large')]);

  // The total: a summary at its bound, the manifest, three PNGs at their bound, then one that no
  // longer fits, then a small one that does.
  const total = await folder();
  await writeFile(join(total, SUMMARY_FILE), 'b'.repeat(MAX_ARTIFACT_TEXT_BYTES));
  const big = ['p1.png', 'p2.png', 'p3.png', 'p4.png'];
  for (const name of big) {
    await writeFile(join(total, name), png(MAX_SCREENSHOT_BYTES));
  }
  const room = MAX_ARTIFACT_TOTAL_BYTES - MAX_ARTIFACT_TEXT_BYTES - 3 * MAX_SCREENSHOT_BYTES;
  const list = manifest([...big.map((file) => ({ spec: file, file })), { spec: 'small', file: 'small.png' }]);
  await writeFile(join(total, SCREENSHOTS_FILE), list);
  await writeFile(join(total, 'small.png'), png(room - Buffer.byteLength(list)));
  const collected = await collectArtifacts(total);
  assert.deepEqual(collected.screenshots.map((shot) => shot.spec), ['p1.png', 'p2.png', 'p3.png', 'small']);
  assert.deepEqual(collected.omissions, [omission('screenshot', 'too large')]);
  const read = MAX_ARTIFACT_TEXT_BYTES + Buffer.byteLength(list) + collected.screenshots.reduce((sum, shot) => sum + shot.png.length, 0);
  assert.equal(read, MAX_ARTIFACT_TOTAL_BYTES);
});

test('collection: a folder that is a link or gone is one artifacts omission, and nothing is read through it', async () => {
  const real = await folder();
  await writeFile(join(real, SUMMARY_FILE), 'not through a link\n');
  const linked = join(root, 'linked-artifacts');
  await symlink(real, linked);
  assert.deepEqual(await collectArtifacts(linked), { screenshots: [], omissions: [omission('artifacts', 'unsafe path')] });
  assert.deepEqual(await collectArtifacts(join(root, 'no-such-folder')), { screenshots: [], omissions: [omission('artifacts', 'unsafe path')] });
});

test('sanitizing: the summary, labels and exclusions cleaned and redacted, PNG bytes exactly as read; withheld text omitted (a label drops its screenshot, an exclusion the whole list); no redaction keeps none of them', () => {
  const pixels = png(128, 0x00);
  const artifacts: E2eArtifacts = {
    summary: `token ${SECRET}\n\u001b[31mred\u001b[0m\r\n`,
    screenshots: [{ index: 2, spec: `login › ${SECRET}`, png: pixels }, { index: 5, spec: `reads ${HOME}/.ssh/id_rsa`, png: png() }],
    exclusions: ['plain.cy.ts', `leak ${SECRET}`],
    omissions: [omission('screenshot', 'unsafe path')],
  };
  const kept = sanitizeArtifacts(artifacts, scrub);
  assert.deepEqual(kept, {
    summary: 'token [redacted]\nred\n', screenshots: [{ index: 2, label: 'login › [redacted]', png: pixels }], exclusions: ['plain.cy.ts', 'leak [redacted]'],
    omissions: [omission('screenshot', 'unsafe path'), omission('screenshot', 'output withheld')],
  });
  assert.equal(kept.screenshots[0]!.png, pixels);
  // The collected omissions are not changed in place.
  assert.deepEqual(artifacts.omissions, [omission('screenshot', 'unsafe path')]);

  const withheld = sanitizeArtifacts({ summary: `cat ${HOME}/.aws/credentials\n`, screenshots: [], exclusions: ['a', `${HOME}/.netrc`], omissions: [] }, scrub);
  assert.deepEqual(withheld, { screenshots: [], omissions: [omission('summary', 'output withheld'), omission('exclusions', 'output withheld')] });

  assert.deepEqual(sanitizeArtifacts(artifacts, undefined), {
    screenshots: [],
    omissions: [omission('screenshot', 'unsafe path'), omission('summary', 'redaction unavailable'), omission('screenshot', 'redaction unavailable'), omission('screenshot', 'redaction unavailable'), omission('exclusions', 'redaction unavailable')],
  });
  assert.deepEqual(sanitizeArtifacts({ screenshots: [], omissions: [] }, undefined), { screenshots: [], omissions: [] });
});

test('sanitizing: a summary past its bound after redaction is too large, never cut; what is kept stays within 8 MiB, a PNG past it too large', () => {
  const growing = { freeText: (text: string) => text.replace(/x/gu, 'xx'), withholds: () => false };
  const half = 'x'.repeat(MAX_ARTIFACT_TEXT_BYTES / 2);
  assert.deepEqual(sanitizeArtifacts({ summary: half, screenshots: [], omissions: [] }, growing), { summary: 'x'.repeat(MAX_ARTIFACT_TEXT_BYTES), screenshots: [], omissions: [] });
  assert.deepEqual(sanitizeArtifacts({ summary: `${half}x`, screenshots: [], omissions: [] }, growing), { screenshots: [], omissions: [omission('summary', 'too large')] });

  const shots = [1, 2, 3, 4].map((index) => ({ index, spec: `s${index}`, png: png(MAX_SCREENSHOT_BYTES) }));
  const kept = sanitizeArtifacts({ summary: 'y', screenshots: shots, omissions: [] }, scrub);
  assert.deepEqual([kept.summary, kept.screenshots.map((shot) => shot.index), kept.omissions], ['y', [1, 2, 3], [omission('screenshot', 'too large')]]);
  const without = sanitizeArtifacts({ screenshots: shots, omissions: [] }, scrub);
  assert.deepEqual([without.screenshots.map((shot) => shot.index), without.omissions], [[1, 2, 3, 4], []]);
});
