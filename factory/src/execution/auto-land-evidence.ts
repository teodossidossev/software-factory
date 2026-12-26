// Prove that the prepared commit carries the reviewed change and has command evidence.
// The merge check can add Git objects without changing refs, the index or the worktree.
import { createHash, type Hash } from 'node:crypto';
import { runGit, runGitToHash } from '../git.js';
import { type IterationMeta, type Job, type JobStore, oldRun } from '../jobs.js';
import { GIT_TIMEOUT_MS, MERGE_IDENTITY } from '../merge-check.js';
import { readCommandAttempt } from '../review-result-store.js';
import { GIT_OBJECT } from '../review-results.js';
import type { TestsRecord } from '../test-command.js';
import { type Check, checkCommandEvidence, readCommandCheck } from './workflow-command-adapters.js';

// Compare each path separately, including submodule pointers even when configured to be ignored.
const DIFF = ['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--unified=3', '--ignore-submodules=none'];

// Skip `index ` and `@@ -` lines so blob IDs and hunk positions can change with the target.
// Those prefixes identify headers even in a binary patch. Hash all other bytes in order.
class DiffDigest {
  readonly #hash = createHash('sha256');
  #rest: Buffer = Buffer.alloc(0);
  lines = 0;

  update(chunk: Buffer): this {
    let data = this.#rest.length > 0 ? Buffer.concat([this.#rest, chunk]) : chunk;
    for (let at = data.indexOf(0x0a); at >= 0; at = data.indexOf(0x0a)) {
      this.#line(data.subarray(0, at + 1));
      data = data.subarray(at + 1);
    }
    this.#rest = Buffer.from(data);
    return this;
  }

  #line(line: Buffer): void {
    if (line.subarray(0, 6).toString('latin1') === 'index ' || line.subarray(0, 4).toString('latin1') === '@@ -') {
      return;
    }
    this.lines += 1;
    this.#hash.update(line);
  }

  digest(): string {
    if (this.#rest.length > 0) {
      this.#line(this.#rest);
      this.#rest = Buffer.alloc(0);
    }
    return this.#hash.digest('hex');
  }
}

// A failed diff gives undefined. A Git process that cannot start rejects.
async function changeDigest(cwd: string, from: string, to: string): Promise<{ digest: string; lines: number } | undefined> {
  const digest = new DiffDigest();
  const run = await runGitToHash(cwd, [...DIFF, from, to], digest as unknown as Hash);
  return run.code === 0 ? { digest: digest.digest(), lines: digest.lines } : undefined;
}

