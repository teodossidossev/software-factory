// The whole test on GitHub's machines (src/execution/github-tests.ts, run_on: github). First the module
// alone: a checkout whose origin has a github.com address and leads to a bare repository, the fake GitHub
// (its Actions over that repository), and short waits. Then real jobs: the job runners with the fake
// Claude and Codex, claimed under a workspace overlay that turns the setting on (test/support/landing.ts).
// The runners' real waits cost nothing there, because the fake GitHub has the run over at the first
// question; only the job with a newer run waits once, 15 s. What origin was sent is read from a log its post-receive hook writes.
// The last cases are about the lane for GitHub's machines (src/test-lane.ts), held by this process where another
// job tests there. A case that needs a lane turns the lanes on and skips where flock --no-fork is not supported.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { changeCommit, changeMessage, type GithubTestsEnd, type GithubTestsRun, type GithubWaits, testsOnGithub } from '../src/execution/github-tests.js';
import { RunLane, type RunWait, ToldWaits } from '../src/execution/landing-turn.js';
import type { LockPort, SettingsPort } from '../src/execution/ports.js';
import type { Job } from '../src/jobs.js';
import { GIT_TIMEOUT_MS, mergeHead } from '../src/merge-check.js';
import type { Workspace } from '../src/registry.js';
import { readCommandAttempt } from '../src/review-result-store.js';
import { MCP_TOKEN_FILE } from '../src/server.js';
import { FIX_TAIL_BYTES, FIX_TAIL_LINES, type GithubRun, type MergedInto, type TestsRecord, testsFixContent } from '../src/test-command.js';
import { testEntry } from '../src/test-entries.js';
import { TEST_LANE_FILE, TEST_LANE_GITHUB_FILE, type TestLane, takeTestLane } from '../src/test-lane.js';
import { type FakeActions, type FakeForge, type FakeRun, type FakeRunJob, newActions, startFakeForge } from './support/fake-forge.js';
import { until } from './support/gate.js';
import { git, temp } from './support/harness.js';
import { claimApart, dirOf, held, kill, moveMain, MR_TURN, open, PASSES, quiet, reach, release, started, T, testsOf, turn, withWorld, type World, world, WS } from './support/landing.js';

const TICKET = 'L-1';
const URL_OF = (id: number): string => `https://github.com/acme/factory/actions/runs/${id}`;
const WORKFLOW = '.github/workflows/whole-test.yml';
const SECOND = 1000;
const WAITS: GithubWaits = { ask: 30, noRun: SECOND, noAnswer: SECOND, noMachine: SECOND, deleteBranch: 2 * SECOND, deleteRef: 2 * SECOND };

type Started = Omit<FakeRun, 'id' | 'commit'>;
const part = (number: number, conclusion: string | null = 'success', extra: Partial<FakeRunJob> = {}): FakeRunJob => ({ name: `Part ${number}`, conclusion, ...extra });
const ended = (conclusion: string, jobs: FakeRunJob[]): Started => ({ status: 'completed', conclusion, jobs });
const PASSED = (): Started => ended('success', [part(1), part(2, 'success', { ms: 61_000 })]);
const LOG_HEAD = ['﻿2026-12-24T10:00:00.1234567Z Current runner version: \'2.330.0\'', '2026-12-24T10:00:01.0000000Z ##[group]Run npm ci', '2026-12-24T10:00:01.1000000Z npm ci', '2026-12-24T10:00:01.2000000Z ##[endgroup]', '2026-12-24T10:00:02.0000000Z added 118 packages'];
// A log as GitHub writes it: every line with its time, the failed step's last, then the closing steps.
const logOf = (...lines: string[]): string => [
  ...LOG_HEAD, ...['##[group]Run npm test', '\u001b[36;1mnpm test\u001b[0m', 'shell: /usr/bin/bash -e {0}', '##[endgroup]', ...lines, '##[error]Process completed with exit code 1.', 'Post job cleanup.', '[command]/usr/bin/git version'].map((line) => `2026-12-24T10:05:00.0000000Z ${line}`), '',
].join('\n');
const failedPart = (number: number, log: string, step = 'Tests'): FakeRunJob => part(number, 'failure', { steps: { 'Set up job': 'success', 'Set up Node': 'success', [step]: 'failure', 'Post Set up Node': 'success', 'Complete job': 'success' }, log });

interface Site {
  name: string;
  repo: string;
  bare: string;
  stateDir: string;
  base: string;
  fake: FakeForge;
  actions: FakeActions;
  workspace: Workspace;
  // A commit on origin's main with the file, fetched by the checkout: the commit.
  moveMain: (file: string, text?: string) => string;
  // The temporary branches pushed to origin so far, in order (deletions are not pushes).
  pushes: () => Promise<string[]>;
}

const PUSH_LOG = 'pushes.log';
const logPushes = async (bare: string): Promise<void> => {
  await writeFile(join(bare, 'hooks', 'post-receive'), `#!/bin/sh\ncat >> '${join(bare, PUSH_LOG)}'\n`);
  await chmod(join(bare, 'hooks', 'post-receive'), 0o755);
};
const pushesOf = async (bare: string): Promise<string[]> => (await readFile(join(bare, PUSH_LOG), 'utf8').catch(() => '')).split('\n').map((line) => line.split(' ')[2] ?? '').filter((ref) => ref.startsWith('refs/heads/sf-tests/'));

async function site(name: string, options: { start?: FakeActions['start']; workflow?: boolean; guard?: boolean } = {}): Promise<Site> {
  const root = join(temp, `module-${name}`);
  const [seed, bare, repo, ssh, stateDir] = ['seed', 'origin.git', 'repo', 'ssh', 'state'].map((each) => join(root, each)) as [string, string, string, string, string];
  await mkdir(seed, { recursive: true });
  await mkdir(stateDir);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'README.md'), 'hello\n');
  if (options.workflow !== false) {
    await mkdir(join(seed, '.github', 'workflows'), { recursive: true });
    await writeFile(join(seed, WORKFLOW), 'name: Whole test\n');
  }
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'initial');
  execFileSync('git', ['clone', '-q', '--bare', seed, bare]);
  execFileSync('git', ['clone', '-q', bare, repo]);
  await writeFile(ssh, `#!/bin/sh\ncase "$*" in *git-receive-pack*) exec git-receive-pack '${bare}';; *) exec git-upload-pack '${bare}';; esac\n`);
  await chmod(ssh, 0o755);
  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/factory.git');
  git(repo, 'config', 'core.sshCommand', ssh);
  git(repo, 'config', 'ssh.variant', 'simple');
  await logPushes(bare);
  const fake = await startFakeForge('github', 'acme/factory');
  fake.actions = newActions(bare, options.start ?? PASSED);
  return {
    name, repo, bare, stateDir, base: git(repo, 'rev-parse', 'HEAD').trim(), fake, actions: fake.actions,
    workspace: { name: 'software-factory', readCheckout: repo, workCheckout: repo, guard: options.guard === true } as Workspace,
    moveMain: (file, text = `${file}\n`) => {
      const commit = moveMain({ seed, bare } as World, file, text);
      // By its path: only the factory's own Git calls are sure to take the fake ssh.
      git(repo, 'fetch', '-q', bare, '+refs/heads/main:refs/remotes/origin/main');
      return commit;
    },
    pushes: () => pushesOf(bare),
  };
}

const withSite = async (s: Site, work: (s: Site) => Promise<void>): Promise<void> => {
  // The guard's private list and the environment file of these cases, never the user's.
  const own = { SF_CONFIG_DIR: join(s.stateDir, '..', 'config'), SF_ENV_FILE: '' };
  const before = Object.keys(own).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, own);
  try {
    await work(s);
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    await s.fake.close();
  }
};

// The tree of the checkout's commit at with the files written over it; the checkout stays as it is.
async function treeOf(s: Site, files: Record<string, string>, at = s.base): Promise<string> {
  const path = join(s.stateDir, 'tree');
  git(s.repo, 'worktree', 'add', '-q', '--detach', path, at);
  try {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(join(path, file, '..'), { recursive: true });
      await writeFile(join(path, file), text);
    }
    git(path, 'add', '-A');
    return git(path, 'write-tree').trim();
  } finally {
    git(s.repo, 'worktree', 'remove', '--force', path);
  }
}

const jobAt = (s: Site, extra: Partial<Job> = {}): Job => ({ workspace: 'software-factory', ticket: TICKET, iteration: 1, branch: `${TICKET}-x`, base: 'main', builds_on: null, base_commit: s.base, target_commit: s.base, ...extra } as Job);
const locks = { locked: (work: () => Promise<unknown>) => work(), gitLocked: (_workspace: string, work: () => Promise<unknown>) => work() } as unknown as LockPort;
const commitOf = (s: Site, tree: string, parent = s.base): Promise<string> =>
  changeCommit({ checkout: s.repo, signal: new AbortController().signal, gitLocked: (work) => work() }, tree, parent, changeMessage(jobAt(s)));

interface Tried {
  end: GithubTestsEnd;
  waits: number;
  started: Array<{ at: number; github: GithubRun }>;
  logged: string[];
}

// One try of the module on the site's change (a tree with change.txt unless run gives another).
async function tried(s: Site, run: Partial<GithubTestsRun> = {}, options: { waits?: Partial<GithubWaits>; token?: string } = {}): Promise<Tried> {
  const { waits = {}, token = 'github_pat_TEST' } = options;
  const told = { waits: 0, started: [] as Tried['started'] };
  const settings = {
    config: { stateDir: s.stateDir, forge: { githubToken: token === '' ? undefined : token, githubApi: s.fake.url, gitlabToken: undefined, gitlabUrl: undefined } } as Config, resolve: async () => s.workspace,
  } as unknown as SettingsPort;
  const log = mock.method(console, 'error', () => undefined);
  try {
    const { onWaiting, onStarted, ...rest } = run;
    const end = await testsOnGithub({ locks, settings }, {
      job: jobAt(s), workspace: s.workspace, command: 'npm test', cwd: s.repo, hooks: false, timeoutMs: 60 * SECOND, signal: new AbortController().signal,
      ...(Object.hasOwn(run, 'tree') ? {} : { tree: await treeOf(s, { 'change.txt': 'a change\n' }) }), ...rest,
      onWaiting: async () => {
        told.waits += 1;
        await onWaiting?.();
      },
      onStarted: async (at, github) => {
        told.started.push({ at, github });
        await onStarted?.(at, github);
      },
    } as GithubTestsRun, { ...WAITS, ...waits });
    return { end, ...told, logged: log.mock.calls.map((call) => String((call.arguments as unknown[])[0])) };
  } finally {
    log.mock.restore();
  }
}

