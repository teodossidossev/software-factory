// npm run build, scripts/build.mjs run on temporary package trees with the checkout's TypeScript:
// it compiles into dist.next/, joins the sf program there when the tree has one, and swaps it in for
// dist/ only when both tsc runs and the join passed, so a failed build keeps the working dist/, and
// it heals what an interrupted build left behind.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The tests run from dist/test; the script is that of the checkout.
const SCRIPT = fileURLToPath(new URL('../../scripts/build.mjs', import.meta.url));
const TSC = fileURLToPath(new URL('../../node_modules/typescript/bin/tsc', import.meta.url));

const OPTIONS = { target: 'es2023', module: 'nodenext', strict: true, types: [], skipLibCheck: true };
const PACKAGE: Record<string, string> = {
  'tsconfig.json': JSON.stringify({ compilerOptions: { ...OPTIONS, rootDir: '.', outDir: 'dist' }, include: ['src'] }),
  'tsconfig.web.json': JSON.stringify({ compilerOptions: { ...OPTIONS, module: 'preserve', rootDir: 'web', outDir: 'dist/web' }, include: ['web'] }),
  'src/main.ts': 'export const answer: number = 42;\n',
  'web/page.ts': 'export const title: string = "page";\n',
};
const OLD_DIST: Record<string, string> = { 'dist/src/main.js': 'old main\n', 'dist/src/deleted.js': 'old only\n', 'dist/web/page.js': 'old page\n' };
const TYPE_ERROR = { 'src/main.ts': 'export const answer: number = "not a number";\n' };
// A program to join: an entry with one import at its start and one on demand.
const CLI_MAIN: Record<string, string> = {
  'package.json': '{ "type": "module" }\n',
  'src/cli-main.ts': "import { answer } from './main.js';\nexport const doubled: number = answer * 2;\nexport const later = async (): Promise<string> => (await import('./later.js')).word;\n",
  'src/later.ts': "export const word: string = 'later';\n",
};

type Run ={ code: number | null; output: string };

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
}

// Every file under dir, as a map of its path relative to dir to its content.
async function snapshot(dir: string): Promise<Record<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files: Record<string, string> = {};
  for (const entry of entries.filter((item) => item.isFile())) {
    const path = join(entry.parentPath, entry.name);
    files[relative(dir, path).split('\\').join('/')] = await readFile(path, 'utf8');
  }
  return files;
}

