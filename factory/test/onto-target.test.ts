// The job's worktree brought onto its target before a Fix (src/execution/onto-target.ts): who may move,
// Commit's way back from its stopped rebase and a rebase that a cut left, the conflict as Git writes it, the
// move and the same move made again after a cut, and the Fix's text.
// Each test makes its own commits; the ports are made by hand on a real job store.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, mock, test } from 'node:test';
import { ownCommits, recordedCommits } from '../src/execution/delivery-effects.js';
import { abortLeftRebase, backToBase, conflictAt, conflictFixContent, failedRunFix, markersLeft, mergedBaseline, mergeTreeAt, metAtCommit, moveOnto, movesOnto, type OntoPorts, submodulesChanged, whyItStays } from '../src/execution/onto-target.js';
import { restartableBranch } from '../src/execution/shared.js';
import { needsProof } from '../src/execution/workflow-design-proof.js';
import type { Onto } from '../src/fix-history.js';
import { worktreeTree } from '../src/guard.js';
import { type FileChange, type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import type { CheckWorktreeOptions } from '../src/merge-check.js';
import { commitAndRebase, rebaseInProgress, rebaseOnto } from '../src/mr.js';
import { fileChanges, iterationDelta, MAX_PATCH_BYTES } from '../src/patch.js';
import type { Marks } from '../src/rules.js';
import { type MergedInto, testsFixContent, type TestsRecord } from '../src/test-command.js';
import { READ_ONLY_SCRUB } from '../src/workflow-checkpoint-budget.js';
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { loadWorkflow } from '../src/workflow.js';
import { asRunner } from './support/triage-world.js';

const { PATH, HOME } = process.env;
let temp: string;
let logged: ReturnType<typeof mock.method>;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-onto-target-')));
  // The user's conflict style is diff3: a conflict's markers are Git's plain ones all the same.
  await writeFile(join(temp, '.gitconfig'), '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[merge]\n\tconflictStyle = diff3\n[protocol "file"]\n\tallow = always\n');
  process.env.HOME = temp;
  logged = mock.method(console, 'error', () => undefined);
});

afterEach(() => {
  process.env.PATH = PATH;
  logged.mock.resetCalls();
});

after(async () => {
  logged.mock.restore();
  process.env.HOME = HOME;
  await rm(temp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();

// The files of a folder to write (null: deleted). A file takes the place of a folder of its name.
type Files = Record<string, string | null>;

async function put(dir: string, files: Files): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) {
      await rm(join(dir, name));
      continue;
    }
    await rm(join(dir, name), { recursive: true, force: true });
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
}

// The path of a file whose name is given in bytes.
const inBytes = (dir: string, name: Buffer): Buffer => Buffer.concat([Buffer.from(`${dir}/`), name]);

interface World {
  repo: string;
  worktree: string;
  base: string;
  target: string;
  // The reviewed tree of iteration 1, and a commit of it on the base.
  reviewed: string;
  change: string;
  // The tree of the merge of the two, with its markers when it has a conflict.
  tree: string;
  into: MergedInto;
  jobs: JobStore;
  job: Job;
  ports: OntoPorts;
}

const BASE: Files = { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'b\n', 'gone.txt': 'gone\n', '.gitignore': 'node_modules/\n*.log\n' };
const TARGET: Files = { 'a.txt': 'ONE\ntwo\nthree\n', 'gone.txt': null, 'new/target.txt': 'target\n' };
const CHANGE: Files = { 'a.txt': 'one\ntwo\nTHREE\n', 'change.txt': 'change\n' };

let worlds = 0;
// A repository with a base and a target commit, and T-1's worktree on the base with its change, uncommitted.
// odd: one more file of the base, its name in bytes. renamed: a file of the base that the target gives a
// name in bytes. ignoreCase: core.ignoreCase from the change on.
async function world({ base: first = BASE, target: second = TARGET, change: mine = CHANGE, odd, renamed, ignoreCase = false }: { base?: Files; target?: Files; change?: Files; odd?: Buffer; renamed?: { from: string; to: Buffer }; ignoreCase?: boolean } = {}): Promise<World> {
  worlds += 1;
  const root = join(temp, `world-${worlds}`);
  const repo = join(root, 'repo');
  const worktree = join(root, 'T-1');
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q');
  const commit = async (files: Files, message: string): Promise<string> => {
    await put(repo, files);
    git(repo, 'add', '--all', '--force'); // a project may track a file that its .gitignore names
    git(repo, 'commit', '-q', '-m', message);
    return git(repo, 'rev-parse', 'HEAD');
  };
  if (odd !== undefined) {
    await writeFile(inBytes(repo, odd), 'odd\n');
  }
  const base = await commit(first, 'base');
  git(repo, 'worktree', 'add', '-q', '-b', 'T-1-x', worktree, base);
  if (renamed !== undefined) {
    await rename(join(repo, renamed.from), inBytes(repo, renamed.to));
  }
  const target = await commit(second, 'target');
  if (ignoreCase) {
    git(repo, 'config', 'core.ignoreCase', 'true');
  }
  await put(worktree, mine);
  // Ignored files of the worktree.
  await put(worktree, { 'node_modules/dep.js': 'dep\n', 'run.log': 'log\n' });
  const reviewed = await worktreeTree(worktree, base);
  const change = git(repo, 'commit-tree', '-p', base, '-m', 'change', reviewed);
  const jobs = new JobStore(join(root, 'state'));
  const job: Job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: base, target_commit: target, worktree,
    prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'preparing_mr', iteration: 1, session_id: null, mr: null,
    created_at: '2026-12-25T09:00:00.000Z', updated_at: '2026-12-25T09:00:00.000Z', engine: 'workflow',
  };
  await jobs.write(job);
  await jobs.writeIteration('app', 'T-1', { report: '', patch: Buffer.alloc(0), meta: { iteration: 1, base_commit: base, commit_tree: reviewed } as IterationMeta });
  const none = (): never => assert.fail('no state change and no gate here');
  const ports: OntoPorts = {
    store: { jobs, job: none, transition: none },
    settings: { steps: { gate: none, override: none, takesGuardFix: async () => true } },
    locks: { gitLocked: (_workspace, work) => work() },
  };
  // Its first line is the tree, with a conflict too (exit 1).
  const tree = spawnSync('git', ['merge-tree', '--write-tree', target, change], { cwd: repo, encoding: 'utf8' }).stdout.split('\n')[0]!;
  return { repo, worktree, base, target, reviewed, change, tree, into: { ref: 'origin/main', commit: target, base }, jobs, job, ports };
}

const optionsOf = (w: World): CheckWorktreeOptions => ({
  checkout: w.repo, worktreeRoot: dirname(w.worktree), workspace: 'app', ticket: 'T-1', signal: new AbortController().signal, gitLocked: (work) => work(), prefix: '.test-',
});
const cleanOnto = (w: World): Onto => ({ target: w.target, tree: w.tree });

// Every file of the worktree but .git, with its content.
async function filesOf(dir: string): Promise<Record<string, string>> {
  const names = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => !entry.isDirectory() && entry.name !== '.git').map((entry) => join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name.slice(dir.length + 1), await readFile(name, 'utf8')])));
}

// All that a look or a refused move must leave as it was.
const stateOf = async (w: World): Promise<unknown> => ({
  files: await filesOf(w.worktree), index: git(w.worktree, 'ls-files', '--stage'), branches: git(w.repo, 'for-each-ref'), head: git(w.worktree, 'rev-parse', '--symbolic-full-name', 'HEAD'), job: await w.jobs.read('app', 'T-1'),
});

const IGNORED = { 'node_modules/dep.js': 'dep\n', 'run.log': 'log\n' };
const MERGED_FILES = { '.gitignore': 'node_modules/\n*.log\n', 'a.txt': 'ONE\ntwo\nTHREE\n', 'b.txt': 'b\n', 'change.txt': 'change\n', 'new/target.txt': 'target\n', ...IGNORED };

// The end of every move of the plain world: the tree's files, the branch at the target, nothing staged.
async function assertMoved(w: World, job: Job): Promise<void> {
  assert.deepEqual(await filesOf(w.worktree), MERGED_FILES);
  assert.deepEqual([git(w.worktree, 'rev-parse', 'HEAD'), git(w.repo, 'rev-parse', 'T-1-x'), git(w.worktree, 'symbolic-ref', 'HEAD')], [w.target, w.target, 'refs/heads/T-1-x']);
  assert.equal(git(w.worktree, 'diff', '--cached', '--name-only'), '');
  assert.equal(git(w.worktree, 'status', '--porcelain'), ' M a.txt\n?? change.txt');
  assert.equal(await worktreeTree(w.worktree, w.target), w.tree);
  const saved = await w.jobs.read('app', 'T-1');
  assert.deepEqual([job.base_commit, saved?.base_commit], [w.target, w.target]);
  assert.equal(await restartableBranch(w.repo, saved!), true);
}

// The move of the job as saved refuses for why, with what takes the change away, and nothing changes. taken: the
// commit the branch is to be taken back to, for a commit on it; else the advice is for a file.
async function assertKept(w: World, why: string, taken?: string, onto = cleanOnto(w)): Promise<void> {
  const held = await stateOf(w);
  const advice = taken === undefined ? `Keep your change elsewhere: move a new file away, and take a reviewed one back with "git restore --source=${w.reviewed.slice(0, 12)} -- <file>" in the worktree.`
    : `Keep it on a branch of its own and take T-1-x back with "git reset ${taken.slice(0, 12)}" in the worktree, which leaves the files.`;
  await assert.rejects(moveOnto(w.ports, (await w.jobs.read('app', 'T-1'))!, onto), {
    code: 'mr_failed', message: `The worktree was not moved onto ${w.target.slice(0, 12)}, because ${why}. Nothing of it was changed. ${advice} Then run sf retry app T-1.`,
  });
  assert.deepEqual(await stateOf(w), held);
}

test('movesOnto: a yes for a run that takes a Fix, whose worktree holds the reviewed change, and it changes nothing', async () => {
  const w = await world();
  const held = await stateOf(w);
  assert.equal(await movesOnto(w.ports, w.job, w.into), true);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
  assert.deepEqual(await stateOf(w), held);
  assert.equal(logged.mock.callCount(), 0);
});

