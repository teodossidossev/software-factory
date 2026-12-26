// Keep repository Claude Code configuration out of the planning copy.
// Check the working tree for modified tracked config and an untracked root .mcp.json.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';

// Keep CLAUDE.md instructions in the sparse copy.
// An entry tracked as .claude itself can survive because the exclusions match its children.
export const COPY_SPARSE_PATTERNS = ['/*', '!**/.claude/*', '**/.claude/CLAUDE.md', '!/.mcp.json'] as const;

const CONFIG_GIT_TIMEOUT_MS = 60_000;
const LISTED_BYTES = 4 * 1024 * 1024;

// List present tracked .claude paths except .claude/CLAUDE.md at any depth, then the root
// .mcp.json even if untracked. Include entries tracked as .claude itself.
export async function repositoryConfigIn(copy: string): Promise<string[]> {
  const listed = await runGit(copy, ['ls-files', '-z', '--', ':(glob)**/.claude/**', ':(glob)**/.claude'], LISTED_BYTES, CONFIG_GIT_TIMEOUT_MS);
  if (listed.code !== 0 || listed.truncated) {
    const detail = listed.truncated ? 'its output passed 4 MiB' : listed.code === null ? 'it did not run to its end' : `exit ${listed.code}`;
    throw new FactoryError('planning_copy_unsafe', `The planning copy could not be checked for the repository's Claude Code configuration: git ls-files failed (${detail}).`);
  }
  const tracked = listed.stdout.toString('utf8').split('\0')
    .filter((path) => path !== '' && path !== '.claude/CLAUDE.md' && !path.endsWith('/.claude/CLAUDE.md'));
  const present: string[] = [];
  for (const path of [...tracked, '.mcp.json']) {
    // Count symlinks even when their targets are missing.
    if (await lstat(join(copy, path)).then(() => true, () => false)) {
      present.push(path);
    }
  }
  return present;
}
