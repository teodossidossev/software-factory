// The start of sf (src/cli.ts): Node's compile cache is on in the install's dist/.compile-cache
// before the command's modules load, no start of a command loads the Claude SDK or the MCP
// packages, no child inherits a cache setting, and a cache that cannot be written changes nothing
// the user sees. The command starts from the joined program (cli-main.bundle.js), and from the
// modules without it or with a preload. Each test runs a copy of the built CLI (dist/src, package.json and a link to
// node_modules) in an environment of its own without cache settings (the test runner's
// NODE_COMPILE_CACHE stays out). Timing is not asserted. And the Task file's points at a job's
// start (sf serve, end to end): an omitted key or an allowed value starts, any other value is
// refused before a job exists, and the value frozen in job.json stays across Task edits and Resume.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JobStore } from '../src/jobs.js';
import { writeTask } from '../src/task-file.js';
import { call, newEnv, newRepo, refused, runCli, script, serve, stop, task, turnsStarted, waitFor } from './support/harness.js';
import { LONG } from './support/pause.js';

// The tests run from dist/test: the built sources are dist/src, the package two levels up.
const BUILT_SRC = fileURLToPath(new URL('../src/', import.meta.url));
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
// The packages no command start may load: they load in a turn, a session or sf serve's start.
const LAZY_PACKAGES = ['@anthropic-ai/claude-agent-sdk', '@modelcontextprotocol/server', '@modelcontextprotocol/node'];
const CACHE_SETTINGS = ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_OPTIONS'];
const RUN_MS = 60_000;

let temp: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-cli-start-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// A copy of the built CLI under root: dist/src, package.json and node_modules linked. Its CLI.
async function copyCli(root: string): Promise<string> {
  await mkdir(join(root, 'dist'), { recursive: true });
  await cp(BUILT_SRC, join(root, 'dist', 'src'), { recursive: true });
  await cp(join(PACKAGE_ROOT, 'package.json'), join(root, 'package.json'));
  await symlink(join(PACKAGE_ROOT, 'node_modules'), join(root, 'node_modules'));
  return join(root, 'dist', 'src', 'cli.js');
}

// An environment of its own: PATH (bin first), a home, the factory's folders and TMPDIR under
// root; no cache setting.
async function isolatedEnv(root: string, bin: string): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'home', '.config'),
    SF_CONFIG_DIR: join(root, 'config'), SF_STATE_DIR: join(root, 'state'), TMPDIR: join(root, 'tmp'),
  };
  for (const dir of [bin, env.HOME!, env.TMPDIR!]) {
    await mkdir(dir, { recursive: true });
  }
  return env;
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(nodeArgs: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: RUN_MS });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('error', reject);
    child.once('close', (status, signal) => (signal === null ? resolve({ status, stdout, stderr }) : reject(new Error(`ended by ${signal}: ${stderr}`))));
  });
}

