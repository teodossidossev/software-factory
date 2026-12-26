// Starts sf in the same process and tries to enable Node's compile cache first.
// Keep imports here limited to built-ins so factory modules load with the cache enabled.
// Use the module entry with --import so preloads can patch the same modules sf uses.
// Enable the cache without setting NODE_COMPILE_CACHE so sf does not pass its choice to children.
// Node keeps any compile cache the caller already enabled.
import { existsSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { fileURLToPath } from 'node:url';

try {
  enableCompileCache(fileURLToPath(new URL('../.compile-cache', import.meta.url)));
} catch { // Cache setup failed. Load the command anyway.
}

// Strip quotes and escapes because NODE_OPTIONS can quote the flag.
function hasPreload(): boolean {
  return process.execArgv.some((arg) => arg === '--import' || arg.startsWith('--import='))
    || /(?:^|\s)--import(?:[\s=]|$)/.test((process.env.NODE_OPTIONS ?? '').replace(/["\\]/g, ''));
}

// Resolve the bundle at runtime because it exists only in build output.
const joined = new URL('./cli-main.bundle.js', import.meta.url);
if (existsSync(joined) && !hasPreload()) {
  await import(joined.href);
} else {
  await import('./cli-main.js');
}
