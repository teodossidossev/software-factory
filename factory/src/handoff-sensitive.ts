// Skip automatic hand-over when the prepared change touches sensitive paths.
// The user's IDE or tools may run these files outside the sandbox. may_touch gives no exemption.
import { runGit } from './git.js';
import type { Job } from './jobs.js';
import { sensitivityOf } from './rules.js';

export const HANDOFF_SENSITIVE_CODE = 'handoff_sensitive';

const NAMED = 5;

const MAX_BYTES = 16 * 1024 * 1024;

// Include both names of a rename so a sensitive path cannot be missed.
async function changedPaths(cwd: string, base: string, prepared: string): Promise<string[]> {
  const result = await runGit(cwd, ['diff', '--no-color', '--no-relative', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', base, prepared, '--'], MAX_BYTES);
  if (result.code !== 0 || result.truncated) {
    const reason = result.truncated ? 'the list is too large' : result.stderr.trim() || `git diff exited with ${result.code}`;
    throw new Error(reason.slice(0, 300));
  }
  // Git emits two paths after a rename or copy status.
  const fields = result.stdout.toString('utf8').split('\0');
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index]!;
    if (status === '') {
      continue;
    }
    const count = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    paths.push(...fields.slice(index + 1, index + 1 + count).filter((path) => path !== ''));
    index += count;
  }
  return paths;
}

export async function sensitiveChanges(cwd: string, base: string, prepared: string, extra: readonly string[]): Promise<string[]> {
  const paths = await changedPaths(cwd, base, prepared);
  return [...new Set(paths.filter((path) => sensitivityOf(path, [], extra) !== 'no'))];
}

// Treat a failed path listing as unsafe for automatic hand-over.
export async function handoffSensitive(cwd: string, base: string, prepared: string, extra: readonly string[]): Promise<NonNullable<Job['handoff_skipped']> | undefined> {
  let paths: string[];
  try {
    paths = await sensitiveChanges(cwd, base, prepared, extra);
  } catch (error) {
    return { code: HANDOFF_SENSITIVE_CODE, message: `could not list the change's files: ${(error as Error).message}` };
  }
  if (paths.length === 0) {
    return undefined;
  }
  const more = paths.length > NAMED ? ` and ${paths.length - NAMED} more` : '';
  return { code: HANDOFF_SENSITIVE_CODE, message: `it changes files your IDE or tools may run: ${paths.slice(0, NAMED).join(', ')}${more}; read them, then hand it over` };
}

// Check from the merge base with the local target ref so prerequisite parts are checked too.
// Use origin's tracking ref when origin exists. Skip automatic hand-over if Git cannot find a base.
export async function partHandoffSensitive(cwd: string, branch: string, prepared: string, extra: readonly string[]): Promise<NonNullable<Job['handoff_skipped']> | undefined> {
  const remotes = await runGit(cwd, ['remote']);
  const ref = `refs/${remotes.stdout.toString('utf8').split('\n').includes('origin') ? 'remotes/origin' : 'heads'}/${branch}`;
  const base = remotes.code === 0 ? await runGit(cwd, ['merge-base', ref, prepared]) : remotes;
  const commit = base.code === 0 ? base.stdout.toString('utf8').trim() : '';
  if (commit === '') {
    const reason = base.stderr.trim() || (base.code === 1 ? 'no common commit' : `git exited with ${base.code}`);
    return { code: HANDOFF_SENSITIVE_CODE, message: `could not find where the change leaves ${ref}, so the parts below it cannot be checked: ${reason.slice(0, 300)}; read the change, then hand it over` };
  }
  return handoffSensitive(cwd, commit, prepared, extra);
}
