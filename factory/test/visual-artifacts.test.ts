// The paired screenshots' report as the factory takes it (src/visual-artifacts.ts) and its
// publication (src/result-evidence.ts recordVisualResult): the strict visual.json, the exit code
// against it, the PNGs read through their descriptors (links, hard links, folders, FIFOs and paths
// that are not flat refused), checked (signature, IHDR, dimensions) and bounded (cases, sizes, the
// input and retention budgets), the ids and labels redacted with withheld ones kept unique; the
// published sidecar read back by parseResult (readVisual), role and evidence mismatches refused, and
// a publication that fails taking its folder back.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { collectOwnFiles, MAX_OWN_FILE_BYTES, ownFilesLine, publishOwnFiles, reopenFolders, stageOwnFiles } from '../src/own-files.js';
import { Redactor } from '../src/redact.js';
import { recordVisualResult } from '../src/result-evidence.js';
import { commandClassic, resultPath } from '../src/review-result-store.js';
import { parseResult } from '../src/review-results.js';
import { collectVisualArtifacts, MAX_VISUAL_CASES, pngSize, redactNames, VISUAL_LIMITS, VISUAL_REPORT, type VisualCollection } from '../src/visual-artifacts.js';
import { VISUAL_REASONS } from '../src/visual-result.js';

const SECRET = 'fake-secret-value-0123456789';
const HOME = '/home/someone';
const scrub = new Redactor({ cwd: '/wt/T-1', env: { ANTHROPIC_FAKE_SECRET: SECRET }, home: HOME });
const PROFILE = 'a'.repeat(64);

let root: string;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'sf-visual-artifacts-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

let counter = 0;
async function folder(): Promise<string> {
  counter += 1;
  const dir = join(root, `run-${counter}`);
  await mkdir(dir);
  return dir;
}

// A minimal PNG head: the signature, an IHDR chunk of the size, its CRC (not checked), then padding.
function png(width: number, height: number, pad = 16): Buffer {
  const head = Buffer.alloc(8 + 8 + 13 + 4);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.alloc(pad, 7)]);
}

type Case = Record<string, unknown>;
const equal = (id: string, n: number): Case => ({ id, label: `Page ${id}`, status: 'equal', base: `b${n}.png`, change: `c${n}.png` });
const different = (id: string, n: number): Case => ({ id, label: `Page ${id}`, status: 'different', base: `b${n}.png`, change: `c${n}.png`, diff: `d${n}.png` });
const failedCase = (id: string, extra: Case = {}): Case => ({ id, label: `Page ${id}`, status: 'failed', side: 'change', reason: 'capture_failed', ...extra });

async function capture(dir: string, cases: Case[], files: Record<string, Buffer> = {}, report: unknown = { schema_version: 1, profile_sha256: PROFILE, cases }): Promise<void> {
  await writeFile(join(dir, VISUAL_REPORT), typeof report === 'string' ? report : JSON.stringify(report));
  for (const entry of cases) {
    for (const role of ['base', 'change', 'diff', 'failure']) {
      const name = entry[role];
      if (typeof name === 'string' && files[name] === undefined && !name.includes('/')) {
        await writeFile(join(dir, name), png(4, 3));
      }
    }
  }
  for (const [name, bytes] of Object.entries(files)) {
    await writeFile(join(dir, name), bytes);
  }
}

const collect = (dir: string, exitCode: number | null, redactor: Redactor | undefined = scrub, limits = VISUAL_LIMITS): Promise<VisualCollection> => collectVisualArtifacts({ dir, exitCode, redactor }, limits);

test('a complete capture keeps every pair and diff, by role', async () => {
  const dir = await folder();
  await capture(dir, [equal('home', 1), different('board', 2)]);
  const got = await collect(dir, 1);
  assert.equal(got.complete, true);
  assert.equal(got.reason, null);
  assert.equal(got.profile_sha256, PROFILE);
  assert.deepEqual(got.cases!.map((entry) => [entry.index, entry.id, entry.label, entry.status, Object.keys(entry.pngs).join(',')]), [[1, 'home', 'Page home', 'equal', 'base,change'], [2, 'board', 'Page board', 'different', 'base,change,diff']]);
  assert.deepEqual(got.omissions, []);
  const all = await collect(await (async () => {
    const other = await folder();
    await capture(other, [equal('home', 1)]);
    return other;
  })(), 0);
  assert.equal(all.complete, true);
});

