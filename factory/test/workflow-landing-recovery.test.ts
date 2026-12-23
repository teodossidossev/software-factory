// A pushed workflow job whose automatic landing's merge check failed or timed out on its retry
// (src/execution/auto-land-recovery.ts, src/execution/workflow-landing-recovery.ts), through the real
// job runners with the fake Claude and Codex, a bare origin and the fake GitHub: the job goes back to
// its frozen Fix step on the workflow engine, to a fast-forward push of the same pull request and its
// landing; a recovery cut off, failing or refused before the job works; its request retargeted; its
// push and landing cut off; the session a push keeps for it; and the ones that stay classic.
// The runner's or sf serve's own process is killed at each cut.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, describe, test as nodeTest } from 'node:test';
import { promisify } from 'node:util';
import { ownedImplementerSession } from '../src/agent-scratch.js';
import { loadConfig } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { type AutoLand, landingId, type LandingRecord, readLanding, writeLanding } from '../src/execution/auto-land.js';
import { keepsSession } from '../src/execution/workflow-landing-recovery.js';
import type { Job, JobAction, JobStore } from '../src/jobs.js';
import { landingUpdatesOff, loadRegistry, resolveWorkspace, saveRegistry } from '../src/registry.js';
import { runnerLauncher } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import type { TestsRecord } from '../src/test-command.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { type FakeForge, startFakeForge } from './support/fake-forge.js';
import { alive, exists, gateEnv, mrText, until } from './support/gate.js';
import { codexLog, type Env, fakeLog, git, newEnv, processEnv, reviewLog, reviewScript, runnerPids, script, task, temp, useFakeBwrap } from './support/harness.js';

const TIMEOUT = { timeout: 300_000 };
// The cases, run at the end of the file four at a time: each has its own environment, repository and
// host, and one after the other they would pass the test runner's time per file.
const cases: Array<[name: string, options: typeof TIMEOUT, run: () => Promise<void>]> = [];
const test = (...entry: (typeof cases)[number]): void => void cases.push(entry);
const WS = 'software-factory';
const T = 'L-1';
const TITLE = 'Greet the reader';
const PASSES = 'echo all tests passed';
// Passes until main's other file is merged in; then only with the Fix.
const NEEDS_FIX = 'test ! -e other.txt || grep -q fixed README.md';
const TRIGGER = { failed: 'recover_trigger:failed', timed_out: 'recover_trigger:timed_out' };
const STARTED = 'recover_workflow_started';
const MR_TURN = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
const turn = (text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ write: { 'README.md': `hello ${text}\n` }, text: `Report of ${text}`, ...extra });
// A turn that tells it started (<name>.started) and waits for the test (<name>.go).
const held = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => turn(name, { startFile: `${name}.started`, waitFile: `${name}.go`, ...extra });
const SWITCHED = {
  schema_version: 1, workspace: WS, mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

interface World { env: Env; seed: string; repo: string; bare: string; fake: FakeForge; execution: Execution; jobs: JobStore; land: AutoLand; notes: string[] }
type Site = Pick<World, 'env' | 'seed' | 'repo' | 'bare' | 'fake'>;

// The workspace's registry entry, with its test command and its landing (default: lands by itself) as they are from now on.
// skill: its last review's skill folder (none: no last review).
const register = (site: Pick<Site, 'env' | 'repo'>, command: string, landing: { auto_land?: boolean; auto_land_update?: boolean; product?: boolean } = { auto_land: true, auto_land_update: false }, skill?: string): Promise<void> =>
  saveRegistry({ workspaces: { [WS]: { read_checkout: site.repo, work_checkout: site.repo, ...landing, handoff: 'off', test_command: command, ...(skill === undefined ? {} : { last_review_skill: skill }) } } }, site.env.config);

// An sf serve's parts in this process (a second call: a serve started later): its runners are the real
// processes, with extra in their environment; its landing passes are the test's, the machine calm.
function open(site: Site, extra: Record<string, string> = {}): World {
  const own = processEnv({ ...site.env, extra: { ...site.env.extra, SF_GITHUB_TOKEN: 'github_pat_TEST', SF_GITHUB_API: site.fake.url } });
  const execution = new Execution(loadConfig(own), (name) => resolveWorkspace(name, site.env.config), () => undefined, '', { launch: runnerLauncher({ ...own, ...extra }) });
  const notes: string[] = [];
  const land = execution.autoLand({
    dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'merged' as const })), updating: () => false, queueHeld: async () => false, holdIfFree: async () => 'taken', releaseIfOwn: async () => false,
    replaceHoldIfOwn: async () => 'taken', holdReason: async () => null, plannerActivity: async () => undefined, spawnUpdater: () => undefined, updaterAlive: () => true,
    notify: (_workspace, _ticket, action, detail) => void notes.push(`${action}: ${detail}`), archiveTask: async () => undefined, log: (line: string) => void notes.push(line),
    load: () => 0, parallelism: () => 1, updatesOff: async () => landingUpdatesOff(await loadRegistry(site.env.config)),
  });
  return { ...site, execution, jobs: execution.jobs, land, notes };
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read(WS, T))!;
const dirOf = (w: World): string => w.jobs.dir(WS, T);
const checkpointText = (w: World): Promise<string> => readFile(join(dirOf(w), CHECKPOINT_FILE), 'utf8');
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await checkpointText(w)) as WorkflowCheckpointV1;
const testsOf = async (w: World, iteration: number): Promise<TestsRecord> => (await w.jobs.readTests(WS, T, iteration))!;
const inBare = (w: World, ...args: string[]): string => execFileSync('git', ['--git-dir', w.bare, ...args], { encoding: 'utf8' }).trim();
const inRepo = (w: World, ...args: string[]): string => git(w.repo, ...args).trim();
const parentsOf = (w: World, commit: string): string[] => inRepo(w, 'rev-list', '--parents', '-n', '1', commit).split(' ').slice(1);
const resumed = ({ argv }: { argv: string[] }): string | undefined => argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) ?? (argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : undefined);
const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
const quiet = (w: World): Promise<void> => until('the runner to end', async () => ((await exists(dirOf(w))) ? await runnerPids(dirOf(w)) : []).every((pid) => !alive(pid)));

// The job once in the state at the iteration; a stop on the way fails with its error.
async function reach(w: World, state: string, iteration: number): Promise<Job> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const job = await jobOf(w);
    if (job.state === state && job.iteration === iteration) {
      return job;
    }
    if (Date.now() > deadline || (job.state === 'needs_human' && state !== 'needs_human')) {
      assert.fail(`waiting for ${state} at ${iteration}: ${job.state} at ${job.iteration}, ${JSON.stringify(job.error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// A commit on origin's main made elsewhere.
function moveMain(site: Site, file: string, text: string): string {
  execFileSync('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', text, file], { cwd: site.seed });
  git(site.seed, 'add', '.');
  git(site.seed, 'commit', '-q', '-m', `main: ${file}`);
  git(site.seed, 'push', '-q', site.bare, 'main');
  return git(site.seed, 'rev-parse', 'HEAD').trim();
}

// The workspace on the workflow engine (or classic) over a bare origin GitHub's address leads to, and the
// job of its Task claimed there; the Implementer's turns are given. claim: claims it instead (claimApart).
async function world(name: string, turns: unknown[], options: { command?: string; env?: Record<string, string>; classic?: boolean; front?: string; claim?: (w: World) => Promise<void> } = {}): Promise<World> {
  const env = await newEnv(name, gateEnv(options.env ?? {}));
  if (options.classic !== true) {
    await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.state, 'workspace-engines', `${WS}.json`), JSON.stringify(SWITCHED), { mode: 0o600 });
  }
  const [seed, bare, repo, ssh] = ['seed', 'origin.git', 'repo', 'ssh'].map((part) => join(temp, name, part)) as [string, string, string, string];
  await mkdir(seed);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'README.md'), 'hello\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'initial');
  execFileSync('git', ['clone', '-q', '--bare', seed, bare]);
  execFileSync('git', ['clone', '-q', bare, repo]);
  await writeFile(ssh, `#!/bin/sh\ncase "$*" in *git-receive-pack*) exec git-receive-pack '${bare}';; *) exec git-upload-pack '${bare}';; esac\n`);
  await chmod(ssh, 0o755);
  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/factory.git');
  git(repo, 'config', 'core.sshCommand', ssh);
  git(repo, 'config', 'ssh.variant', 'simple');
  const fake = await startFakeForge('github', 'acme/factory');
  const w = open({ env, seed, repo, bare, fake });
  await register(w, options.command ?? NEEDS_FIX);
  await writeTask({ name: WS, readCheckout: repo, workCheckout: repo }, T, task(T, TITLE).replace('---\n', `---\n${options.front ?? ''}`), w.jobs);
  await script(env, turns);
  await (options.claim === undefined ? w.execution.start(WS, T) : options.claim(w));
  return w;
}

// The job claimed under the workspace's own workflow overlay, in a process of its own: this one's settings
// folder is the same for every case.
async function claimApart(w: World, overlay: string): Promise<void> {
  await mkdir(join(w.env.config, 'workflows'), { recursive: true });
  await writeFile(join(w.env.config, 'workflows', `${WS}.yaml`), overlay);
  const from = (path: string): string => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);
  const file = join(w.env.home, 'claim.mjs');
  await writeFile(file, `import { loadConfig } from ${from('config.js')};
import { Execution } from ${from('execution.js')};
import { resolveWorkspace } from ${from('registry.js')};
import { runnerLauncher } from ${from('runner.js')};
const execution = new Execution(loadConfig(process.env), (name) => resolveWorkspace(name, process.env.SF_CONFIG_DIR), () => undefined, '', { launch: runnerLauncher(process.env) });
await execution.start('${WS}', '${T}');
process.exit(0);
`);
  await promisify(execFile)(process.execPath, [file], { env: processEnv(w.env) });
}