// The world's run has no snapshot that verifies, so it needs the design proof. This gives it one without
// design principles, and its checkpoint: a run that needs none.
async function withoutProof(w: World): Promise<void> {
  const dir = w.jobs.dir('app', 'T-1');
  const { workflow } = await loadWorkflow('app', join(temp, 'workflow-config'));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  await asRunner(dir, async () => {
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    await new WorkflowCheckpointStore(dir, w.job, READ_ONLY_SCRUB).initialize({ stepId: 'implement', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
  });
  assert.equal(await needsProof(w.jobs, w.job), false);
}

test('movesOnto and whyItStays: a run that needs a design proof may move as any other', async () => {
  const w = await world();
  const { job } = w;
  assert.equal(await needsProof(w.jobs, job), true);
  assert.equal(await movesOnto(w.ports, job, w.into, w.tree), true);
  assert.equal(await whyItStays(w.ports, job, w.into, w.tree), undefined);
});

test('whyItStays gives the reason and logs nothing; an error passes through, where movesOnto says no and logs it', async () => {
  const w = await world({ target: { ...TARGET, 'new/.gitignore': 'x\n' } });
  const held = await stateOf(w);
  assert.equal(await whyItStays(w.ports, w.job, w.into, w.tree), 'it changed new/.gitignore');
  assert.deepEqual([await stateOf(w), logged.mock.callCount()], [held, 0]);
  await writeFile(join(w.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), '{ not json');
  await assert.rejects(whyItStays(w.ports, w.job, w.into, w.tree), /JSON/u);
  assert.equal(logged.mock.callCount(), 0);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /^app\/T-1: the worktree stays on its base, not on origin\/main \([0-9a-f]{12}\): .*JSON/u);
});

// Both sides changed the same line.
const CONFLICTS = { target: { 'a.txt': 'ONE\ntwo\nthree\n' }, change: { 'a.txt': 'uno\ntwo\nthree\n', 'change.txt': 'change\n' } };

// Commit's rebase as it stops on the conflict, made by the factory's own commit; own: as for a run that needs
// a design proof, which records its commits in own-commits.
async function stoppedRebase(w: World, own = false): Promise<void> {
  const dir = w.jobs.dir('app', 'T-1');
  const prepared = await commitAndRebase(w.worktree, {
    baseCommit: w.base, targetCommit: w.target, mrText: '# T-1: Change\n\nText.\n', reviewedTree: w.reviewed, ...(own ? { own: ownCommits(dir, w.worktree, 'T-1-x', w.base) } : {}),
  });
  assert.deepEqual(prepared, { kind: 'conflict', files: ['a.txt'] });
  assert.equal((await recordedCommits(dir)).length, own ? 1 : 0);
}

// A commit that a person puts on the job's branch while a rebase of it stands.
function commitByHand(w: World): string {
  const theirs = git(w.repo, 'commit-tree', '-p', git(w.repo, 'rev-parse', 'T-1-x'), '-m', 'by hand', `${w.target}^{tree}`);
  git(w.repo, 'update-ref', 'refs/heads/T-1-x', theirs);
  return theirs;
}

for (const [name, own] of [['a run without design principles', false], ['a run that needs a design proof', true]] as const) {
  // The world with its conflict; own: the run needs the design proof.
  const conflicting = async (): Promise<World> => {
    const w = await world(CONFLICTS);
    await (own ? undefined : withoutProof(w));
    return w;
  };

  test(`backToBase: from the factory's stopped rebase, for ${name}: the reviewed files, nothing staged, the branch at the base, and the commit comes back`, async () => {
    const w = await conflicting();
    const before = await stateOf(w);
    await stoppedRebase(w, own);
    const made = git(w.repo, 'rev-parse', 'T-1-x');
    const commit = await backToBase(w.ports, w.job);
    assert.equal(commit, made);
    assert.deepEqual([git(w.repo, 'rev-parse', `${commit}^`), git(w.repo, 'rev-parse', `${commit}^{tree}`)], [w.base, w.reviewed]);
    assert.deepEqual(await stateOf(w), before);
    assert.equal(git(w.worktree, 'diff', '--cached', '--name-only'), '');
    assert.equal(await rebaseInProgress(w.worktree), false);
    assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
    assert.equal(git(w.repo, 'reflog', '-1', '--format=%gs', 'T-1-x'), 'reset: the reviewed change back on its base');
    // What Commit goes on with: the worktree may move, with the merge of the commit that came back.
    const { onto } = await conflictAt(optionsOf(w), w.into, commit);
    assert.equal(await whyItStays(w.ports, w.job, w.into, onto.tree), undefined);
  });

  test(`backToBase: a commit put on the branch by hand during the rebase, for ${name}: it stays there and the call throws`, async () => {
    const w = await conflicting();
    await stoppedRebase(w, own);
    const theirs = commitByHand(w);
    // The rebase is still in progress: Git's own abort would put the branch back where that began.
    await assert.rejects(backToBase(w.ports, w.job), { message: `T-1-x holds ${theirs.slice(0, 12)}, which is not the factory's commit of iteration 1, so it was left there` });
    assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), await rebaseInProgress(w.worktree), git(w.worktree, 'symbolic-ref', 'HEAD'), git(w.worktree, 'status', '--porcelain')], [theirs, false, 'refs/heads/T-1-x', '']);
  });

  test(`abortLeftRebase: a commit put on the branch by hand during the rebase, for ${name}: the rebase is aborted and the commit stays`, async () => {
    const w = await conflicting();
    await stoppedRebase(w, own);
    const theirs = commitByHand(w);
    assert.equal(await abortLeftRebase(w.worktree), true);
    assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), await rebaseInProgress(w.worktree), git(w.worktree, 'symbolic-ref', 'HEAD'), git(w.worktree, 'status', '--porcelain')], [theirs, false, 'refs/heads/T-1-x', '']);
  });
}

test('abortLeftRebase: a rebase that Git does with patches (rebase.backend) is aborted too, and a commit put on the branch by hand stays', async () => {
  const w = await world(CONFLICTS);
  git(w.repo, 'config', 'rebase.backend', 'apply');
  await stoppedRebase(w);
  await readFile(git(w.worktree, 'rev-parse', '--git-path', 'rebase-apply/orig-head'), 'utf8');
  const theirs = commitByHand(w);
  assert.equal(await abortLeftRebase(w.worktree), true);
  assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), await rebaseInProgress(w.worktree), git(w.worktree, 'status', '--porcelain')], [theirs, false, '']);
});

test('abortLeftRebase: with rebase.autoStash on, what Git put aside before the rebase is in the worktree again', async () => {
  // An edit that no change of the factory takes, so it is still uncommitted when the rebase begins.
  const w = await world({ ...CONFLICTS, base: { ...BASE, '.env': 'a\n' } });
  git(w.repo, 'config', 'rebase.autoStash', 'true');
  await put(w.worktree, { '.env': 'mine\n' });
  await stoppedRebase(w);
  assert.equal(await readFile(join(w.worktree, '.env'), 'utf8'), 'a\n');
  assert.equal(await abortLeftRebase(w.worktree), true);
  assert.deepEqual([await readFile(join(w.worktree, '.env'), 'utf8'), await rebaseInProgress(w.worktree), git(w.repo, 'stash', 'list')], ['mine\n', false, '']);
});

for (const [name, script, why] of [['finds none', 'exit 1', /^Error: git update-ref failed: .*refs\/heads\/T-1-x/u], ['fails', 'echo "fatal: no room left" >&2; exit 128', /^Error: git rev-parse failed: fatal: no room left$/u]] as const) {
  test(`abortLeftRebase: a look at the branch that ${name} while it holds a commit made by hand: it throws, the commit stays, and the rebase is aborted once Git can look`, async () => {
    const w = await world(CONFLICTS);
    await stoppedRebase(w);
    const theirs = commitByHand(w);
    const held = await stateOf(w);
    await fakeGit(w, 'refs/heads/T-1-x^{commit}', script);
    await assert.rejects(abortLeftRebase(w.worktree), why);
    process.env.PATH = PATH;
    assert.deepEqual([await stateOf(w), await rebaseInProgress(w.worktree)], [held, true]);
    assert.equal(await abortLeftRebase(w.worktree), true);
    assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), await rebaseInProgress(w.worktree), git(w.worktree, 'status', '--porcelain')], [theirs, false, '']);
  });
}

for (const [name, autoStash] of [['', false], [', with what Git put aside before the rebase', true]] as const) {
  test(`abortLeftRebase: a branch that is gone is made again where the rebase began${name}`, async () => {
    const w = await world({ ...CONFLICTS, base: { ...BASE, '.env': 'a\n' } });
    if (autoStash) {
      git(w.repo, 'config', 'rebase.autoStash', 'true');
      await put(w.worktree, { '.env': 'mine\n' });
    }
    await stoppedRebase(w);
    const commit = git(w.repo, 'rev-parse', 'T-1-x');
    git(w.repo, 'update-ref', '-d', 'refs/heads/T-1-x');
    assert.equal(await abortLeftRebase(w.worktree), true);
    assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), await rebaseInProgress(w.worktree), git(w.worktree, 'symbolic-ref', 'HEAD'), git(w.worktree, 'status', '--porcelain')], [commit, false, 'refs/heads/T-1-x', autoStash ? ' M .env' : '']);
    assert.equal(await readFile(join(w.worktree, '.env'), 'utf8'), autoStash ? 'mine\n' : 'a\n');
  });
}

for (const [name, byHand] of [['', false],[' that keeps a commit put on the branch by hand', true]] as const) test(`abortLeftRebase: the abort${name}, cut off after any of its commands, is done again whole`, async () => {
  for (const arg of ['--hard', 'symbolic-ref', '--quit']) {
    const w = await world(CONFLICTS);
    await stoppedRebase(w);
    const theirs = byHand ? commitByHand(w) : git(w.repo, 'rev-parse', 'T-1-x');
    // Not the calls that only look: they have --quiet.
    await fakeGit(w, arg, 'case " $* " in *" --quiet "*) ;; *) exit 1;; esac');
    await assert.rejects(abortLeftRebase(w.worktree), /failed/u);
    process.env.PATH = PATH;
    assert.deepEqual([await rebaseInProgress(w.worktree), await abortLeftRebase(w.worktree), await rebaseInProgress(w.worktree)], [true, true, false], arg);
    assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), git(w.worktree, 'symbolic-ref', 'HEAD'), git(w.worktree, 'status', '--porcelain')], [theirs, 'refs/heads/T-1-x', ''], arg);
  }
});

test('backToBase: a commit by hand of the same tree and parent: a run that needs a design proof leaves it there, for any other it holds nothing else', async () => {
  const w = await world(CONFLICTS);
  await stoppedRebase(w, true);
  const amended = git(w.repo, 'commit-tree', '-p', w.base, '-m', 'by hand', w.reviewed);
  git(w.repo, 'update-ref', 'refs/heads/T-1-x', amended);
  await assert.rejects(backToBase(w.ports, w.job), { message: `T-1-x holds ${amended.slice(0, 12)}, which is not the factory's commit of iteration 1, so it was left there` });
  assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), await rebaseInProgress(w.worktree)], [amended, false]);
  await withoutProof(w);
  assert.equal(await backToBase(w.ports, w.job), amended);
  assert.equal(git(w.repo, 'rev-parse', 'T-1-x'), w.base);
});

test('backToBase: a commit of the same tree with a second parent stays on the branch', async () => {
  const w = await world(CONFLICTS);
  const merged = git(w.repo, 'commit-tree', '-p', w.base, '-p', w.target, '-m', 'merged', w.reviewed);
  git(w.repo, 'update-ref', 'refs/heads/T-1-x', merged);
  await assert.rejects(backToBase(w.ports, w.job), /which is not the factory's commit of iteration 1/u);
  assert.equal(git(w.repo, 'rev-parse', 'T-1-x'), merged);
});

test('backToBase: a worktree on another branch throws, and neither branch moves', async () => {
  const w = await world(CONFLICTS);
  git(w.repo, 'update-ref', 'refs/heads/T-1-x', w.change);
  git(w.worktree, 'symbolic-ref', 'HEAD', 'refs/heads/other');
  git(w.repo, 'update-ref', 'refs/heads/other', w.change);
  await assert.rejects(backToBase(w.ports, w.job), { message: 'the worktree is not on T-1-x, so the change was not put back on its base' });
  assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), git(w.repo, 'rev-parse', 'other')], [w.change, w.change]);
});

for (const [arg, command, left] of [['reset: the reviewed change back on its base', 'update-ref', 'change'], ['--mixed', 'reset', 'base']] as const) {
  test(`backToBase: a git ${command} that fails, once the rebase is aborted, throws with its words`, async () => {
    const w = await world(CONFLICTS);
    await withoutProof(w);
    await stoppedRebase(w);
    const commit = git(w.repo, 'rev-parse', 'T-1-x');
    await fakeGit(w, arg, 'echo "fatal: no room left" >&2; exit 128');
    await assert.rejects(backToBase(w.ports, w.job), { message: `git ${command} failed: fatal: no room left` });
    process.env.PATH = PATH;
    assert.equal(git(w.repo, 'rev-parse', 'T-1-x'), left === 'base' ? w.base : commit);
    // What a Retry's Commit does over either.
    await stoppedRebase(w);
  });
}