test('the exit code must agree with the report', async () => {
  const dir = await folder();
  await capture(dir, [equal('home', 1), different('board', 2)]);
  for (const exit of [0, 2, 3, null]) {
    const got = await collect(dir, exit);
    assert.equal(got.complete, false, `exit ${String(exit)}`);
    assert.equal(got.reason, VISUAL_REASONS.incomplete);
    assert.equal(got.cases!.length, 2, 'the valid cases stay');
  }
  const partial = await folder();
  await capture(partial, [equal('home', 1), failedCase('board', { failure: 'f2.png' })], { 'f2.png': png(2, 2) });
  const got = await collect(partial, 2);
  assert.equal(got.complete, false);
  assert.deepEqual(Object.keys(got.cases![0]!.pngs), ['base', 'change'], 'a partial capture keeps its valid pairs');
  assert.deepEqual(Object.keys(got.cases![1]!.pngs), ['failure']);
  assert.equal(got.cases![1]!.side, 'change');
  assert.equal(got.cases![1]!.reason, 'capture_failed');
  assert.equal((await collect(partial, 1)).complete, false);
  assert.equal((await collect(partial, 0)).complete, false);
});

test('a missing or broken report has no cases', async () => {
  assert.deepEqual(await collect(await folder(), 0), { complete: false, profile_sha256: null, cases: null, reason: VISUAL_REASONS.incomplete, omissions: [] });
  const broken: unknown[] = [
    'not json', [], { schema_version: 2, profile_sha256: PROFILE, cases: [equal('a', 1)] }, { schema_version: 1, profile_sha256: 'A'.repeat(64), cases: [equal('a', 1)] },
    { schema_version: 1, profile_sha256: PROFILE, cases: [] }, { schema_version: 1, profile_sha256: PROFILE, cases: [equal('a', 1)], extra: true },
    { schema_version: 1, profile_sha256: PROFILE, cases: [{ ...equal('a', 1), diff: 'd1.png' }] }, { schema_version: 1, profile_sha256: PROFILE, cases: [{ ...different('a', 1), diff: undefined }] },
    { schema_version: 1, profile_sha256: PROFILE, cases: [equal('a', 1), equal('a', 2)] }, { schema_version: 1, profile_sha256: PROFILE, cases: [equal('a b', 1)] },
    { schema_version: 1, profile_sha256: PROFILE, cases: [{ ...equal('a', 1), label: 3 }] }, { schema_version: 1, profile_sha256: PROFILE, cases: [failedCase('a', { reason: 'artifact_invalid' })] },
    { schema_version: 1, profile_sha256: PROFILE, cases: [failedCase('a', { side: 'left' })] }, { schema_version: 1, profile_sha256: PROFILE, cases: [failedCase('a', { base: 'b1.png' })] },
    { schema_version: 1, profile_sha256: PROFILE, cases: Array.from({ length: MAX_VISUAL_CASES + 1 }, (_, index) => equal(`c${index}`, index)) },
  ];
  for (const report of broken) {
    const dir = await folder();
    await capture(dir, [], {}, report);
    const got = await collect(dir, 0);
    assert.equal(got.cases, null, JSON.stringify(report).slice(0, 80));
    assert.equal(got.complete, false);
    assert.deepEqual(got.omissions, [{ kind: 'artifacts', reason: 'invalid' }]);
  }
  const fifty = await folder();
  await capture(fifty, Array.from({ length: MAX_VISUAL_CASES }, (_, index) => equal(`c${index}`, index)));
  assert.equal((await collect(fifty, 0)).cases!.length, MAX_VISUAL_CASES);
  const large = await folder();
  await writeFile(join(large, VISUAL_REPORT), Buffer.alloc(VISUAL_LIMITS.manifestBytes + 1, 32));
  assert.deepEqual((await collect(large, 0)).omissions, [{ kind: 'artifacts', reason: 'too large' }]);
  const linked = await folder();
  await writeFile(join(linked, 'real.json'), JSON.stringify({ schema_version: 1, profile_sha256: PROFILE, cases: [equal('a', 1)] }));
  await symlink(join(linked, 'real.json'), join(linked, VISUAL_REPORT));
  assert.deepEqual((await collect(linked, 0)).omissions, [{ kind: 'artifacts', reason: 'unsafe path' }]);
});