test('sf service status: the cache is on in the copy\'s dist/.compile-cache before cli-main.js loads, no SDK or MCP package resolves, and systemctl gets no cache setting', async () => {
  const root = join(temp, 'status');
  const cli = await copyCli(root);
  const bin = join(root, 'bin');
  const env = await isolatedEnv(root, bin);
  // The fake systemctl logs its environment and answers show-environment; no unit is installed.
  const envLog = join(root, 'systemctl-env');
  await writeFile(join(bin, 'systemctl'), `#!/bin/sh\nenv > '${envLog}'\nexit 0\n`, { mode: 0o755 });
  // The preload: the cache directory when cli-main.js resolves, and each resolution of a lazy package.
  const seenFile = join(root, 'seen.json');
  const hook = join(root, 'hook.mjs');
  await writeFile(hook, [
    "import { getCompileCacheDir, registerHooks } from 'node:module';",
    "import { writeFileSync } from 'node:fs';",
    `const packages = ${JSON.stringify(LAZY_PACKAGES)};`,
    'const seen = { cacheAtMain: null, mainResolved: false, lazy: [] };',
    'registerHooks({ resolve(specifier, context, next) {',
    '  const resolved = next(specifier, context);',
    "  if (resolved.url.endsWith('/dist/src/cli-main.js')) { seen.mainResolved = true; seen.cacheAtMain = getCompileCacheDir() ?? null; }",
    "  if (packages.some((name) => specifier === name || specifier.startsWith(`${name}/`) || resolved.url.includes(`/node_modules/${name}/`))) seen.lazy.push(specifier);",
    '  return resolved;',
    '} });',
    `process.on('exit', () => writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(seen)));`,
    '',
  ].join('\n'));

  const result = await run(['--import', pathToFileURL(hook).href, cli, 'service', 'status'], env, root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^not installed \(/);

  const seen = JSON.parse(await readFile(seenFile, 'utf8')) as { cacheAtMain: string | null; mainResolved: boolean; lazy: string[] };
  const cacheDir = join(root, 'dist', '.compile-cache');
  assert.equal(seen.mainResolved, true);
  assert.ok(seen.cacheAtMain?.startsWith(`${cacheDir}${sep}`), `cache at cli-main.js: ${seen.cacheAtMain}`);
  assert.deepEqual(seen.lazy, []);
  assert.ok((await filesUnder(cacheDir)).length > 0, 'no cache file under the copy\'s dist/.compile-cache');

  const systemctlEnv = (await readFile(envLog, 'utf8')).split('\n');
  assert.deepEqual(systemctlEnv.filter((line) => CACHE_SETTINGS.some((name) => line.startsWith(`${name}=`))), []);
});

test('sf service status from the joined program: it loads cli-main.bundle.js and not cli-main.js, nothing from node_modules and no part with code of the MCP packages; no part at all holds code of the Claude SDK', async () => {
  const root = join(temp, 'joined-status');
  const cli = await copyCli(root);
  const env = await isolatedEnv(root, join(root, 'bin'));
  await writeFile(join(root, 'bin', 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const coverage = join(root, 'coverage');
  const result = await run([cli, 'service', 'status'], { ...env, NODE_V8_COVERAGE: coverage }, root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^not installed \(/);

  const loaded = new Set<string>();
  for (const file of await filesUnder(coverage)) {
    const report = JSON.parse(await readFile(file, 'utf8')) as { result: Array<{ url: string }> };
    for (const { url } of report.result.filter((entry) => entry.url.startsWith('file:'))) {
      loaded.add(fileURLToPath(url));
    }
  }
  const src = join(root, 'dist', 'src');
  assert.equal(loaded.has(join(src, 'cli.js')), true);
  assert.equal(loaded.has(join(src, 'cli-main.bundle.js')), true);
  assert.equal(loaded.has(join(src, 'cli-main.js')), false);
  assert.deepEqual([...loaded].filter((path) => path.includes(`${sep}node_modules${sep}`)), []);

  // esbuild opens each source file's code with its path as a comment.
  const holding = async (paths: string[], scope: string): Promise<string[]> => {
    const texts = await Promise.all(paths.map((path) => readFile(path, 'utf8')));
    return paths.filter((_, index) => new RegExp(`^\\s*// \\S*node_modules/${scope}/`, 'm').test(texts[index]!));
  };
  const parts = (await filesUnder(src)).filter((path) => /^(?:cli-main\.bundle|bundle-[^.]+)\.js$/.test(basename(path)));
  assert.ok((await holding(parts, '@modelcontextprotocol')).length > 0, 'no part holds the MCP packages: the comments have another form');
  assert.deepEqual(await holding([...loaded], '@modelcontextprotocol'), []);
  assert.deepEqual(await holding(parts, '@anthropic-ai'), []);
});

test('sf --help starts from the joined program or, without it, from the modules; with a preload, in each form Node takes, always from the modules', async () => {
  const root = join(temp, 'either');
  const cli = await copyCli(root);
  const env = await isolatedEnv(root, join(root, 'bin'));
  const src = join(root, 'dist', 'src');
  const preload = join(root, 'preload.mjs');
  await writeFile(preload, 'export {};\n');
  const url = pathToFileURL(preload).href;
  const preloads: Array<{ args: string[]; options?: string }> = [
    { args: ['--import', url] }, { args: [`--import=${url}`] },
    { args: [], options: `--import ${url}` }, { args: [], options: `--no-warnings --import=${url}` }, { args: [], options: `"--import=${url}"` },
  ];
  const help = (args: string[], options?: string): Promise<Run> => run([...args, cli, '--help'], options === undefined ? env : { ...env, NODE_OPTIONS: options }, root);

  await rename(join(src, 'cli-main.js'), join(root, 'cli-main.js'));
  for (const options of [undefined, '--no-warnings --max-old-space-size=4096']) {
    const joined = await help([], options);
    assert.equal(joined.status, 0, joined.stderr);
    assert.match(joined.stdout, /^Usage:\n {2}sf serve /);
  }
  for (const { args, options } of preloads) {
    const failed = await help(args, options);
    assert.notEqual(failed.status, 0, `${args.join(' ')} ${options ?? ''}`);
    assert.match(failed.stderr, /ERR_MODULE_NOT_FOUND[^]*cli-main\.js|cli-main\.js[^]*ERR_MODULE_NOT_FOUND/);
  }

  await rename(join(root, 'cli-main.js'), join(src, 'cli-main.js'));
  await rm(join(src, 'cli-main.bundle.js'));
  const modules = await help([]);
  assert.equal(modules.status, 0, modules.stderr);
  assert.match(modules.stdout, /^Usage:\n {2}sf serve /);
});

test('sf --help: the same output and status with a writable cache and with an empty read-only one; nothing is written to the read-only cache or TMPDIR', async () => {
  const writable = join(temp, 'writable');
  const writableCli = await copyCli(writable);
  const writableEnv = await isolatedEnv(writable, join(writable, 'bin'));
  const withCache = await run([writableCli, '--help'], writableEnv, writable);
  assert.ok((await filesUnder(join(writable, 'dist', '.compile-cache'))).length > 0, 'the writable cache got no file');

  // Read-only for root too: Node's permission mode grants reads and no write.
  const readOnly = join(temp, 'read-only');
  const readOnlyCli = await copyCli(readOnly);
  const readOnlyEnv = await isolatedEnv(readOnly, join(readOnly, 'bin'));
  const cacheDir = join(readOnly, 'dist', '.compile-cache');
  await mkdir(cacheDir);
  await chmod(cacheDir, 0o555);
  const withoutCache = await run(['--permission', '--allow-fs-read=*', readOnlyCli, '--help'], readOnlyEnv, readOnly);

  assert.equal(withCache.status, 0);
  assert.match(withCache.stdout, /^Usage:\n {2}sf serve /);
  assert.deepEqual(withoutCache, withCache);
  assert.deepEqual(await readdir(cacheDir), []);
  assert.deepEqual(await readdir(readOnlyEnv.TMPDIR!), []);
});

test('points at Start: an omitted key starts unpointed, an allowed value is frozen in job.json and kept across a Task edit and Resume; any other value, blank included, is refused before a job exists', async () => {
  const env = await newEnv('start-points');
  const repo = await newRepo(env, 'start-points-repo', false);
  const jobs = new JobStore(env.state);
  const put = (ticket: string, line: string): Promise<unknown> =>
    writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, task(ticket, 'Points').replace('---\n', `---\n${line}`), jobs);
  await put('P-1', 'points: 5\n');
  await put('P-2', '');
  await put('P-3', 'points: "13" # a big one\n');
  const bad = ['points:\n', 'points: 4\n', 'points: 0\n', 'points: 21\n', 'points: 05\n', 'points: five\n', 'points: 8.0\n'];
  for (const [index, line] of bad.entries()) {
    await put(`B-${index}`, line);
  }
  await script(env, [{ delayMs: LONG }, { write: { 'a.txt': 'a\n' } }, { write: { 'b.txt': 'b\n' } }, { write: { 'c.txt': 'c\n' } }]);
  const served = await serve(env);
  try {
    for (const index of bad.keys()) {
      const error = await refused(served, 'start', { workspace: 'app', ticket: `B-${index}` });
      assert.equal(error.code, 'invalid_content', bad[index]);
      assert.equal(error.message, 'points must be one of 1, 2, 3, 5, 8, 13, or the key left out.');
      assert.equal(await jobs.read('app', `B-${index}`), undefined);
    }

    await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
    await turnsStarted(env, 1);
    assert.equal((await jobs.read('app', 'P-1'))!.points, 5);
    // Paused, the Task file says 8 now (and, once more, a value that is not allowed): Resume keeps 5.
    assert.equal((await runCli(env, ['pause', 'app', 'P-1'])).code, 0);
    await put('P-1', 'points: 8\n');
    assert.equal((await runCli(env, ['resume', 'app', 'P-1'])).code, 0);
    await waitFor(served, 'P-1', 'awaiting_review', 1);
    const resumed = (await jobs.read('app', 'P-1'))!;
    assert.match(await readFile(join(repo, '.software-factory', 'P-1.md'), 'utf8'), /^points: 8$/m);
    assert.equal(resumed.points, 5);
    assert.equal((await jobs.readTaskCopy('app', 'P-1'))!.includes('points: 8'), true);

    await call(served, 'start', { workspace: 'app', ticket: 'P-2' });
    await waitFor(served, 'P-2', 'awaiting_review', 1);
    const unpointed = (await jobs.read('app', 'P-2'))!;
    assert.equal('points' in unpointed, false);
    assert.doesNotMatch(await readFile(join(jobs.dir('app', 'P-2'), 'job.json'), 'utf8'), /"points"/);

    await call(served, 'start', { workspace: 'app', ticket: 'P-3' });
    await waitFor(served, 'P-3', 'awaiting_review', 1);
    assert.equal((await jobs.read('app', 'P-3'))!.points, 13);
  } finally {
    await stop(served);
  }
});