// The landing's first pass: the push, the pull request (change is made as it opens, before the first
// merge check) and the check that fails; the retry waits. first: done with the ready job before the pass.
// The landing's ID.
async function failOnce(w: World, change: () => Promise<unknown> | unknown, iteration = 1, first?: (ready: Job) => Promise<unknown> | unknown): Promise<string> {
  const ready = await reach(w, 'ready_for_human_review', iteration);
  await quiet(w);
  await first?.(ready);
  w.fake.hold.push({ match: /^POST .*\/pulls$/, run: async () => void await change() });
  await w.land.pass();
  const id = landingId({ workspace: WS, ticket: T, created_at: ready.created_at, iteration, sha: ready.prepared_commit! });
  assert.deepEqual([(await jobOf(w)).state, (await readLanding(w.env.state, id))?.status], ['pushed', 'retry_wait'], w.notes.join('\n'));
  return id;
}
const recordOf = async (w: World, id: string): Promise<LandingRecord> => (await readLanding(w.env.state, id))!;
const kill = async (w: World): Promise<void> => ((await exists(dirOf(w))) ? await runnerPids(dirOf(w)) : []).filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL'));
const withWorld = async (w: World, work: () => Promise<void>): Promise<void> => {
  try {
    await work();
    await quiet(w);
  } finally {
    await kill(w).finally(() => w.fake.close());
  }
};

// origin's main as the host's merge of the recovered commit leaves it; and so once the merge is sent.
const mergedInBare = (w: World, commit: string): string => {
  const merge = inBare(w, '-c', 'user.name=Host', '-c', 'user.email=host@example.invalid', 'commit-tree', `${commit}^{tree}`, '-p', 'main', '-p', commit, '-m', 'merge');
  inBare(w, 'update-ref', 'refs/heads/main', merge);
  return merge;
};
const mergesIntoMain = (w: World, commit: string): void => void w.fake.hold.push({ match: /^PUT /, run: async () => void mergedInBare(w, commit) });

// The recovered revision as it stands ready on the workflow engine, one commit on parent, and its landing:
// the fast-forward push of the same pull request, and its merge with the exact new commit. reviews: the
// Claude reviews and last reviews of both iterations.
async function assertRecovered(w: World, id: string, before: { job: Job; checkpoint: WorkflowCheckpointV1; branch: string }, parent: string, base: string, reviews = 2): Promise<void> {
  const job = await reach(w, 'ready_for_human_review', 2);
  const checkpoint = await checkpointOf(w);
  const recovery = { landing_id: id, pushed_sha: before.job.prepared_commit, base_sha: base, fix_parent_sha: parent, mr: { host: 'github', number: 1, url: before.job.mr!.url } };
  assert.deepEqual([job.workflow_superseded, checkpoint.superseded, job.landing_recovery, job.base_commit, job.fixes, job.handoff_skipped?.code], [undefined, undefined, recovery, base, 1, 'landing_recovery']);
  // One decision back to Fix, no counter or edge charged; one Fix attempt, then the round, the checks and the commit again.
  assert.equal(checkpoint.decisions.applied.filter((each) => each === `landing-fix:${id}`).length, 1);
  assert.deepEqual(checkpoint.counters, before.checkpoint.counters);
  const fresh = Object.entries(checkpoint.attempts).filter(([attempt]) => before.checkpoint.attempts[attempt] === undefined).map(([, record]) => [record.stepId, record.disposition]);
  assert.deepEqual(fresh.filter(([step]) => ['fix', 'claude_review', 'codex_gate', 'tests', 'mr_text', 'evidence', 'commit'].includes(step!)), ['fix', 'claude_review', 'codex_gate', 'tests', 'mr_text', 'evidence', 'commit'].map((step) => [step, 'completed']));
  // The Fix went to the original session, with the merge check's failure in the Task.
  const turns = await fakeLog(w.env);
  assert.deepEqual([turns.length, resumed(turns[2]!)], [4, turns[0]!.sessionId]);
  assert.match(await readFile(join(w.repo, '.software-factory', `${T}.md`), 'utf8'), /## Fix 1\n[\s\S]*The merge check of the pushed branch (failed|timed out) twice/);
  // The iteration's own reviews and checks.
  assert.deepEqual([(await reviewLog(w.env)).length, new Set((await codexLog(w.env)).map((run) => run.pid)).size >= 2], [reviews, true]);
  const tests = await testsOf(w, 2);
  assert.deepEqual([tests.outcome, tests.reused], ['passed', undefined]);
  // One commit on the recovery's parent, of the reviewed tree, recorded by the workflow's commit attempt.
  const commit = job.prepared_commit!;
  assert.deepEqual(parentsOf(w, commit), [parent]);
  assert.equal(inRepo(w, 'rev-parse', `${commit}^{tree}`), (await w.jobs.readMeta(WS, T, 2)).commit_tree);
  assert.equal(inBare(w, 'rev-parse', before.job.branch), before.branch, 'nothing pushed yet');
  // The landing: finished for the recovered revision, its marker kept; the next one pushes and merges it.
  assert.deepEqual([(await recordOf(w, id)).status, (await recordOf(w, id)).result?.code, (await recordOf(w, id)).steps[STARTED]], ['finished', 'recovery', 1]);
  await quiet(w);
  w.fake.requests.length = 0;
  mergesIntoMain(w, commit);
  await w.land.pass();
  const next =await recordOf(w, landingId({ workspace: WS, ticket: T, created_at: job.created_at, iteration: 2, sha: commit }));
  assert.deepEqual([next.status, next.mr?.number, next.steps[STARTED]], ['finished', 1, undefined], w.notes.join('\n'));
  assert.equal(inBare(w, 'rev-parse', job.branch), commit);
  assert.equal(inBare(w, 'merge-base', '--is-ancestor', before.branch, commit), '');
  // No pull request is opened; the one there is merged at the exact commit (the branch then deleted on the host).
  assert.deepEqual(w.fake.requests.filter((request) => !['GET', 'DELETE'].includes(request.method)).map((request) => [request.method, request.body]), [['PUT', { merge_method: 'merge', sha: commit }]]);
  assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.state]), [[1, 'merged']]);
}

test('a merge check failed on its retry over a current target: the Fix resumes the original session on the workflow engine, its tests run fresh on a tree that passed before, and the same pull request is updated and lands', TIMEOUT, async () => {
  // The Fix changes nothing: the recovered tree is the first iteration's, whose pass of the same command is not taken over.
  const w = await world('landing-current', [turn('world'), MR_TURN, held('world'), MR_TURN], { command: PASSES });
  await withWorld(w, async () => {
    const id = await failOnce(w, () => register(w, 'false'));
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    await w.land.pass();
    await started(w, 'world');
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.retries, record.steps[TRIGGER.failed], record.steps[TRIGGER.timed_out], record.steps[STARTED]], ['finished', 1, 1, undefined, 1], w.notes.join('\n'));
    // The change to working was published as the landing's decision.
    assert.equal((await jobOf(w)).workflow_decision, `landing-fix:${id}`);
    await register(w, PASSES);
    await release(w, 'world');
    await reach(w, 'ready_for_human_review', 2);
    assert.equal((await w.jobs.readMeta(WS, T, 2)).commit_tree, (await w.jobs.readMeta(WS, T, 1)).commit_tree);
    await assertRecovered(w, id, before, before.job.prepared_commit!, git(w.seed, 'rev-parse', 'main').trim());
  });
});

test('a merge check timed out on its retry over a moved target: main is merged in, the Fix goes on top as one commit on the merge, and the same pull request is updated and lands', TIMEOUT, async () => {
  const w = await world('landing-moved', [turn('world'), MR_TURN, turn('fixed reader'), MR_TURN], { command: `${NEEDS_FIX} || sleep 60`, env: { SF_TEST_TIMEOUT_MS: '2000' } });
  await withWorld(w, async () => {
    let main = '';
    const id = await failOnce(w, () => (main = moveMain(w, 'other.txt', 'other\n')));
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    await w.land.pass();
    const record = await recordOf(w, id);
    assert.deepEqual([record.steps[TRIGGER.failed], record.steps[TRIGGER.timed_out], record.steps[STARTED]], [undefined, 1, 1], w.notes.join('\n'));
    const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
    assert.deepEqual(parentsOf(w, merge), [before.job.prepared_commit, main]);
    await assertRecovered(w, id, before, merge, main);
  });
});

