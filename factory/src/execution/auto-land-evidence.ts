// What the automatic landing (auto-land.ts) proves of a job's iteration beyond its review: that
// the prepared commit lands the change that was reviewed (changeProof), and that each configured
// command passed on the reviewed tree, or on the prepared commit's tree (commandProof: a classic
// record, or a workflow pass with its evidence). commandProof reads only; changeProof changes no
// ref, index or worktree, but its merge of the reviewed tree with a moved target adds Git objects
// that nothing points to (the reviewed tree's commit and what the merge writes), the same ones each
// time. Both answer why the proof is missing (changeProof: or, when it holds, the prepared tree).
// Anything not proved stays with the user.
import { createHash, type Hash } from 'node:crypto';
import { runGit, runGitToHash } from '../git.js';
import type { IterationMeta, Job, JobStore } from '../jobs.js';
import { GIT_TIMEOUT_MS, MERGE_IDENTITY } from '../merge-check.js';
import { readCommandAttempt } from '../review-result-store.js';
import { GIT_OBJECT } from '../review-results.js';
import type { TestsRecord } from '../test-command.js';
import { type Check, checkCommandEvidence, readCommandCheck } from './workflow-command-adapters.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';

// The plumbing diff both changes are taken with: every file on its own path (no rename pairing),
// binary files in full, full blob ids, three context lines, every submodule pointer change whatever
// the checkout's diff.ignoreSubmodules, submodule.<name>.ignore or .gitmodules ignore; diff-tree
// reads no porcelain setting (no colour, external diff, textconv or prefix of the user's configuration).
const DIFF = ['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--unified=3', '--ignore-submodules=none'];

// A SHA-256 digest of a diff, like `git patch-id --verbatim` (stricter: file order counts): every
// byte of every line in order, whitespace kept, but for the lines that only say where the change
// sits (the blob ids of an index line, a hunk header with its positions and function context),
// which differ once the target moved under an unchanged change. Content lines always start with ' ', '+', '-' or '\', and a binary patch's lines with a
// length letter and base-85 digits (no space), so neither prefix below can be a content line.
// Fed as runGitToHash feeds a Hash (update per chunk), lines split on the byte \n, unbounded.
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

// The digest of the change from → to in the checkout, or undefined when Git did not complete it
// (Git that cannot start rejects: AutoLand.candidates logs why).
async function changeDigest(cwd: string, from: string, to: string): Promise<{ digest: string; lines: number } | undefined> {
  const digest = new DiffDigest();
  const run = await runGitToHash(cwd, [...DIFF, from, to], digest as unknown as Hash);
  return run.code === 0 ? { digest: digest.digest(), lines: digest.lines } : undefined;
}