test('PNG sizes come from the first IHDR chunk', () => {
  assert.deepEqual(pngSize(png(5, 7)), { width: 5, height: 7 });
  assert.equal(pngSize(png(0, 7)), undefined);
  assert.equal(pngSize(png(5, 0)), undefined);
  assert.equal(pngSize(Buffer.from('not a png at all, really not at all')), undefined);
  const other = png(5, 7);
  other.write('IDAT', 12, 'latin1');
  assert.equal(pngSize(other), undefined);
  assert.equal(pngSize(png(5, 7).subarray(0, 20)), undefined);
});

test('invalid files fail their side; a diff error and mismatched dimensions fail both', async () => {
  const dir = await folder();
  await capture(dir, [different('a', 1), different('b', 2), different('c', 3), equal('d', 4), equal('e', 5), different('f', 6)], {
    'c1.png': Buffer.from('not a png, just text here, long enough for a header'), 'd2.png': png(4, 0), 'b4.png': png(5, 3), 'c5.png': png(4, 3, 0).subarray(0, 10), 'd6.png': png(9, 9),
  });
  await rm(join(dir, 'b3.png'));
  const got = await collect(dir, 1);
  assert.equal(got.complete, false);
  assert.deepEqual(got.cases!.map((entry) => [entry.status, entry.side, entry.reason, Object.keys(entry.pngs).length]), [
    ['failed', 'change', 'artifact_invalid', 0], ['failed', 'both', 'artifact_invalid', 0], ['failed', 'base', 'artifact_invalid', 0],
    ['failed', 'both', 'dimension_mismatch', 0], ['failed', 'change', 'artifact_invalid', 0], ['failed', 'both', 'dimension_mismatch', 0],
  ]);
  assert.equal(got.omissions.length, 4);
  assert.ok(got.omissions.every((entry) => entry.kind === 'screenshot' && entry.reason === 'invalid'));
});

test('unsafe files are refused: links, hard links, folders, FIFOs and paths that are not flat', async () => {
  const dir = await folder();
  const outside = join(root, 'outside.png');
  await writeFile(outside, png(4, 3));
  await capture(dir, [equal('a', 1), equal('b', 2), equal('c', 3), equal('d', 4), { ...equal('e', 5), base: '../outside.png' }, { ...equal('f', 6), base: '.hidden.png' }, { ...equal('g', 7), change: 'sub/c7.png' }]);
  await rm(join(dir, 'b1.png'));
  await symlink(outside, join(dir, 'b1.png'));
  await rm(join(dir, 'c2.png'));
  await link(outside, join(dir, 'c2.png'));
  await rm(join(dir, 'b3.png'));
  await mkdir(join(dir, 'b3.png'));
  await rm(join(dir, 'c4.png'));
  execFileSync('mkfifo', [join(dir, 'c4.png')]);
  await writeFile(join(dir, '.hidden.png'), png(4, 3));
  const got = await collect(dir, 0);
  assert.deepEqual(got.cases!.map((entry) => [entry.side, entry.reason]), [['base', 'artifact_invalid'], ['change', 'artifact_invalid'], ['base', 'artifact_invalid'], ['change', 'artifact_invalid'],
    ['base', 'artifact_invalid'], ['base', 'artifact_invalid'], ['change', 'artifact_invalid']]);
  assert.ok(got.omissions.every((entry) => entry.reason === 'unsafe path'));
  assert.equal(got.omissions.length, 7);
  assert.equal(got.complete, false);
});