for (const kept of [false, true]) test(`the last review's triage bound, last_review_skill ${kept ? 'still set' : 'removed'} once the first revision is pushed: the recovered iteration ${kept ? 'has a last review and a triage of its own' : 'has neither, the pushed one\'s last review making none due'}, and reaches its commit and lands`, TIMEOUT, async () => {
  const claude = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  const last = { output: { summary: 'Nothing to say.', comments: [] } };
  const w = await world(`landing-triage-${kept ? 'kept' : 'removed'}`, AGAIN, { claim: async (site) => {
    const skill = join(site.env.home, 'team-review');
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
    await register(site, NEEDS_FIX, undefined, skill);
    await reviewScript(site.env, kept ? [claude, last, claude, last] : [claude, last, claude]);
    await claimApart(site, ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
      '    comments: {category_handler: last_review_comments, mode: human, rule_version: v1, actions: {select_comments: select_comments, dismiss_comments: dismiss_comments}}', ''].join('\n'));
  } });
  await withWorld(w, async () => {
    let main = '';
    const id = await failOnce(w, async () => {
      main = moveMain(w, 'other.txt', 'other\n');
      if (!kept) await register(w, NEEDS_FIX);
    });
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    const of = (checkpoint: WorkflowCheckpointV1, step: string) => Object.entries(checkpoint.attempts).filter(([, attempt]) => attempt.stepId === step);
    assert.deepEqual(['last_review', 'last_review_triage'].map((step) => [before.checkpoint.results[step]?.status, of(before.checkpoint, step).length]), [['pass', 1], ['pass', 1]]);
    await w.land.pass();
    const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
    const checkpoint = await checkpointOf(w);
    // The first iteration's attempts stay as they were, their bound results with them.
    for (const [attempt, record] of Object.entries(before.checkpoint.attempts)) assert.deepEqual(checkpoint.attempts[attempt], record);
    // The current last review is the recovered iteration's own, or none.
    assert.deepEqual(['last_review', 'last_review_triage'].map((step) => of(checkpoint, step).length), kept ? [2, 2] : [1, 1]);
    const current = checkpoint.results.last_review;
    assert.equal(current === undefined ? undefined : checkpoint.attempts[current.attempt]!.resultRef!.iteration, kept ? 2 : undefined);
    await assertRecovered(w, id, before, merge, main, kept ? 4 : 3);
  });
});

test('a failure the user accepted before the landing gives the recovered iteration no credit: its tests run again', TIMEOUT, async () => {
  const w = await world('landing-waived', [turn('world'), turn('readers'), turn('all readers'), MR_TURN, turn('all readers'), turn('fixed reader'), MR_TURN], { command: 'grep -q fixed README.md' });
  await withWorld(w, async () => {
    await reach(w, 'needs_human', 3);
    await quiet(w);
    await w.execution.acceptGate(WS, T);
    const id = await failOnce(w, () => undefined, 3);
    assert.equal((await testsOf(w, 3)).outcome, 'accepted_failing');
    await w.land.pass();
    assert.equal((await recordOf(w, id)).steps[STARTED], 1, w.notes.join('\n'));
    await until('the tests of the recovered iteration', async () => (await w.jobs.readTests(WS, T, 4)) !== undefined && (await testsOf(w, 4)).outcome !== undefined);
    assert.equal((await testsOf(w, 4)).outcome, 'failed');
    assert.equal((await jobOf(w)).workflow_superseded, undefined);
  });
});

// The job, its checkpoint, the branch's tips and the worktree as they stand.
async function standing(w: World): Promise<unknown> {
  const job = await jobOf(w);
  const { updated_at: _at, ...rest } = job;
  return { job: rest, checkpoint: await checkpointText(w), local: inRepo(w, 'rev-parse', job.branch), remote: inBare(w, 'rev-parse', job.branch), worktree: job.worktree !== null && (await exists(job.worktree)) ? git(job.worktree, 'rev-parse', 'HEAD') + git(job.worktree, 'status', '--porcelain') : null };
}
// The landing as sf serve finds it after a restart before its dispatch was answered: recovering again.
async function redispatch(w: World, id: string): Promise<LandingRecord> {
  await writeLanding(w.env.state, id, { ...(await recordOf(w, id)), status: 'recovering', result: null });
  await w.land.pass();
  await quiet(w);
  return recordOf(w, id);
}

// Loaded in the runner before its program: the process is killed as it writes the job working.
const CUT = `import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const write = JobStore.prototype.write;
JobStore.prototype.write = function (job) {
  if (job.state === 'working' && job.landing_recovery !== undefined) process.kill(process.pid, 'SIGKILL');
  return write.call(this, job);
};
`;

// The request changed on the host and refreshed on the job (sf mr status).
async function refreshed(w: World, state: 'closed' | 'merged'): Promise<void> {
  w.fake.mrs[0]!.state = state;
  await w.execution.mergeRequestStatus(WS, T);
  assert.equal((await jobOf(w)).mr?.state, state);
}

for (const state of ['open', 'closed', 'merged'] as const) test(`a runner killed after the take-back and the applied decision, the job still pushed, its request ${state === 'open' ? 'open' : `then ${state} and refreshed on the job`}: every later dispatch is refused (workflow_recovery_invalid), the job, its checkpoint, branch and worktree as they were`, TIMEOUT, async () => {
  const w = await world(`landing-takeback-cut-${state}`, [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    const file = join(w.env.home, 'cut.mjs');
    await writeFile(file, CUT);
    const cut = open(w, { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${file}`.trim() });
    await cut.land.pass();
    await quiet(w);
    const job = await jobOf(w);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([job.state, job.workflow_superseded, checkpoint.position.stepId, checkpoint.decisions.last?.id], ['pushed', undefined, 'fix', `landing-fix:${id}`], cut.notes.join('\n'));
    assert.equal((await recordOf(w, id)).steps[STARTED], 1);
    // The merge the cut left on the branch, never pushed.
    assert.notEqual(inRepo(w, 'rev-parse', job.branch), inBare(w, 'rev-parse', job.branch));
    if (state !== 'open') await refreshed(w, state);
    const before = await standing(w);
    const refused = await redispatch(open(w), id);
    assert.deepEqual([refused.status, refused.result?.code, refused.steps[STARTED], refused.steps[TRIGGER.failed]], ['finished', 'workflow_recovery_invalid', 1, 1]);
    assert.deepEqual(await standing(w), before);
    assert.equal((await fakeLog(w.env)).length, 2);
  });
});

for (const pinned of [false, true]) test(`a recovery not begun yet, its request closed and refreshed on the job (${pinned ? 'pinned to classic' : 'on the workflow engine'}): refused for the request (invalid_state), nothing changed`, TIMEOUT, async () => {
  const w = await world(`landing-closed-${pinned ? 'pinned' : 'workflow'}`, [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await refreshed(w, 'closed');
    if (pinned) await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: 'quick_fix' });
    const before = await standing(w);
    const refused = await redispatch(w, id);
    assert.deepEqual([refused.status, refused.result?.code, refused.steps[STARTED]], ['finished', 'invalid_state', undefined], w.notes.join('\n'));
    assert.deepEqual(await standing(w), before);
  });
});

test('a failure between the applied decision and the working job puts the branch and the job back, leaves the checkpoint at the Fix and releases the landing with its code; a later dispatch is refused', TIMEOUT, async () => {
  const w = await world('landing-throw', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    const before = await jobOf(w);
    // The Fix has no Task file to go in.
    const path = join(w.repo, '.software-factory', `${T}.md`);
    const text = await readFile(path);
    await rm(path);
    await w.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'task_not_found', 1], w.notes.join('\n'));
    const { worktree, updated_at: _after, ...after } = await jobOf(w);
    const { worktree: _none, updated_at: _before, ...was } = before;
    assert.deepEqual(after, was);
    assert.deepEqual([inRepo(w, 'rev-parse', before.branch), git(worktree!, 'rev-parse', 'HEAD').trim()], [before.prepared_commit, before.prepared_commit]);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([checkpoint.superseded, checkpoint.position.stepId, checkpoint.decisions.last?.id], [undefined, 'fix', `landing-fix:${id}`]);
    await writeFile(path, text);
    const now = await standing(w);
    assert.equal((await redispatch(w, id)).result?.code, 'workflow_recovery_invalid');
    assert.deepEqual(await standing(w), now);
  });
});

// The job's worktree still there after the push: locked, so its removal fails (the job keeps its path).
const worktreeOf = (w: World): string => join(w.env.state, 'worktrees', WS, T);
const keepWorktree = (w: World): void => void git(w.repo, 'worktree', 'lock', worktreeOf(w));

test('a worktree left from the push with edits of a tracked file refuses the take-back before anything of it: the edits, the job, its checkpoint and the branch stay as they were', TIMEOUT, async () => {
  const w = await world('landing-edited', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'), 1, () => keepWorktree(w));
    assert.equal((await jobOf(w)).worktree, worktreeOf(w));
    await writeFile(join(worktreeOf(w), 'README.md'), 'edited by hand\n');
    const before = await standing(w);
    await w.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[TRIGGER.failed], record.steps[STARTED]], ['finished', 'landing_worktree_changed', 1, undefined], w.notes.join('\n'));
    assert.deepEqual(await standing(w), before);
    assert.equal(await readFile(join(worktreeOf(w), 'README.md'), 'utf8'), 'edited by hand\n');
  });
});

// Loaded in the runner before its program: done as the take-back's merge is recorded, in the worktree.
const AT_MERGE = (worktree: string, then: string): string => `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const worktree = ${JSON.stringify(worktree)};
const append = JobStore.prototype.appendEvent;
JobStore.prototype.appendEvent = async function (workspace, ticket, record) {
  await append.call(this, workspace, ticket, record);
  if (record.type === 'base_preparation') { ${then} }
};
`;
async function openAtMerge(w: World, then: string): Promise<World> {
  const file = join(w.env.home, 'at-merge.mjs');
  await writeFile(file, AT_MERGE(worktreeOf(w), then));
  return open(w, { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${file}`.trim() });
}

test('a merge Git refuses over files of the worktree, and an edit made meanwhile: both stay, the job is pushed as before and the landing ends with the merge\'s code', TIMEOUT, async () => {
  const w = await world('landing-refused', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'), 1, () => keepWorktree(w));
    const was = await jobOf(w);
    await writeFile(join(worktreeOf(w), 'other.txt'), 'mine, not committed\n');
    const at = await openAtMerge(w, 'writeFileSync(`${worktree}/README.md`, "edited meanwhile\\n");');
    await at.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'mr_merge_failed', 1], at.notes.join('\n'));
    assert.deepEqual([await readFile(join(worktreeOf(w), 'other.txt'), 'utf8'), await readFile(join(worktreeOf(w), 'README.md'), 'utf8')], ['mine, not committed\n', 'edited meanwhile\n']);
    const { updated_at: _after, ...after } = await jobOf(w);
    const { updated_at: _before, ...before } = was;
    assert.deepEqual(after, before);
    assert.equal(inRepo(w, 'rev-parse', was.branch), was.prepared_commit);
  });
});