// The object's id as the type in the checkout (a full lowercase id peeled to it), or undefined when
// it is no Git object id or the checkout has no such object.
async function objectOf(cwd: string, object: string, type: 'commit' | 'tree'): Promise<string | undefined> {
  if (!GIT_OBJECT.test(object)) {
    return undefined;
  }
  const found = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${object}^{${type}}`]);
  return found.code === 0 ? found.stdout.toString('utf8').trim() : undefined;
}

// Never aborted: given so that runGit kills Git's whole process group (a merge driver of the user's
// configuration too) at the timeout.
const GROUP_SIGNAL = new AbortController().signal;

// The object id that a Git command adding objects prints as its whole output, or undefined when Git
// could not start, failed, was stopped at GIT_TIMEOUT_MS or printed anything else. No Git lock: Git
// names objects by their content and writes each one whole. No automatic gc or maintenance.
async function writtenObject(cwd: string, args: string[], env?: Record<string, string>): Promise<string | undefined> {
  try {
    const run = await runGit(cwd, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], undefined, GIT_TIMEOUT_MS, env, undefined, GROUP_SIGNAL);
    const id = run.stdout.toString('utf8').trim();
    return run.code === 0 && GIT_OBJECT.test(id) ? id : undefined;
  } catch { // Git could not start: not proved, as for a Git that failed
    return undefined;
  }
}

// The tree of Git's own three-way merge of the reviewed tree with the target over the reviewed
// base, or undefined when it conflicts or Git did not complete it (a Git that cannot start or does
// not know the command among them). git merge-tree before 2.45 takes only commits, so the reviewed
// tree gets one of its own: no parent, unsigned, its identity, date and message fixed, so that
// asking again finds the same objects. No ref, index or worktree changes.
async function mergedTree(cwd: string, base: string, tree: string, target: string): Promise<string | undefined> {
  const commit = await writtenObject(cwd, ['commit-tree', '--no-gpg-sign', tree, '-m', 'the reviewed tree'], {
    ...MERGE_IDENTITY, GIT_AUTHOR_DATE: '@0 +0000', GIT_COMMITTER_DATE: '@0 +0000',
  });
  return commit === undefined ? undefined : writtenObject(cwd, ['merge-tree', '--write-tree', `--merge-base=${base}`, target, commit]);
}

// Whether the prepared commit lands the reviewed change: its tree is the reviewed tree
// (meta.commit_tree), or, once main moved between the review and the preparation, one of two holds:
// the change from the target it was prepared on to it (job.target_commit → prepared) is exactly the
// reviewed change (meta.base_commit → meta.commit_tree), as DiffDigest compares them; or, where the
// two differ (main changed a line beside the change, or already holds a part of it), Git's own
// clean merge of the reviewed tree with that target gives exactly the prepared tree (mergedTree,
// which adds its objects to the checkout). A base or target not recorded, a missing Git object, a
// comparison Git did not complete, an empty change and a change that is neither (the resolution of
// a conflict among them) stay with the user. Answers why not (missing), or, when it does, the
// prepared commit's tree as it resolved it (preparedTree).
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

// Why the prepared commit, on another tree than the reviewed one, does not land the reviewed change
// (changeProof), or undefined when it does.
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
  if (reviewed.digest === landing.digest || (await mergedTree(cwd, baseCommit, reviewedTree, targetCommit)) === preparedTree) {
    return undefined;
  }
  return 'the prepared change differs from the reviewed change';
}

// What a check is called in a reason.
const label = (check: Check): string => (check === 'tests' ? 'test command' : 'e2e command');

// Why the classic record of the check on the job's iteration proves no pass of command on one of
// the eligible trees, or undefined when it does: a record of a run of its own (no reuse) that
// passed, of exactly the command, on one tree (its own tree and its attachment's, as far as each
// is recorded, at least one of them, both the same eligible tree when both are), with its output
// embedded (empty only for the tests: a test command may print nothing; any e2e output counts,
// whitespace alone too, as an evidence file of those bytes would).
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

// The unified results' proof (readCommandCheck as a bypass, checkCommandEvidence): a pass proved on
// the reviewed tree or on preparedTree (the prepared commit's, a run on the merge) with the command
// (fresh, or a reuse proved on the same tree and command), or the user's recorded Accept of a
// failure on the reviewed tree only, each citing a readable evidence file; which of the two it is,
// and the end of the run the evidence is of (the original pass's on a reuse; null when its proof
// keeps none). A gap names the reviewed tree's reason.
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

// What proved a check: a pass or an Accepted failure, with the end of the run that proves it; or the gap.
export type Proved = { gap: string } | { accepted: boolean; ended_at: string | null };

// Why the check's command is not proved passed, or undefined when it is. By the job's effective
// engine (runEngine: a classic claim, an older job without one and a run pinned to classic are
// classic): on classic, the iteration's classic record proves it on the reviewed tree or on
// preparedTree, the tree of the commit to land once changeProof proved it carries the reviewed
// change (classicGap: its embedded output is the evidence), else the unified results do on the
// reviewed tree (an Accept, a proved reuse); on the workflow engine, the unified results alone, a
// pass on the reviewed tree or on preparedTree, an Accept on the reviewed tree, with a readable
// evidence file.
export async function commandProof(jobs: JobStore, job: Job, check: Check, tree: string, command: string, preparedTree: string): Promise<string | undefined> {
  const proved = await commandProved(jobs, job, check, tree, command, preparedTree);
  return 'gap' in proved ? proved.gap : undefined;
}

// commandProof, saying what proved it when it is proved: a pass (accepted: false; the classic record
// passed, or the unified results' fresh or reused pass), or the user's Accept of a proved failure
// (accepted: true, from the unified result that proved it), each with the end of the run that proves
// it (the classic record's own run, the unified result's, on a reuse the original pass's); else the gap.
export async function commandProved(jobs: JobStore, job: Job, check: Check, tree: string, command: string, preparedTree: string): Promise<Proved> {
  if (runEngine(jobEngine, job) !== 'classic') {
    return resultsGap(jobs, job, check, tree, command, preparedTree);
  }
  const record: unknown = await jobs.readTests(job.workspace, job.ticket, job.iteration, check).catch(() => null);
  const gap = classicGap(record, check, [tree, preparedTree], command);
  if (gap === undefined) {
    // classicGap passed it: a record of a run of its own that passed.
    return { accepted: false, ended_at: (record as TestsRecord).ended_at };
  }
  const results = await resultsGap(jobs, job, check, tree, command, tree); // the reviewed tree only: classicGap covered preparedTree
  return 'gap' in results ? { gap: `the ${label(check)} has no proved pass (${gap})` } : results;
}