async function objectOf(cwd: string, object: string, type: 'commit' | 'tree'): Promise<string | undefined> {
  if (!GIT_OBJECT.test(object)) {
    return undefined;
  }
  const found = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${object}^{${type}}`]);
  return found.code === 0 ? found.stdout.toString('utf8').trim() : undefined;
}

// Pass a signal so runGit can stop the whole process group on timeout, merge drivers included.
const GROUP_SIGNAL = new AbortController().signal;

// Return the object ID only on a successful Git exit with exactly one ID in stdout.
// A launch failure returns undefined.
// No workspace lock is needed for writing content-addressed objects.
async function writtenObject(cwd: string, args: string[], env?: Record<string, string>): Promise<string | undefined> {
  try {
    const run = await runGit(cwd, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], undefined, GIT_TIMEOUT_MS, env, undefined, GROUP_SIGNAL);
    const id = run.stdout.toString('utf8').trim();
    return run.code === 0 && GIT_OBJECT.test(id) ? id : undefined;
  } catch { // Git could not start, so it proved no object.
    return undefined;
  }
}

// Give Git a commit for the reviewed tree for versions that require commit inputs.
// Fix the commit metadata so a repeated check uses the same commit.
async function mergedTree(cwd: string, base: string, tree: string, target: string): Promise<string | undefined> {
  const commit = await writtenObject(cwd, ['commit-tree', '--no-gpg-sign', tree, '-m', 'the reviewed tree'], {
    ...MERGE_IDENTITY, GIT_AUTHOR_DATE: '@0 +0000', GIT_COMMITTER_DATE: '@0 +0000',
  });
  return commit === undefined ? undefined : writtenObject(cwd, ['merge-tree', '--write-tree', `--merge-base=${base}`, target, commit]);
}

// When trees differ, require two nonempty diffs, then a diff match or Git's exact clean merge tree.
// Both comparisons need the saved review base and the target used to prepare the commit.
export type ChangeProof = { missing: string } | { missing: undefined; preparedTree: string };

export async function changeProof(cwd: string, job: Job, meta: Pick<IterationMeta, 'base_commit' | 'commit_tree'>, prepared: string): Promise<ChangeProof> {
  const tree = meta.commit_tree;
  if (tree === undefined) {
    return { missing: 'the reviewed iteration has no recorded tree' };
  }
  const preparedTree = await objectOf(cwd, prepared, 'tree');
  if (preparedTree === undefined) {
    return { missing: 'the prepared commit is missing from the checkout' };
  }
  const missing = preparedTree === tree ? undefined : await movedChangeGap(cwd, job, meta.base_commit, tree, prepared, preparedTree);
  return missing === undefined ? { missing, preparedTree } : { missing };
}

async function movedChangeGap(cwd: string, job: Job, base: string | undefined, tree: string, prepared: string, preparedTree: string): Promise<string | undefined> {
  const target = job.target_commit;
  if (base === undefined || target === null) {
    return 'the prepared commit is not the reviewed tree, and the reviewed base or the target it was prepared on is not recorded';
  }
  const [baseCommit, reviewedTree, targetCommit] = await Promise.all([objectOf(cwd, base, 'commit'), objectOf(cwd, tree, 'tree'), objectOf(cwd, target, 'commit')]);
  if (baseCommit === undefined || reviewedTree === undefined || targetCommit === undefined) {
    return 'a commit or tree of the reviewed or the prepared change is missing from the checkout';
  }
  const [reviewed, landing] = await Promise.all([changeDigest(cwd, base, tree), changeDigest(cwd, target, prepared)]);
  if (reviewed === undefined || landing === undefined) {
    return 'the reviewed and the prepared change could not be compared';
  }
  if (reviewed.lines === 0 || landing.lines === 0) {
    return 'the reviewed or the prepared change is empty';
  }
  // Target edits can change the diff context even when Git merges the reviewed change cleanly.
  if (reviewed.digest === landing.digest || (await mergedTree(cwd, baseCommit, reviewedTree, targetCommit)) === preparedTree) {
    return undefined;
  }
  return 'the prepared change differs from the reviewed change';
}

const label = (check: Check): string => (check === 'tests' ? 'test command' : 'e2e command');

// An old run's command record carries its evidence in the output field.
// A silent test run can prove a pass. E2E output must contain at least one byte.
function classicGap(record: unknown, check: Check, eligible: readonly string[], command: string): string | undefined {
  if (record === undefined) {
    return 'no run is recorded';
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return 'its record cannot be read';
  }
  const run = record as Partial<TestsRecord>;
  if (run.outcome !== 'passed') {
    return `its run ${typeof run.outcome === 'string' ? `is ${run.outcome}` : 'has no outcome'}`;
  }
  if (run.reused !== undefined) {
    return 'its pass is reused, not run';
  }
  if (run.command !== command) {
    return 'its run had another command than the one configured now';
  }
  const attached: unknown = run.workflow_result;
  const trees = [run.tree, attached !== null && typeof attached === 'object' ? (attached as { tree?: unknown }).tree : undefined].filter((each) => each !== undefined);
  if (trees.length === 0) {
    return 'the tree of its run is not recorded';
  }
  if (trees.some((each) => each !== trees[0]) || !eligible.some((each) => each === trees[0])) {
    return 'its run was on another tree than the reviewed one';
  }
  if (typeof run.output !== 'string' || (check === 'e2e' && run.output === '')) {
    return 'its record keeps no output';
  }
  return undefined;
}

// Prefer proof on the reviewed tree. Only a pass can qualify on the prepared tree.
// Unreadable evidence fails the selected result. For reuse, use the original run's end time.
async function resultsGap(jobs: JobStore, job: Job, check: Check, tree: string, command: string, preparedTree: string): Promise<Proved> {
  let read = await readCommandCheck(jobs, job, check, tree, command, 'bypass');
  if (!['fresh_pass', 'reused_pass', 'accepted_failure'].includes(read.disposition) && preparedTree !== tree) {
    const prepared = await readCommandCheck(jobs, job, check, preparedTree, command, 'bypass');
    read = ['fresh_pass', 'reused_pass'].includes(prepared.disposition) ? prepared : read;
  }
  if (!['fresh_pass', 'reused_pass', 'accepted_failure'].includes(read.disposition)) {
    return { gap: `the ${label(check)} has no proved pass (${read.reason ?? read.disposition})` };
  }
  const proof = await checkCommandEvidence(jobs, job, [read]);
  if (proof.status !== 'pass') {
    return { gap: `the ${label(check)}'s evidence cannot be read` };
  }
  const cited = read.evidenceAttempt ?? read.attempt;
  const attempt = cited === undefined ? undefined : await readCommandAttempt(jobs, job, check, cited.iteration, cited.attempt);
  return { accepted: read.disposition === 'accepted_failure', ended_at: attempt?.command_proof?.ended_at ?? null };
}

// Unified proof uses a null ended_at when the cited run supplies no end time.
export type Proved = { gap: string } | { accepted: boolean; ended_at: string | null };

// Call changeProof before using the prepared tree as evidence for the reviewed change.
export async function commandProof(jobs: JobStore, job: Job, check: Check, tree: string, command: string, preparedTree: string): Promise<string | undefined> {
  const proved = await commandProved(jobs, job, check, tree, command, preparedTree);
  return 'gap' in proved ? proved.gap : undefined;
}

export async function commandProved(jobs: JobStore, job: Job, check: Check, tree: string, command: string, preparedTree: string): Promise<Proved> {
  if (!oldRun(job)) {
    return resultsGap(jobs, job, check, tree, command, preparedTree);
  }
  const record: unknown = await jobs.readTests(job.workspace, job.ticket, job.iteration, check).catch(() => null);
  const gap = classicGap(record, check, [tree, preparedTree], command);
  if (gap === undefined) {
    return { accepted: false, ended_at: (record as TestsRecord).ended_at };
  }
  // If the old record cannot prove a pass, use unified results only for the reviewed tree.
  const results = await resultsGap(jobs, job, check, tree, command, tree);
  return 'gap' in results ? { gap: `the ${label(check)} has no proved pass (${gap})` } : results;
}