test('a rollback that fails is not taken for one: the landing ends with landing_rollback_failed, and the job, still pushed, says where its branch is', TIMEOUT, async () => {
  const w = await world('landing-stuck', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    const was = await jobOf(w);
    await rm(join(w.repo, '.software-factory', `${T}.md`)); // the Fix fails: it has no Task file to go in
    // Another Git holds the worktree's index by then: the reset is refused.
    const at = await openAtMerge(w, 'writeFileSync(`${execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: worktree, encoding: "utf8" }).trim()}/index.lock`, "");');
    await at.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code], ['finished', 'landing_rollback_failed'], at.notes.join('\n'));
    const job = await jobOf(w);
    assert.deepEqual([job.state, job.workflow_superseded, job.worktree, job.error?.code], ['pushed', undefined, worktreeOf(w), 'landing_rollback_failed']);
    assert.match(job.error!.message, new RegExp(`${was.branch} could not be put back on the pushed ${was.prepared_commit}: .*index\\.lock`, 's'));
    assert.notEqual(inRepo(w, 'rev-parse', was.branch), was.prepared_commit);
    assert.equal(inBare(w, 'rev-parse', was.branch), was.prepared_commit);
  });
});

for (const [name, title, late] of [
  ['retargeted', 'before the recovered push: nothing is pushed', false],
  ['retargeted-late', 'as the recovered branch is pushed: the push stands, nothing is merged', true],
] as const) {
  test(`a pull request retargeted ${title}, and none is opened in its place`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, [turn('world'), MR_TURN, held('fixed reader'), MR_TURN]);
    await withWorld(w, async () => {
      await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
      const pushed = (await jobOf(w)).prepared_commit!;
      await w.land.pass();
      await started(w, 'fixed reader');
      const retarget = (): unknown => (w.fake.mrs[0]!.base = 'release');
      if (!late) retarget();
      await release(w, 'fixed reader');
      const ready = await reach(w, 'ready_for_human_review', 2);
      await quiet(w);
      w.fake.requests.length = 0;
      // Late: after the lookup before the push, before the one after it.
      if (late) w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, { match: /^GET .*\/pulls$/, run: async () => void retarget() });
      await w.land.pass();
      const record = await recordOf(w, landingId({ workspace: WS, ticket: T, created_at: ready.created_at, iteration: 2, sha: ready.prepared_commit! }));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'landing_recovery_mismatch'], w.notes.join('\n'));
      assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch)], late ? ['pushed', ready.prepared_commit] : ['ready_for_human_review', pushed]);
      assert.deepEqual(w.fake.requests.filter((request) => request.method !== 'GET'), []);
      assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.state]), [[1, 'open']]);
    });
  });
}

// An sf serve of its own process, killed at the cut (sends: no cut of its own, the test kills it): its landing's
// pass, or the user's approve. accepted: as the job is written pushed, origin holding the commit; saved: once it is.
// merged: as the job is written merged, the host having merged; merged-saved: once it is.
type Cut = 'sends' | 'accepted' | 'saved' | 'merged' | 'merged-saved';
const SERVE = (cut: Cut, approve?: string): string => {
  const from = (path: string): string => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);
  return `import { loadConfig } from ${from('config.js')};
import { Execution } from ${from('execution.js')};
import { JobStore } from ${from('jobs.js')};
import { resolveWorkspace } from ${from('registry.js')};
import { runnerLauncher } from ${from('runner.js')};
const { write } = JobStore.prototype;
JobStore.prototype.write = async function (job) {
  const reached = job.state === 'pushed' && (${!cut.startsWith('merged')} || job.mr?.state === 'merged');
  if (${cut === 'accepted' || cut === 'merged'} && reached) process.kill(process.pid, 'SIGKILL');
  await write.call(this, job);
  if (${cut === 'saved' || cut === 'merged-saved'} && reached) process.kill(process.pid, 'SIGKILL');
};
const execution = new Execution(loadConfig(process.env), (name) => resolveWorkspace(name, process.env.SF_CONFIG_DIR), () => undefined, '', { launch: runnerLauncher(process.env) });
${approve !== undefined ? `await execution.approve('${WS}', '${T}', false, { commit: '${approve}' });` : `await execution.autoLand({
  dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'merged' })), updating: () => false, queueHeld: async () => false, holdIfFree: async () => 'taken', releaseIfOwn: async () => false,
  replaceHoldIfOwn: async () => 'taken', holdReason: async () => null, plannerActivity: async () => undefined, spawnUpdater: () => undefined, updaterAlive: () => true, notify: () => undefined, archiveTask: async () => undefined,
}).pass();`}
`;
};
async function killedServe(w: World, cut: Cut, approve?: string): Promise<void> {
  const file = join(w.env.home, 'serve.mjs');
  await writeFile(file, SERVE(cut, approve));
  const own = processEnv({ ...w.env, extra: { ...w.env.extra, SF_GITHUB_TOKEN: 'github_pat_TEST', SF_GITHUB_API: w.fake.url } });
  const child = spawn(process.execPath, [file], { env: own, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  // The first lookup of the request comes before the push.
  if (cut === 'sends') w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => void child.kill('SIGKILL') });
  const [, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null];
  assert.equal(signal, 'SIGKILL', output);
}