test('abortLeftRebase: the factory\'s own is aborted; one begun or gone on with by hand stays; without one, nothing', async () => {
  for (const own of [false, true]) {
    const w = await world(CONFLICTS);
    assert.equal(await abortLeftRebase(w.worktree), false);
    await stoppedRebase(w, own);
    const commit = git(w.repo, 'rev-parse', 'T-1-x');
    assert.equal(await abortLeftRebase(w.worktree), true);
    assert.deepEqual([await rebaseInProgress(w.worktree), git(w.worktree, 'symbolic-ref', 'HEAD'), git(w.repo, 'rev-parse', 'T-1-x'), git(w.worktree, 'status', '--porcelain')], [false, 'refs/heads/T-1-x', commit, '']);
    // Begun by hand on the same branch.
    assert.throws(() => git(w.worktree, 'rebase', '-q', w.target));
    const held = await filesOf(w.worktree);
    assert.equal(await abortLeftRebase(w.worktree), false);
    assert.deepEqual([await rebaseInProgress(w.worktree), await filesOf(w.worktree)], [true, held]);
  }
  // The factory's, which a person went on with: the first of two commits resolved, the second in conflict.
  const w = await world(CONFLICTS);
  await stoppedRebase(w);
  git(w.worktree, 'rebase', '--abort');
  await put(w.worktree, { 'a.txt': 'due\ntwo\nthree\n' });
  git(w.worktree, 'commit', '-q', '-a', '-m', 'second');
  assert.deepEqual(await rebaseOnto(w.worktree, w.target), { kind: 'conflict', files: ['a.txt'] });
  await put(w.worktree, { 'a.txt': 'both\ntwo\nthree\n' });
  git(w.worktree, 'add', 'a.txt');
  assert.throws(() => git(w.worktree, '-c', 'core.editor=true', 'rebase', '--continue'));
  assert.deepEqual([await rebaseInProgress(w.worktree), await abortLeftRebase(w.worktree), await rebaseInProgress(w.worktree)], [true, false, true]);
});

test('abortLeftRebase: an abort of the factory\'s own kind of rebase that was cut off after any of its commands is done again whole', async () => {
  for (const done of [1, 2, 3]) {
    const w = await world(CONFLICTS);
    await stoppedRebase(w, true);
    const commit = git(w.repo, 'rev-parse', 'T-1-x');
    // abortRebase's, before its rebase --quit.
    const commands = [['update-ref', '--no-deref', '-m', 'rebase (abort)', 'HEAD', commit], ['reset', '-q', '--hard'], ['symbolic-ref', '-m', 'rebase (abort)', 'HEAD', 'refs/heads/T-1-x']];
    commands.slice(0, done).forEach((args) => git(w.worktree, ...args));
    assert.deepEqual([await rebaseInProgress(w.worktree), await abortLeftRebase(w.worktree), await rebaseInProgress(w.worktree)], [true, true, false], `after ${done}`);
    assert.deepEqual([git(w.worktree, 'symbolic-ref', 'HEAD'), git(w.repo, 'rev-parse', 'T-1-x'), git(w.worktree, 'status', '--porcelain')], ['refs/heads/T-1-x', commit, '']);
  }
});

test('abortLeftRebase: a person\'s own rebase whose abort was cut off stays, whatever that abort wrote, also after an abort of the factory\'s', async () => {
  for (const said of ['rebase (abort)', 'rebase (abort): returning to refs/heads/T-1-x']) {
    const w = await world(CONFLICTS);
    await stoppedRebase(w, true);
    assert.equal(await abortLeftRebase(w.worktree), true);
    const commit = git(w.repo, 'rev-parse', 'T-1-x');
    assert.throws(() => git(w.worktree, 'rebase', '-q', w.target));
    git(w.worktree, 'update-ref', '--no-deref', '-m', said, 'HEAD', commit);
    assert.equal(git(w.worktree, 'log', '-g', '-1', '--format=%gs', 'HEAD'), said);
    const held = await stateOf(w);
    assert.deepEqual([await abortLeftRebase(w.worktree), await rebaseInProgress(w.worktree)], [false, true], said);
    assert.deepEqual(await stateOf(w), held);
  }
});

const NAMES_IGNORED = { ...BASE, '.gitignore': 'node_modules/\n*.log\nspot~*\n' };

// A repository of its own in the worktree, with a file of its own.
async function innerRepository(w: World): Promise<void> {
  await put(w.worktree, { 'inner/x.txt': 'mine\n' });
  git(join(w.worktree, 'inner'), 'init', '-q');
  git(join(w.worktree, 'inner'), 'add', '.');
  git(join(w.worktree, 'inner'), 'commit', '-q', '-m', 'inner');
}

// Each refusal: the world, what is changed in it, and what movesOnto is asked with. why: what its log
// line says; without it the answer is no without a line, since the run never takes this way.
const refusals: Array<{ name: string; files?: Parameters<typeof world>[0]; set?: (w: World) => Promise<unknown> | unknown; ports?: (w: World) => OntoPorts; job?: Partial<Job>; into?: Partial<MergedInto>; why?: RegExp }> = [
  { name: 'no steps', ports: (w) => ({ ...w.ports, settings: {} }) },
  { name: 'a run that takes no Fix on its workflow', ports: (w) => ({ ...w.ports, settings: { steps: { ...w.ports.settings.steps!, takesGuardFix: async () => false } } }) },
  { name: 'recovery data that do not verify', ports: (w) => ({ ...w.ports, settings: { steps: { ...w.ports.settings.steps!, takesGuardFix: () => Promise.reject(new Error('recovery data invalid')) } } }), why: /recovery data invalid/u },
  { name: 'a landing\'s recovery', job: { landing_recovery: {} as Job['landing_recovery'] } },
  { name: 'another base than the merge\'s', into: { base: 'f'.repeat(40) }, why: /another base or target/u },
  { name: 'another base in job.json', job: { base_commit: 'f'.repeat(40) }, why: /another base or target/u },
  { name: 'another target than the merge\'s', job: { target_commit: 'f'.repeat(40) }, why: /another base or target/u },
  { name: 'a .gitignore that the target changed', files: { target: { ...TARGET, 'new/.gitignore': 'x\n' } }, why: /it changed new\/\.gitignore/u },
  { name: 'a worktree on another branch', set: (w) => git(w.worktree, 'switch', '-q', '-c', 'other'), why: /not on T-1-x/u },
  { name: 'a worktree without a branch', set: (w) => git(w.worktree, 'checkout', '-q', '--detach'), why: /not on T-1-x/u },
  { name: 'a changed file that no reviewer saw', set: (w) => put(w.worktree, { 'b.txt': 'unseen\n' }), why: /does not hold the reviewed change/u },
  { name: 'a new file that no reviewer saw', set: (w) => put(w.worktree, { 'unseen.txt': 'unseen\n' }), why: /does not hold the reviewed change/u },
  { name: 'an ignored file in the way', files: { target: { ...TARGET, 'x/data.log/part.txt': 'part\n' } }, set: (w) => put(w.worktree, { 'x/data.log': 'mine\n' }), why: /overwrite ignored files of the worktree \(x\/data\.log\)/u },
  // On the target it would be an ignored file, so the change would lose it.
  { name: 'an edited file that .gitignore names and the target no longer tracks', files: { base: { ...BASE, 'kept.log': 'a\n' }, target: { ...TARGET, 'kept.log': null }, change: { ...CHANGE, 'kept.log': 'mine\n' } }, why: /would lose kept\.log there/u },
  // A file against a folder: Git's name for the file is in neither side.
  { name: 'an ignored file under the name that Git gives the target\'s file', files: { base: NAMES_IGNORED, target: { ...TARGET, spot: 'theirs\n' }, change: { ...CHANGE, 'spot/in.txt': 'mine\n' } }, set: (w) => put(w.worktree, { [`spot~${w.target}`]: 'unseen\n' }), why: /overwrite spot~[0-9a-f]{40}, which no review showed/u },
  { name: 'a name that Git gives the change\'s file and .gitignore names', files: { base: NAMES_IGNORED, target: { ...TARGET, 'spot/in.txt': 'theirs\n' }, change: { ...CHANGE, spot: 'mine\n' } }, why: /would lose spot~[0-9a-f]{40} there/u },
  { name: 'an edited file that the target gave a credential\'s name', files: { target: { 'a.txt': null, 'conf/.env': 'one\ntwo\nthree\n' } }, why: /would lose conf\/\.env there/u },
  // What an iteration's change leaves out, so its tree does not tell.
  { name: 'a changed file with a credential\'s name', files: { base: { ...BASE, '.env': 'a\n' } }, set: (w) => put(w.worktree, { '.env': 'mine\n' }), why: /: \.env is not as the reviewers saw it$/u },
  { name: 'a new file with a credential\'s name in the way', files: { target: { ...TARGET, 'conf/.env': 'theirs\n' } }, set: (w) => put(w.worktree, { 'conf/.env': 'mine\n' }), why: /Git would not make the move: error: .*conf\/\.env/u },
  { name: 'a repository of its own in the way', files: { target: { ...TARGET, 'inner/x.txt': 'theirs\n' } }, set: innerRepository, why: /Git would not make the move: error: .*inner\/x\.txt/u },
  { name: 'a repository of its own that would get a new file of the target\'s', files: { target: { ...TARGET, 'inner/y.txt': 'theirs\n' } }, set: innerRepository, why: /overwrite inner, which no review showed/u },
  { name: 'an ignored link where the target brings a folder', files: { target: { ...TARGET, 'x/in.txt': 'theirs\n' }, base: { ...BASE, '.gitignore': 'node_modules/\n*.log\nx\n' } }, set: (w) => symlink('b.txt', join(w.worktree, 'x')), why: /overwrite ignored files of the worktree \(x\)/u },
  { name: 'a meta.json that cannot be read', set: (w) => writeFile(join(w.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), '{ not json'), why: /JSON/u },
  { name: 'an iteration without a recorded tree', set: (w) => writeFile(join(w.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), JSON.stringify({ base_commit: w.base })), why: /does not hold the reviewed change/u },
];

for (const { name, files, set, ports, job, into, why } of refusals) {
  test(`movesOnto: a no for ${name}, and nothing changes`, async () => {
    const w = await world(files);
    await set?.(w);
    const held = await stateOf(w);
    assert.equal(await movesOnto(ports?.(w) ?? w.ports, { ...w.job, ...job }, { ...w.into, ...into }, w.tree), false);
    assert.deepEqual(await stateOf(w), held);
    assert.equal(logged.mock.callCount(), why === undefined ? 0 : 1);
    if (why !== undefined) {
      assert.match(String(logged.mock.calls[0]!.arguments[0]), why);
    }
  });
}

// Files whose list of paths, each with its NUL, ends exactly where the reviewed tree's build stops to read:
// one byte past MAX_PATCH_BYTES, after a whole entry. They sort before every file the cases below look at.
const listToTheCut = (content: string): Files => {
  const folder = `bulk/${Array.from({ length: 4 }, () => 'd'.repeat(250)).join('/')}/`;
  const count = MAX_PATCH_BYTES / 1024;
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`${folder}${String(index).padStart(1023 - folder.length + (index === 0 ? 1 : 0), '0')}`, content]));
};

for (const { name, files, unseen, why } of [
  { name: 'a new file where the target brings one', files: { change: { 'a.txt': 'mine\n', ...listToTheCut('new\n') } }, unseen: 'new/target.txt', why: /Git would not make the move: error: .*new\/target\.txt/u },
  { name: 'an edit of a tracked file', files: { base: { ...BASE, ...listToTheCut('old\n'), 'tail.txt': 'tail\n' }, target: { 'b.txt': 'theirs\n' }, change: listToTheCut('new\n') }, unseen: 'tail.txt', why: /tail\.txt is not as the reviewers saw it$/u },
]) {
  test(`movesOnto: a no when the list of paths is cut before ${name} that no reviewer saw, and it survives`, async () => {
    const w = await world(files);
    await put(w.worktree, { [unseen]: 'unseen\n' });
    // The tree does not tell: the file is past the cut.
    assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
    const held = await stateOf(w);
    assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
    assert.deepEqual(await stateOf(w), held);
    assert.equal(await readFile(join(w.worktree, unseen), 'utf8'), 'unseen\n');
    assert.match(String(logged.mock.calls[0]!.arguments[0]), why);
  });
}

