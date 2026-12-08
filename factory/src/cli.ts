// The sf command's entry point (bin/sf, npm start, the systemd units, the runners and every other
// start of sf). It turns on Node's compile cache in this install's dist/.compile-cache, then loads
// the command itself (src/cli-main.ts) in the same process: each module after this one is read
// from the cache when its source is unchanged, which cuts the CPU of every start. Only Node's
// built-ins load before the cache is on. A cache that cannot be used (a read-only install, a
// denied write) is a silent miss: the command runs the same, compiled afresh. A cache a caller
// already turned on (NODE_COMPILE_CACHE, as the test runner sets) stays the one in use. Node is
// given this one directory and the environment is left alone: no child inherits a cache setting.
// A build replaces dist/ whole (scripts/build.mjs), its cache with it; Node checks each module's
// source before reusing its compiled code.
import { enableCompileCache } from 'node:module';
import { fileURLToPath } from 'node:url';

try {
  enableCompileCache(fileURLToPath(new URL('../.compile-cache', import.meta.url)));
} catch { // no cache: every module is compiled as without one
}

await import('./cli-main.js');