test('the per-file bound and both budgets hold', async () => {
  const limits = { ...VISUAL_LIMITS, pngBytes: 200, inputBytes: 2000, keptBytes: 400 };
  const big = await folder();
  await capture(big, [equal('a', 1)], { 'b1.png': png(4, 3, 300) });
  const tooBig = await collect(big, 0, scrub, limits);
  assert.deepEqual([tooBig.cases![0]!.side, tooBig.omissions], ['base', [{ kind: 'screenshot', reason: 'too large' }]]);
  // Each pair is 2 x 49 bytes: the retention budget keeps four pairs, the fifth fails whole.
  const kept = await folder();
  await capture(kept, Array.from({ length: 5 }, (_, index) => equal(`c${index}`, index)));
  const retained = await collect(kept, 0, scrub, limits);
  assert.deepEqual(retained.cases!.map((entry) => entry.status), ['equal', 'equal', 'equal', 'equal', 'failed']);
  assert.equal(retained.cases![4]!.side, 'both');
  assert.equal(retained.omissions.length, 2);
  // The input budget counts every byte read, the report's too.
  const input = await folder();
  await capture(input, Array.from({ length: 12 }, (_, index) => equal(`c${index}`, index)));
  const read = await collect(input, 0, scrub, { ...limits, keptBytes: 1_000_000 });
  assert.ok(read.cases!.some((entry) => entry.status === 'failed'));
  assert.ok(read.omissions.every((entry) => entry.reason === 'too large'));
});

test('ids and labels are redacted, withheld ids kept unique', async () => {
  const names = redactNames([
    { index: 1, id: 'withheld-2', label: `Uses ${SECRET}` }, { index: 2, id: 'bad id', label: `Reads ${HOME}/.ssh/id_rsa` }, { index: 3, id: SECRET, label: 'Plain' },
    { index: 4, id: 'withheld-3', label: 'Four' },
  ], scrub);
  assert.deepEqual(names.map((entry) => entry.id), ['withheld-2', 'withheld-2-x', 'withheld-3-x', 'withheld-3']);
  assert.equal(names[0]!.label.includes(SECRET), false);
  assert.match(names[0]!.label, /\[redacted\]/);
  assert.equal(names[1]!.label, 'Case 2');
  assert.equal(names[2]!.label, 'Plain');
  assert.deepEqual(redactNames([{ index: 1, id: 'home', label: 'Home' }, { index: 2, id: 'withheld-1', label: 'Two' }], undefined).map((entry) => [entry.id, entry.label]),
    [['withheld-1', 'Case 1'], ['withheld-2', 'Case 2']]);
  const dir = await folder();
  await capture(dir, [equal('home', 1)]);
  const got = await collectVisualArtifacts({ dir, exitCode: 0, redactor: undefined });
  assert.deepEqual([got.cases![0]!.id, got.cases![0]!.label], ['withheld-1', 'Case 1']);
});

// A job store with one job folder, for the publication.
async function store(iteration = 1): Promise<{ jobs: JobStore; job: { workspace: string; ticket: string; iteration: number } }> {
  const state = await mkdtemp(join(root, 'state-'));
  const jobs = new JobStore(state);
  const job = { workspace: 'ws', ticket: 'T-1', iteration };
  await mkdir(jobs.dir('ws', 'T-1'), { recursive: true });
  return { jobs, job };
}

const ATTEMPT = '20261215T101010123Z-0a1b2c3d';
const STARTED = '2026-12-15T10:10:10.123Z';
const COMPARED = { target_commit: 'b'.repeat(40), change_tree: 'c'.repeat(40) };

