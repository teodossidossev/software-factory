// The job's worktree brought onto its target before a Fix (src/execution/onto-target.ts): who may move,
// the conflict as Git writes it, the move and the same move made again after a cut, and the Fix's text.
// Each test makes its own commits; the ports are made by hand on a real job store.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, mock, test } from 'node:test';
import { conflictAt, conflictFixContent, failedRunFix, markersLeft, mergedBaseline, moveOnto, movesOnto, type OntoPorts } from '../src/execution/onto-target.js';
import { restartableBranch } from '../src/execution/shared.js';
import type { Onto } from '../src/fix-history.js';
import { worktreeTree } from '../src/guard.js';
import { type FileChange, type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import type { CheckWorktreeOptions } from '../src/merge-check.js';
import { fileChanges, iterationDelta, MAX_PATCH_BYTES } from '../src/patch.js';
import type { Marks } from '../src/rules.js';
import { type MergedInto, testsFixContent, type TestsRecord } from '../src/test-command.js';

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
    created_at: '2026-12-25T09:00:00.000Z', updated_at: '2026-12-25T09:00:00.000Z',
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

test('movesOnto: a yes for a run that takes a Fix, whose worktree holds the reviewed change, and it changes nothing', async () => {
  const w = await world();
  const held = await stateOf(w);
  assert.equal(await movesOnto(w.ports, w.job, w.into), true);
  assert.equal(await movesOnto(w.ports, w.job, w.into, w.tree), true);
  assert.deepEqual(await stateOf(w), held);
  assert.equal(logged.mock.callCount(), 0);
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
  // A workflow claim without a snapshot that verifies: the proof is needed.
  { name: 'a run that needs a design proof', job: { engine: 'workflow' }, why: /needs a design proof/u },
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
      // What the no is for: the move itself writes the file.
      await moveOnto(w.ports, w.job, cleanOnto(w));
      assert.notEqual(await readFile(join(w.worktree, 'b.txt'), 'utf8'), 'unseen\n');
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
    // What the no is for.
    await moveOnto(w.ports, w.job, cleanOnto(w));
    assert.equal(await readFile(join(w.worktree, unseen), 'utf8'), 'theirs\n');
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
  // What the no is for.
  await moveOnto(w.ports, w.job, cleanOnto(w));
  assert.equal(await readFile(inBytes(w.worktree, odd), 'utf8'), 'odd\n');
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
      // What the no is for.
      await moveOnto(w.ports, w.job, cleanOnto(w));
      assert.equal(await readFile(join(w.worktree, unseen), 'utf8'), 'theirs\n');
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

test('the text of a conflict\'s Fix, whole, with one line and with 51', () => {
  const into: MergedInto = { ref: 'origin/release-2', commit: 'a'.repeat(40), base: 'b'.repeat(40) };
  const text = (lines: string[]): string => [
    'The factory merged your change into origin/release-2 as it is now (aaaaaaaaaaaa) to test it there, and the two conflict. No test ran. Your worktree now stands on origin/release-2 (aaaaaaaaaaaa) with your change merged in, uncommitted. Git says:',
    '',
    ...lines,
    '',
    'In a file with conflict markers, origin/release-2\'s version stands between `<<<<<<<` and `=======`, yours between `=======` and `>>>>>>>`. Resolve every conflict so that both sides stay: the reviewed behaviour of your change and what origin/release-2 brought (`git diff bbbbbbbbbbbb aaaaaaaaaaaa`). `git show cccccccccccc:<path>` shows a file as the reviewers saw it. Read each file again before you edit it, and leave no conflict marker. Change other files only as far as the merge needs it. Run no Git command that writes.',
  ].join('\n');
  const said = Array.from({ length: 51 }, (_, index) => `CONFLICT (content): Merge conflict in src/${index}.ts`);
  assert.equal(conflictFixContent(into, 'c'.repeat(40), said.slice(0, 1)), text(['- CONFLICT (content): Merge conflict in src/0.ts']));
  assert.equal(conflictFixContent(into, 'c'.repeat(40), said), text([...said.slice(0, 50).map((line) => `- ${line}`), '- and 1 more']));
  // Lines so long that 50 of them pass a Fix's size: the rest is counted.
  const long = conflictFixContent(into, 'c'.repeat(40), Array.from({ length: 50 }, () => 'x'.repeat(4096)));
  assert.ok(Buffer.byteLength(long) < 64 * 1024 && long.includes('\n- and 42 more\n'), String(Buffer.byteLength(long)));
});