// Git is told not to look at b.txt, which the target changes in the first case and nobody in the second: the
// move writes each file that is not the index's, so an edit of either would be lost.
for (const mark of ['--assume-unchanged', '--skip-worktree']) {
  for (const { whose, target } of [
    { whose: 'that the target changes', target: { ...TARGET, 'b.txt': 'theirs\n' } },
    { whose: 'that the target leaves alone', target: TARGET },
  ]) {
    test(`movesOnto: a no for an edit that ${mark} hides in a file ${whose}, and it survives`, async () => {
      const w = await world({ target });
      git(w.worktree, 'update-index', mark, 'b.txt');
      // The mark alone is no reason.
      assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
      await put(w.worktree, { 'b.txt': 'unseen\n' });
      // The tree does not tell: Git's comparison passes the file over.
      assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
      const flags = git(w.worktree, 'ls-files', '-v');
      const held = await stateOf(w);
      assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
      assert.deepEqual([await stateOf(w), git(w.worktree, 'ls-files', '-v')], [held, flags]);
      assert.equal(await readFile(join(w.worktree, 'b.txt'), 'utf8'), 'unseen\n');
      assert.match(String(logged.mock.calls[0]!.arguments[0]), /: b\.txt is not as the reviewers saw it$/u);
      // Nor does the move itself write the file.
      await assertKept(w, 'b.txt is not as the reviewers saw it');
    });
  }
}

// With core.ignoreCase Git passes over a new file whose name differs from a tracked one only in case.
const HIDDEN = { base: { ...BASE, 's.txt': 'small\n' }, ignoreCase: true };

for (const { where, target, unseen } of [
  { where: 'where the target brings one', target: { ...TARGET, 'S.TXT': 'theirs\n' }, unseen: 'S.TXT' },
  { where: 'that an ignore rule names too', target: { ...TARGET, 'S.log': 'theirs\n' }, unseen: 'S.log' },
]) {
  test(`movesOnto: a no for a new file that core.ignoreCase hides ${where}, and it survives`, async () => {
    const w = await world({ ...HIDDEN, base: { ...HIDDEN.base, 's.log': 'small\n' }, target });
    await put(w.worktree, { [unseen]: 'unseen\n' });
    // Neither the tree nor Git's lists tell.
    assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
    assert.ok(!git(w.worktree, 'ls-files', '--others').split('\n').includes(unseen));
    const held = await stateOf(w);
    assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
    assert.deepEqual(await stateOf(w), held);
    assert.equal(await readFile(join(w.worktree, unseen), 'utf8'), 'unseen\n');
    assert.match(String(logged.mock.calls[0]!.arguments[0]), /: core\.ignoreCase is on/u);
    // Nor does the move itself write the file.
    await assertKept(w, `the merge would overwrite ${unseen}, which no review showed`);
  });
}

test('movesOnto: a no with core.ignoreCase on, from the first look and without any name that it hides; switched off, a yes', async () => {
  const w = await world({ ignoreCase: true });
  assert.equal(await movesOnto(w.ports, w.job, w.into), false);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  git(w.repo, 'config', 'core.ignoreCase', 'false');
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
});

for (const { name, files } of [
  // On the target Git would hide the change's file, so the next iteration's change would lose it.
  { name: 'a new file beside one that the target brings', files: { target: { ...TARGET, 'S.TXT': 'theirs\n' }, change: { ...CHANGE, 's.txt': 'mine\n' } } },
  { name: 'an edited file beside another of the base', files: { base: { ...BASE, 's.txt': 'small\n', 'S.TXT': 'large\n' }, change: { ...CHANGE, 's.txt': 'mine\n' } } },
  { name: 'an edited file that the target renamed beside another', files: { base: { ...BASE, 's.txt': 'small\n' }, target: { 'a.txt': null, 'S.TXT': 'one\ntwo\nthree\n' } } },
]) {
  test(`movesOnto: a no with core.ignoreCase on for ${name} whose name differs only in case; without the setting a yes`, async () => {
    const w = await world({ ...files, ignoreCase: true });
    const held = await stateOf(w);
    assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
    assert.deepEqual(await stateOf(w), held);
    assert.match(String(logged.mock.calls[0]!.arguments[0]), /: core\.ignoreCase is on/u);
    const apart = await world(files);
    assert.equal(await movesOnto(apart.ports, apart.job, apart.into, apart.tree), true);
  });
}

// "caf" and the byte 0xe9, and the name it is read as: U+FFFD in the byte's place, which another file may have.
const ODD_NAME = { odd: Buffer.from([0x63, 0x61, 0x66, 0xe9]), readAs: `caf${String.fromCodePoint(0xfffd)}` };

test('movesOnto: a no for an edit of a file whose name is not UTF-8 and reads like another\'s, and it survives; without an edit such a file is no reason', async () => {
  const { odd, readAs } = ODD_NAME;
  const w = await world({ base: { ...BASE, [readAs]: 'even\n' }, odd });
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
  await writeFile(inBytes(w.worktree, odd), 'unseen\n');
  // The tree does not tell: it was built with the other file.
  assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
  const held = await stateOf(w);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  assert.deepEqual(await stateOf(w), held);
  assert.equal(await readFile(inBytes(w.worktree, odd), 'utf8'), 'unseen\n');
  assert.match(String(logged.mock.calls[0]!.arguments[0]), new RegExp(`: ${readAs} is not as the reviewers saw it$`, 'u'));
  // Nor does the move itself write the file.
  await assertKept(w, `${readAs} is not as the reviewers saw it`);
  assert.equal(await readFile(inBytes(w.worktree, odd), 'utf8'), 'unseen\n');
});

test('movesOnto: a no for a new file whose name is not UTF-8 and reads like a reviewed one\'s where the target brings one; where nobody does, a yes, and the move leaves it', async () => {
  const { odd, readAs } = ODD_NAME;
  const change = { ...CHANGE, [readAs]: 'even\n' };
  const w = await world({ change, target: { 'a.txt': 'ONE\ntwo\nthree\n' }, renamed: { from: 'b.txt', to: odd } });
  await writeFile(inBytes(w.worktree, odd), 'unseen\n');
  // The tree does not tell: it was built with the other file.
  assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  assert.equal(await readFile(inBytes(w.worktree, odd), 'utf8'), 'unseen\n');
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /Git would not make the move: error: .*caf/u);
  const apart = await world({ change });
  await writeFile(inBytes(apart.worktree, odd), 'unseen\n');
  assert.equal(await movesOnto(apart.ports, apart.job, apart.into, apart.tree), true);
  await moveOnto(apart.ports, apart.job, cleanOnto(apart));
  assert.equal(await readFile(inBytes(apart.worktree, odd), 'utf8'), 'unseen\n');
});

test('movesOnto: a no when the target gave an edited file a name that is not UTF-8 and reads like another\'s: the next change would lose the edit', async () => {
  const { odd, readAs } = ODD_NAME;
  const w = await world({ base: { ...BASE, [readAs]: 'even\n' }, target: { 'b.txt': 'theirs\n' }, renamed: { from: 'a.txt', to: odd } });
  // The merge has the edit under the new name, as a change of a file that the target has.
  assert.match(git(w.repo, '-c', 'core.quotePath=true', 'diff', '--name-status', w.target, w.tree), /^M\t"caf\\351"$/mu);
  const held = await stateOf(w);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  assert.deepEqual(await stateOf(w), held);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /git diff listed a name that is not UTF-8$/u);
  // What the no is for: the tree of the next iteration holds the other file in its place.
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.equal(await readFile(inBytes(w.worktree, odd), 'utf8'), 'one\ntwo\nTHREE\n');
  assert.equal(git(w.repo, 'diff', '--name-only', w.target, await worktreeTree(w.worktree, w.target)), 'change.txt');
});

// A folder that Git may write into but not list (mode 0300): it says so in a warning alone, and leaves out what
// is in it. The folder can be listed again after work, and while look runs in it.
const ROOT_LISTS = process.getuid?.() === 0 ? 'root lists every folder' : false;
async function unlistable(folder: string, work: (look: <T>(read: () => Promise<T>) => Promise<T>) => Promise<void>): Promise<void> {
  await chmod(folder, 0o300);
  try {
    await work(async (read) => {
      await chmod(folder, 0o700);
      try {
        return await read();
      } finally {
        await chmod(folder, 0o300);
      }
    });
  } finally {
    await chmod(folder, 0o700);
  }
}

for (const { name, folder, why } of [
  { name: 'a new folder', folder: 'x', why: /Git would not make the move: error: .*x\/new\.txt/u },
  { name: 'an ignored folder', folder: 'node_modules', why: /overwrite node_modules\/new\.txt, which no review showed/u },
]) {
  test(`movesOnto: a no for ${name} that Git cannot list, with a file that no reviewer saw where the target brings one, and it survives`, { skip: ROOT_LISTS }, async () => {
    const w = await world({ target: { ...TARGET, [`${folder}/new.txt`]: 'theirs\n' } });
    const unseen = `${folder}/new.txt`;
    await put(w.worktree, { [unseen]: 'unseen\n' });
    await unlistable(join(w.worktree, folder), async (look) => {
      // The tree does not tell, and Git's list ends well without the file.
      assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
      assert.ok(!git(w.worktree, 'ls-files', '--others').split('\n').includes(unseen));
      const held = await look(() => stateOf(w));
      assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
      assert.deepEqual(await look(() => stateOf(w)), held);
      assert.equal(await readFile(join(w.worktree, unseen), 'utf8'), 'unseen\n');
      assert.match(String(logged.mock.calls[0]!.arguments[0]), why);
      // Nor does the move itself write the file.
      await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), { code: 'mr_failed' });
      assert.deepEqual(await look(() => stateOf(w)), held);
    });
  });
}

test('movesOnto: a no for a folder that Git cannot list where the target brings a file, which Git only warns of; one that is in nobody\'s way is no reason, and its file survives', { skip: ROOT_LISTS }, async () => {
  const w = await world({ target: { ...TARGET, x: 'theirs\n' } });
  await put(w.worktree, { 'x/new.txt': 'unseen\n' });
  await unlistable(join(w.worktree, 'x'), async () => {
    assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
    assert.match(String(logged.mock.calls[0]!.arguments[0]), /Git would not make the move: warning: could not open directory 'x\/': Permission denied/u);
  });
  const apart = await world();
  await put(apart.worktree, { 'x/new.txt': 'unseen\n' });
  await unlistable(join(apart.worktree, 'x'), async () => {
    assert.equal(await movesOnto(apart.ports, apart.job, apart.into, apart.tree), true);
    await moveOnto(apart.ports, apart.job, cleanOnto(apart));
    assert.equal(await readFile(join(apart.worktree, 'x/new.txt'), 'utf8'), 'unseen\n');
  });
});

for (const { name, target, path } of [
  { name: 'a file where the base has a folder', target: { dir: 'theirs\n' }, path: 'dir' },
  { name: 'a folder where the base has a file', target: { 'b.txt': null, 'b.txt/in.txt': 'theirs\n' }, path: 'b.txt/in.txt' },
]) {
  test(`movesOnto: a yes when the target brings ${name}: the reviewed files that it removes are in nobody's way`, async () => {
    const w = await world({ base: { ...BASE, 'dir/in.txt': 'in\n', 'dir/deep/in.txt': 'in\n' }, target });
    assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
    await moveOnto(w.ports, w.job, cleanOnto(w));
    assert.equal(await readFile(join(w.worktree, path), 'utf8'), 'theirs\n');
  });
}