function buildWith(script: string, root: string, ...args: string[]): Run {
  const result = spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

const build = (root: string, ...args: string[]): Run => buildWith(SCRIPT, root, ...args);

async function withPackage(files: Record<string, string>, body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sf-build-'));
  try {
    await write(root, { ...PACKAGE, ...files });
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function assertNoLeftovers(root: string): void {
  assert.equal(existsSync(join(root, 'dist.next')), false, 'dist.next/ is left');
  assert.equal(existsSync(join(root, 'dist.prev')), false, 'dist.prev/ is left');
}

async function assertNewDist(root: string): Promise<void> {
  const dist = await snapshot(join(root, 'dist'));
  assert.deepEqual(Object.keys(dist).sort(), ['src/main.js', 'web/page.js']);
  assert.match(dist['src/main.js'] ?? '', /answer = 42/);
  assert.match(dist['web/page.js'] ?? '', /title = "page"/);
}

test('build: a passing build replaces dist/ with only the current output and leaves no dist.next/ or dist.prev/', async () => {
  await withPackage(OLD_DIST, async (root) => {
    const run = build(root);
    assert.equal(run.code, 0, run.output);
    await assertNewDist(root);
    assertNoLeftovers(root);
  });
});

test('build: a passing build without a dist/ creates it', async () => {
  await withPackage({}, async (root) => {
    const run = build(root);
    assert.equal(run.code, 0, run.output);
    await assertNewDist(root);
    assertNoLeftovers(root);
  });
});

test("build: a type error exits non-zero with tsc's output and keeps the old dist/ byte for byte", async () => {
  await withPackage({ ...OLD_DIST, ...TYPE_ERROR }, async (root) => {
    const before = await snapshot(join(root, 'dist'));
    const run = build(root);
    assert.notEqual(run.code, 0);
    assert.match(run.output, /src\/main\.ts/);
    assert.deepEqual(await snapshot(join(root, 'dist')), before);
    assertNoLeftovers(root);
  });
});

test('build: a type error in web/ keeps the old dist/ too', async () => {
  await withPackage({ ...OLD_DIST, 'web/page.ts': 'export const title: string = 1;\n' }, async (root) => {
    const before = await snapshot(join(root, 'dist'));
    const run = build(root);
    assert.notEqual(run.code, 0);
    assert.deepEqual(await snapshot(join(root, 'dist')), before);
    assertNoLeftovers(root);
  });
});

test('build: with dist/, dist.prev/ and dist.next/ all present the new output lands in dist/ and neither leftover stays', async () => {
  const leftovers = { 'dist.prev/src/main.js': 'prev\n', 'dist.next/src/stale.js': 'next\n' };
  await withPackage({ ...OLD_DIST, ...leftovers }, async (root) => {
    const run = build(root);
    assert.equal(run.code, 0, run.output);
    await assertNewDist(root);
    assertNoLeftovers(root);
  });
});

test('build: with dist/ missing and a dist.prev/ left, a failing build brings dist.prev/ back as dist/ and exits non-zero', async () => {
  const prev = { 'dist.prev/src/main.js': 'prev main\n', 'dist.prev/web/page.js': 'prev page\n' };
  await withPackage({ ...prev, 'dist.next/src/stale.js': 'next\n', ...TYPE_ERROR }, async (root) => {
    const run = build(root);
    assert.notEqual(run.code, 0);
    assert.deepEqual(await snapshot(join(root, 'dist')), { 'src/main.js': 'prev main\n', 'web/page.js': 'prev page\n' });
    assertNoLeftovers(root);
  });
});

test('build: a tree with a src/cli-main.ts gets the joined entry beside the modules, and the joined entry runs without them', async () => {
  await withPackage({ ...OLD_DIST, ...CLI_MAIN }, async (root) => {
    const run = build(root);
    assert.equal(run.code, 0, run.output);
    const dist = await snapshot(join(root, 'dist'));
    const parts = Object.keys(dist).filter((path) => /^src\/bundle-[^/]+\.js$/.test(path));
    assert.ok(parts.length > 0, 'the module imported on demand is in no part of its own');
    assert.deepEqual(Object.keys(dist).filter((path) => !parts.includes(path)).sort(), ['src/cli-main.bundle.js', 'src/cli-main.js', 'src/later.js', 'src/main.js', 'web/page.js']);
    assertNoLeftovers(root);
    for (const module of ['cli-main.js', 'later.js', 'main.js']) {
      await rm(join(root, 'dist', 'src', module));
    }
    const joined = await import(pathToFileURL(join(root, 'dist', 'src', 'cli-main.bundle.js')).href) as { doubled: number; later: () => Promise<string> };
    assert.equal(joined.doubled, 84);
    assert.equal(await joined.later(), 'later');
  });
});

test('build: a program that cannot be joined (an import of a package that does not exist) fails the build and keeps the old dist/', async () => {
  const missing = "// @ts-expect-error: no such package\nimport 'sf-no-such-package';\nexport {};\n";
  await withPackage({ ...OLD_DIST, ...CLI_MAIN, 'src/cli-main.ts': missing }, async (root) => {
    const before = await snapshot(join(root, 'dist'));
    const run = build(root);
    assert.equal(run.code, 1, run.output);
    assert.match(run.output, /sf-no-such-package/);
    assert.deepEqual(await snapshot(join(root, 'dist')), before);
    assertNoLeftovers(root);
  });
});

test('build: where esbuild is not installed, a program to join fails the build, naming esbuild and npm ci, and keeps the old dist/; a tree with nothing to join builds', async () => {
  const elsewhere = await mkdtemp(join(tmpdir(), 'sf-build-script-'));
  try {
    const script = join(elsewhere, 'scripts', 'build.mjs');
    await mkdir(dirname(script));
    await copyFile(SCRIPT, script);
    await withPackage({ ...OLD_DIST, ...CLI_MAIN }, async (root) => {
      const before = await snapshot(join(root, 'dist'));
      const run = buildWith(script, root, '--tsc', TSC);
      assert.equal(run.code, 1, run.output);
      assert.match(run.output, /esbuild.*npm ci/);
      assert.deepEqual(await snapshot(join(root, 'dist')), before);
      assertNoLeftovers(root);
    });
    await withPackage(OLD_DIST, async (root) => {
      const run = buildWith(script, root, '--tsc', TSC);
      assert.equal(run.code, 0, run.output);
      await assertNewDist(root);
    });
  } finally {
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test('build: an unknown argument or a flag without its value exits 2 and touches nothing', async () => {
  await withPackage(OLD_DIST, async (root) => {
    const before = await snapshot(join(root, 'dist'));
    const unknown = build(root, '--bogus');
    assert.equal(unknown.code, 2);
    assert.match(unknown.output, /unknown argument --bogus/);
    const missing = build(root, '--tsc');
    assert.equal(missing.code, 2);
    assert.match(missing.output, /--tsc needs a value/);
    assert.deepEqual(await snapshot(join(root, 'dist')), before);
  });
});

test('build: --tsc names the tsc to run, and a tsc that cannot run fails the build and keeps dist/', async () => {
  await withPackage(OLD_DIST, async (root) => {
    const before = await snapshot(join(root, 'dist'));
    const run = build(root, '--tsc', join(root, 'no-such-tsc'));
    assert.notEqual(run.code, 0);
    assert.deepEqual(await snapshot(join(root, 'dist')), before);
    assertNoLeftovers(root);
  });
});