// The job recovered on the workflow engine and ready again, main moved meanwhile; what it was pushed as.
async function recovered(w: World): Promise<{ ready: Job; pushed: string }> {
  await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
  const pushed = (await jobOf(w)).prepared_commit!;
  await w.land.pass();
  const ready = await reach(w, 'ready_for_human_review', 2);
  await quiet(w);
  assert.equal(ready.workflow_superseded, undefined);
  w.fake.requests.length = 0;
  return { ready, pushed };
}
const landingOf = (ready: Job): string => landingId({ workspace: WS, ticket: T, created_at: ready.created_at, iteration: ready.iteration, sha: ready.prepared_commit! });
const pins = async (w: World): Promise<unknown[]> => [(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded];
const changes = (w: World): string[] => w.fake.requests.filter((request) => !['GET', 'DELETE'].includes(request.method)).map((request) => request.method);
const AGAIN = [turn('world'), MR_TURN, turn('fixed reader'), MR_TURN];

for (const [name, title, cut, retargeted] of [
  ['before', 'before the recovered push', 'sends', false],
  ['saved', 'once the recovered push is saved', 'saved', false],
  ['before-moved', 'before the recovered push, its request retargeted meanwhile', 'sends', true],
  ['saved-moved', 'once the recovered push is saved, its request retargeted as it was pushed', 'saved', true],
] as const) {
  test(`sf serve killed ${title}: the next one pins the run (delivery), then ${retargeted ? 'neither merges nor opens another' : 'lands the same request'}`, TIMEOUT, async () => {
    const w = await world(`landing-cut-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready, pushed } = await recovered(w);
      const retarget = async (): Promise<void> => void (w.fake.mrs[0]!.base = 'release');
      // As it is pushed: after the lookup before the push, before the one after it.
      if (retargeted && cut === 'saved') w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, { match: /^GET .*\/pulls$/, run: retarget });
      await killedServe(w, cut);
      if (retargeted && cut === 'sends') await retarget();
      const left = await jobOf(w);
      assert.deepEqual([left.state, left.mr?.state, (await recordOf(w, landingOf(ready))).status, await pins(w)], [cut === 'saved' ? 'pushed' : 'ready_for_human_review', 'open', 'pending', [undefined, undefined]]);
      assert.equal(inBare(w, 'rev-parse', ready.branch), cut === 'saved' ? ready.prepared_commit : pushed);
      mergesIntoMain(w, ready.prepared_commit!);
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', retargeted ? 'landing_recovery_mismatch' : 'auto_land_update_off'], later.notes.join('\n'));
      assert.deepEqual(changes(w), retargeted ? [] : ['PUT']);
      assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.state]), [[1, retargeted ? 'open' : 'merged']]);
      if (retargeted) {
        assert.deepEqual(await pins(w), ['delivery', 'delivery']);
        assert.equal(inBare(w, 'rev-parse', ready.branch), cut === 'saved' ? ready.prepared_commit : pushed);
      } else {
        const archived = JSON.parse(await readFile(join(w.env.state, record.archive_dir!, 'job.json'), 'utf8')) as Job;
        assert.equal(archived.workflow_superseded, 'delivery');
      }
    });
  });
}

// The results of the recovered iteration's pushes, as files of the job's directory.
const pushResults = async (w: World): Promise<string[]> => {
  const files = (await readdir(dirOf(w))).filter((name) => name.startsWith('job.result-')).map((name) => join(dirOf(w), name));
  const results = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, 'utf8')) as { step: string; status: string; iteration: number }));
  return files.filter((_file, index) => results[index]!.step === 'push' && results[index]!.status === 'pass' && results[index]!.iteration === 2);
};

// unrecorded: cut off before the push's result was written, so only origin's branch tells of it.
for (const [name, title, byHand, state, again, unrecorded, code] of [
  ['landing', 'the landing\'s push', false, 'open', 'land', false, 'landing_recovery_mismatch'],
  ['approve', 'the user\'s approve', true, 'open', 'approve', false, 'landing_recovery_mismatch'],
  ['approve-closed', 'the user\'s approve, its request then closed and refreshed on the job', true, 'closed', 'approve', false, 'landing_recovery_mismatch'],
  ['create-merged', 'the user\'s approve, its request then merged and refreshed on the job (sf mr create)', true, 'merged', 'create', false, 'invalid_state'],
  ['approve-unrecorded', 'the user\'s approve, not recorded', true, 'open', 'approve', true, 'landing_recovery_mismatch'],
  ['approve-closed-unrecorded', 'the user\'s approve, not recorded, its request then closed and refreshed on the job', true, 'closed', 'approve', true, 'landing_recovery_mismatch'],
  ['approve-merged-unrecorded', 'the user\'s approve, not recorded, its request then merged and refreshed on the job', true, 'merged', 'approve', true, 'landing_recovery_mismatch'],
  ['create-merged-unrecorded', 'the user\'s approve, not recorded, its request then merged and refreshed on the job (sf mr create)', true, 'merged', 'create', true, 'landing_recovery_mismatch'],
] as const) {
  test(`sf serve killed after origin took the recovered commit in ${title}, the job not pushed yet: the next push pins the run (delivery) and is refused as classic refuses it, nothing merged`, TIMEOUT, async () => {
    const w = await world(`landing-taken-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, 'accepted', byHand ? ready.prepared_commit! : undefined);
      assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pins(w)], ['ready_for_human_review', ready.prepared_commit, [undefined, undefined]]);
      const sent = await pushResults(w);
      assert.equal(sent.length, 1);
      if (unrecorded) await rm(sent[0]!);
      const later = open(w);
      await later.execution.recover();
      if (state !== 'open') {
        await refreshed(later, state);
        assert.deepEqual(await pins(w), [undefined, undefined]);
      }
      if (again !== 'land') {
        await assert.rejects(again === 'approve' ? approve(later, ready) : later.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }), { code });
        assert.equal(inBare(w, 'rev-parse', ready.branch), ready.prepared_commit);
      } else {
        await later.land.pass();
        const record = await recordOf(w, landingOf(ready));
        assert.deepEqual([record.status, record.result?.code], ['finished', code], later.notes.join('\n'));
      }
      assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).landing_recovery?.landing_id !== undefined, await pins(w)], ['ready_for_human_review', true, ['delivery', 'delivery']]);
      assert.deepEqual([changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state])], [[], [[1, state]]]);
    });
  });
}

// The job's state and pin as origin's branch is next asked for an update; undefined while it was not.
async function jobAtPush(w: World): Promise<() => Promise<unknown[] | undefined>> {
  const seen = join(w.env.home, 'job-at-push');
  const hook = join(w.bare, 'hooks', 'pre-receive');
  await writeFile(hook, `#!/bin/sh\ncat '${join(dirOf(w), 'job.json')}' >> '${seen}'\n`);
  await chmod(hook, 0o755);
  return async () => {
    if (!(await exists(seen))) return undefined;
    const job = JSON.parse(await readFile(seen, 'utf8')) as Job;
    return [job.state, job.workflow_superseded];
  };
}