test('movesOnto: a no for an ignored file in a folder where the target brings a file', async () => {
  const w = await world({ base: { ...BASE, 'dir/in.txt': 'in\n' }, target: { dir: 'theirs\n' } });
  await put(w.worktree, { 'dir/own.log': 'mine\n' });
  const held = await stateOf(w);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  assert.deepEqual(await stateOf(w), held);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /overwrite ignored files of the worktree \(dir\/own\.log\)/u);
});

test('movesOnto: a yes for a file committed with other line ends than .gitattributes asks for, which Git always calls changed; a no for an edit of it', async () => {
  const w = await world({ base: { ...BASE, 'crlf.txt': 'one\r\ntwo\r\n' }, target: { 'b.txt': 'theirs\n' } });
  // The index knows the file since before the rule, so Git's list of the worktree does not show it.
  await utimes(join(w.worktree, 'crlf.txt'), 1_000_000, 1_000_000);
  git(w.worktree, 'update-index', '-q', '--refresh');
  await put(w.repo, { '.git/info/attributes': 'crlf.txt text\n' });
  assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
  git(w.worktree, 'update-index', '--assume-unchanged', 'crlf.txt');
  await put(w.worktree, { 'crlf.txt': 'one\r\nTWO\r\n' });
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /crlf\.txt is not as the reviewers saw it$/u);
});

test('movesOnto: a no in a sparse checkout, also when every reviewed file is there: it can leave out what the target brings, and Git takes no edit of that', async () => {
  const w = await world({ target: { ...TARGET, 'outside/new.txt': 'theirs\n' } });
  const files = await filesOf(w.worktree);
  git(w.worktree, 'sparse-checkout', 'set', '--no-cone', '/*', '!/outside/');
  assert.deepEqual(await filesOf(w.worktree), files);
  assert.equal(await worktreeTree(w.worktree, w.base), w.reviewed);
  const held = await stateOf(w);
  for (const tree of [undefined, w.tree]) {
    assert.equal(await movesOnto(w.ports, w.job, w.into, tree), false);
    assert.match(String(logged.mock.calls.at(-1)!.arguments[0]), /: core\.sparseCheckout is on/u);
  }
  assert.deepEqual(await stateOf(w), held);
  // The move itself leaves nothing out. What the no is for: the Fix's edit of the file could not be published.
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.deepEqual(await filesOf(w.worktree), { ...MERGED_FILES, 'outside/new.txt': 'theirs\n' });
  assert.equal(git(w.worktree, 'status', '--porcelain'), ' M a.txt\n?? change.txt');
  await put(w.worktree, { 'outside/new.txt': 'mended\n' });
  await assert.rejects(worktreeTree(w.worktree, w.target), /sparse-checkout/u);
  // Switched off again, it is no reason.
  const apart = await world();
  git(apart.worktree, 'sparse-checkout', 'set', '--no-cone', '/*');
  git(apart.worktree, 'sparse-checkout', 'disable');
  assert.equal(await movesOnto(apart.ports, apart.job, apart.into, apart.tree), true);
});

test('moveOnto: with core.ignoreStat on, an edit of a file that the target brought is still seen after the move', async () => {
  const w = await world();
  git(w.repo, 'config', 'core.ignoreStat', 'true');
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
  await assertMoved(w, await moveOnto(w.ports, w.job, cleanOnto(w)));
  await put(w.worktree, { 'new/target.txt': 'mended\n' });
  assert.equal(git(w.repo, 'show', `${await worktreeTree(w.worktree, w.target)}:new/target.txt`), 'mended');
});

test('movesOnto: a no when the target moved an edited file into the Task directory: the next change would lose the edit; a deletion there is lost too', async () => {
  const w = await world({ target: { 'a.txt': null, '.software-factory/a.txt': 'one\ntwo\nthree\n' } });
  // The merge has the edit under the new name, as a change of a file that the target has.
  assert.equal(git(w.repo, 'diff', '--name-status', w.target, w.tree), 'M\t.software-factory/a.txt\nA\tchange.txt');
  git(w.repo, 'rm', '-q', '--cached', '.software-factory/a.txt');
  const deleted = git(w.repo, 'write-tree');
  const held = await stateOf(w);
  for (const tree of [w.tree, deleted]) {
    assert.equal(await movesOnto(w.ports, w.job, w.into, tree), false);
    assert.match(String(logged.mock.calls.at(-1)!.arguments[0]), /would lose \.software-factory\/a\.txt there/u);
  }
  assert.deepEqual(await stateOf(w), held);
  // What the no is for.
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.equal(await readFile(join(w.worktree, '.software-factory/a.txt'), 'utf8'), 'one\ntwo\nTHREE\n');
  assert.equal(git(w.repo, 'diff', '--name-only', w.target, await worktreeTree(w.worktree, w.target)), 'change.txt');
});

test('movesOnto: a no for a merge whose tree has a submodule that the target does not have: no change of the factory takes one', async () => {
  const w = await world();
  git(w.repo, 'read-tree', w.tree);
  git(w.repo, 'update-index', '--add', '--cacheinfo', `160000,${w.base},module`);
  assert.equal(await movesOnto(w.ports, w.job, w.into, git(w.repo, 'write-tree')), false);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /would lose module there/u);
});

test('movesOnto: a no when Git\'s trial of the move ends well but writes anything at all to stderr, an empty line too', async () => {
  const w = await world();
  await fakeGit(w, '-n', 'echo >&2');
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), false);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /Git would not make the move: it gave no reason$/u);
});

test('movesOnto: a no when the target moved a submodule;a file with a credential\'s name that is in nobody\'s way is no reason', async () => {
  const module = join(temp, 'module');
  await mkdir(module);
  git(module, 'init', '-q');
  await put(module, { 'm.txt': 'm\n' });
  git(module, 'add', '.');
  git(module, 'commit', '-q', '-m', 'module');
  const w = await world();
  git(w.repo, 'submodule', '--quiet', 'add', module, 'module');
  git(w.repo, 'commit', '-q', '-m', 'submodule');
  const withModule = git(w.repo, 'rev-parse', 'HEAD');
  await put(w.worktree, { '.env': 'mine\n' });
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
  const held = await stateOf(w);
  assert.equal(await movesOnto(w.ports, { ...w.job, target_commit: withModule }, { ...w.into, commit: withModule }), false);
  assert.deepEqual(await stateOf(w), held);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /it changed module$/u);
});

test('conflictAt: a line both sides changed and a file one side deleted, as Git writes them, whatever the user\'s conflict style; the checkout stays as it is', async () => {
  const w = await world({
    target: { 'a.txt': 'ONE\ntwo\nthree\n', 'b.txt': null },
    change: { 'a.txt': 'uno\ntwo\nthree\n', 'b.txt': 'mine\n', 'change.txt': 'change\n' },
  });
  const held = await stateOf(w);
  const { onto, said } = await conflictAt(optionsOf(w), w.into, w.change);
  assert.deepEqual([onto.target, onto.files], [w.target, ['a.txt', 'b.txt']]);
  assert.equal(git(w.repo, 'show', `${onto.tree}:a.txt`), `<<<<<<< ${w.target}\nONE\n=======\nuno\n>>>>>>> ${w.change}\ntwo\nthree`);
  assert.equal(git(w.repo, 'show', `${onto.tree}:b.txt`), 'mine');
  assert.equal(git(w.repo, 'show', `${onto.tree}:change.txt`), 'change');
  assert.deepEqual(said, [
    'CONFLICT (content): Merge conflict in a.txt',
    'CONFLICT (modify/delete): b.txt deleted in origin/main and modified in your change.  Version your change of b.txt left in tree.',
  ]);
  assert.deepEqual(await stateOf(w), held);
  assert.equal(git(w.repo, 'status', '--porcelain'), '');
});

test('conflictAt: a file against a folder of its name keeps the id in the file\'s name; a name with a space and a letter outside ASCII is whole', async () => {
  const w = await world({
    target: { 'spot/inside.txt': 'theirs\n', 'dir/ä b.txt': 'theirs\n' },
    change: { spot: 'mine\n', 'dir/ä b.txt': 'mine\n' },
  });
  const { onto, said } = await conflictAt({ ...optionsOf(w) }, { ...w.into, ref: 'origin/release-2' }, w.change);
  assert.deepEqual([...onto.files!].sort(), ['dir/ä b.txt', `spot~${w.change}`]);
  assert.equal(said.length, 2);
  assert.ok(said.includes('CONFLICT (add/add): Merge conflict in dir/ä b.txt'), said.join('\n'));
  const folder = said.find((line) => line.startsWith('CONFLICT (file/directory)'))!;
  assert.ok(folder.includes(`from your change`) && folder.includes(`spot~${w.change}`), folder);
  assert.ok(!folder.includes(` ${w.change} `) && !folder.includes(w.target), folder);
});

test('conflictAt throws for a merge without a conflict, for a commit that is not there and for a limit that is over', async () => {
  const w = await world();
  await assert.rejects(conflictAt(optionsOf(w), w.into, w.change), /found no conflict/u);
  await assert.rejects(conflictAt(optionsOf(w), w.into, 'f'.repeat(40)), /git merge-tree failed: .*f{40}/u);
  await fakeGit(w, 'merge-tree', 'exec sleep 30');
  await assert.rejects(conflictAt({ ...optionsOf(w), gitTimeoutMs: 200 }, w.into, w.change), /git merge-tree did not finish within /u);
});

test('conflictAt for a part: with the old version of the ticket below as merge base only the change\'s file is in conflict; without it a file that only that ticket changed is too', async () => {
  // The prepared commits of the ticket below sit beside each other on main: below.txt is that ticket's alone.
  const w = await world({ change: { 'a.txt': 'uno\ntwo\nthree\n' } });
  const commit = (parent: string, files: Files): string => {
    git(w.repo, 'read-tree', parent);
    for (const [path, content] of Object.entries(files)) {
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: w.repo, input: content!, encoding: 'utf8' }).trim();
      git(w.repo, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
    }
    return git(w.repo, 'commit-tree', '-p', parent, '-m', 'made', git(w.repo, 'write-tree'));
  };
  const older = commit(w.base, { 'below.txt': 'old\n' });
  const newer = commit(w.base, { 'below.txt': 'new\n', 'a.txt': 'ONE\ntwo\nthree\n' });
  const change = commit(older, { 'a.txt': 'uno\ntwo\nthree\n' });
  const into: MergedInto = { ref: 'T-0', commit: newer, base: older };
  const { onto, said } = await conflictAt(optionsOf(w), into, change, older);
  assert.deepEqual([onto.target, onto.files, said], [newer, ['a.txt'], ['CONFLICT (content): Merge conflict in a.txt']]);
  assert.equal(git(w.repo, 'show', `${onto.tree}:below.txt`), 'new');
  assert.equal(git(w.repo, 'show', `${onto.tree}:a.txt`), `<<<<<<< ${newer}\nONE\n=======\nuno\n>>>>>>> ${change}\ntwo\nthree`);
  assert.deepEqual((await conflictAt(optionsOf(w), into, change)).onto.files, ['a.txt', 'below.txt']);
});

test('conflictAt with a merge base: a Git that does not know the option throws with the version it needs; without one its own words stay', async () => {
  const w = await world(CONFLICTS);
  await fakeGit(w, 'merge-tree', 'printf "error: unknown option \\`merge-base=x\'\\nusage: git merge-tree\\n" >&2; exit 129');
  await assert.rejects(conflictAt(optionsOf(w), w.into, w.change, w.base), { message: 'git merge-tree --merge-base needs Git 2.40 or later: error: unknown option `merge-base=x\'' });
  await assert.rejects(conflictAt(optionsOf(w), w.into, w.change), /^Error: git merge-tree failed: error: unknown option/u);
});

