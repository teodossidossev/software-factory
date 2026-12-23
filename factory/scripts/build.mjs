// npm run build: compiles the package into dist.next/, joins the sf program there into a few files,
// and only swaps it in for dist/ when every tsc and the join passed, so a failed build leaves the
// working dist/ in place and bin/sf keeps a program to run. The new dist/ holds only the current
// sources' output: no compiled test of a deleted source stays.
//
// 1. Recovery: when dist/ is missing and dist.prev/ exists (a build killed between the two
//    renames of the swap), dist.prev/ goes back to dist/; a leftover dist.prev/ is removed only
//    when dist/ exists. A leftover dist.next/ is removed.
// 2. tsc -p tsconfig.json --outDir dist.next, then tsc -p tsconfig.web.json --outDir
//    dist.next/web. On a failure dist.next/ is removed and the build exits with tsc's status;
//    dist/ is not touched.
// 3. Join: esbuild joins dist.next/src/cli-main.js with everything it imports into
//    dist.next/src/cli-main.bundle.js, which src/cli.ts starts, and the shared parts
//    bundle-<hash>.js; what is imported on demand stays in parts of its own. They lie beside the
//    modules, so a path built from import.meta.url means the same in both; the modules stay for the
//    tests, the scripts and preloads. The Claude SDK is not joined: it finds its own Claude program
//    by the place of its module. Without a dist.next/src/cli-main.js there is nothing to join and
//    esbuild is not loaded. On a failure, a missing esbuild included, dist.next/ is removed and the
//    build exits 1; dist/ is not touched.
// 4. Swap: dist/ (when it exists) to dist.prev/, dist.next/ to dist/, then dist.prev/ is removed.
//    When the second rename fails, dist.prev/ goes back to dist/ before the build exits 1.
//
// --root <dir> is the package directory (default: this script's package); --tsc <path> the tsc
// script run with this Node (default: the package's node_modules/typescript/bin/tsc). A usage
// error exits 2.
import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));

const USAGE = 'usage: build [--root <dir>] [--tsc <path>]';

// Opens every joined file: some packages call require, which an ES module does not have.
const REQUIRE_BANNER = "import { createRequire as __sfCreateRequire } from 'node:module'; const require = __sfCreateRequire(import.meta.url);";

class UsageError extends Error {}

function parseArgs(args) {
  const options = { root: PACKAGE, tsc: join(PACKAGE, 'node_modules', 'typescript', 'bin', 'tsc') };
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (name !== '--root' && name !== '--tsc') {
      throw new UsageError(`build: unknown argument ${name}; ${USAGE}`);
    }
    const value = args[index + 1];
    if (value === undefined) {
      throw new UsageError(`build: ${name} needs a value; ${USAGE}`);
    }
    options[name.slice(2)] = resolve(value);
    index += 1;
  }
  return options;
}

function remove(path) {
  rmSync(path, { recursive: true, force: true });
}

function recover(dist, prev) {
  if (!existsSync(dist) && existsSync(prev)) {
    renameSync(prev, dist);
  } else if (existsSync(dist)) {
    remove(prev);
  }
}

// Runs one tsc; returns its exit code, or 1 when it could not start or a signal ended it.
function compile(root, tsc, project, outDir) {
  const result = spawnSync(process.execPath, [tsc, '-p', join(root, project), '--outDir', outDir], { cwd: root, stdio: 'inherit' });
  if (result.error !== undefined) {
    console.error(`build: could not run ${tsc}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

// esbuild, or undefined (said on stderr) when it is not installed.
async function loadEsbuild() {
  try {
    return await import('esbuild');
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') {
      throw error;
    }
    console.error(`build: the package esbuild is not installed: run npm ci in ${PACKAGE}`);
    return undefined;
  }
}

// Joins the sf program in src, the compiled sources; returns the exit code.
async function bundle(root, src) {
  const entry = join(src, 'cli-main.js');
  if (!existsSync(entry)) {
    return 0;
  }
  try {
    const esbuild = await loadEsbuild();
    if (esbuild === undefined) {
      return 1;
    }
    await esbuild.build({
      absWorkingDir: root,
      entryPoints: { 'cli-main.bundle': entry },
      outdir: src,
      chunkNames: 'bundle-[hash]',
      bundle: true,
      splitting: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['@anthropic-ai/claude-agent-sdk'],
      banner: { js: REQUIRE_BANNER },
    });
    return 0;
  } catch (error) {
    // esbuild has printed the errors of the sources with their places.
    console.error(`build: could not join the sf program: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function swap(dist, next, prev) {
  const hadDist = existsSync(dist);
  if (hadDist) {
    renameSync(dist, prev);
  }
  try {
    renameSync(next, dist);
  } catch (error) {
    if (hadDist) {
      renameSync(prev, dist);
    }
    throw error;
  }
  remove(prev);
}

async function main(args) {
  const { root, tsc } = parseArgs(args);
  const dist = join(root, 'dist');
  const next = join(root, 'dist.next');
  const prev = join(root, 'dist.prev');
  recover(dist, prev);
  remove(next);
  for (const [project, outDir] of [['tsconfig.json', next], ['tsconfig.web.json', join(next, 'web')]]) {
    const code = compile(root, tsc, project, outDir);
    if (code !== 0) {
      remove(next);
      return code;
    }
  }
  const code = await bundle(root, join(next, 'src'));
  if (code !== 0) {
    remove(next);
    return code;
  }
  swap(dist, next, prev);
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