for (const [name, title, again, unreadable] of [
  ['land','the next landing', 'land', false],
  ['approve', 'the next approve', 'approve', false],
  ['create', 'the next sf mr create', 'create', false],
  ['unreadable', 'the next approve, the push\'s result unreadable by then,', 'approve', true],
] as const) {
  test(`sf serve killed after origin took the recovered commit in the user's approve, origin's branch then reset to the commit before it: ${title} pins the run (delivery) before it pushes the classic way`, TIMEOUT, async () => {
    const w = await world(`landing-rewound-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready, pushed } = await recovered(w);
      await killedServe(w, 'accepted', ready.prepared_commit!);
      const sent = await pushResults(w);
      assert.equal(sent.length, 1);
      if (unreadable) await writeFile(sent[0]!, '{');
      inBare(w, 'update-ref', `refs/heads/${ready.branch}`, pushed);
      const atPush = await jobAtPush(w);
      const later = open(w);
      await later.execution.recover();
      assert.deepEqual([(await jobOf(w)).state, await pins(w)], ['ready_for_human_review', [undefined, undefined]]);
      if (again === 'land') {
        mergesIntoMain(w, ready.prepared_commit!);
        await later.land.pass();
        const record = await recordOf(w, landingOf(ready));
        assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_update_off'], later.notes.join('\n'));
        const { job, checkpoint } = await archivedJob(w, record);
        assert.deepEqual([job.workflow_superseded, checkpoint.superseded, changes(w)], ['delivery', 'delivery', ['PUT']]);
      } else {
        await (again === 'approve' ? approve(later, ready) : later.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }));
        assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pins(w), changes(w)], ['pushed', ready.prepared_commit, ['delivery', 'delivery'], []]);
      }
      assert.deepEqual(await atPush(), ['ready_for_human_review', 'delivery']);
      assert.equal(w.fake.mrs.length, 1);
    });
  });
}

// A real runner loop of the job in a process of its own that runs nothing but advice (a screenshot judgement
// pending): it holds the job's lock, and a push counts it as settled, until it is ended.
const ADVISORY = `const [runner, dir] = process.argv.slice(1);
const { runJob } = await import(runner);
let done = false;
process.on('SIGUSR2', () => (done = true));
await runJob(dir, { apply: async () => undefined, resume: async () => undefined, recover: async () => undefined, stop: async () => undefined, get idle() { return done; }, get advisory() { return !done; } }, { pollMs: 10 });
`;
async function adviceRuns(w: World): Promise<{ holds: () => Promise<boolean>; end: () => Promise<void> }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', ADVISORY, new URL('../src/runner.js', import.meta.url).href, dirOf(w)], { stdio: 'ignore' });
  const holds = async (): Promise<boolean> => (await runnerPids(dirOf(w))).includes(child.pid!) && (await readFile(join(dirOf(w), 'runner-advisory'), 'utf8').catch(() => '')).startsWith(`${child.pid} `);
  await until('the advisory runner', holds);
  return { holds, end: async () => {
    const closed = once(child, 'close');
    child.kill('SIGUSR2');
    assert.deepEqual(await closed, [0, null]);
  } };
}

for (const [name, title, cut, byHand] of [
  ['sends', 'before the recovered push', 'sends', false],
  ['saved', 'once the recovered push is saved', 'saved', false],
  ['hand', 'after origin took the user\'s approve, origin\'s branch then reset', 'accepted', true],
] as const) {
  test(`sf serve killed ${title}, a runner's screenshot judgement pending across the restart: the landing waits and nothing else pushes until the runner ends, then the run is pinned (delivery) and it lands`, TIMEOUT, async () => {
    const w = await world(`landing-advice-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready, pushed } = await recovered(w);
      const advice = await adviceRuns(w);
      await killedServe(w, cut, byHand ? ready.prepared_commit! : undefined);
      if (byHand) inBare(w, 'update-ref', `refs/heads/${ready.branch}`, pushed);
      const atPush = await jobAtPush(w);
      const left = [cut === 'saved' ? 'pushed' : 'ready_for_human_review', cut === 'saved' ? ready.prepared_commit : pushed];
      const later = open(w);
      await later.execution.recover();
      // The second pass finds the landing the first one left pending.
      for (let pass = 0; pass < 2; pass += 1) {
        await later.land.pass();
        const record = await recordOf(w, landingOf(ready));
        assert.deepEqual([record.status, record.result, await advice.holds(), await pins(w)], ['pending', null, true, [undefined, undefined]], later.notes.join('\n'));
        await assert.rejects(approve(later, ready), { code: cut === 'saved' ? 'invalid_state' : 'landing_in_progress' });
        await assert.rejects(later.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }), { code: 'landing_in_progress' });
        assert.deepEqual([[(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch)], await atPush(), changes(w)], [left, undefined, []]);
      }
      assert.equal(later.notes.filter((note) => note.includes('waits: a runner still holds the job')).length, 1);
      await advice.end();
      mergesIntoMain(w, ready.prepared_commit!);
      await later.land.pass();
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_update_off'], later.notes.join('\n'));
      const { job, checkpoint } = await archivedJob(w, record);
      assert.deepEqual([job.workflow_superseded, checkpoint.superseded, changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state])], ['delivery', 'delivery', ['PUT'], [[1, 'merged']]]);
      assert.deepEqual(await atPush(), cut === 'saved' ? undefined : ['ready_for_human_review', 'delivery']);
    });
  });
}

test('sf serve killed after origin took the user\'s approve, not recorded, a runner\'s screenshot judgement pending across the restart: approve and the landing wait, unpinned, until the runner ends, then the run is pinned (delivery) and the landing is refused as classic refuses it', TIMEOUT, async () => {
  const w = await world('landing-advice-unrecorded', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    const advice = await adviceRuns(w);
    await killedServe(w, 'accepted', ready.prepared_commit!);
    // Only origin's branch tells of the push.
    const sent = await pushResults(w);
    assert.equal(sent.length, 1);
    await rm(sent[0]!);
    const later = open(w);
    await later.execution.recover();
    await assert.rejects(approve(later, ready), { code: 'runner_active' });
    assert.deepEqual(await pins(w), [undefined, undefined]);
    // The second pass finds the landing the first one left pending.
    for (let pass = 0; pass < 2; pass += 1) {
      await later.land.pass();
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result, await advice.holds(), await pins(w)], ['pending', null, true, [undefined, undefined]], later.notes.join('\n'));
      await assert.rejects(approve(later, ready), { code: 'landing_in_progress' });
      await assert.rejects(later.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }), { code: 'landing_in_progress' });
    }
    assert.equal(later.notes.filter((note) => note.includes('waits: a runner still holds the job')).length, 1);
    await advice.end();
    await later.land.pass();
    const record = await recordOf(w, landingOf(ready));
    assert.deepEqual([record.status, record.result?.code, await pins(w)], ['finished', 'landing_recovery_mismatch', ['delivery', 'delivery']], later.notes.join('\n'));
    // Nothing was sent again, by the landing or by any call meanwhile.
    assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pushResults(w)], ['ready_for_human_review', ready.prepared_commit, []]);
    assert.deepEqual([changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state])], [[], [[1, 'open']]]);
  });
});

for (const state of ['closed', 'merged'] as const) test(`a recovered push not begun yet, its request ${state} and refreshed on the job: approve and sf mr create are refused, nothing pushed and the run not pinned`, TIMEOUT, async () => {
  const w = await world(`landing-unpushed-${state}`, AGAIN);
  await withWorld(w, async () => {
    const { ready, pushed } = await recovered(w);
    await refreshed(w, state);
    const calls = [() => approve(w, ready), () => w.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! })];
    for (const call of calls) await assert.rejects(call(), { code: 'landing_recovery_mismatch' });
    assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pins(w), changes(w)], ['ready_for_human_review', pushed, [undefined, undefined], []]);
  });
});

test('a recovered branch the user pushed, its request retargeted by then: the landing of the pushed job looks it up too, and neither merges nor opens another', TIMEOUT, async () => {
  const w = await world('landing-by-hand', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await approve(w, ready);
    assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).landing_recovery], ['pushed', undefined]);
    w.fake.mrs[0]!.base = 'release';
    await w.land.pass();
    assert.equal((await recordOf(w, landingOf(ready))).result?.code, 'landing_recovery_mismatch', w.notes.join('\n'));
    assert.deepEqual([changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state]), await pins(w)], [[], [[1, 'open']], [undefined, undefined]]);
  });
});

test('a recovered branch the user pushed, its request retargeted and another opened for it (sf mr create) before the landing claims it: the landing is bound to the recovery\'s request, and does not merge the other', TIMEOUT, async () => {
  const w = await world('landing-replaced', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await approve(w, ready);
    w.fake.mrs[0]!.base = 'release';
    await w.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! });
    assert.deepEqual([(await jobOf(w)).mr?.number, changes(w)], [2, ['POST']]);
    await w.land.pass();
    const record = await recordOf(w, landingOf(ready));
    assert.deepEqual([record.status, record.result?.code, record.mr], ['finished', 'landing_recovery_mismatch', ready.landing_recovery!.mr], w.notes.join('\n'));
    assert.deepEqual([(await jobOf(w)).state, changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state]), await pins(w)], ['pushed', ['POST'], [[1, 'open'], [2, 'open']], [undefined, undefined]]);
  });
});

// The merge check's test command waits for the test: it tells it started (check.started), then waits for check.go.
const HELD_CHECK = (w: World): string => `touch '${join(w.env.home, 'check.started')}'; while [ ! -e '${join(w.env.home, 'check.go')}' ]; do sleep 0.1; done`;

test('a recovered revision\'s request retargeted while its merge check runs: the check passes, and no merge is sent', TIMEOUT, async () => {
  const w = await world('landing-check-moved', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    // The command changes at the lookup after the push, the last before the check.
    w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, { match: /^GET .*\/pulls$/, run: () => register(w, HELD_CHECK(w)) });
    const passing = w.land.pass();
    await started(w, 'check');
    assert.equal((await jobOf(w)).state, 'pushed');
    w.fake.mrs[0]!.base = 'release';
    await release(w, 'check');
    await passing;
    const record = await recordOf(w, landingOf(ready));
    assert.deepEqual([record.status, record.result?.code], ['finished', 'landing_recovery_mismatch'], w.notes.join('\n'));
    const checks = (await readFile(w.jobs.eventsPath(WS, T), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'merge_checked' && event.iteration === 2);
    assert.deepEqual(checks.map((event) => event.outcome), ['passed']);
    assert.deepEqual([(await jobOf(w)).state, changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state])], ['pushed', [], [[1, 'open']]]);
  });
});

const archivedJob = async (w: World, record: LandingRecord): Promise<{ job: Job; checkpoint: WorkflowCheckpointV1; events: Array<Record<string, unknown>> }> => {
  const read = (file: string): Promise<string> => readFile(join(w.env.state, record.archive_dir!, file), 'utf8');
  return {
    job: JSON.parse(await read('job.json')) as Job, checkpoint: JSON.parse(await read(CHECKPOINT_FILE)) as WorkflowCheckpointV1,
    events: (await read('events.jsonl')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>),
  };
};
// The request merged on the host by someone else, into base.
const mergedOnHost = (w: World, base: string): void => void Object.assign(w.fake.mrs[0]!, { base, state: 'merged', merge_commit: 'a'.repeat(40), merged_at: new Date().toISOString() });
// The recovered landing as it ended: landed, its request the host's merged one; or refused, the job still pushed.
async function assertEnd(w: World, ready: Job, landed: boolean, sent: string[], code = 'landing_recovery_mismatch'): Promise<void> {
  const record = await recordOf(w, landingOf(ready));
  assert.deepEqual([record.status, record.result?.code, changes(w), w.fake.mrs.length], ['finished', landed ? 'auto_land_update_off' : code, sent, 1], w.notes.join('\n'));
  if (landed) {
    const { job, events } = await archivedJob(w, record);
    assert.deepEqual([job.mr?.state, job.mr?.merge_commit, record.merge_commit], ['merged', 'a'.repeat(40), 'a'.repeat(40)]);
    assert.equal(events.filter((event) => event.type === 'merged_on_target').length, 1);
  } else {
    assert.deepEqual([(await jobOf(w)).state, record.archive_dir], ['pushed', null]);
    assert.ok(!(await readFile(w.jobs.eventsPath(WS, T), 'utf8')).includes('"type":"merged_on_target"'));
  }
}

for (const [name, title, base, held, landed] of [
  ['elsewhere', 'into another base, whose own holds the commit', 'release', true, false],
  ['absent', 'into its base, which does not hold the commit', 'main', false, false],
  ['landed', 'into its base, which holds the commit', 'main', true, true],
] as const) {
  test(`a recovered request merged ${title}, and refreshed on the job while its check's retry waits: ${landed ? 'it lands, no merge sent' : 'not taken as landed'}`, TIMEOUT, async () => {
    const w = await world(`landing-refreshed-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      // The command changes at the lookup after the push, the last before the check, which then fails.
      w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, { match: /^GET .*\/pulls$/, run: () => register(w, 'false') });
      await w.land.pass();
      assert.equal((await recordOf(w, landingOf(ready))).status, 'retry_wait', w.notes.join('\n'));
      mergedOnHost(w, base);
      if (held) mergedInBare(w, ready.prepared_commit!);
      await w.execution.mergeRequestStatus(WS, T);
      assert.equal((await jobOf(w)).mr?.state, 'merged');
      await w.land.pass();
      await assertEnd(w, ready, landed, []);
      if (!landed) assert.deepEqual(await pins(w), [undefined, undefined]);
    });
  });
}

test('sf serve killed once the recovered push is saved, its request then merged into another base and refreshed on the job: the next one pins the run (delivery) and does not take it as landed', TIMEOUT, async () => {
  const w = await world('landing-refreshed-cut', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await killedServe(w, 'saved');
    mergedOnHost(w, 'release');
    mergedInBare(w, ready.prepared_commit!);
    await w.execution.mergeRequestStatus(WS, T);
    assert.equal((await jobOf(w)).mr?.state, 'merged');
    await restarted(w);
    await assertEnd(w, ready, false, []);
    assert.deepEqual(await pins(w), ['delivery', 'delivery']);
  });
});

// What becomes of the request once its check passed (the lookup right before the merge), the base holding the
// commit by then whatever became of it.
for (const [name, title, change, landed, sent, code] of [
  ['closed', 'closed', (w: World) => (w.fake.mrs[0]!.state = 'closed'), false, []],
  ['retargeted', 'retargeted', (w: World) => (w.fake.mrs[0]!.base = 'release'), false, []],
  ['elsewhere', 'merged into another base', (w: World) => mergedOnHost(w, 'release'), false, []],
  ['merged', 'merged into its base by someone else', (w: World) => mergedOnHost(w, 'main'), true, []],
  ['refused', 'still open and its merge refused', (w: World) => w.fake.fail.push({ match: /^PUT /, status: 405, body: { message: 'no' } }), false, ['PUT'], 'mr_not_mergeable'],
  ['unanswered', 'merged by a request whose answer is lost', (w: World) => {
    w.fake.hold.push({ match: /^PUT /, run: async () => mergedOnHost(w, 'main') });
    w.fake.fail.push({ match: /^PUT /, status: 502, body: {} });
  }, true, ['PUT']],
  // After the last lookup: the host answers that merge with a success, which names no base.
  ['sent', 'retargeted right as its merge is sent, which succeeds into the other base,', (w: World) => w.fake.hold.push({ match: /^PUT /, run: async () => void (w.fake.mrs[0]!.base = 'release') }), false, ['PUT']],
] as Array<[string, string, (w: World) => unknown, boolean, string[], string?]>) {
  test(`a recovered request ${title} as its merge check passes, the base holding the commit: ${landed ? 'it lands' : 'the base alone is no landing'}`, TIMEOUT, async () => {
    const w = await world(`landing-passed-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      const pass = async (): Promise<void> => undefined;
      // The lookups before the push and after it, then the one after the check.
      w.fake.hold.push({ match: /^GET .*\/pulls$/, run: pass }, { match: /^GET .*\/pulls$/, run: pass }, {
        match: /^GET .*\/pulls$/, run: async () => {
          mergedInBare(w, ready.prepared_commit!);
          change(w);
        },
      });
      await w.land.pass();
      assert.equal(inBare(w, 'merge-base', '--is-ancestor', ready.prepared_commit!, 'main'), '');
      const checks = (await readFile(landed ? join(w.env.state, (await recordOf(w, landingOf(ready))).archive_dir!, 'events.jsonl') : w.jobs.eventsPath(WS, T), 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'merge_checked' && event.iteration === 2);
      assert.deepEqual(checks.map((event) => event.outcome), ['passed']);
      await assertEnd(w, ready, landed, sent, code);
    });
  });
}

test('a recovered request merged by its own landing, the base not holding the commit: not taken as landed', TIMEOUT, async () => {
  const w = await world('landing-sent-absent', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await w.land.pass();
    assert.equal(w.fake.mrs[0]!.state, 'merged');
    await assertEnd(w, ready, false, ['PUT']);
  });
});

// A restarted sf serve: its recovery, then its landing's pass.
async function restarted(w: World): Promise<World> {
  const later = open(w);
  await later.execution.recover();
  await later.land.pass();
  return later;
}

for (const [name, title, cut] of [
  ['merged', 'after the host merged the recovered request, the job still open', 'merged'],
  ['merged-saved', 'once the merged job is saved, its landing still pending', 'merged-saved'],
] as const) {
  test(`sf serve killed ${title}: the next one pins the run (delivery), marks the landing once and archives it, no second merge sent`, TIMEOUT, async () => {
    const w = await world(`landing-cut-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, cut);
      const left = await jobOf(w);
      assert.deepEqual([left.state, left.mr?.state, w.fake.mrs[0]!.state, (await recordOf(w, landingOf(ready))).status, await pins(w)], ['pushed', cut === 'merged' ? 'open' : 'merged', 'merged', 'pending', [undefined, undefined]]);
      mergedInBare(w, ready.prepared_commit!);
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_update_off'], later.notes.join('\n'));
      const { job, checkpoint, events } = await archivedJob(w, record);
      assert.deepEqual([job.workflow_superseded, checkpoint.superseded, job.mr?.state, job.mr?.merge_commit], ['delivery', 'delivery', 'merged', w.fake.mrs[0]!.merge_commit]);
      assert.equal(events.filter((event) => event.type === 'merged_on_target').length, 1);
      assert.deepEqual([changes(w), w.fake.mrs.length], [['PUT'], 1]);
    });
  });
}

for (const [name, title, change] of [
  ['absent', 'whose base does not hold the commit', () => undefined],
  ['elsewhere', 'merged into another base', (w: World) => (w.fake.mrs[0]!.base = 'release')],
  ['closed', 'closed instead', (w: World) => (w.fake.mrs[0]!.state = 'closed')],
] as const) {
  test(`a recovered request ${title} after sf serve was killed in its merge is not taken as landed: the job stays pushed, pinned (delivery)`, TIMEOUT, async () => {
    const w = await world(`landing-merged-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, 'merged');
      change(w);
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code, record.archive_dir], ['finished', 'landing_recovery_mismatch', null], later.notes.join('\n'));
      assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).mr?.state, await pins(w)], ['pushed', 'open', ['delivery', 'delivery']]);
      assert.deepEqual([changes(w), w.fake.mrs.length], [['PUT'], 1]);
    });
  });
}