test('mergeTreeAt: with the commit of the ticket below as merge base, the clean tree of a change on its squash, where Git\'s own base conflicts; a Git that does not know the option throws with the version it needs', async () => {
  // The target has the ticket below as a squash, with one line changed at its landing.
  const w = await world({ target: { 'below.txt': 'landed\n', 'new/target.txt': 'target\n' }, change: { 'below.txt': 'below\n', 'change.txt': 'change\n' } });
  git(w.repo, 'checkout', '-q', '--detach', w.base);
  await put(w.repo, { 'below.txt': 'below\n' });
  git(w.repo, 'add', 'below.txt');
  git(w.repo, 'commit', '-q', '-m', 'below');
  const below = git(w.repo, 'rev-parse', 'HEAD');
  const change = git(w.repo, 'commit-tree', '-p', below, '-m', 'change', w.reviewed);
  const into: MergedInto = { ...w.into, base: below };
  const held = await stateOf(w);
  const merged = await mergeTreeAt(optionsOf(w), into, change, below);
  assert.ok(merged.clean);
  assert.equal(git(w.repo, 'diff', '--name-status', w.target, merged.tree), 'A\tchange.txt');
  const own = await mergeTreeAt(optionsOf(w), into, change);
  assert.ok(!own.clean);
  assert.deepEqual(own.listed.toString('utf8').split('\0').slice(1), ['below.txt']);
  assert.deepEqual(await stateOf(w), held);
  await fakeGit(w, 'merge-tree', 'printf "error: unknown option \\`merge-base=x\'\\nusage: git merge-tree\\n" >&2; exit 129');
  await assert.rejects(mergeTreeAt(optionsOf(w), into, change, below), { message: 'git merge-tree --merge-base needs Git 2.40 or later: error: unknown option `merge-base=x\'' });
});

test('submodulesChanged: names the .gitmodules or the submodule that a merge changes against the target, and nothing for the target\'s own', async () => {
  // The target has a submodule, which the base does not have.
  const w = await world();
  const module = (commit: string, path = 'module'): string[] => ['update-index', '--add', '--cacheinfo', `160000,${commit},${path}`];
  await put(w.repo, { '.gitmodules': '[submodule "module"]\n\tpath = module\n\turl = ./module\n' });
  git(w.repo, 'add', '.gitmodules');
  git(w.repo, ...module(w.base));
  git(w.repo, 'commit', '-q', '-m', 'submodule');
  const into: MergedInto = { ...w.into, commit: git(w.repo, 'rev-parse', 'HEAD') };
  const merged = await mergeTreeAt(optionsOf(w), into, w.change, w.base);
  assert.ok(merged.clean);
  const changedBy = async (...change: string[]): Promise<string | undefined> => {
    git(w.repo, 'read-tree', merged.tree);
    git(w.repo, ...change);
    return submodulesChanged(optionsOf(w), into, git(w.repo, 'write-tree'));
  };
  const blob = git(w.repo, 'rev-parse', 'HEAD:.gitmodules');
  const other = git(w.repo, 'rev-parse', 'HEAD:a.txt');
  // No .gitmodules but the one at the top counts to Git.
  assert.equal(await changedBy('update-index', '--add', '--cacheinfo', `100644,${blob},docs/.gitmodules`), undefined);
  assert.equal(await changedBy('update-index', '--cacheinfo', `100644,${other},.gitmodules`), '.gitmodules');
  assert.equal(await changedBy('rm', '-q', '--cached', '.gitmodules'), '.gitmodules');
  assert.equal(await changedBy(...module(w.target)), 'module');
  assert.equal(await changedBy(...module(w.base, 'lib')), 'lib');
  assert.equal(await changedBy('update-index', '--force-remove', 'module'), 'module');
  await assert.rejects(submodulesChanged(optionsOf(w), into, '0'.repeat(40)), /^Error: git diff failed/u);
  await assert.rejects(submodulesChanged({ ...optionsOf(w), signal: AbortSignal.abort() }, into, merged.tree), /^Error: /u);
});

test('conflictAt throws for a file in conflict whose name is not UTF-8: the Fix could not name it', async () => {
  const w = await world();
  const name = Buffer.from([0x78, 0xff, 0x2e, 0x74, 0x78, 0x74]);
  const side = async (content: string): Promise<string> => {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: w.repo, input: content, encoding: 'utf8' }).trim();
    const tree = execFileSync('git', ['mktree', '-z'], { cwd: w.repo, input: Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from('\0')]), encoding: 'utf8' }).trim();
    return git(w.repo, 'commit-tree', '-p', w.base, '-m', content, tree);
  };
  const [theirs, mine] = [await side('theirs\n'), await side('mine\n')];
  await assert.rejects(conflictAt(optionsOf(w), { ...w.into, commit: theirs }, mine), TypeError);
});

test('moveOnto: the files are the tree\'s, the branch is at the target, nothing is staged, ignored files stay, the base is saved', async () => {
  const w = await world();
  const job = await moveOnto(w.ports, w.job, cleanOnto(w));
  await assertMoved(w, job);
  // Once more: the base is the target already.
  await assertMoved(w, await moveOnto(w.ports, job, cleanOnto(w)));
});

test('moveOnto: a conflict\'s tree, with its markers', async () => {
  const w = await world({ target: { 'a.txt': 'ONE\ntwo\nthree\n' }, change: { 'a.txt': 'uno\ntwo\nthree\n', 'change.txt': 'change\n' } });
  const { onto } = await conflictAt(optionsOf(w), w.into, w.change);
  await moveOnto(w.ports, w.job, onto);
  assert.equal(await readFile(join(w.worktree, 'a.txt'), 'utf8'), `<<<<<<< ${w.target}\nONE\n=======\nuno\n>>>>>>> ${w.change}\ntwo\nthree\n`);
  assert.deepEqual([git(w.worktree, 'rev-parse', 'HEAD'), git(w.worktree, 'status', '--porcelain')], [w.target, ' M a.txt\n?? change.txt']);
});

// What a cut leaves after each step of a move, made by hand. saved: job.json has the new base already.
const cuts: Array<{ name: string; saved?: true; set: (w: World) => Promise<unknown> | unknown }> = [
  { name: 'the index was read', set: (w) => git(w.worktree, 'read-tree', w.reviewed) },
  { name: 'the files were half moved', set: async (w) => {
    git(w.worktree, 'read-tree', w.reviewed);
    await put(w.worktree, { 'a.txt': 'ONE\ntwo\nTHREE\n', 'gone.txt': null, 'new/target.txt': 'tar' });
  } },
  { name: 'the files were moved', set: (w) => {
    git(w.worktree, 'read-tree', w.reviewed);
    git(w.worktree, 'read-tree', '--reset', '-u', w.tree);
  } },
  { name: 'the base was saved', saved: true, set: async (w) => {
    git(w.worktree, 'read-tree', w.reviewed);
    git(w.worktree, 'read-tree', '--reset', '-u', w.tree);
    await w.jobs.write({ ...w.job, base_commit: w.target });
  } },
];

for (const { name, saved, set } of cuts) {
  test(`moveOnto made again after a cut when ${name} comes to the same end, and a Restart is possible in between`, async () => {
    const w = await world();
    await set(w);
    const job = (await w.jobs.read('app', 'T-1'))!;
    assert.equal(job.base_commit, saved === true ? w.target : w.base);
    assert.equal(await restartableBranch(w.repo, job), true);
    await assertMoved(w, await moveOnto(w.ports, job, cleanOnto(w)));
  });
}

// The Fix of iteration 1 saved now, in the job's folder; a commit is dated in whole seconds, so one made
// before is from an earlier second, and one made after from a later or the same.
async function fixSaved(w: World): Promise<void> {
  await w.jobs.writeFix('app', 'T-1', { kind: 'iteration', n: 1 }, '## Fix 1: Conflict\n\nText.\n');
}
const LONG_AGO = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
function committed(w: World, env: Record<string, string> = {}): string {
  execFileSync('git', ['commit', '-q', '-a', '-m', 'on the branch'], { cwd: w.worktree, env: { ...process.env, ...env } });
  return git(w.worktree, 'rev-parse', 'HEAD');
}

// What a person did between the save of the Fix and the move, before a move began and after a cut in it.
const begun = (w: World): void => {
  git(w.worktree, 'read-tree', w.reviewed);
};
const halfMoved = async (w: World): Promise<void> => {
  begun(w);
  await put(w.worktree, { 'gone.txt': null, 'new/target.txt': 'tar' });
};
for (const { name, before, theirs, why } of [
  { name: 'an edit of a file that the merge changes', theirs: { 'a.txt': 'by hand\n' }, why: 'a.txt is not as the reviewers saw it' },
  { name: 'an edit of a file that the merge leaves alone', theirs: { 'b.txt': 'by hand\n' }, why: 'b.txt is not as the reviewers saw it' },
  { name: 'a reviewed file that the merge leaves alone deleted', theirs: { 'b.txt': null }, why: 'b.txt is not as the reviewers saw it' },
  { name: 'an ignored file where the merge brings one', theirs: { 'own.log': 'by hand\n' }, why: 'the merge would overwrite own.log, which no review showed' },
  { name: 'after a cut in the files, an edit of one that the merge changes', before: halfMoved, theirs: { 'a.txt': 'by hand\n' }, why: 'a.txt is not as the reviewers saw it' },
  { name: 'after a cut in the files, an edit of one that the merge leaves alone', before: halfMoved, theirs: { 'b.txt': 'by hand\n' }, why: 'b.txt is not as the reviewers saw it' },
  { name: 'after a cut in the files, an edit of one that the merge removes', before: begun, theirs: { 'gone.txt': 'by hand\n' }, why: 'gone.txt is not as the reviewers saw it' },
  { name: 'after a cut in the files, an edit of one that the move brought', before: halfMoved, theirs: { 'new/target.txt': 'by hand\n' }, why: 'the merge would overwrite new/target.txt, which no review showed' },
  { name: 'after a cut in the files, a folder with a file where the merge brings a file', before: begun, theirs: { 'own.log/mine.txt': 'by hand\n' }, why: 'the merge would overwrite own.log, which no review showed' },
  { name: 'after a cut in the files, a file where the merge brings a folder', before: begun, theirs: { new: 'by hand\n' }, why: 'the merge would overwrite new, which no review showed' },
  { name: 'after the files were moved, an edit of one with the merge in it', before: (w: World) => (begun(w), void git(w.worktree, 'read-tree', '--reset', '-u', w.tree)), theirs: { 'a.txt': 'by hand\n' }, why: 'a.txt is not as the reviewers saw it' },
] as Array<{ name: string; before?: (w: World) => Promise<void> | void; theirs: Files; why: string }>) {
  test(`moveOnto: ${name}: it throws with the reason and nothing changes; once it is taken away the move is made`, async () => {
    const w = await world({ target: { ...TARGET, 'own.log': 'theirs\n' } });
    await fixSaved(w);
    await before?.(w);
    await put(w.worktree, theirs);
    await assertKept(w, why);
    // As the message says: a new file moved away, a reviewed one taken back.
    for (const path of Object.keys(theirs)) {
      if (git(w.repo, 'ls-tree', w.reviewed, '--', path) === '') {
        await rm(join(w.worktree, path.split('/')[0]!), { recursive: true });
      } else {
        git(w.worktree, 'restore', `--source=${w.reviewed.slice(0, 12)}`, '--', path);
      }
    }
    await moveOnto(w.ports, w.job, cleanOnto(w));
    assert.deepEqual(await filesOf(w.worktree), { ...MERGED_FILES, 'own.log': 'theirs\n' });
    assert.deepEqual([git(w.repo, 'rev-parse', 'T-1-x'), await worktreeTree(w.worktree, w.target)], [w.target, w.tree]);
  });
}

