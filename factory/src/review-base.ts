// Use the target branch's local origin ref to account for a rebase outside the factory.
// Advance only to a descendant of the recorded base so an unmerged dependency stays out of review.
import { runGit } from './git.js';

export interface ReviewBaseInput {
  // The job's saved base_commit, including any rebase performed by the factory.
  recorded: string;
  tip: string;
  target: string;
}

async function commitOf(cwd: string, revision: string): Promise<string | undefined> {
  const result = await runGit(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`], 4096);
  const commit = result.stdout.toString('utf8').trim();
  return result.code === 0 && /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined;
}

// Fall back to the recorded base on missing refs or Git failure.
export async function reviewBase(cwd: string, input: ReviewBaseInput): Promise<string> {
  const { recorded, tip, target } = input;
  try {
    const base = await commitOf(cwd, recorded);
    const head = await commitOf(cwd, tip);
    const remote = await commitOf(cwd, `refs/remotes/origin/${target}`);
    if (base === undefined || head === undefined || remote === undefined) {
      return recorded;
    }
    const merged = await runGit(cwd, ['merge-base', head, remote], 4096);
    const mergeBase = merged.stdout.toString('utf8').trim();
    if (merged.code !== 0 || !/^[0-9a-f]{40,64}$/.test(mergeBase) || mergeBase === base) {
      return recorded;
    }
    const ancestor = await runGit(cwd, ['merge-base', '--is-ancestor', base, mergeBase], 4096);
    return ancestor.code === 0 ? mergeBase : recorded;
  } catch (error) {
    console.error(error);
    return recorded;
  }
}