test('a capture is published under its attempt and reads back as a visual result', async () => {
  const dir = await folder();
  await capture(dir, [equal('home', 1), different('board', 2), failedCase('menu', { failure: 'f3.png' })], { 'f3.png': png(2, 2) });
  const collection = await collect(dir, 2);
  const { jobs, job } = await store();
  const { result, sha256 } = await recordVisualResult(jobs, job, ATTEMPT, STARTED, COMPARED, collection);
  assert.equal(result.status, 'needs_human');
  assert.equal(result.reason, VISUAL_REASONS.incomplete);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.visual!.cases!.map((entry) => Object.keys(entry.files)), [['base', 'change'], ['base', 'change', 'diff'], ['failure']]);
  assert.equal(result.visual!.cases![1]!.files.diff, `evidence/visual/${ATTEMPT}/diff-2.png`);
  assert.deepEqual(result.evidence.map((entry) => [entry.path.split('/').at(-1), entry.note, entry.producer]),
    [['base-1.png', 'base', 'visual'], ['change-1.png', 'change', 'visual'], ['base-2.png', 'base', 'visual'], ['change-2.png', 'change', 'visual'], ['diff-2.png', 'diff', 'visual'], ['failure-3.png', 'failure', 'visual']]);
  const file = resultPath(commandClassic(jobs.dir('ws', 'T-1'), 'visual', 1), ATTEMPT);
  const bytes = await readFile(file);
  assert.equal(sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(parseResult(JSON.parse(bytes.toString('utf8'))), result);
  assert.deepEqual((await readdir(join(jobs.dir('ws', 'T-1'), 'evidence', 'visual', ATTEMPT))).sort(), ['base-1.png', 'base-2.png', 'change-1.png', 'change-2.png', 'diff-2.png', 'failure-3.png']);
  const complete = await folder();
  await capture(complete, [different('home', 1)]);
  const passed = await store();
  const pass = await recordVisualResult(passed.jobs, passed.job, ATTEMPT, STARTED, COMPARED, await collect(complete, 1));
  assert.equal(pass.result.status, 'pass');
  assert.equal(pass.result.reason, null);
});

test('a result without PNGs claims no folder', async () => {
  const { jobs, job } = await store();
  const { result } = await recordVisualResult(jobs, job, ATTEMPT, STARTED, { target_commit: null, change_tree: null }, { complete: false, profile_sha256: null, cases: null, reason: VISUAL_REASONS.unsaved, omissions: [] });
  assert.deepEqual([result.status, result.reason, result.visual, result.evidence], ['needs_human', VISUAL_REASONS.unsaved, { target_commit: null, change_tree: null, profile_sha256: null, cases: null }, []]);
  await assert.rejects(readdir(join(jobs.dir('ws', 'T-1'), 'evidence')), { code: 'ENOENT' });
});

test('the sidecar refuses role and evidence mismatches', async () => {
  const dir = await folder();
  await capture(dir, [different('home', 1)]);
  const { jobs, job } = await store();
  const { result } = await recordVisualResult(jobs, job, ATTEMPT, STARTED, COMPARED, await collect(dir, 1));
  const raw = JSON.parse(JSON.stringify(result)) as Record<string, any>;
  const broken: Array<(value: Record<string, any>) => void> = [
    (value) => { delete value.visual; },
    (value) => { value.evidence.pop(); },
    (value) => { value.evidence[0].note = 'change'; },
    (value) => { value.visual.cases[0].files.diff = `evidence/visual/${ATTEMPT}/diff-2.png`; },
    (value) => { delete value.visual.cases[0].files.diff; value.evidence.pop(); },
    (value) => { value.visual.cases[0].index = 2; },
    (value) => { value.visual.cases[0].status = 'equal'; },
    (value) => { value.visual.cases[0].id = 'not a slug'; },
    (value) => { value.visual.cases = []; },
    (value) => { value.visual.extra = 1; },
    (value) => { value.visual.profile_sha256 = 'x'; },
    (value) => { value.findings = [{ severity: 'nit', path: null, line: null, text: 'x', source: 'visual' }]; },
    (value) => { value.status = 'fail'; },
    (value) => { value.reason = 'x'; },
    (value) => { value.evidence[0].producer = 'e2e'; },
  ];
  for (const [index, change] of broken.entries()) {
    const copy = JSON.parse(JSON.stringify(raw)) as Record<string, any>;
    change(copy);
    assert.equal(parseResult(copy), undefined, `mismatch ${index}`);
  }
  const elsewhere = JSON.parse(JSON.stringify(raw)) as Record<string, any>;
  elsewhere.step = 'tests';
  elsewhere.evidence = [];
  assert.equal(parseResult(elsewhere)?.visual, undefined, 'another step leaves visual out');
});