const recordOf = (end: GithubTestsEnd): TestsRecord => {
  assert.equal(end.kind, 'ended', JSON.stringify(end));
  return (end as Extract<GithubTestsEnd, { kind: 'ended' }>).record;
};
const inBareOf = (s: Site, ...args: string[]): string => execFileSync('git', ['--git-dir', s.bare, ...args], { encoding: 'utf8' }).trim();
const temporary = (s: Site): string[] => inBareOf(s, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/sf-tests').split('\n').filter((line) => line !== '');
const tracking = (s: Site): string => git(s.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/sf-tests').trim();
const branchOf = (commit: string, ticket = TICKET): string => `sf-tests/${ticket}-${commit.slice(0, 12)}`;
const asked = (s: Site, match: RegExp): number => s.fake.requests.filter(({ method, path }) => match.test(`${method} ${path}`)).length;

// Nothing of the try is left: origin's temporary branch, its tracking reference in the checkout.
const assertGone = (s: Site): void => assert.deepEqual([temporary(s), tracking(s)], [[], '']);

test('a pass on the worktree: the branch held a commit of the tree on the base, the record says where it ran, and the branch and its tracking reference are gone', async () => {
  const s = await site('worktree');
  await withSite(s, async () => {
    const tree = await treeOf(s, { 'change.txt': 'a change\n' });
    let held: unknown;
    s.actions.start = (commit) => {
      held = { branches: temporary(s), tracking: tracking(s), tree: inBareOf(s, 'rev-parse', `${commit}^{tree}`), parents: inBareOf(s, 'log', '-1', '--format=%P', commit), dates: inBareOf(s, 'log', '-1', '--format=%at %ct', commit) };
      return PASSED();
    };
    const before = Date.now();
    const { end, waits, started, logged } = await tried(s, { tree });
    const commit = await commitOf(s, tree);
    assert.deepEqual(held, { branches: [branchOf(commit)], tracking: `origin/${branchOf(commit)}`, tree, parents: s.base, dates: '0 0' });
    const record = recordOf(end);
    const { started_at: from, ended_at: to, duration_ms: ms, ...rest } = record;
    assert.deepEqual(rest, {
      command: 'npm test', exit_code: 0, timed_out: false, outcome: 'passed', output: `Part 1: passed in 8 min 2 s\nPart 2: passed in 1 min 1 s\n${URL_OF(1001)}\n`, output_truncated: false, github: { url: URL_OF(1001), commit },
    });
    assert.deepEqual([Date.parse(from), Date.parse(to) - Date.parse(from)], [started[0]!.at, ms]);
    assert.ok(Date.parse(from) >= before && Date.parse(to) <= Date.now());
    assert.deepEqual([waits, started.map(({ github }) => github), logged], [1, [{ url: URL_OF(1001), commit }], []]);
    assert.deepEqual([await s.pushes(), s.actions.deleted], [[`refs/heads/${branchOf(commit)}`], [branchOf(commit)]]);
    assertGone(s);
    // Every question carried the token.
    assert.ok(s.fake.requests.every(({ headers }) => headers.authorization === 'Bearer github_pat_TEST'));
    // The same change on the same base is the same commit, whose new push starts a new run.
    const again = recordOf((await tried(s, { tree })).end);
    assert.deepEqual([again.github, (await s.pushes()).length], [{ url: URL_OF(1002), commit }, 2]);
  });
});

// The change merged into main as the test step merges it: the folder, what it was merged into, and the tree.
async function merge(s: Site, target: string, files: Record<string, string> = { 'change.txt': 'a change\n' }): Promise<{ cwd: string; merged: MergedInto; tree: string; change: string }> {
  const change = await commitOf(s, await treeOf(s, files));
  const cwd = join(s.stateDir, `merge-${Date.now()}`);
  git(s.repo, 'worktree', 'add', '-q', '--detach', cwd, target);
  assert.equal(await mergeHead(cwd, 'the change', change, new AbortController().signal, GIT_TIMEOUT_MS), undefined);
  return { cwd, merged: { ref: 'origin/main', commit: target, base: s.base }, tree: git(cwd, 'rev-parse', 'HEAD^{tree}').trim(), change };
}

test('a pass on the merge: the branch held the merge on the target and the change; the same change on the same target is the same commit', async () => {
  const s = await site('merge');
  await withSite(s, async () => {
    const target = s.moveMain('other.txt');
    const { change, ...first } = await merge(s, target);
    let held: unknown;
    s.actions.start = (commit) => {
      held = { tree: inBareOf(s, 'rev-parse', `${commit}^{tree}`), parents: inBareOf(s, 'log', '-1', '--format=%P', commit) };
      return PASSED();
    };
    const record = recordOf((await tried(s, first)).end);
    assert.deepEqual(held, { tree: first.tree, parents: `${target} ${change}` });
    assert.equal(record.github?.commit, git(first.cwd, 'rev-parse', 'HEAD').trim());
    assertGone(s);
    const { change: _same, ...second } = await merge(s, target);
    assert.equal(recordOf((await tried(s, second)).end).github?.commit, record.github?.commit);
  });
});

const OLD_RUN = { id: 7, head_sha: 'a'.repeat(40), event: 'push', status: 'completed', conclusion: 'success', html_url: URL_OF(7) };

// Every reason why nothing is sent, in the order of the checks: how the site differs, the try, the reason.
const HERE: Array<{ name: string; options?: Parameters<typeof site>[1]; run?: (s: Site) => Promise<Partial<GithubTestsRun>> | Partial<GithubTestsRun>; token?: string; reason: string | RegExp }> = [
  { name: 'hooks', run: () => ({ hooks: true, tree: undefined }), reason: 'the step has hooks, which run on this machine only' },
  { name: 'gitlab', run: (s) => (git(s.repo, 'remote', 'set-url', 'origin', 'git@gitlab.com:acme/factory.git'), {}), reason: 'the origin is not on github.com' },
  { name: 'elsewhere', run: (s) => (git(s.repo, 'remote', 'set-url', 'origin', 'git@git.example.org:acme/factory.git'), {}), reason: /^git\.example\.org is not GitHub or gitlab\.com; / },
  { name: 'no-origin', run: (s) => (git(s.repo, 'remote', 'remove', 'origin'), {}), reason: 'the origin URL of the checkout names no GitHub or GitLab repository' },
  { name: 'token', token: '', run: () => ({ tree: undefined }), reason: 'SF_GITHUB_TOKEN is not set in the environment file' },
  { name: 'tree', run: (s) => ({ tree: undefined, job: jobAt(s, { builds_on: 'L-0' }) }), reason: 'the tree of the change is not known' },
  { name: 'builds-on', run: (s) => ({ job: jobAt(s, { builds_on: 'L-0' }) }), reason: 'the change builds on another ticket' },
  { name: 'commit', run: (s) => ({ job: jobAt(s, { base_commit: '1'.repeat(40) }) }), reason: /^the change could not be made a commit: git commit-tree failed: [^\n]+$/ },
  {
    name: 'stands-on', run: async (s) => {
      git(s.repo, 'commit', '-q', '--allow-empty', '-m', 'here only');
      return { job: jobAt(s, { base_commit: git(s.repo, 'rev-parse', 'HEAD').trim() }), tree: await treeOf(s, { '.github/x': 'x' }) };
    }, reason: 'the change stands on a commit that origin does not have',
  },
  { name: 'github-folder', run: async (s) => ({ tree: await treeOf(s, { '.github/dependabot.yml': 'version: 2\n' }) }), reason: 'the change touches .github' },
  {
    name: 'github-folder-merge', run: async (s) => {
      const { change: _change, ...merged } = await merge(s, s.moveMain('other.txt'), { [WORKFLOW]: 'name: Nothing\n' });
      return merged;
    }, reason: 'the change touches .github',
  },
  { name: 'workflow-file', options: { workflow: false }, reason: 'the change has no .github/workflows/whole-test.yml' },
  {
    name: 'guard-hit', run: async (s) => {
      await writeFile(join(s.stateDir, MCP_TOKEN_FILE), 'q9w8e7r6t5y4u3i2o1p0');
      return { tree: await treeOf(s, { 'change.txt': 'a line\nkey q9w8e7r6t5y4u3i2o1p0\n' }) };
    }, reason: /^the guard refuses the push: change\.txt:2:5 in commit [0-9a-f]{12} \(20 characters, secret\)$/,
  },
  {
    name: 'guard-hit-tracked', run: async (s) => {
      await writeFile(join(s.stateDir, MCP_TOKEN_FILE), 'q9w8e7r6t5y4u3i2o1p0');
      const tree = await treeOf(s, { 'change.txt': 'key q9w8e7r6t5y4u3i2o1p0\n' });
      git(s.repo, 'update-ref', 'refs/remotes/origin/sf-tests/L-1-left', await commitOf(s, tree));
      return { tree };
    }, reason: /^the guard refuses the push: change\.txt:1:5 in commit [0-9a-f]{12} /,
  },
  { name: 'guard-lfs', options: { guard: true }, run: async (s) => ({ tree: await treeOf(s, { '.gitattributes': '*.bin filter=lfs\n', 'big.bin': 'pointer\n' }) }), reason: 'the guard refuses the push: The guard cannot read LFS content; this workspace is guarded, so LFS files are not pushed: big.bin' },
  { name: 'guard-fails', run: async (s) => (await mkdir(join(s.stateDir, MCP_TOKEN_FILE)), {}), reason: `the guard refuses the push: ${MCP_TOKEN_FILE} could not be read for the secret check` },
  { name: 'branches', run: (s) => (s.fake.fail.push({ match: /matching-refs/, status: 403, body: { message: 'Resource not accessible' } }), {}), reason: 'GitHub refused to list the branches of the ticket: HTTP 403: Resource not accessible (does SF_GITHUB_TOKEN have access to the repository?)' },
  { name: 'branches-shape', run: (s) => (s.fake.fail.push({ match: /matching-refs/, status: 200, body: { refs: [] } }), {}), reason: 'GitHub answered in an unknown form when asked to list the branches of the ticket' },
  { name: 'runs', run: (s) => (s.fake.fail.push({ match: /\/runs$/, status: 404, body: { message: 'Not Found' } }), {}), reason: 'GitHub refused to list the runs of the commit: HTTP 404: Not Found (does SF_GITHUB_TOKEN have access to the repository?)' },
  // A list that leaves out a run would let that run count after the push.
  { name: 'runs-missing', run: (s) => (s.fake.fail.push({ match: /\/runs$/, status: 200, body: { total_count: 1, workflow_runs: [] } }), {}), reason: 'GitHub answered in an unknown form when asked to list the runs of the commit' },
  { name: 'runs-uncounted', run: (s) => (s.fake.fail.push({ match: /\/runs$/, status: 200, body: { workflow_runs: [] } }), {}), reason: 'GitHub answered in an unknown form when asked to list the runs of the commit' },
  { name: 'runs-twice', run: (s) => (s.fake.fail.push({ match: /\/runs$/, status: 200, body: { total_count: 2, workflow_runs: [OLD_RUN, OLD_RUN] } }), {}), reason: 'GitHub answered in an unknown form when asked to list the runs of the commit' },
];
for (const { name, options, run, reason, token } of HERE) {
  test(`the tests run here, and nothing is sent: ${name}`, async () => {
    const s = await site(`here-${name}`, options);
    await withSite(s, async () => {
      const { end, waits, started } = await tried(s, await run?.(s), token === undefined ? {} : { token });
      assert.equal(end.kind, 'here', JSON.stringify(end));
      const { reason: said, url } = end as Extract<GithubTestsEnd, { kind: 'here' }>;
      if (typeof reason === 'string') {
        assert.equal(said, reason);
      } else {
        assert.match(said, reason);
      }
      assert.ok(said.length <= 300 && !said.includes('\n') && !said.endsWith('.'), said);
      assert.deepEqual([url, waits, started, await s.pushes()], [undefined, 0, [], []]);
    });
  });
}

test('a push that fails: its first line, and the branch is deleted, because it may have arrived', async () => {
  const s = await site('push-fails');
  await withSite(s, async () => {
    await writeFile(join(s.bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho no pushes today >&2\nexit 1\n');
    await chmod(join(s.bare, 'hooks', 'pre-receive'), 0o755);
    const { end, waits, logged } = await tried(s);
    assert.deepEqual([end.kind, waits, logged], ['here', 1, []]);
    const { reason, url } = end as Extract<GithubTestsEnd, { kind: 'here' }>;
    assert.match(reason, /^git push origin sf-tests\/L-1-[0-9a-f]{12} failed: [^\n]+$/);
    assert.deepEqual([url, asked(s, /^DELETE .*\/git\/refs\/heads\/sf-tests\/L-1-[0-9a-f]{12}$/)], [undefined, 1]);
    assertGone(s);
  });
});

// Every end of a run without a result, or none that starts: what GitHub has, the waits, the reason.
const refused = (count: number, match: RegExp, after: RegExp): FakeForge['fail'] => Array.from({ length: count }, () => ({ match, after, status: 500, body: { message: 'Server Error' } }));
const NO_RESULT: Array<{ name: string; start: () => Started | undefined; fail?: FakeForge['fail']; waits?: Partial<GithubWaits>; timeoutMs?: number; seen?: false; reason: string }> = [
  { name: 'no run', start: () => undefined, seen: false, reason: 'GitHub started no run within 1 s' },
  { name: 'no answer about the run', start: PASSED, fail: refused(100, /\/runs$/, /\/runs$/), seen: false, reason: 'no usable answer from GitHub for 1 s (GitHub refused to list the runs of the commit: HTTP 500: Server Error)' },
  { name: 'no answer about the jobs', start: PASSED, fail: refused(100, /\/jobs$/, /\/runs$/), reason: 'no usable answer from GitHub for 1 s (GitHub refused to list the jobs of the run: HTTP 500: Server Error)' },
  { name: 'no answer about a log', start: () => ended('failure', [failedPart(1, 'x')]), fail: refused(100, /\/logs$/, /\/jobs$/), reason: 'no usable answer from GitHub for 1 s (GitHub refused to name the address of a download: HTTP 500: Server Error)' },
  { name: 'a log that is gone', start: () => ended('failure', [part(1, 'failure', { steps: { Tests: 'failure' } })]), reason: 'no usable answer from GitHub for 1 s (the download of the log answered HTTP 404)' },
  { name: 'a job without an end', start: () => ended('failure', [part(1), part(2, null)]), reason: 'no usable answer from GitHub for 1 s (Part 2 has no end yet)' },
  { name: 'no machine', start: () => ({ status: 'queued', conclusion: null, jobs: [] }), waits: { noRun: 100 }, reason: 'GitHub gave the run no machine within 1 s' },
  { name: 'not over', start: () => ({ status: 'in_progress', conclusion: null, jobs: [] }), timeoutMs: 1000, waits: { noRun: 100, noMachine: 100 }, reason: 'the run was not over within 1 s' },
  { name: 'a queue past the limit', start: () => ({ status: 'queued', conclusion: null, jobs: [] }), timeoutMs: 1000, waits: { noMachine: 60_000 }, reason: 'the run was not over within 1 s' },
  { name: 'a set-up step', start: () => ended('failure', [part(1), part(3, 'failure', { steps: { 'Set up job': 'success', 'Set up Node': 'failure', Tests: 'skipped' } }), part(4, 'cancelled')]), reason: 'Part 3 failed at "Set up Node"' },
  { name: 'GitHub\'s closing step', start: () => ended('failure', [part(3, 'failure', { steps: { Tests: 'success', 'Post Set up Node': 'failure' } })]), reason: 'Part 3 failed at "Post Set up Node"' },
  { name: 'no failed step', start: () => ended('failure', [part(3, 'failure', { steps: { Tests: 'success' } })]), reason: 'Part 3 failed without a failed step' },
  { name: 'cancelled', start: () => ended('cancelled', [part(1), part(3, 'cancelled'), part(4, 'skipped')]), reason: 'Part 3 ended as cancelled' },
  { name: 'a skipped job in a run with success', start: () => ended('success', [part(1), part(2, 'skipped')]), reason: 'Part 2 ended as skipped' },
  { name: 'no job says why', start: () => ended('startup_failure', []), reason: 'the run ended as startup_failure, and no job says why' },
  { name: 'success without a job', start: () => ended('success', []), reason: 'the run ended as success, and no job says why' },
  { name: 'success of every job, but not of the run', start: () => ended('failure', [part(1)]), reason: 'the run ended as failure, and no job says why' },
  { name: 'too many jobs', start: () => ({ ...ended('success', Array.from({ length: 100 }, (_each, index) => part(index + 1))), total: 101 }), reason: 'the run has more than 100 jobs' },
  { name: 'fewer jobs than the run has', start: () => ({ ...PASSED(), total: 3 }), reason: 'no usable answer from GitHub for 1 s (GitHub answered in an unknown form when asked to list the jobs of the run)' },
  { name: 'a job named twice', start: () => ended('success', [part(1, 'success', { id: 5 }), part(1, 'success', { id: 5 })]), reason: 'no usable answer from GitHub for 1 s (GitHub answered in an unknown form when asked to list the jobs of the run)' },
  { name: 'a job with success that still goes', start: () => ended('success', [part(1), part(2, 'success', { status: 'in_progress' })]), reason: 'no usable answer from GitHub for 1 s (GitHub answered in an unknown form when asked to list the jobs of the run)' },
  { name: 'a page without https', start: () => ({ ...PASSED(), url: 'http://github.com/acme/factory/actions/runs/1001' }), seen: false, reason: 'no usable answer from GitHub for 1 s (GitHub answered in an unknown form when asked to list the runs of the commit)' },
  { name: 'a name of many lines', start: () => ended('failure', [{ name: `Part\n${'x'.repeat(80)}`, conclusion: 'timed_out' }]), reason: `Part ${'x'.repeat(54)}… ended as timed_out` },
];
for (const { name, start, fail = [], waits = {}, timeoutMs, seen, reason } of NO_RESULT) {
  test(`no result on GitHub: ${name}`, async () => {
    const s = await site(`none-${name.replace(/[^a-z]+/giu, '-')}`, { start });
    await withSite(s, async () => {
      s.fake.fail.push(...fail);
      const { end, waits: told, started } = await tried(s, timeoutMs === undefined ? {} : { timeoutMs }, { waits });
      assert.deepEqual(end, { kind: 'here', reason, ...(seen === false ? {} : { url: URL_OF(1001) }) });
      assert.deepEqual([told, started.length, (await s.pushes()).length], [1, seen === false ? 0 : 1, 1]);
      assertGone(s);
    });
  });
}

test('a question that fails once after the push is asked again: about the run, its jobs and a log', async () => {
  const s = await site('once', { start: () => ended('failure', [failedPart(1, logOf('not ok 1'))]) });
  await withSite(s, async () => {
    s.fake.fail.push(...refused(1, /\/runs$/, /\/runs$/), ...refused(1, /\/jobs$/, /\/runs$/), ...refused(1, /\/jobs\/\d+\/logs$/, /\/jobs$/), { match: /^GET \/logs\//, status: 503, body: {} });
    const record = recordOf((await tried(s)).end);
    assert.deepEqual([record.outcome, record.output, s.fake.fail], ['failed', 'Part 1, step Tests:\nnot ok 1\n', []]);
  });
});

test('a run of this commit from before the push does not count; the newest new one does', async () => {
  const s = await site('old', { start: () => ended('failure', [failedPart(1, logOf('not ok 1'))]) });
  await withSite(s, async () => {
    const tree = await treeOf(s, { 'change.txt': 'a change\n' });
    s.actions.runs.push({ id: 7, commit: await commitOf(s, tree), ...PASSED() });
    const record = recordOf((await tried(s, { tree })).end);
    assert.deepEqual([record.outcome, record.exit_code, record.github?.url, record.github?.failed], ['failed', 1, URL_OF(1001), 'Part 1']);
    // Without a new one there is no run at all.
    s.actions.start = () => undefined;
    assert.deepEqual((await tried(s, { tree })).end, { kind: 'here', reason: 'GitHub started no run within 1 s' });
  });
});

for (const over of [true, false]) {
  test(`a branch of this very commit left by a killed runner: nothing is pushed, and its run counts, ${over ? 'one that is over' : 'one that still goes'}`, async () => {
    const s = await site(`left-${over}`);
    await withSite(s, async () => {
      const tree = await treeOf(s, { 'change.txt': 'a change\n' });
      const commit = await commitOf(s, tree);
      git(s.repo, 'push', '-q', s.bare, `${commit}:refs/heads/${branchOf(commit)}`);
      s.actions.start = () => (over ? PASSED() : { ...PASSED(), status: 'in_progress', conclusion: null });
      const { end } = await tried(s, { tree, onStarted: async () => {
        await sleep(100);
        Object.assign(s.actions.runs[0]!, { status: 'completed', conclusion: 'success' });
      } });
      assert.deepEqual([recordOf(end).outcome, recordOf(end).github], ['passed', { url: URL_OF(1001), commit }]);
      assert.deepEqual([await s.pushes(), s.actions.deleted], [[`refs/heads/${branchOf(commit)}`], [branchOf(commit)]]);
      assertGone(s);
    });
  });
}

test('a newer run that appears while the first one goes counts from its own start', async () => {
  const s = await site('newer', { start: () => ({ status: 'in_progress', conclusion: null, jobs: [] }) });
  await withSite(s, async () => {
    const { end, started } = await tried(s, { onStarted: async (_at, { commit }) => {
      if (s.actions.runs.length === 1) {
        await sleep(100);
        s.actions.runs.push({ id: 1002, commit, ...PASSED() });
      }
    } });
    const record = recordOf(end);
    assert.deepEqual([record.github?.url, started.map(({ github }) => github.url)], [URL_OF(1002), [URL_OF(1001), URL_OF(1002)]]);
    assert.ok(started[1]!.at >= started[0]!.at + 100);
    assert.equal(Date.parse(record.started_at), started[1]!.at);
  });
});

for (const [name, late] of [
  // The next question would come long after the limit, and find the run over.
  ['between two questions', { waits: { ask: 4 * SECOND }, change: (_s: Site, over: () => void) => void setTimeout(over, 1500) }],
  // The question is asked in time, and its answer comes after the limit.
  ['while a question is asked', { waits: {}, change: (s: Site, over: () => void) => void s.fake.hold.push({ match: /\/runs$/, run: async () => {
    await sleep(1500);
    over();
  } }) }],
] as const) {
  test(`a run that is over only after its time limit gives no result: ${name}`, async () => {
    const s = await site(`late-${name.replaceAll(' ', '-')}`, { start: () => ({ ...PASSED(), status: 'in_progress', conclusion: null }) });
    await withSite(s, async () => {
      const from = Date.now();
      const { end } = await tried(s, { timeoutMs: SECOND, onStarted: async () => late.change(s, () => Object.assign(s.actions.runs[0]!, { status: 'completed', conclusion: 'success' })) }, { waits: late.waits });
      assert.deepEqual(end, { kind: 'here', reason: 'the run was not over within 1 s', url: URL_OF(1001) });
      assert.ok(Date.now() - from < 3.5 * SECOND);
      assertGone(s);
    });
  });
}

for (const { name, waits = {}, change, last } of [
  // The next question would come long after the 5 minutes (here 1 s), and be answered.
  { name: 'between two questions', waits: { ask: 4 * SECOND }, change: (s: Site) => void s.fake.fail.push(...refused(1, /\/jobs$/, /\/runs$/)), last: 'GitHub refused to list the jobs of the run: HTTP 500: Server Error' },
  // The question is asked in time, and its answer comes after them.
  { name: 'while a question is asked', change: (s: Site) => {
    s.fake.fail.push(...refused(1, /\/jobs$/, /\/runs$/));
    s.fake.hold.push({ match: /\/jobs$/, after: /\/jobs$/, run: () => sleep(4 * SECOND) });
  }, last: 'GitHub refused to list the jobs of the run: HTTP 500: Server Error' },
  { name: 'while a log is read', change: (s: Site) => {
    s.actions.start = () => ended('failure', [failedPart(1, logOf('not ok 1'))]);
    s.fake.hold.push({ match: /^GET \/logs\//, run: () => sleep(4 * SECOND) });
  }, last: 'GitHub did not answer in time' },
] as Array<{ name: string; waits?: Partial<GithubWaits>; change: (s: Site) => void; last: string }>) {
  test(`a usable answer that comes only after the time without one is over does not count: ${name}`, async () => {
    const s = await site(`unanswered-${name.replaceAll(' ', '-')}`);
    await withSite(s, async () => {
      change(s);
      let from = 0;
      const { end } = await tried(s, { onStarted: async (at) => void (from = at) }, { waits });
      const took = Date.now() - from;
      assert.deepEqual(end, { kind: 'here', reason: `no usable answer from GitHub for 1 s (${last})`, url: URL_OF(1001) });
      // The try ends then, and waits neither for the next question nor for the late answer.
      assert.ok(took < 3.5 * SECOND, String(took));
      assertGone(s);
    });
  });
}

test('the push sends the temporary branch alone, also where the user\'s Git settings send tags and submodules along', async () => {
  const s = await site('alone');
  await withSite(s, async () => {
    git(s.repo, 'tag', '-a', 'v1', '-m', 'a note nobody has read', s.base);
    git(s.repo, 'config', 'push.followTags', 'true');
    git(s.repo, 'config', 'push.recurseSubmodules', 'only');
    const refs = (): string[] => inBareOf(s, 'for-each-ref', '--format=%(refname)').split('\n');
    let held: string[] = [];
    s.actions.start = () => {
      held = refs();
      return PASSED();
    };
    const { github } = recordOf((await tried(s)).end);
    assert.deepEqual([held, refs()], [['refs/heads/main', `refs/heads/${branchOf(github!.commit)}`], ['refs/heads/main']]);
    // The settings do that to a push of the user's own.
    git(s.repo, 'push', '-q', '--recurse-submodules=no', s.bare, `${github!.commit}:refs/heads/own`);
    assert.deepEqual(refs(), ['refs/heads/main', 'refs/heads/own', 'refs/tags/v1']);
  });
});

test('the ticket\'s other temporary branches are deleted before the push, one with the name but not the commit among them; those of another ticket stay', async () => {
  const s = await site('others');
  await withSite(s, async () => {
    const tree = await treeOf(s, { 'change.txt': 'a change\n' });
    const mine = branchOf(await commitOf(s, tree));
    const stay = ['sf-tests/L-1-2-bbbbbbbbbbbb', 'sf-tests/L-1-notes', 'sf-tests/L-2-cccccccccccc'];
    for (const branch of ['sf-tests/L-1-aaaaaaaaaaaa', mine, ...stay]) {
      git(s.repo, 'push', '-q', s.bare, `${s.base}:refs/heads/${branch}`);
    }
    // The deletion of the first one is refused: logged, and the try goes on.
    s.fake.fail.push({ match: /^DELETE .*aaaaaaaaaaaa$/, status: 403, body: { message: 'no' } });
    const first = await tried(s, { tree });
    assert.equal(recordOf(first.end).outcome, 'passed');
    assert.equal(first.logged.length, 1);
    assert.match(first.logged[0]!, /^software-factory\/L-1: the temporary branch sf-tests\/L-1-aaaaaaaaaaaa on GitHub could not be deleted: GitHub refused to delete the branch /);
    assert.deepEqual([(await s.pushes()).filter((ref) => ref.endsWith(mine)).length, temporary(s)], [2, [...stay, 'sf-tests/L-1-aaaaaaaaaaaa'].sort()]);
    // The next try deletes it.
    assert.deepEqual([recordOf((await tried(s, { tree })).end).outcome, temporary(s)], ['passed', [...stay].sort()]);
  });
});

test('a real failure beside a cancelled job is a failure of the change', async () => {
  const s = await site('beside', { start: () => ended('cancelled', [part(1, 'cancelled'), part(2, 'failure', { steps: { 'Set up Node': 'failure' } }), failedPart(3, logOf('not ok 1'))]) });
  await withSite(s, async () => {
    const record = recordOf((await tried(s)).end);
    assert.deepEqual([record.outcome, record.exit_code, record.github?.failed, record.reason], ['failed', 1, 'Part 3', undefined]);
  });
});

test('a step whose name only begins with the letters of GitHub\'s own Post steps is the workflow\'s', async () => {
  const s = await site('postgres', { start: () => ended('failure', [failedPart(1, logOf('not ok 1'), 'Postgres tests')]) });
  await withSite(s, async () => {
    assert.equal(recordOf((await tried(s)).end).output, 'Part 1, step Postgres tests:\nnot ok 1\n');
  });
});

test('the text of a failure: the failed step\'s part of the logs, one block for the same text, read without the token', async () => {
  const s = await site('text', { start: () => ended('failure', [failedPart(3, logOf('\u001b[31mnot ok 1\u001b[0m - greets', '##[error]an annotation', '  at greet.ts:4')), part(5), failedPart(7, logOf('not ok 1 - greets', '##[error]an annotation', '  at greet.ts:4'))]) });
  await withSite(s, async () => {
    const record = recordOf((await tried(s)).end);
    const text = 'Part 3 and Part 7, step Tests:\nnot ok 1 - greets\n##[error]an annotation\n  at greet.ts:4\n';
    assert.deepEqual([record.output, record.output_truncated, record.github?.failed], [text, false, 'Part 3 and Part 7']);
    const logs = s.fake.requests.filter(({ path }) => path.startsWith('/logs/'));
    assert.deepEqual([logs.length, logs.every(({ headers }) => headers.authorization === undefined)], [2, true]);
    // The Fix's beginning, on the worktree and on the merge.
    assert.equal(testsFixContent(record).split('\n')[0], `The factory ran the workspace's test command on your change, on GitHub's machines, and it failed: \`npm test\`. Part 3 and Part 7 failed on GitHub (${URL_OF(1001)}). Make the tests pass; do not weaken or skip a test to get there.`);
    assert.equal(testsFixContent({ ...record, merged_into: { ref: 'origin/main', commit: 'a'.repeat(40), base: '1'.repeat(40) } }).split('\n')[0],
      `The factory ran the workspace's test command on your change merged into origin/main as it was at MR preparation (aaaaaaaaaaaa), on GitHub's machines, and it failed: \`npm test\`. Part 3 and Part 7 failed on GitHub (${URL_OF(1001)}). Your worktree is still on 111111111111: \`git diff 111111111111 aaaaaaaaaaaa\` shows what origin/main brought since. Make the tests pass; do not weaken or skip a test to get there.`);
    assert.ok(testsFixContent(record).endsWith(`\`\`\`text\n${text}\`\`\``), testsFixContent(record));
  });
});

test('two jobs with different texts share the limits of a Fix equally, each with its last lines; more than five failed jobs are counted', async () => {
  const lines = (word: string, count: number, width = 0): string[] => Array.from({ length: count }, (_each, index) => `${word} ${index + 1} ${'x'.repeat(width)}`.trim());
  const s = await site('share', { start: () => ended('failure', [failedPart(1, logOf(...lines('one', 400))), failedPart(2, logOf(...lines('two', 400, 200)), 'More tests')]) });
  await withSite(s, async () => {
    const record = recordOf((await tried(s)).end);
    const blocks = record.output.trimEnd().split('\n\n').map((block) => block.split('\n'));
    assert.deepEqual(blocks.map((block) => [block[0], block.at(-1)?.slice(0, 7)]), [['Part 1, step Tests:', 'one 400'], ['Part 2, step More tests:', 'two 400']]);
    assert.deepEqual([blocks[0]!.length, record.output_truncated], [FIX_TAIL_LINES / 2 - 1, true]);
    const bytes = Buffer.byteLength(blocks[1]!.join('\n'), 'utf8');
    assert.ok(bytes <= FIX_TAIL_BYTES / 2 && bytes > FIX_TAIL_BYTES / 2 - 400, String(bytes));
    // The Fix quotes all of it.
    assert.ok(testsFixContent(record).includes(record.output.trimEnd()));
    s.actions.start = () => ended('failure', Array.from({ length: 8 }, (_each, index) => failedPart(index + 1, logOf('the same'))));
    const many = recordOf((await tried(s)).end);
    assert.deepEqual([many.github?.failed, many.output], ['Part 1, Part 2, Part 3, Part 4, Part 5 and 3 more', 'Part 1, Part 2, Part 3, Part 4, Part 5 and 3 more, step Tests:\nthe same\n']);
  });
});

test('a hundred jobs with different texts fit the limits of a Fix together: the first ones with their last lines, the others counted', async () => {
  const failures = (name: (index: number) => string): FakeRunJob[] => Array.from({ length: 100 }, (_each, index) => ({ ...failedPart(index + 1, logOf('first', `not ok ${index + 1}`)), name: name(index + 1) }));
  const s = await site('hundred', { start: () => ended('failure', failures((index) => `Part ${index}`)) });
  await withSite(s, async () => {
    for (const [name, line] of [
      // The lines are what is short here, and then the bytes: a name of 60 characters is 240 bytes long.
      [(index: number) => `Part ${index}`, 'Part 1, step Tests:'],
      [(index: number) => `${index} ${'🧪'.repeat(80)}`, `1 ${'🧪'.repeat(57)}…, step Tests:`],
    ] as const) {
      s.actions.start = () => ended('failure', failures(name));
      const record = recordOf((await tried(s)).end);
      const text = record.output.trimEnd();
      assert.ok(text.split('\n').length <= FIX_TAIL_LINES && Buffer.byteLength(record.output, 'utf8') <= FIX_TAIL_BYTES, text);
      assert.ok(testsFixContent(record).includes(text), 'the Fix quotes all of it');
      const blocks = text.split('\n\n');
      const others = blocks.pop();
      assert.ok(blocks.length > 20, String(blocks.length));
      assert.deepEqual([others, record.output_truncated], [`${100 - blocks.length} more failed jobs are not shown here.`, true]);
      assert.equal(blocks[0]!.split('\n')[0], line);
      assert.ok(blocks.every((block, index) => block.endsWith(`\nnot ok ${index + 1}`)), text);
    }
  });
});

test('a log without GitHub\'s marks counts whole; one longer than 64 KiB is cut at its beginning', async () => {
  const s = await site('marks', { start: () => ended('failure', [failedPart(1, 'plain line\nand another\n')]) });
  await withSite(s, async () => {
    const plain = recordOf((await tried(s)).end);
    assert.deepEqual([plain.output, plain.output_truncated], ['Part 1, step Tests:\nplain line\nand another\n', false]);
    // The mark of the step's beginning is outside what is kept; the closing steps still do not count.
    s.actions.start = () => ended('failure', [failedPart(1, logOf(...Array.from({ length: 3000 }, (_each, index) => `line ${index + 1} of a long output`)))]);
    const long = recordOf((await tried(s)).end);
    assert.ok(long.output.endsWith('line 3000 of a long output\n') && !long.output.includes('left out'), long.output.slice(-200));
    assert.equal(long.output_truncated, true);
  });
});

test('an Abort before the push, during it, while the run goes and while a log is read: aborted, and no branch stays', async () => {
  const s = await site('abort', { start: () => ({ status: 'in_progress', conclusion: null, jobs: [] }) });
  await withSite(s, async () => {
    const abortion = async (run: (controller: AbortController) => Partial<GithubTestsRun>, meanwhile?: (controller: AbortController) => Promise<void>): Promise<string> => {
      const controller = new AbortController();
      const [{ end }] = await Promise.all([tried(s, { signal: controller.signal, ...run(controller) }), meanwhile?.(controller)]);
      assertGone(s);
      return end.kind;
    };
    assert.equal(await abortion((controller) => ({ onWaiting: async () => controller.abort() })), 'aborted');
    assert.deepEqual(await s.pushes(), [], 'before the push');
    assert.equal(await abortion((controller) => ({ onStarted: async () => controller.abort() })), 'aborted');
    assert.equal((await s.pushes()).length, 1, 'while the run goes');
    s.actions.start = () => ended('failure', [failedPart(1, logOf('x'))]);
    const release = s.fake.stall(/^GET \/logs\//);
    assert.equal(await abortion(() => ({}), async (controller) => {
      await until('the log to be read', async () => asked(s, /^GET \/logs\//) === 1);
      controller.abort();
    }), 'aborted');
    release();
    assert.equal((await s.pushes()).length, 2, 'while a log is read');
    // The push has reached origin's hook, which takes a while: it is waited for.
    const reached = join(s.stateDir, 'reached');
    await writeFile(join(s.bare, 'hooks', 'pre-receive'), `#!/bin/sh\ntouch '${reached}'\nsleep 1\n`);
    await chmod(join(s.bare, 'hooks', 'pre-receive'), 0o755);
    assert.equal(await abortion(() => ({}), async (controller) => {
      await until('the push to begin', async () => (await realpath(reached).catch(() => undefined)) !== undefined);
      controller.abort();
    }), 'aborted');
    assert.equal((await s.pushes()).length, 3, 'during the push');
  });
});

test('a deletion that is refused or never answered ends in time, is logged and changes nothing', async () => {
  const s = await site('undeleted');
  await withSite(s, async () => {
    s.fake.fail.push({ match: /^DELETE /, status: 403, body: { message: 'no' } });
    const denied = await tried(s);
    assert.deepEqual([recordOf(denied.end).outcome, temporary(s).length, tracking(s), denied.logged.length], ['passed', 1, '', 1]);
    assert.match(denied.logged[0]!, /: the temporary branch sf-tests\/L-1-[0-9a-f]{12} on GitHub could not be deleted: GitHub refused to delete the branch .*HTTP 403/);
    const release = s.fake.stall(/^DELETE /);
    const from = Date.now();
    const silent = await tried(s, {}, { waits: { deleteBranch: 300 } });
    release();
    assert.ok(Date.now() - from < 10 * SECOND);
    assert.deepEqual([recordOf(silent.end).outcome, silent.logged.length], ['passed', 1]);
    assert.match(silent.logged[0]!, / on GitHub could not be deleted: GitHub did not answer within 0 s$/);
    // The branch was there all the time, so nothing was pushed again.
    assert.equal((await s.pushes()).length, 1);
  });
});

test('an event that cannot be written rejects, and the branch is deleted first', async () => {
  const s = await site('event');
  await withSite(s, async () => {
    await assert.rejects(tried(s, { onStarted: async () => Promise.reject(new Error('the disk is full')) }), /the disk is full/);
    assert.equal(s.actions.deleted.length, 1);
    assertGone(s);
    await assert.rejects(tried(s, { onWaiting: async () => Promise.reject(new Error('the disk is full')) }), /the disk is full/);
    assert.equal((await s.pushes()).length, 1);
  });
});

// ---------------------------------------------------------------------------------------- real jobs

const TIMEOUT = { timeout: 180_000 };
const LANE_SKIP = spawnSync('flock', ['--no-fork', '--nonblock', '/dev/null', 'true']).status === 0 ? false : 'flock --no-fork is not supported (util-linux before 2.38)';
// A case that needs a lane, or lists all the tests events of a run with the lanes on: without a usable flock
// such a run also tells the lane it skipped.
const LANE_CASE = { ...TIMEOUT, skip: LANE_SKIP };
const overlay = (settings: string): string => `schema_version: 1\nextends: classic\nbindings:\n  actions:\n    tests: {executor: command, handler: tests, settings: {run_on: github${settings}}}\n`;
// Waits for the landings before it, looks again after a pass, and tests on the merge.
const LANDS = ', lane: "on", merged: "true"';

interface Work { w: World; actions: FakeActions; pushes: () => Promise<string[]> }

// The job of a workspace whose tests go to GitHub, started once ready is done.
async function work(name: string, turns: unknown[], start: FakeActions['start'], options: { settings?: string; token?: string; command?: string; ready?: (w: World) => Promise<void> } = {}): Promise<Work> {
  let actions: FakeActions | undefined;
  const w = await world(`github-${name}`, turns, { command: options.command ?? PASSES, claim: async (each) => {
    await mkdir(join(each.seed, '.github', 'workflows'), { recursive: true });
    moveMain(each, WORKFLOW, 'name: Whole test\n');
    await logPushes(each.bare);
    actions = each.fake.actions = newActions(each.bare, start);
    each.env.extra = { ...each.env.extra, SF_GITHUB_TOKEN: options.token ?? 'github_pat_TEST', SF_GITHUB_API: each.fake.url };
    await options.ready?.(each);
    await claimApart(each, overlay(options.settings ?? ''));
  } });
  return { w, actions: actions!, pushes: () => pushesOf(w.bare) };
}

type Event = Record<string, any>;
const testEvents = async (w: World): Promise<Event[]> => (await readFile(join(dirOf(w), 'events.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Event).filter((event) => typeof event.type === 'string' && event.type.startsWith('tests'));
const ids = (events: Event[]): number => new Set(events.map((event) => event.run)).size;
// What the job page's Stream says of a tests event's run on GitHub (src/test-entries.ts).
const githubSaid = (event: Event): unknown => {
  const entry = testEntry(event);
  return entry?.t === 'tests_result' ? entry.github : undefined;
};

test('a pass: the job gets ready while another process holds the test lane; the record, its proof and the events', LANE_CASE, async () => {
  let lane: Awaited<ReturnType<typeof takeTestLane>>;
  const { w, actions, pushes } = await work('pass', [turn('world'), MR_TURN], PASSED, { settings: LANDS, command: 'false', ready: async (each) => {
    await mkdir(each.env.state, { recursive: true });
    lane = await takeTestLane({ stateDir: each.env.state, holder: 'the test', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined });
  } });
  try {
    await withWorld(w, async () => {
      const job = await reach(w, 'ready_for_human_review', 1);
      const record = await testsOf(w, 1);
      const tree = (await w.jobs.readMeta(WS, T, 1)).commit_tree;
      const commit = actions.pushed[0]!.commit;
      assert.deepEqual([record.outcome, record.command, record.tree, record.merged_into, record.github], ['passed', 'false', tree, undefined, { url: URL_OF(1001), commit }]);
      assert.equal(record.workflow_result?.tree, tree);
      // The published result: a proved pass on the tree, with the jobs as its log.
      const result = (await readCommandAttempt(w.jobs, job, 'tests', 1, record.workflow_result!.attempt))!;
      assert.deepEqual([result.status, result.command_proof?.outcome, result.command_proof?.tree, result.evidence.map(({ kind }) => kind)], ['pass', 'passed', tree, ['log']]);
      assert.equal(await readFile(join(dirOf(w), result.evidence[0]!.path), 'utf8'), `Part 1: passed in 8 min 2 s\nPart 2: passed in 1 min 1 s\n${URL_OF(1001)}\n`);
      const events = await testEvents(w);
      assert.deepEqual(events.map(({ type, holder, outcome, github }) => ({ type, holder, outcome, github })), [
        { type: 'tests_waiting', holder: 'GitHub', outcome: undefined, github: undefined },
        { type: 'tests_started', holder: undefined, outcome: undefined, github: { url: URL_OF(1001), commit } },
        { type: 'tests', holder: undefined, outcome: 'passed', github: { url: URL_OF(1001), commit } },
      ]);
      assert.equal(ids(events), 1);
      assert.deepEqual([(await pushes()).length, actions.deleted], [1, [`sf-tests/L-1-${commit.slice(0, 12)}`]]);
      assert.notEqual(job.prepared_commit, commit);
    });
  } finally {
    await lane?.release();
  }
});

test('a failure: a Tests Fix with the jobs that failed and their text, one failed run counted', TIMEOUT, async () => {
  let runs = 0;
  const { w } = await work('failure', [turn('world'), turn('reader'), MR_TURN], () => ((runs += 1) === 1 ? ended('failure', [part(1), failedPart(3, logOf('not ok 1 - greets the reader')), failedPart(7, logOf('not ok 1 - greets the reader'))]) : PASSED()));
  await withWorld(w, async () => {
    await reach(w, 'ready_for_human_review', 2);
    const text = await readFile(join(w.repo, '.software-factory', `${T}.md`), 'utf8');
    assert.ok(text.includes([
      '## Fix 1: Tests', '',
      `The factory ran the workspace's test command on your change, on GitHub's machines, and it failed: \`${PASSES}\`. Part 3 and Part 7 failed on GitHub (${URL_OF(1001)}). Make the tests pass; do not weaken or skip a test to get there.`, '',
      'The last lines of its output (all of it):', '', '```text', 'Part 3 and Part 7, step Tests:', 'not ok 1 - greets the reader', '```',
    ].join('\n')), text);
    const [first, second] = [await testsOf(w, 1), await testsOf(w, 2)];
    assert.deepEqual([first.outcome, first.exit_code, first.github?.failed, second.outcome, second.github?.url], ['failed', 1, 'Part 3 and Part 7', 'passed', URL_OF(1002)]);
    assert.equal(await w.jobs.failedTests(WS, T), 1);
  });
});

test('no result on GitHub: the tests run here and pass, without a Fix or a stop, under a second run id', TIMEOUT, async () => {
  const { w, actions } = await work('no-result', [turn('world'), MR_TURN], () => ended('failure', [part(1), part(3, 'failure', { steps: { 'Set up Node': 'failure' } })]));
  await withWorld(w, async () => {
    const job = await reach(w, 'ready_for_human_review', 1);
    const record = await testsOf(w, 1);
    assert.deepEqual([record.outcome, record.github, record.output.trim(), job.fixes, actions.deleted.length], ['passed', undefined, 'all tests passed', 0, 1]);
    const events = await testEvents(w);
    assert.deepEqual(events.map(({ type, outcome, reason }) => [type, outcome, reason]), [
      ['tests_waiting', undefined, undefined], ['tests_started', undefined, undefined],
      ['tests', 'unavailable', 'GitHub gave no result: Part 3 failed at "Set up Node"; they run on this machine now'],
      ['tests_started', undefined, undefined], ['tests', 'passed', undefined],
    ]);
    const [, started, lost, again, end] = events as [Event, Event, Event, Event, Event];
    const github = { url: URL_OF(1001), commit: actions.pushed[0]!.commit };
    assert.deepEqual([started.github, lost.github, lost.exit_code, lost.timed_out, lost.tail, again.github, end.github], [github, github, null, false, '', undefined, undefined]);
    assert.deepEqual(githubSaid(lost), { url: URL_OF(1001), no_result: 'Part 3 failed at "Set up Node"' });
    assert.ok(lost.duration_ms >= 0);
    assert.deepEqual([started.run === lost.run, again.run === end.run, ids(events), Date.parse(again.run) > Date.parse(started.run)], [true, true, 2, true]);
  });
});

test('no usable GitHub: the tests run here under the same run id, and an event says why', TIMEOUT, async () => {
  const { w, pushes } = await work('no-token', [turn('world'), MR_TURN], PASSED, { token: '' });
  await withWorld(w, async () => {
    await reach(w, 'ready_for_human_review', 1);
    const events = await testEvents(w);
    assert.deepEqual(events.map(({ type, reason, outcome }) => [type, reason, outcome]), [
      ['tests_github_skipped', 'SF_GITHUB_TOKEN is not set in the environment file', undefined], ['tests_started', undefined, undefined], ['tests', undefined, 'passed'],
    ]);
    assert.deepEqual([ids(events), await pushes()], [1, []]);
  });
});

test('a newer run of the commit appears: the first one ends without a result, and the newer one is a run of its own', TIMEOUT, async () => {
  const { w, actions, pushes } = await work('newer', [turn('world'), MR_TURN], () => ({ status: 'in_progress', conclusion: null, jobs: [] }));
  await withWorld(w, async () => {
    await until('the run on GitHub', async () => (await testEvents(w).catch(() => [])).some(({ type }) => type === 'tests_started'));
    const { commit } = actions.pushed[0]!;
    actions.runs.push({ id: 1002, commit, ...PASSED() });
    // The runner's next question comes after its real wait of 15 s.
    await reach(w, 'ready_for_human_review', 1);
    const events = await testEvents(w);
    const [one, two] = [{ url: URL_OF(1001), commit }, { url: URL_OF(1002), commit }];
    assert.deepEqual(events.map(({ type, outcome, reason, github }) => [type, outcome, reason, github]), [
      ['tests_waiting', undefined, undefined, undefined], ['tests_started', undefined, undefined, one],
      ['tests', 'unavailable', 'GitHub gave no result: a newer run of the same commit counts instead', one],
      ['tests_started', undefined, undefined, two], ['tests', 'passed', undefined, two],
    ]);
    const [waiting, started, lost, again, end] = events as [Event, Event, Event, Event, Event];
    // Each start is paired with its own end by the run's id.
    assert.deepEqual([waiting.run === started.run, started.run === lost.run, again.run === end.run, ids(events)], [true, true, true, 2]);
    assert.deepEqual([lost.exit_code, lost.timed_out, lost.tail], [null, false, '']);
    assert.deepEqual([githubSaid(lost), githubSaid(end)], [{ url: URL_OF(1001), replaced: true }, { url: URL_OF(1002) }]);
    assert.ok(lost.duration_ms >= 14 * SECOND && Date.parse(again.ts) >= Date.parse(started.ts) + 14 * SECOND);
    const record = await testsOf(w, 1);
    assert.deepEqual([record.outcome, record.github, record.started_at, (await pushes()).length], ['passed', two, again.ts, 1]);
  });
});

test('main moves while the run goes: the pass no longer counts, and the tests run again on the new merge', TIMEOUT, async () => {
  let main = '';
  let seed: World | undefined;
  const { w, actions, pushes } = await work('moved', [turn('world'), MR_TURN], () => {
    main ||= moveMain(seed!, 'other.txt', 'other\n');
    return PASSED();
  }, { settings: LANDS, ready: async (each) => void (seed = each) });
  await withWorld(w, async () => {
    await reach(w, 'ready_for_human_review', 1);
    const record = await testsOf(w, 1);
    assert.deepEqual([record.outcome, record.merged_into?.commit, record.github?.url, record.github?.commit], ['passed', main, URL_OF(1002), actions.pushed[1]!.commit]);
    assert.equal(record.tree, git(w.repo, 'rev-parse', `${actions.pushed[1]!.commit}^{tree}`).trim());
    const events = await testEvents(w);
    assert.deepEqual(events.filter(({ type }) => type === 'tests').map(({ outcome, reason, github }) => [outcome, reason, github.url]), [
      ['unavailable', 'passed on GitHub, but origin/main moved meanwhile; they run again', URL_OF(1001)], ['passed', undefined, URL_OF(1002)],
    ]);
    assert.deepEqual(events.filter(({ type }) => type === 'tests').map(githubSaid), [{ url: URL_OF(1001), moved: 'main' }, { url: URL_OF(1002) }]);
    assert.deepEqual([ids(events), (await pushes()).length, actions.deleted.length], [2, 2, 2]);
  });
});

// The Fix's turn after a conflict: it is held until the test looked, then resolves the README's markers.
const MENDS = held('both');
const inTask = (w: World): Promise<string> => readFile(join(w.repo, '.software-factory', `${T}.md`), 'utf8');
const fixHeadings = (task: string): string[] => task.split('\n').filter((line) => line.startsWith('## Fix '));

test('the merge conflicts before the run: nothing goes to GitHub until the conflict is resolved, then one push passes there', LANE_CASE, async () => {
  const { w, actions, pushes } = await work('conflict', [held('world'), MENDS, MR_TURN], PASSED, { settings: LANDS });
  await withWorld(w, async () => {
    await started(w, 'world');
    const main = moveMain(w, 'README.md', 'hello upstream\n');
    await release(w, 'world');
    await started(w, 'both');
    assert.deepEqual([askedGithub(w), actions.pushed, actions.runs, await pushes()], [[], [], [], []]);
    const [merge, ...others] = await testEvents(w);
    assert.deepEqual([merge?.type, merge?.outcome, merge?.commit, merge?.files, others], ['tests_merge', 'conflict', main, ['README.md'], []]);
    assert.deepEqual(fixHeadings(await inTask(w)), ['## Fix 1: Conflict']);
    await release(w, 'both');
    const job = await reach(w, 'ready_for_human_review', 2);
    const record = await testsOf(w, 2);
    assert.deepEqual([record.outcome, record.github?.url, job.base_commit, job.fixes, (await pushes()).length, actions.deleted.length], ['passed', URL_OF(1001), main, 0, 1, 1]);
    assert.deepEqual((await testEvents(w)).map(({ type }) => type), ['tests_merge', 'tests_waiting', 'tests_started', 'tests']);
    assert.equal(await w.jobs.readTests(WS, T, 1), undefined);
  });
});

test('main moves onto a conflict while the run goes: the pass counts for nothing, its branch is deleted, and one Fix resolves the conflict', LANE_CASE, async () => {
  let main = '';
  let seed: World | undefined;
  const { w, actions, pushes } = await work('moved-conflict', [turn('world'), MENDS, MR_TURN], () => {
    main ||= moveMain(seed!, 'README.md', 'hello upstream\n');
    return PASSED();
  }, { settings: LANDS, ready: async (each) => void (seed = each) });
  await withWorld(w, async () => {
    await started(w, 'both');
    const events = await testEvents(w);
    const github = { url: URL_OF(1001), commit: actions.pushed[0]!.commit };
    assert.deepEqual(events.map(({ type, outcome, reason, files, github: at }) => ({ type, outcome, reason, files, github: at })), [
      { type: 'tests_waiting', outcome: undefined, reason: undefined, files: undefined, github: undefined },
      { type: 'tests_started', outcome: undefined, reason: undefined, files: undefined, github },
      { type: 'tests_merge', outcome: 'conflict', reason: undefined, files: ['README.md'], github: undefined },
      { type: 'tests', outcome: 'unavailable', reason: 'passed on GitHub, but origin/main moved meanwhile and now conflicts with the change', files: undefined, github },
    ]);
    const [, begun, , end] = events as [Event, Event, Event, Event];
    assert.equal(end.run, begun.run);
    assert.equal(await w.jobs.readTests(WS, T, 1), undefined);
    assert.deepEqual([(await pushes()).length, actions.deleted], [1, [`sf-tests/L-1-${github.commit.slice(0, 12)}`]]);
    await release(w, 'both');
    const job = await reach(w, 'ready_for_human_review', 2);
    const record = await testsOf(w, 2);
    assert.deepEqual([record.outcome, record.github?.url, job.base_commit, job.fixes, (await pushes()).length, actions.deleted.length], ['passed', URL_OF(1002), main, 0, 2, 2]);
    assert.deepEqual(fixHeadings(await inTask(w)), ['## Fix 1: Conflict']);
  });
});

// Another job of the workspace, about to land: it passed its tests just now.
async function otherLands(w: World): Promise<void> {
  const own = (await w.jobs.read(WS, T))!;
  await w.jobs.write({ ...own, ticket: 'L-9', branch: 'L-9-other', state: 'pushed', worktree: null });
  const at = new Date().toISOString();
  await w.jobs.writeTests(WS, 'L-9', own.iteration, { command: PASSES, started_at: at, ended_at: at, duration_ms: 0, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false });
}
const LANDS_FIRST = `${WS}/L-9, which lands first`;
const TESTS_FIRST = `${WS}/L-8, which tests on GitHub first`;
const waitsFor = (w: World, holder: string): Promise<void> => until(`the wait for ${holder}`, async () => (await testEvents(w).catch(() => [])).some((event) => event.type === 'tests_waiting' && event.holder === holder));
// Whether something holds the lane's file now.
const laneHeld = (w: World, file: string): boolean => spawnSync('flock', ['--nonblock', join(w.env.state, file), 'true']).status !== 0;
// The lane for GitHub's machines, taken as another job's run takes it.
const takeGithub = async (w: World): Promise<TestLane> => {
  await mkdir(w.env.state, { recursive: true });
  return (await takeTestLane({ stateDir: w.env.state, holder: `${WS}/L-8 tests of iteration 2`, kind: 'github', signal: new AbortController().signal, onWait: () => undefined, pollMs: 50 }))!;
};
// What the host was asked about Actions, a branch or a log.
const askedGithub = (w: World): string[] => w.fake.requests.map(({ method, path }) => `${method} ${path}`).filter((line) => /\/actions\/|\/git\/|\/branches|\/logs\//u.test(line));

test('another job is about to land and does not: the pass stands after one push, and the run waits without the lane for GitHub\'s machines', LANE_CASE, async () => {
  const { w, pushes } = await work('turn', [turn('world'), MR_TURN], PASSED, { settings: LANDS, ready: async (each) => {
    // It passes its tests while this one's run goes.
    each.fake.hold.push({ match: /\/actions\/runs\/\d+\/jobs$/, run: () => otherLands(each) });
  } });
  await withWorld(w, async () => {
    await waitsFor(w, LANDS_FIRST);
    assert.equal(laneHeld(w, TEST_LANE_GITHUB_FILE), false);
    await rm(w.jobs.dir(WS, 'L-9'), { recursive: true });
    await reach(w, 'ready_for_human_review', 1);
    const record = await testsOf(w, 1);
    assert.deepEqual([record.outcome, record.github?.url, (await pushes()).length], ['passed', URL_OF(1001), 1]);
    const events = await testEvents(w);
    assert.deepEqual([events.map(({ type }) => type), ids(events)], [['tests_waiting', 'tests_started', 'tests_waiting', 'tests'], 1]);
  });
});

test('a runner killed while the run goes: the next one takes that run over, in the lane the dead one left, and pushes nothing', LANE_CASE, async () => {
  const { w, actions, pushes } = await work('killed', [turn('world'), MR_TURN], () => ({ ...PASSED(), status: 'in_progress', conclusion: null }), { settings: ', lane: "on"' });
  await withWorld(w, async () => {
    await until('the run on GitHub', async () => (await testEvents(w).catch(() => [])).some(({ type }) => type === 'tests_started'));
    await kill(w);
    await quiet(w);
    assert.equal(actions.deleted.length, 0);
    Object.assign(actions.runs[0]!, { status: 'completed', conclusion: 'success' });
    // sf serve starts again and gives the job its next runner.
    const later = open(w);
    await later.execution.recover();
    await reach(later, 'ready_for_human_review', 1);
    const record = await testsOf(w, 1);
    assert.deepEqual([record.outcome, record.github?.url, (await pushes()).length, actions.deleted.length], ['passed', URL_OF(1001), 1, 1]);
  });
});

// ------------------------------------------------------------------------ the lane for GitHub's machines

// A job behind another one's run on GitHub: work, with the lane held from before the claim until body
// lets it go, or the case ends.
async function behind(name: string, turns: unknown[], options: Parameters<typeof work>[3], body: (work: Work & { lane: TestLane }) => Promise<void>, start: FakeActions['start'] = PASSED): Promise<void> {
  let lane: TestLane | undefined;
  try {
    const made = await work(name, turns, start, { ...options, ready: async (each) => {
      await options?.ready?.(each);
      lane = await takeGithub(each);
    } });
    await withWorld(made.w, () => body({ ...made, lane: lane! }));
  } finally {
    await lane?.release();
  }
}

test('another job tests on GitHub: the job asks nothing and pushes nothing until its turn, and tells each of its waits once; the next one gets the lane once the pass is on record and its event written', LANE_CASE, async () => {
  await behind('behind', [held('world'), MR_TURN], { settings: LANDS }, async ({ w, actions, pushes, lane }) => {
    await started(w, 'world');
    await otherLands(w);
    await release(w, 'world');
    await waitsFor(w, LANDS_FIRST);
    await rm(w.jobs.dir(WS, 'L-9'), { recursive: true });
    await waitsFor(w, TESTS_FIRST);
    await sleep(1500);
    assert.deepEqual([askedGithub(w), actions.pushed, await pushes(), (await testEvents(w)).map(({ type }) => type)], [[], [], [], ['tests_waiting', 'tests_waiting']]);
    // A third job waits from the moment this one's run goes. The deletion of the branch takes its time.
    let next: Promise<{ lane: TestLane; outcome: string | undefined; events: Event[]; deleted: number }> | undefined;
    w.fake.hold.push({ match: /\/actions\/runs\/\d+\/jobs$/, run: async () => {
      next = takeGithub(w).then(async (taken) => ({ lane: taken, deleted: actions.deleted.length, outcome: (await w.jobs.readTests(WS, T, 1))?.outcome, events: await testEvents(w) }));
    } }, { match: /^DELETE /, run: async () => void await sleep(1500) });
    await lane.release();
    await reach(w, 'ready_for_human_review', 1);
    const after = await next!;
    await after.lane.release();
    assert.deepEqual([after.outcome, after.deleted, after.events.at(-1)?.type, after.events.at(-1)?.outcome], ['passed', 1, 'tests', 'passed']);
    const events = await testEvents(w);
    assert.deepEqual(events.map(({ type, holder, outcome }) => [type, holder ?? outcome]), [
      ['tests_waiting', LANDS_FIRST], ['tests_waiting', TESTS_FIRST], ['tests_waiting', 'GitHub'], ['tests_started', undefined], ['tests', 'passed'],
    ]);
    assert.deepEqual([ids(events), (await pushes()).length], [1, 1]);
  });
});

test('main moves while the job waits for its turn on GitHub: its only push is the merge with the new main', LANE_CASE, async () => {
  await behind('behind-moved', [turn('world'), MR_TURN], { settings: LANDS }, async ({ w, actions, pushes, lane }) => {
    await waitsFor(w, TESTS_FIRST);
    const main = moveMain(w, 'other.txt', 'other\n');
    await lane.release();
    await reach(w, 'ready_for_human_review', 1);
    const record = await testsOf(w, 1);
    const { commit } = actions.pushed[0]!;
    assert.deepEqual([record.outcome, record.merged_into?.commit, record.github, (await pushes()).length], ['passed', main, { url: URL_OF(1001), commit }, 1]);
    assert.equal(git(w.repo, 'rev-parse', `${commit}^1`).trim(), main);
    const events = await testEvents(w);
    assert.deepEqual([events.map(({ type, holder }) => [type, holder]), ids(events)], [[['tests_waiting', TESTS_FIRST], ['tests_merge', undefined], ['tests_waiting', 'GitHub'], ['tests_started', undefined], ['tests', undefined]], 1]);
    assert.equal(laneHeld(w, TEST_LANE_GITHUB_FILE), false);
  });
});

test('another job is about to land when the job gets its turn on GitHub: it waits for that landing without the lane, and only then pushes, once', LANE_CASE, async () => {
  await behind('behind-landing', [turn('world'), MR_TURN], { settings: LANDS }, async ({ w, pushes, lane }) => {
    await waitsFor(w, TESTS_FIRST);
    await otherLands(w);
    await lane.release();
    await waitsFor(w, LANDS_FIRST);
    assert.deepEqual([laneHeld(w, TEST_LANE_GITHUB_FILE), askedGithub(w), await pushes()], [false, [], []]);
    await rm(w.jobs.dir(WS, 'L-9'), { recursive: true });
    await reach(w, 'ready_for_human_review', 1);
    const events = await testEvents(w);
    assert.deepEqual([events.map(({ type, holder }) => [type, holder]), ids(events), (await pushes()).length], [
      [['tests_waiting', TESTS_FIRST], ['tests_waiting', LANDS_FIRST], ['tests_waiting', 'GitHub'], ['tests_started', undefined], ['tests', undefined]], 1, 1,
    ]);
  });
});

test('a Pause while the job waits for its turn on GitHub ends the wait: nothing started, nothing on record, and the lane is still the other job\'s', LANE_CASE, async () => {
  await behind('behind-pause', [turn('world'), MR_TURN], { settings: LANDS }, async ({ w, pushes, lane }) => {
    await waitsFor(w, TESTS_FIRST);
    await w.execution.pause(WS, T);
    await quiet(w);
    assert.equal((await w.jobs.read(WS, T))?.state, 'paused');
    assert.deepEqual([(await testEvents(w)).map(({ type }) => type), await w.jobs.readTests(WS, T, 1), await pushes(), askedGithub(w)], [['tests_waiting'], undefined, [], []]);
    assert.equal(laneHeld(w, TEST_LANE_GITHUB_FILE), true);
    assert.match(await readFile(join(w.env.state, TEST_LANE_GITHUB_FILE), 'utf8'), /^software-factory\/L-8 tests of iteration 2 \(pid \d+\) since /u);
    await lane.release();
    assert.equal(laneHeld(w, TEST_LANE_GITHUB_FILE), false, 'no wait of the job is left');
  });
});

test('a Pause while the run goes on GitHub: another job gets the lane before the branch is deleted, and nothing is on record', LANE_CASE, async () => {
  const { w, actions } = await work('pause-run', [turn('world'), MR_TURN], () => ({ ...PASSED(), status: 'in_progress', conclusion: null }), { settings: LANDS });
  await withWorld(w, async () => {
    await until('the run on GitHub', async () => (await testEvents(w).catch(() => [])).some(({ type }) => type === 'tests_started'));
    assert.equal(laneHeld(w, TEST_LANE_GITHUB_FILE), true);
    const answer = w.fake.stall(/^DELETE /);
    let lane: TestLane | undefined;
    const paused = w.execution.pause(WS, T);
    try {
      await until('the deletion of the branch to be asked for', async () => askedGithub(w).some((line) => line.startsWith('DELETE ')));
      const { at } = w.fake.requests.find(({ method }) => method === 'DELETE')!;
      lane = await takeGithub(w);
      // The runner gives the deletion 8 s: the lane was free before that.
      assert.deepEqual([actions.deleted, Date.now() - at < 5 * SECOND], [[], true]);
    } finally {
      answer();
      await paused;
      await lane?.release();
    }
    await quiet(w);
    assert.deepEqual([(await w.jobs.read(WS, T))?.state, await w.jobs.readTests(WS, T, 1), actions.deleted.length], ['paused', undefined, 1]);
    assert.deepEqual((await testEvents(w)).map(({ type }) => type), ['tests_waiting', 'tests_started']);
  });
});

test('with SF_TEST_LANE=off the job pushes at once, although another one tests on GitHub', LANE_CASE, async () => {
  await behind('behind-off', [turn('world'), MR_TURN], { ready: async (each) => void (each.env.extra = { ...each.env.extra, SF_TEST_LANE: 'off' }) }, async ({ w, pushes }) => {
    await reach(w, 'ready_for_human_review', 1);
    const events = await testEvents(w);
    assert.deepEqual([events.map(({ type, holder }) => [type, holder]), (await pushes()).length], [[['tests_waiting', 'GitHub'], ['tests_started', undefined], ['tests', undefined]], 1]);
    assert.equal(laneHeld(w, TEST_LANE_GITHUB_FILE), true);
  });
});

for (const usable of [true, false]) {
  test(`no result on GitHub: while the tests run here, the lane of this machine is held and GitHub's is ${usable ? 'free' : 'not, because flock could not take it, which is said once'}`, LANE_CASE, async () => {
    const go = join(temp, `here-${usable}.go`);
    const { w } = await work(`here-lane-${usable}`, [turn('world'), MR_TURN], () => ended('failure', [part(1, 'cancelled')]), {
      settings: ', lane: "on"', command: `until [ -e '${go}' ]; do sleep 0.1; done; ${PASSES}`, ready: async (each) => {
        await mkdir(each.env.state, { recursive: true });
        if (!usable) {
          await symlink(join('missing', 'lane'), join(each.env.state, TEST_LANE_GITHUB_FILE));
        }
      },
    });
    await withWorld(w, async () => {
      try {
        await until('the run on this machine', async () => (await testEvents(w).catch(() => [])).filter(({ type }) => type === 'tests_started').length === 2);
        assert.equal(laneHeld(w, TEST_LANE_FILE), true);
        if (usable) {
          assert.equal(laneHeld(w, TEST_LANE_GITHUB_FILE), false);
        }
      } finally {
        await writeFile(go, '');
      }
      await reach(w, 'ready_for_human_review', 1);
      const events = await testEvents(w);
      assert.deepEqual(events.filter(({ type }) => type === 'tests_lane_skipped').map(({ reason }) => reason), usable ? [] : ['the lane for GitHub\'s machines could not be taken: flock exited with 66 on <state dir>/test-lane-github.lock']);
      assert.deepEqual(events.filter(({ type }) => type !== 'tests_lane_skipped').map(({ type, outcome, github }) => [type, outcome, github === undefined]), [
        ['tests_waiting', undefined, true], ['tests_started', undefined, false], ['tests', 'unavailable', false], ['tests_started', undefined, true], ['tests', 'passed', true],
      ]);
      assert.equal(laneHeld(w, TEST_LANE_FILE), false);
    });
  });
}

test('a run\'s lanes: it holds one at a time, an abort lets either go at once, and each that cannot be taken is told once, by its own name', { skip: LANE_SKIP }, async () => {
  const stateDir = await mkdtemp(join(temp, 'run-lanes-'));
  const w = { env: { state: stateDir } } as World;
  const skipped: string[] = [];
  const lanes = (signal: AbortSignal): RunLane => new RunLane({ workspace: WS, ticket: T, iteration: 1 }, { stateDir, signal, onWait: async () => undefined, onSkip: async (reason) => void skipped.push(reason) });
  const both = (): boolean[] => [laneHeld(w, TEST_LANE_FILE), laneHeld(w, TEST_LANE_GITHUB_FILE)];
  const controller = new AbortController();
  const run = lanes(controller.signal);
  assert.deepEqual([await run.take('github'), both()], [true, [false, true]]);
  assert.deepEqual([await run.take('tests'), both()], [true, [true, false]]);
  assert.deepEqual([await run.take('github'), both()], [true, [false, true]]);
  controller.abort();
  await until('the lane to be free', async () => !laneHeld(w, TEST_LANE_GITHUB_FILE));
  assert.deepEqual([await run.take('tests'), both()], [false, [false, false]]);
  // Neither file can be opened from here on.
  for (const file of [TEST_LANE_FILE, TEST_LANE_GITHUB_FILE]) {
    await rm(join(stateDir, file));
    await symlink(join('missing', 'lane'), join(stateDir, file));
  }
  const log = mock.method(console, 'error', () => undefined);
  try {
    const other = lanes(new AbortController().signal);
    for (const kind of ['github', 'tests', 'github', 'tests'] as const) {
      assert.equal(await other.take(kind), true);
    }
    assert.deepEqual(skipped, [
      'the lane for GitHub\'s machines could not be taken: flock exited with 66 on <state dir>/test-lane-github.lock', 'the test lane could not be taken: flock exited with 66 on <state dir>/test-lane.lock',
    ]);
    assert.ok(log.mock.calls.some((call) => String((call.arguments as unknown[])[0]).startsWith('lane for GitHub\'s machines: flock: ')));
  } finally {
    log.mock.restore();
  }
});

test('the waits a run tells: its first one, and once it waited for its turn on GitHub every other one too, none twice', () => {
  // Each wait is its kind, a space and whom it is for.
  const told = (...waits: string[]): string[] => {
    const run = new ToldWaits();
    return waits.filter((wait) => run.tells(wait.split(' ')[0] as RunWait, wait));
  };
  assert.deepEqual(told('landing 9', 'turn 8', 'github'), ['landing 9', 'turn 8', 'github']);
  assert.deepEqual(told('turn 8', 'landing 8', 'landing 8', 'turn 8', 'github', 'github'), ['turn 8', 'landing 8', 'github']);
  // Another job's landing or turn is another wait.
  assert.deepEqual(told('landing 9', 'turn 8', 'landing 8', 'turn 7', 'github'), ['landing 9', 'turn 8', 'landing 8', 'turn 7', 'github']);
  assert.deepEqual(told('landing 9', 'landing 8', 'github'), ['landing 9']);
  assert.deepEqual(told('landing 9', 'lane 8'), ['landing 9']);
  assert.deepEqual(told('lane 8', 'landing 8', 'lane 7'), ['lane 8']);
  const run = new ToldWaits();
  run.tells('turn', 'a job');
  run.clear();
  assert.deepEqual([run.tells('landing', 'a job'), run.tells('github', 'GitHub')], [true, false]);
});