for (const cut of ['sends', 'saved'] as const) {
  test(`auto_land turned off after sf serve was killed ${cut === 'sends' ? 'before the recovered push' : 'once the recovered push is saved'}: the next one still pins the run (delivery), then leaves the job to the user`, TIMEOUT, async () => {
    const w = await world(`landing-off-${cut}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, cut);
      const left = await jobOf(w);
      await register(w, NEEDS_FIX, {});
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_off'], later.notes.join('\n'));
      assert.deepEqual([(await jobOf(w)).state, await pins(w), changes(w)], [left.state, ['delivery', 'delivery'], []]);
    });
  });
}

const owned = async (w: World): Promise<string | undefined> => ownedImplementerSession(dirOf(w), await jobOf(w));
const approve = (w: World, ready: Job): Promise<unknown> => w.execution.approve(WS, T, false, { commit: ready.prepared_commit! });

test('a branch approved without a pull request keeps its session: the landing opens the request, and the failed retry goes back to the Fix in the same session on the workflow engine', TIMEOUT, async () => {
  const w = await world('landing-approved', [turn('world'), MR_TURN, turn('fixed reader'), MR_TURN]);
  await withWorld(w, async () => {
    let main = '';
    const id = await failOnce(w, () => (main = moveMain(w, 'other.txt', 'other\n')), 1, async (ready) => {
      await approve(w, ready);
      const job = await jobOf(w);
      assert.deepEqual([job.state, job.mr, await owned(w)], ['pushed', null, job.session_id]);
    });
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    await w.land.pass();
    const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
    await assertRecovered(w, id, before, merge, main);
  });
});

for (const [name, title, landing] of [
  ['product', 'a product workspace, which cannot land by itself', { product: true }],
  ['off', 'a workspace with auto_land off', {}],
] as const) {
  test(`a workflow push in ${title} releases the run's scratch, its request opened or not`, TIMEOUT, async () => {
    for (const request of [false, true]) {
      const w = await world(`landing-${name}-${request ? 'request' : 'push'}`, [turn('world'), MR_TURN]);
      await withWorld(w, async () => {
        const ready = await reach(w, 'ready_for_human_review', 1);
        await quiet(w);
        assert.equal(await owned(w), ready.session_id);
        await register(w, NEEDS_FIX, landing);
        await (request ? w.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }) : approve(w, ready));
        const job = await jobOf(w);
        assert.deepEqual([job.state, job.mr?.state, await owned(w)], ['pushed', request ? 'open' : undefined, undefined]);
      });
    }
  });
}

test('the scratch stays only with a push the automatic landing may take', TIMEOUT, async () => {
  const job = { workspace: WS, state: 'pushed', mr: null, continues: null } as unknown as Job;
  const mr = { host: 'github', number: 1, url: 'u', state: 'open' } as const;
  const keeps = (change: Partial<Job> = {}, from: Job['state'] = 'ready_for_human_review', action: JobAction = 'push', resolve = async (): Promise<{ autoLand?: true }> => ({ autoLand: true })): Promise<boolean> => keepsSession(resolve, { ...job, ...change }, from, action);
  assert.deepEqual([await keeps(), await keeps({ mr }), await keeps({}, 'needs_human')], [true, true, true]);
  assert.deepEqual([
    await keeps({ workflow_superseded: 'delivery' }), await keeps({ mr: { ...mr, state: 'merged' } }), await keeps({ continues: 'L-0' } as unknown as Partial<Job>), await keeps({}, 'handed_over'),
    await keeps({}, 'ready_for_human_review', 'marked_done'), await keeps({ state: 'aborted' }, 'working', 'abort'), await keeps({}, 'ready_for_human_review', 'push', async () => ({})),
    await keeps({}, 'ready_for_human_review', 'push', () => Promise.reject(new Error('unreadable'))),
  ], Array(8).fill(false));
});