test('a publication that fails takes back what it wrote, never what it does not own', async () => {
  const dir = await folder();
  await capture(dir, [equal('home', 1)]);
  const collection = await collect(dir, 0);
  const { jobs, job } = await store();
  const file = resultPath(commandClassic(jobs.dir('ws', 'T-1'), 'visual', 1), ATTEMPT);
  await writeFile(file, 'someone else\n');
  await assert.rejects(recordVisualResult(jobs, job, ATTEMPT, STARTED, COMPARED, collection), { code: 'EEXIST' });
  assert.deepEqual(await readdir(join(jobs.dir('ws', 'T-1'), 'evidence', 'visual')), [], 'the claimed folder went');
  assert.equal(await readFile(file, 'utf8'), 'someone else\n', 'the other file stays');
  // A taken folder is never claimed again under another id.
  await rm(file);
  await mkdir(join(jobs.dir('ws', 'T-1'), 'evidence', 'visual', ATTEMPT));
  await writeFile(join(jobs.dir('ws', 'T-1'), 'evidence', 'visual', ATTEMPT, 'keep.txt'), 'mine');
  await assert.rejects(recordVisualResult(jobs, job, ATTEMPT, STARTED, COMPARED, collection), { code: 'EEXIST' });
  assert.deepEqual(await readdir(join(jobs.dir('ws', 'T-1'), 'evidence', 'visual', ATTEMPT)), ['keep.txt']);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  // A linked evidence folder is not one of its own.
  const linked = await store();
  await mkdir(join(root, 'elsewhere'), { recursive: true });
  await symlink(join(root, 'elsewhere'), join(linked.jobs.dir('ws', 'T-1'), 'evidence'));
  await assert.rejects(recordVisualResult(linked.jobs, linked.job, ATTEMPT, STARTED, COMPARED, collection));
  assert.deepEqual(await readdir(join(root, 'elsewhere')), []);
});

// ---------- The files that a workflow's command leaves (src/own-files.ts) ----------

test('declared files reject missing paths, links, directories and sizes over either limit', async () => {
  const dir = await folder();
  const out = join(dir, 'out');
  await mkdir(join(out, 'art'), { recursive: true });
  const collectOne = (path: string) => collectOwnFiles(dir, [path]);
  assert.deepEqual(await collectOne('art/missing'), { error: 'It did not write art/missing.' });
  assert.deepEqual(await collectOne('lost/missing'), { error: 'It did not write lost/missing.' });

  await writeFile(join(out, 'art', 'one'), 'a');
  await writeFile(join(out, 'blocked'), 'a');
  await symlink('art', join(out, 'alias'));
  await symlink('art/one', join(out, 'sym'));
  await link(join(out, 'art', 'one'), join(out, 'hard'));
  for (const path of ['art', 'alias/one', 'blocked/one', 'sym', 'hard', 'art/one']) {
    assert.deepEqual(await collectOne(path), { error: `${path} is no plain file.` });
  }
  await writeFile(join(out, 'closed'), 'a', { mode: 0o000 });
  assert.deepEqual(await collectOne('closed'), { error: 'closed is no plain file.' });

  const paths = Array.from({ length: 6 }, (_, index) => String(index));
  for (const path of paths) {
    await writeFile(join(out, path), '');
    await truncate(join(out, path), MAX_OWN_FILE_BYTES);
  }
  const exactly = await collectOwnFiles(dir, paths.slice(0, 5));
  assert.ok('files' in exactly && exactly.files.every(({ bytes }) => bytes === MAX_OWN_FILE_BYTES));
  assert.deepEqual(await collectOwnFiles(dir, paths), { error: 'Its files are larger than 50 MB together.' });
  // The limit of one file comes before the limit of all, and the first file with a fault is told.
  await truncate(join(out, '5'), MAX_OWN_FILE_BYTES + 1);
  assert.deepEqual(await collectOwnFiles(dir, paths), { error: '5 is larger than 10 MB.' });
  assert.deepEqual(await collectOwnFiles(dir, ['lost', '5', 'sym']), { error: 'It did not write lost.' });
  assert.deepEqual(await collectOwnFiles(dir, ['sym', '5', 'lost']), { error: 'sym is no plain file.' });
});

