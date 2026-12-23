// The sf command's entry point (bin/sf, npm start, the systemd units, the runners and every other
// start of sf). It turns on Node's compile cache in this install's dist/.compile-cache, then loads
// the command itself (src/cli-main.ts) in the same process: each file after this one is read
// from the cache when its source is unchanged, which cuts the CPU of every start. Only Node's
// built-ins load before the cache is on. A cache that cannot be used (a read-only install, a
// denied write) is a silent miss: the command runs the same, compiled afresh. A cache a caller
// already turned on (NODE_COMPILE_CACHE, as the test runner sets) stays the one in use. Node is
// given this one directory and the environment is left alone: no child inherits a cache setting.
// A build replaces dist/ whole (scripts/build.mjs), its cache with it; Node checks each file's
// source before reusing its compiled code.
// The command is loaded from the program the build joined into a few files (cli-main.bundle.js and
// its parts), which starts in about half the time of the modules. It is loaded from the modules
// (cli-main.js) when there is no joined program, and when the process has a preload (--import, on
// the command line or in NODE_OPTIONS): a preload that patches the factory's modules must meet the
// ones the command uses.
import { existsSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { fileURLToPath } from 'node:url';

try {
  enableCompileCache(fileURLToPath(new URL('../.compile-cache', import.meta.url)));
} catch { // no cache: every module is compiled as without one
}

// Whether Node was started with --import <x> or --import=<x>. NODE_OPTIONS may quote an option or
// a part of it, so its quotes and escapes are dropped before the search.
function hasPreload(): boolean {
  return process.execArgv.some((arg) => arg === '--import' || arg.startsWith('--import='))
    || /(?:^|\s)--import(?:[\s=]|$)/.test((process.env.NODE_OPTIONS ?? '').replace(/["\\]/g, ''));
}

// By a computed address: no source file has the joined entry's name.
const joined = new URL('./cli-main.bundle.js', import.meta.url);
if (existsSync(joined) && !hasPreload()) {
  await import(joined.href);
} else {
  await import('./cli-main.js');
}