test('moveOnto: a folder with an ignored file that a person put in the place of a reviewed file, where the merge brings a file over the folder of both: it throws and the file stays; once that is moved away the move is made', async () => {
  const w = await world({ base: { ...BASE, 'dir/in.txt': 'in\n' }, target: { dir: 'theirs\n' } });
  await fixSaved(w);
  await rm(join(w.worktree, 'dir/in.txt'));
  await put(w.worktree, { 'dir/in.txt/mine.log': 'by hand\n' });
  await assertKept(w, 'the merge would overwrite dir, which no review showed');
  assert.equal(await readFile(join(w.worktree, 'dir/in.txt/mine.log'), 'utf8'), 'by hand\n');
  // The folder it was in stays, empty.
  await rename(join(w.worktree, 'dir/in.txt/mine.log'), join(dirname(w.repo), 'mine.log'));
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.deepEqual([await readFile(join(w.worktree, 'dir'), 'utf8'), git(w.worktree, 'rev-parse', 'HEAD'), await worktreeTree(w.worktree, w.target)], ['theirs\n', w.target, w.tree]);
});

test('moveOnto made again after a cut when the first of two files was written in the folder that takes a reviewed file\'s place comes to the end', async () => {
  const w = await world({ base: { ...BASE, a: 'a\n' }, target: { a: null, 'a/b': 'b\n', 'a/c': 'c\n' } });
  begun(w);
  await put(w.worktree, { a: null, 'a/b': 'b\n' });
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.deepEqual([await readFile(join(w.worktree, 'a/b'), 'utf8'), await readFile(join(w.worktree, 'a/c'), 'utf8'), git(w.worktree, 'rev-parse', 'HEAD'), await worktreeTree(w.worktree, w.target)], ['b\n', 'c\n', w.target, w.tree]);
});

// The price of one check for every call: neither is told from what a cut in a move leaves.
for (const [name, content] of [['deleted', null], ['cut short', 'b']] as const) {
  test(`moveOnto: a file that the merge changes and that a person ${name} before the move comes back as the merge has it`, async () => {
    const w = await world({ target: { 'b.txt': 'b\nmore\n' } });
    await fixSaved(w);
    await put(w.worktree, { 'b.txt': content });
    await moveOnto(w.ports, w.job, cleanOnto(w));
    assert.deepEqual([await readFile(join(w.worktree, 'b.txt'), 'utf8'), git(w.worktree, 'rev-parse', 'HEAD'), await worktreeTree(w.worktree, w.target)], ['b\nmore\n', w.target, w.tree]);
  });
}

// What a cut leaves that Git's plain comparison takes for an edit, or that the move made again stumbles over.
test('moveOnto made again after a cut when the target\'s .gitattributes was written, which asks for other line ends: no file counts as edited, but an edit does', async () => {
  const w = await world({ base: { ...BASE, '.gitattributes': 'b.txt text eol=crlf\n' }, target: { ...TARGET, '.gitattributes': 'b.txt text\n' } });
  // b.txt, which the merge leaves alone, as Git writes it with the rule of the base.
  await put(w.worktree, { 'b.txt': 'b\r\n' });
  begun(w);
  git(w.worktree, 'update-index', '-q', '--refresh');
  await put(w.worktree, { '.gitattributes': 'b.txt -text\n' });
  await assertKept(w, '.gitattributes is not as the reviewers saw it');
  await put(w.worktree, { '.gitattributes': 'b.txt text\n', 'b.txt': 'by hand\r\n' });
  await assertKept(w, 'b.txt is not as the reviewers saw it');
  await put(w.worktree, { 'b.txt': 'b\r\n' });
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.deepEqual([git(w.worktree, 'rev-parse', 'HEAD'), await worktreeTree(w.worktree, w.target)], [w.target, w.tree]);
});

test('moveOnto made again after a cut when a conflict in a file with Windows line ends was written: its markers do not count as an edit', async () => {
  const lines = (first: string): string => `${first}\r\ntwo\r\nthree\r\n`;
  const w = await world({ base: { ...BASE, 'a.txt': lines('one') }, target: { 'a.txt': lines('ONE') }, change: { 'a.txt': lines('uno') } });
  await put(w.repo, { '.git/info/attributes': 'a.txt text eol=crlf\n' });
  const { onto } = await conflictAt(optionsOf(w), w.into, w.change);
  begun(w);
  git(w.worktree, 'read-tree', '--reset', '-u', onto.tree);
  const written = await readFile(join(w.worktree, 'a.txt'), 'utf8');
  await moveOnto(w.ports, w.job, onto);
  assert.deepEqual([await readFile(join(w.worktree, 'a.txt'), 'utf8'), git(w.worktree, 'rev-parse', 'HEAD')], [written, w.target]);
});

for (const files of [{}, { 'b.txt/in.txt': 'the' }, { 'b.txt/in.txt': 'theirs\n' }] as Files[]) {
  for (const [name, removed] of [['', false], [', and the move made again was cut off once the file was out of the index', true]] as const) {
    test(`moveOnto made again after a cut when a folder stands in a reviewed file's place, with ${JSON.stringify(files)} in it${name}, comes to the end`, async () => {
      const w = await world({ target: { 'b.txt': null, 'b.txt/in.txt': 'theirs\n' } });
      begun(w);
      await rm(join(w.worktree, 'b.txt'));
      await mkdir(join(w.worktree, 'b.txt'));
      await put(w.worktree, files);
      if (removed) {
        // The runner ends before the files are written: the index is neither tree's then.
        await fakeGit(w, '--reset', 'exit 1');
        await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), /git read-tree failed/u);
        process.env.PATH = PATH;
        assert.equal(git(w.worktree, 'ls-files', '--', 'b.txt'), '');
      }
      await moveOnto(w.ports, w.job, cleanOnto(w));
      assert.deepEqual([await readFile(join(w.worktree, 'b.txt/in.txt'), 'utf8'), git(w.worktree, 'rev-parse', 'HEAD'), await worktreeTree(w.worktree, w.target)], ['theirs\n', w.target, w.tree]);
    });
  }
}

for (const saved of [false, true]) {
  test(`moveOnto: a commit that a person made since the Fix was saved${saved ? ', once the base was saved too' : ''}: it stays on the branch and the move throws; with the branch taken back the move is made`, async () => {
    const w = await world();
    await withoutProof(w);
    await fixSaved(w);
    if (saved) {
      begun(w);
      git(w.worktree, 'read-tree', '--reset', '-u', w.tree);
      await w.jobs.write({ ...w.job, base_commit: w.target });
    }
    const theirs = committed(w);
    const back = saved ? w.target : w.base;
    await assertKept(w, `T-1-x holds ${theirs.slice(0, 12)}, a commit made since the Fix was saved`, back);
    git(w.worktree, 'reset', '-q', back.slice(0, 12));
    await assertMoved(w, await moveOnto(w.ports, (await w.jobs.read('app', 'T-1'))!, cleanOnto(w)));
  });
}

test('moveOnto: a commit that the branch held before the Fix was saved, as an earlier preparation of the factory\'s leaves one, is left behind; one whose Fix\'s file cannot be read stays', async () => {
  const w = await world();
  await withoutProof(w);
  committed(w, LONG_AGO);
  const at = git(w.repo, 'rev-parse', 'T-1-x');
  await assertKept(w, `T-1-x holds ${at.slice(0, 12)}, a commit made since the Fix was saved`, w.base);
  await fixSaved(w);
  await assertMoved(w, await moveOnto(w.ports, w.job, cleanOnto(w)));
});

test('moveOnto for a run that needs a design proof: a branch moved to an older commit stops the move; a commit that the factory recorded is left behind', async (t) => {
  const w = await world();
  const older = committed(w, LONG_AGO);
  await fixSaved(w);
  const refused = (): Promise<void> => assertKept(w, `T-1-x holds ${older.slice(0, 12)}, a commit that the factory did not make`, w.base);
  await refused();
  // What the factory knows its commits by: own-commits, and the two of the checkpoint.
  const own = join(w.jobs.dir('app', 'T-1'), 'own-commits');
  let checkpoint: unknown;
  t.mock.method(WorkflowCheckpointStore.prototype, 'load', async () => checkpoint);
  for (const known of [{ branch_tip: older }, { delivered_commit: { oid: older } }, undefined]) {
    checkpoint = { branch_tip: w.change, delivered_commit: { oid: w.change } };
    await writeFile(own, `${w.change}\n`);
    await refused();
    checkpoint = known;
    if (known === undefined) {
      await writeFile(own, `${w.change}\n${older}\n`);
    }
    await assertMoved(w, await moveOnto(w.ports, (await w.jobs.read('app', 'T-1'))!, cleanOnto(w)));
    // Back to before the move.
    git(w.worktree, 'reset', '-q', '--hard', older);
    await w.jobs.write(w.job);
  }
});

test('moveOnto: a look at the branch that fails throws with Git\'s words, and does not call the branch gone', async () => {
  const w = await world();
  const held = await stateOf(w);
  await fakeGit(w, 'refs/heads/T-1-x^{commit}', 'echo "fatal: no room left" >&2; exit 128');
  await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), { message: 'git rev-parse failed: fatal: no room left' });
  assert.deepEqual(await stateOf(w), held);
});

test('moveOnto: the job\'s branch deleted since the Fix was saved: it throws with what makes it again', async () => {
  const w = await world();
  git(w.repo, 'update-ref', '-d', 'refs/heads/T-1-x');
  await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), { code: 'mr_failed', message: `The worktree was not moved onto ${w.target.slice(0, 12)}, because the branch T-1-x is gone. Nothing of it was changed. Make it again with "git reset ${w.base.slice(0, 12)}" in the worktree, which leaves the files. Then run sf retry app T-1.` });
  git(w.worktree, 'reset', '-q', w.base.slice(0, 12));
  await assertMoved(w, await moveOnto(w.ports, w.job, cleanOnto(w)));
});

// A git in front on the PATH that runs script instead for a call with the argument arg.
async function fakeGit(w: World, arg: string, script: string): Promise<void> {
  const bin = join(dirname(w.repo), `bin-${arg.replace(/\W/gu, '')}`);
  await mkdir(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "${arg}" ]; then ${script}; fi\ndone\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH ?? ''}`;
}

for (const [arg, command] of [['read-tree', 'read-tree'], ['--reset', 'read-tree'], ['reset', 'reset']] as const) {
  test(`moveOnto: a git ${arg} that fails throws with its words, and a second call without the fault comes to the same end`, async () => {
    const w = await world();
    await fakeGit(w, arg, 'echo "fatal: no room left" >&2; exit 128');
    await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), { message: `git ${command} failed: fatal: no room left` });
    process.env.PATH = PATH;
    const job = (await w.jobs.read('app', 'T-1'))!;
    // Only the branch's own step comes after the base is saved.
    assert.equal(job.base_commit, arg === 'reset' ? w.target : w.base);
    assert.equal(await restartableBranch(w.repo, job), true);
    await assertMoved(w, await moveOnto(w.ports, job, cleanOnto(w)));
  });
}

test('moveOnto: a file that Git cannot delete, of which it only warns, throws with its name before the base is saved; once it can, a second call comes to the end', { skip: ROOT_LISTS }, async () => {
  const w = await world({ base: { ...BASE, 'locked/gone.txt': 'gone\n', 'locked/kept.txt': 'kept\n' }, target: { ...TARGET, 'locked/gone.txt': null } });
  const locked = join(w.worktree, 'locked');
  // Git's trial of the move does not tell: the folder can be read.
  await chmod(locked, 0o500);
  try {
    assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
    await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), { message: "git read-tree failed: warning: unable to unlink 'locked/gone.txt': Permission denied" });
  } finally {
    await chmod(locked, 0o700);
  }
  const job = (await w.jobs.read('app', 'T-1'))!;
  assert.deepEqual([job.base_commit, git(w.worktree, 'rev-parse', 'HEAD'), await restartableBranch(w.repo, job)], [w.base, w.base, true]);
  assert.equal(await readFile(join(locked, 'gone.txt'), 'utf8'), 'gone\n');
  const moved = await moveOnto(w.ports, job, cleanOnto(w));
  assert.deepEqual([moved.base_commit, (await w.jobs.read('app', 'T-1'))!.base_commit, git(w.worktree, 'rev-parse', 'HEAD')], [w.target, w.target, w.target]);
  assert.deepEqual(await filesOf(w.worktree), { ...MERGED_FILES, 'locked/kept.txt': 'kept\n' });
  assert.equal(await worktreeTree(w.worktree, w.target), w.tree);
});

test('moveOnto: a Git that cannot start throws; an index.lock left behind stays, and Git\'s words name it', async () => {
  const w = await world();
  const held = await stateOf(w);
  const lock = git(w.worktree, 'rev-parse', '--git-path', 'index.lock');
  await writeFile(lock, '');
  await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), (error: Error) => error.message.startsWith('git read-tree failed: ') && error.message.includes('index.lock'));
  assert.equal(await readFile(lock, 'utf8'), '');
  await rm(lock);
  assert.deepEqual(await stateOf(w), held);
  // A git that ends after the look at the branch, so the first command of the move finds none.
  const bin = join(temp, 'gone-bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh\nrm "$0"\necho refs/heads/T-1-x\n`, { mode: 0o755 });
  await symlink('/bin/rm', join(bin, 'rm'));
  process.env.PATH = bin;
  await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), { code: 'ENOENT' });
  process.env.PATH = PATH;
  assert.deepEqual(await stateOf(w), held);
});

