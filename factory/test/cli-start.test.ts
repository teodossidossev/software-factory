// The start of sf (src/cli.ts): Node's compile cache is on in the install's dist/.compile-cache
// before the command's modules load, no start of a command loads the Claude SDK or the MCP
// packages, no child inherits a cache setting, and a cache that cannot be written changes nothing
// the user sees. Each test runs a copy of the built CLI (dist/src, package.json and a link to
// node_modules) in an environment of its own without cache settings (the test runner's
// NODE_COMPILE_CACHE stays out). Timing is not asserted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