test('a declared pipe is refused without opening it', async (t) => {
  const dir = await folder();
  const out = join(dir, 'out');
  await mkdir(out);
  try {
    execFileSync('mkfifo', [join(out, 'pipe')]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('The sandbox forbids mkfifo.');
    return;
  }
  assert.deepEqual(await collectOwnFiles(dir, ['pipe']), { error: 'pipe is no plain file.' });
});

test('a declared file that changes during its read is no plain file, and one that grows past the limit is too large', async () => {
  const dir = await folder();
  await mkdir(join(dir, 'out'));
  const path = join(dir, 'out', 'growing');
  await writeFile(path, 'x');
  const handle = await open(path);
  const prototype = Object.getPrototypeOf(handle) as { read: typeof handle.read; stat: (...args: unknown[]) => Promise<object> };
  const read = prototype.read;
  await handle.close();
  const during = async (size: number) => {
    let changed = false;
    prototype.read = async function (this: typeof handle, ...args: Parameters<typeof read>) {
      if (!changed) {
        changed = true;
        await truncate(path, size);
      }
      return Reflect.apply(read, this, args);
    } as typeof read;
    try {
      const got = await collectOwnFiles(dir, ['growing']);
      assert.equal(changed, true);
      return got;
    } finally {
      prototype.read = read;
    }
  };
  assert.deepEqual(await during(2), { error: 'growing is no plain file.' });
  assert.deepEqual(await during(MAX_OWN_FILE_BYTES + 1), { error: 'growing is larger than 10 MB.' });

  // A file system with coarse times reports the same ones before and after: the sizes still differ.
  const stat = prototype.stat;
  const times = ['mtimeMs', 'ctimeMs', 'mtimeNs', 'ctimeNs'] as const;
  const sameTimes = async (before: number, after: number) => {
    await truncate(path, before);
    let first: object | undefined;
    prototype.stat = async function (this: typeof handle, ...args: unknown[]) {
      const found = await Reflect.apply(stat, this, args);
      const told = first ??= found;
      return Object.assign(found, Object.fromEntries(times.map((name) => [name, Reflect.get(told, name) as unknown])));
    };
    try {
      return await during(after);
    } finally {
      prototype.stat = stat;
    }
  };
  assert.deepEqual(await sameTimes(1, 2), { error: 'growing is no plain file.' });
  assert.deepEqual(await sameTimes(2, 1), { error: 'growing is no plain file.' });
  assert.deepEqual(await sameTimes(1, MAX_OWN_FILE_BYTES + 1), { error: 'growing is larger than 10 MB.' });
  const unchanged = await sameTimes(3, 3);
  assert.ok('files' in unchanged && unchanged.files[0]!.bytes === 3);
});

test('a file in a folder that can be entered but not listed is read, when it is collected and when it is handed on', async () => {
  const [dir, job] = [await folder(), await folder()];
  const art = join(dir, 'out', 'art');
  await mkdir(art, { recursive: true });
  await writeFile(join(art, 'cover.png'), 'sky');
  await chmod(art, 0o100);
  const got = await collectOwnFiles(dir, ['art/cover.png']);
  assert.ok('files' in got, JSON.stringify(got));
  assert.equal(got.files[0]!.data.toString('utf8'), 'sky');
  assert.deepEqual(await collectOwnFiles(dir, ['art/lost.png']), { error: 'It did not write art/lost.png.' });

  const [saved] = await publishOwnFiles(job, 'one', got.files);
  await chmod(join(job, 'own-files-one', 'art'), 0o100);
  const { extraEnv } = await stageOwnFiles(await folder(), job, [{ step: 'route', folder: '.', session: 'one', files: [saved!] }], []);
  assert.equal(await readFile(join(extraEnv.SF_FILES!, 'route', 'art', 'cover.png'), 'utf8'), 'sky');
  // The folders of the tests are removed at the end, which needs their listing.
  await chmod(art, 0o700);
  await chmod(join(job, 'own-files-one', 'art'), 0o700);
});

test('a later command reads a copy of its own, which no change of the saved file reaches; the line of the files gives their sizes in B, KB and MB', async () => {
  const job = await folder();
  const kept = join(job, 'iterations', '000', 'own-files-one', 'art');
  await mkdir(kept, { recursive: true });
  await writeFile(join(kept, 'cover.png'), 'sky');
  const source = { step: 'route', folder: 'iterations/000', session: 'one', files: [{ path: 'art/cover.png', bytes: 3, sha256: createHash('sha256').update('sky').digest('hex') }] };
  const { extraEnv } = await stageOwnFiles(await folder(), job, [source], ['new/route.txt']);
  await writeFile(join(kept, 'cover.png'), 'sea');
  assert.equal(await readFile(join(extraEnv.SF_FILES!, 'route', 'art', 'cover.png'), 'utf8'), 'sky');
  assert.deepEqual(await readdir(extraEnv.SF_OUT!), ['new']);
  await assert.rejects(stageOwnFiles(await folder(), job, [source], []), { message: 'The file art/cover.png that the step route left is missing or was changed.' });

  const sizes = [0, 1023, 1024, 1536, 1024 * 1024, 1_468_006];
  assert.equal(ownFilesLine(sizes.map((bytes, index) => ({ path: `${index}`, bytes }))), 'Files: 0 (0 B), 1 (1023 B), 2 (1 KB), 3 (2 KB), 4 (1.0 MB), 5 (1.4 MB)');
});

test('closed folders are given back to their owner, and a link among them is neither followed nor changed', async () => {
  const [dir, outside] = [await folder(), await folder()];
  await mkdir(join(dir, 'a', 'b'), { recursive: true });
  await writeFile(join(dir, 'a', 'b', 'file'), 'x', { mode: 0o400 });
  await symlink(outside, join(dir, 'a', 'link'));
  await chmod(outside, 0o500);
  await chmod(join(dir, 'a', 'b'), 0o000);
  await chmod(join(dir, 'a'), 0o000);
  await assert.rejects(rm(dir, { recursive: true, force: true }), { code: 'EACCES' });
  await reopenFolders(dir);
  const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;
  assert.deepEqual([await mode(join(dir, 'a', 'b')), await mode(join(dir, 'a', 'b', 'file')), await mode(outside)], [0o700, 0o400, 0o500]);
  await rm(dir, { recursive: true, force: true });
  await assert.rejects(reopenFolders(join(dir, 'gone')), { code: 'ENOENT' });
});

test('a closed folder whose name is no UTF-8 is given back too, and so are the closed folders beside it', async () => {
  const dir = await folder();
  const inside = (...bytes: number[]): Buffer => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(bytes)]);
  // The two names that are no UTF-8 decode to the same text.
  const closed = [inside(0x61), inside(0x66, 0xff), inside(0x66, 0xfe), inside(0x7a)];
  for (const path of closed) {
    await mkdir(path);
    await writeFile(Buffer.concat([path, Buffer.from('/file')]), 'x');
    await chmod(path, 0o000);
  }
  await assert.rejects(rm(dir, { recursive: true, force: true }), { code: 'EACCES' });
  await reopenFolders(dir);
  for (const path of closed) {
    assert.equal((await stat(path)).mode & 0o777, 0o700, path.toString('latin1'));
  }
  await rm(dir, { recursive: true, force: true });
  await assert.rejects(stat(dir), { code: 'ENOENT' });
});