for (const saved of [false, true]) {
  test(`moveOnto: a worktree on another branch throws and nothing changes, ${saved ? 'also once the base is saved' : 'before the first step'}`, async () => {
    const w = await world();
    if (saved) {
      await w.jobs.write({ ...w.job, base_commit: w.target });
    }
    git(w.worktree, 'switch', '-q', '-c', 'other');
    const held = await stateOf(w);
    await assert.rejects(moveOnto(w.ports, (await w.jobs.read('app', 'T-1'))!, cleanOnto(w)), { message: `the worktree is not on T-1-x, so it was not moved onto ${w.target.slice(0, 12)}` });
    assert.deepEqual(await stateOf(w), held);
  });
}

test('moveOnto: a tree of the iteration that cannot be read throws before anything changes', async () => {
  const w = await world();
  await writeFile(join(w.jobs.iterationDir('app', 'T-1', 1), 'meta.json'), '{ not json');
  const held = await stateOf(w);
  await assert.rejects(moveOnto(w.ports, w.job, cleanOnto(w)), { message: `the tree recorded for iteration 1 cannot be read, so the worktree was not moved onto ${w.target.slice(0, 12)}` });
  assert.deepEqual(await stateOf(w), held);
});

test('failedRunFix: the record\'s merge as onto with the text of a moved worktree; today\'s text without the key onto for a record without the merge or its tree, and for a no', async () => {
  const w = await world();
  const record: TestsRecord = {
    command: 'npm test', started_at: '2026-12-25T10:00:00.000Z', ended_at: '2026-12-25T10:01:00.000Z', duration_ms: 60_000, exit_code: 1, timed_out: false, outcome: 'failed', output: 'not ok\n', output_truncated: false,
    merged_into: w.into, tree: w.tree,
  };
  assert.deepEqual(await failedRunFix(w.ports, w.job, record), { content: testsFixContent(record, true), onto: { target: w.target, tree: w.tree } });
  const { merged_into: _merged, ...onWorktree } = record;
  const { tree: _tree, ...withoutTree } = record;
  for (const today of [onWorktree, withoutTree]) {
    assert.deepEqual(await failedRunFix(w.ports, w.job, today), { content: testsFixContent(today) });
  }
  assert.deepEqual(await failedRunFix({ ...w.ports, settings: {} }, w.job, record), { content: testsFixContent(record) });
});

test('mergedBaseline: the delta after a move shows an edit that the Fix took back in a file the target renamed, and the marks of its new name', async () => {
  const w = await world({ target: { 'a.txt': null, 'moved.txt': 'one\ntwo\nthree\n' } });
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.equal(await readFile(join(w.worktree, 'moved.txt'), 'utf8'), 'one\ntwo\nTHREE\n');
  const marks = (path: string): Marks => ({ sensitive: path === 'moved.txt' ? 'undeclared' : 'no', scope: 'in' });
  const own: FileChange = { path: 'a.txt', status: 'modified', sensitive: 'no', scope: 'in', additions: 1, deletions: 1 };
  const clean = { ...(await w.jobs.readMeta('app', 'T-1', 1)), files: [own], patch_truncated: false };
  const baseline = await mergedBaseline(w.worktree, clean, cleanOnto(w), marks);
  assert.deepEqual([baseline.base_commit, baseline.commit_tree, baseline.files!.map((file) => file.path)], [w.target, w.tree, ['a.txt', 'change.txt', 'moved.txt']]);
  // The Fix takes the edit back, so the new iteration's change does not have the file.
  await put(w.worktree, { 'moved.txt': 'one\ntwo\nthree\n' });
  const tree = await worktreeTree(w.worktree, w.target);
  const files = await fileChanges(w.worktree, w.target, [], marks);
  assert.deepEqual(files.map((file) => file.path), ['change.txt']);
  assert.deepEqual(await iterationDelta(w.worktree, 1, baseline, { tree, truncated: false, files, base_commit: w.target }), {
    from: 1, from_tree: w.tree, files: [{ path: 'moved.txt', status: 'modified', sensitive: 'undeclared', scope: 'in', additions: 1, deletions: 1 }],
  });
});

// Both sides changed a line of a.txt; with .gitattributes on the base, Git's markers get that length.
const markersWorld = async (attributes?: string): Promise<{ w: World; onto: Onto; left: (files: Files) => Promise<string[]> }> => {
  const w = await world({ base: { ...BASE, ...(attributes === undefined ? {} : { '.gitattributes': attributes }) }, target: { 'a.txt': 'ONE\ntwo\nthree\n' }, change: { 'a.txt': 'uno\ntwo\nthree\n' } });
  const { onto } = await conflictAt(optionsOf(w), w.into, w.change);
  await moveOnto(w.ports, w.job, onto);
  return { w, onto, left: async (files) => {
    await put(w.worktree, files);
    return markersLeft(w.worktree, onto, await worktreeTree(w.worktree, w.target));
  } };
};

test('markersLeft: each of Git\'s marker lines, in a file with Windows line ends too; a resolved or a deleted file has none', async () => {
  const { left } = await markersWorld();
  assert.deepEqual(await left({}), ['a.txt']);
  for (const line of ['<<<<<<< mine', '=======', '=======\r', '>>>>>>> theirs']) {
    assert.deepEqual(await left({ 'a.txt': `one\n${line}\ntwo\n` }), ['a.txt'], line);
  }
  for (const line of ['======== eight', ' =======', '<<<<<<<', '<<<<<<<<< nine']) {
    assert.deepEqual(await left({ 'a.txt': `one\n${line}\ntwo\n` }), [], line);
  }
  assert.deepEqual(await left({ 'a.txt': null }), []);
});

test('markersLeft: the length that .gitattributes sets counts, and a line of Git\'s usual length is then text', async () => {
  const { w, left } = await markersWorld('*.txt conflict-marker-size=12\n');
  assert.ok((await readFile(join(w.worktree, 'a.txt'), 'utf8')).startsWith(`${'<'.repeat(12)} ${w.target}\n`));
  assert.deepEqual(await left({}), ['a.txt']);
  assert.deepEqual(await left({ 'a.txt': `one\n${'='.repeat(12)}\n` }), ['a.txt']);
  assert.deepEqual(await left({ 'a.txt': 'Title\n=======\n<<<<<<< text\n' }), []);
});

test('markersLeft: a file that Git kept without markers has none to leave, whatever its text', async () => {
  const w = await world({ target: { 'b.txt': null }, change: { 'b.txt': 'Title\n=======\n' } });
  const { onto } = await conflictAt(optionsOf(w), w.into, w.change);
  assert.deepEqual([onto.files, await markersLeft(w.worktree, onto, onto.tree)], [['b.txt'], []]);
});

test('markersLeft: a link in a file\'s place or in its folder\'s is not followed out of the worktree, and a FIFO is not opened', { timeout: 60_000 }, async () => {
  const outside = join(temp, 'outside');
  await put(outside, { 'a.txt': '<<<<<<< secret\n' });
  const { w, onto, left } = await markersWorld();
  await rm(join(w.worktree, 'a.txt'));
  await symlink(join(outside, 'a.txt'), join(w.worktree, 'a.txt'));
  assert.deepEqual(await left({}), []);
  // A FIFO never comes to an end: Git refuses it, and the turn's end stops the job.
  await rm(join(w.worktree, 'a.txt'));
  execFileSync('mkfifo', [join(w.worktree, 'a.txt')]);
  await assert.rejects(left({}));
  // The folder of a file in conflict is a link now: Git refuses that too.
  const nested = await world({ base: { ...BASE, 'dir/a.txt': 'one\n' }, target: { 'dir/a.txt': 'ONE\n' }, change: { 'dir/a.txt': 'uno\n' } });
  const { onto: moved } = await conflictAt(optionsOf(nested), nested.into, nested.change);
  await moveOnto(nested.ports, nested.job, moved);
  assert.deepEqual([onto.files, moved.files], [['a.txt'], ['dir/a.txt']]);
  await rm(join(nested.worktree, 'dir'), { recursive: true });
  await symlink(outside, join(nested.worktree, 'dir'));
  await assert.rejects(worktreeTree(nested.worktree, nested.target), /beyond a symbolic link/u);
});

test('markersLeft throws when Git cannot look, so nothing counts as resolved', async () => {
  const { onto, w } = await markersWorld();
  await assert.rejects(markersLeft(w.worktree, onto, 'f'.repeat(40)), /^Error: git grep failed/u);
});

test('the text of a conflict\'s Fix, whole, with one line and with 51, from the tests step and from Commit', () => {
  const into: MergedInto = { ref: 'origin/release-2', commit: 'a'.repeat(40), base: 'b'.repeat(40) };
  const text = (lines: string[], met = 'The factory merged your change into origin/release-2 as it is now (aaaaaaaaaaaa) to test it there, and the two conflict. No test ran.'): string => [
    `${met} Your worktree now stands on origin/release-2 (aaaaaaaaaaaa) with your change merged in, uncommitted. Git says:`,
    '',
    ...lines,
    '',
    'In a file with conflict markers, origin/release-2\'s version stands between `<<<<<<<` and `=======`, yours between `=======` and `>>>>>>>`. Resolve every conflict so that both sides stay: the reviewed behaviour of your change and what origin/release-2 brought (`git diff bbbbbbbbbbbb aaaaaaaaaaaa`). `git show cccccccccccc:<path>` shows a file as the reviewers saw it. Read each file again before you edit it, and leave no conflict marker. Change other files only as far as the merge needs it. Run no Git command that writes.',
  ].join('\n');
  const said = Array.from({ length: 51 }, (_, index) => `CONFLICT (content): Merge conflict in src/${index}.ts`);
  assert.equal(conflictFixContent(into, 'c'.repeat(40), said.slice(0, 1)), text(['- CONFLICT (content): Merge conflict in src/0.ts']));
  assert.equal(conflictFixContent(into, 'c'.repeat(40), said), text([...said.slice(0, 50).map((line) => `- ${line}`), '- and 1 more']));
  // From Commit only the first sentences are others.
  assert.equal(conflictFixContent(into, 'c'.repeat(40), said.slice(0, 1), metAtCommit(into)), text(['- CONFLICT (content): Merge conflict in src/0.ts'], 'The factory was about to commit your change onto origin/release-2 (aaaaaaaaaaaa), and the two conflict. Nothing was committed.'));
  // Lines so long that 50 of them pass a Fix's size: the rest is counted.
  const long = conflictFixContent(into, 'c'.repeat(40), Array.from({ length: 50 }, () => 'x'.repeat(4096)));
  assert.ok(Buffer.byteLength(long) < 64 * 1024 && long.includes('\n- and 42 more\n'), String(Buffer.byteLength(long)));
});
