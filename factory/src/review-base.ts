// The base a review measures a job's change against after a rebase made outside the job: the
// merge-base of the job's branch with its target on origin, as the checkout has it (nothing is
// fetched), when the job's recorded base is a strict ancestor of it; the recorded base otherwise.
// The base only moves forward: never onto a commit the recorded base does not descend from (a part
// that builds on an unmerged ticket keeps that ticket's prepared commit, the newer one).
import { runGit } from './git.js';

export interface ReviewBaseInput {
  // The job's base_commit (after the factory's own rebase onto its target, when there was one).
  recorded: string;
  // The commit the job's change ends at: HEAD of its worktree, or the user's tip at Ask for changes.
  tip: string;
  // The branch the job's change goes onto (targetBranch of src/continues.ts): its base, or the
  // continued branch.
  target: string;
}

// The commit a revision names, or undefined when Git does not know it or fails.
async function commitOf(cwd: string, revision: string): Promise<string | undefined> {
  const result = await runGit(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`], 4096);
  const commit = result.stdout.toString('utf8').trim();
  return result.code === 0 && /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined;
}

// The newer of the recorded base and the merge-base of tip with refs/remotes/origin/<target>:
// that merge-base when recorded is its strict ancestor, else recorded, also when origin, the ref
// or the merge-base is missing. A Git failure answers recorded; this never throws for one.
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
  } catch (error) { // Git could not run: the recorded base, said in the log
    console.error(error);
    return recorded;
  }
}