test('a runner killed during the Fix: the next serve\'s runner runs it again as a new attempt on the workflow engine, in the same session, with no pin', TIMEOUT, async () => {
  const w = await world('landing-working', [turn('world'), MR_TURN, held('cut'), turn('fixed reader'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await w.land.pass();
    await started(w, 'cut');
    assert.equal((await jobOf(w)).state, 'working');
    await kill(w);
    await quiet(w);
    const later = open(w);
    await later.execution.recover();
    const job = await reach(later, 'ready_for_human_review', 2);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([job.workflow_superseded, checkpoint.superseded, job.fixes, job.landing_recovery?.landing_id], [undefined, undefined, 1, id]);
    assert.deepEqual(Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === 'fix').map((attempt) => attempt.disposition), ['interrupted', 'completed']);
    assert.equal(checkpoint.decisions.applied.filter((each) => each === `landing-fix:${id}`).length, 1);
    // The killed turn left no log of its own: the third is the Fix run again.
    const turns = await fakeLog(w.env);
    assert.deepEqual([turns.length, resumed(turns[2]!)], [4, turns[0]!.sessionId]);
  });
});

test('a recovery Fix whose turn stopped at needs_human is no push cut off: sf mr create is refused (invalid_state), and the run stays on the workflow engine with no pin', TIMEOUT, async () => {
  const w = await world('landing-fix-stopped', [turn('world'), MR_TURN, turn('half', { subtype: 'error_during_execution' })]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await w.land.pass();
    // Still the iteration its landing pushed, that push recorded as sent.
    const stopped = await reach(w, 'needs_human', 1);
    await quiet(w);
    assert.deepEqual([stopped.prepared_commit, stopped.landing_recovery?.landing_id, await pins(w)], [null, id, [undefined, undefined]]);
    const session = await owned(w);
    assert.equal(session, stopped.session_id);
    w.fake.requests.length = 0;
    await assert.rejects(w.execution.createMergeRequest(WS, T, { commit: inRepo(w, 'rev-parse', stopped.branch) }), { code: 'invalid_state', message: /^sf mr create needs pushed, or ready_for_human_review/ });
    assert.deepEqual([await jobOf(w), await pins(w), await owned(w), changes(w)], [stopped, [undefined, undefined], session, []]);
  });
});

test('a budget reached before the take-back releases the landing with its code: the job stays pushed and unpinned, Git and the checkpoint as they were', TIMEOUT, async () => {
  const w = await world('landing-budget', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    // The claim's frozen cap, below what the run has spent.
    const { payload } = JSON.parse(await readFile(join(dirOf(w), SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
    payload.workflow.limits.cost_usd = 0.001;
    const digest = workflowSnapshotDigest(payload);
    await writeFile(join(dirOf(w), SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
    await writeFile(join(dirOf(w), CHECKPOINT_FILE), `${JSON.stringify({ ...(await checkpointOf(w)), snapshot_digest: digest }, null, 2)}\n`);
    const before = await standing(w);
    await w.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[TRIGGER.failed], record.steps[STARTED]], ['finished', 'workflow_cost_cap', 1, undefined], w.notes.join('\n'));
    assert.deepEqual(await standing(w), before);
    assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).workflow_superseded, await exists(join(w.env.state, 'worktrees', WS, T))], ['pushed', undefined, false]);
  });
});

// The recoveries that stay classic: how the landing's retry finds the job, and the pin it ends with.
const CLASSIC: Array<{ name: string; title: string; options?: Parameters<typeof world>[2]; prepare?: (w: World, id: string) => Promise<void>; pin: Job['workflow_superseded']; trigger: number | undefined }> = [
  {
    name: 'unmarked', title: 'a recovering record without the retry\'s outcome', pin: 'delivery', trigger: undefined,
    prepare: async (w, id) => writeLanding(w.env.state, id, { ...(await recordOf(w, id)), status: 'recovering', retries: 1 }),
  },
  { name: 'fresh', title: 'a frozen Fix that starts a fresh session', options: { env: { SF_FIX_SESSION: 'fresh' } }, pin: 'delivery', trigger: 1 },
  {
    name: 'unfinished', title: 'a checkpoint whose cursor is not a completed attempt', pin: 'delivery', trigger: 1,
    prepare: async (w) => {
      const checkpoint = await checkpointOf(w);
      const { attempt } = checkpoint.position;
      checkpoint.attempts[attempt!]!.disposition = 'interrupted';
      await writeFile(join(dirOf(w), CHECKPOINT_FILE), `${JSON.stringify(checkpoint, null, 2)}\n`);
    },
  },
  { name: 'pinned', title: 'a run pinned by an earlier quick fix', prepare: async (w) => w.jobs.write({ ...(await jobOf(w)), workflow_superseded: 'quick_fix' }), pin: 'quick_fix', trigger: 1 },
  { name: 'classic', title: 'a classic job', options: { classic: true }, pin: undefined, trigger: 1 },
];
for (const { name, title, options, prepare, pin, trigger } of CLASSIC) {
  test(`${title} takes the classic recovery, with its pin: the merge, the Fix and the recovered commit`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, [turn('world'), MR_TURN, turn('fixed reader'), MR_TURN], options);
    await withWorld(w, async () => {
      let main = '';
      const id = await failOnce(w, () => (main = moveMain(w, 'other.txt', 'other\n')));
      await prepare?.(w, id);
      await w.land.pass();
      const record = await recordOf(w, id);
      assert.deepEqual([record.result?.code, record.steps[TRIGGER.failed], record.steps[STARTED]], ['recovery', trigger, undefined], w.notes.join('\n'));
      const job = await reach(w, 'ready_for_human_review', 2);
      assert.deepEqual([job.workflow_superseded, job.fixes, job.landing_recovery?.base_sha], [pin, 1, main]);
      assert.deepEqual(parentsOf(w, job.prepared_commit!), [job.landing_recovery!.fix_parent_sha]);
      if (options?.classic !== true) {
        assert.ok(!(await checkpointOf(w)).decisions.applied.some((each) => each.startsWith('landing-fix:')));
      }
      // Its push finds the request as every classic push does: one retargeted meanwhile is no longer the branch's, and another is opened.
      await quiet(w);
      w.fake.mrs[0]!.base = 'release';
      await w.land.pass();
      assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.base, mr.state]), [[1, 'release', 'open'], [2, 'main', 'merged']], w.notes.join('\n'));
    });
  });
}

for (const [name, title, late] of [
  ['conflict', 'a merge check that conflicts', false],
  ['takeback', 'a merge conflict during the take-back of a retry that failed', true],
] as const) {
  test(`${title} is resolved in the classic conflict turn, the run pinned (delivery) before it`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, [turn('world'), MR_TURN, held('fixed everyone'), turn('fixed reader'), MR_TURN]);
    await withWorld(w, async () => {
      const conflicting = (): unknown => moveMain(w, 'README.md', 'hello from main\n');
      if (late) {
        await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
        // The runner's own look at the pull request comes after the failed retry and before the take-back.
        w.fake.hold.push({ match: /^GET .*\/pulls\/1$/, run: async () => void conflicting() });
      } else {
        await reach(w, 'ready_for_human_review', 1);
        await quiet(w);
        w.fake.hold.push({ match: /^POST .*\/pulls$/, run: async () => void conflicting() });
      }
      await w.land.pass();
      await started(w, 'fixed everyone');
      // While the conflict turn runs: pinned already, its base not merged yet.
      const job = await jobOf(w);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual([job.state, job.workflow_superseded, checkpoint.superseded, job.landing_recovery?.fix_parent_sha], ['working', 'delivery', 'delivery', null], w.notes.join('\n'));
      assert.ok(!checkpoint.decisions.applied.some((each) => each.startsWith('landing-fix:')));
      const record = await recordOf(w, job.landing_recovery!.landing_id);
      assert.deepEqual([record.steps[TRIGGER.failed], record.steps[STARTED]], late ? [1, 1] : [undefined, undefined]);
      await release(w, 'fixed everyone');
      const ready = await reach(w, 'ready_for_human_review', 2);
      assert.deepEqual(parentsOf(w, ready.prepared_commit!), [ready.landing_recovery!.fix_parent_sha]);
      assert.match((await fakeLog(w.env))[2]!.prompt, /stopped with conflicts in these files:\n- README\.md/);
    });
  });
}

describe('the workflow recovery of a failed landing', { concurrency: 4 }, () => {
  // This process's own home (a Git identity) and settings folder (empty), the same for every case.
  before(async () => {
    const shared = await newEnv('landing-shared');
    process.env.HOME = shared.home;
    process.env.SF_CONFIG_DIR = shared.config;
    useFakeBwrap();
  });
  cases.forEach((entry) => void nodeTest(...entry));
});
