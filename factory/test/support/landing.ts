// A workflow job of the software factory's own workspace whose automatic landing fails or conflicts, for the
// landing recovery's tests (workflow-landing-recovery.test.ts, workflow-landing-kill.test.ts,
// workflow-landing-conflict.test.ts): the real job runners with the fake Claude and Codex, a bare origin and
// the fake GitHub; sf serve's landing passes are the test's; a runner's or sf serve's own process can be
// killed and another one started.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { loadConfig } from '../../src/config.js';
import { Execution } from '../../src/execution.js';
import { type AutoLand, landingId, type LandingRecord, readLanding } from '../../src/execution/auto-land.js';
import type { Job, JobStore } from '../../src/jobs.js';
import { landingUpdatesOff, loadRegistry, resolveWorkspace, saveRegistry } from '../../src/registry.js';
import { runnerLauncher } from '../../src/runner.js';
import { writeTask } from '../../src/task-file.js';
import type { TestsRecord } from '../../src/test-command.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../../src/workflow-snapshot.js';
import { type FakeForge, startFakeForge } from './fake-forge.js';
import { alive, exists, gateEnv, mrText, until } from './gate.js';
import { codexLog, type Env, fakeLog, git, newEnv, processEnv, reviewLog, runnerPids, script, task, temp } from './harness.js';

export const WS = 'software-factory';
export const T = 'L-1';
export const TITLE = 'Greet the reader';
export const PASSES = 'echo all tests passed';
// Passes until main's other file is merged in; then only with the Fix.
export const NEEDS_FIX = 'test ! -e other.txt || grep -q fixed README.md';
export const STARTED = 'recover_workflow_started';
export const MR_TURN = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
export const turn = (text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ write: { 'README.md': `hello ${text}\n` }, text: `Report of ${text}`, ...extra });
// A turn that tells it started (<name>.started) and waits for the test (<name>.go).
export const held = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => turn(name, { startFile: `${name}.started`, waitFile: `${name}.go`, ...extra });
export const SWITCHED = {
  schema_version: 1, workspace: WS, mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

export interface World { env: Env; seed: string; repo: string; bare: string; fake: FakeForge; execution: Execution; jobs: JobStore; land: AutoLand; notes: string[] }
export type Site = Pick<World, 'env' | 'seed' | 'repo' | 'bare' | 'fake'>;

// The workspace's registry entry, with its test command and its landing (default: lands by itself) as they are from now on.
// skill: its last review's skill folder (none: no last review).
export const register = (site: Pick<Site, 'env' | 'repo'>, command: string, landing: { auto_land?: boolean; auto_land_update?: boolean; product?: boolean } = { auto_land: true, auto_land_update: false }, skill?: string): Promise<void> =>
  saveRegistry({ workspaces: { [WS]: { read_checkout: site.repo, work_checkout: site.repo, ...landing, handoff: 'off', test_command: command, ...(skill === undefined ? {} : { last_review_skill: skill }) } } }, site.env.config);

// An sf serve's parts in this process (a second call: a serve started later): its runners are the real
// processes, with extra in their environment; its landing passes are the test's, the machine calm.
export function open(site: Site, extra: Record<string, string> = {}): World {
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

export const jobOf = async (w: World): Promise<Job> => (await w.jobs.read(WS, T))!;
export const dirOf = (w: World): string => w.jobs.dir(WS, T);
export const checkpointText = (w: World): Promise<string> => readFile(join(dirOf(w), CHECKPOINT_FILE), 'utf8');
export const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await checkpointText(w)) as WorkflowCheckpointV1;
export const testsOf = async (w: World, iteration: number): Promise<TestsRecord> => (await w.jobs.readTests(WS, T, iteration))!;
export const inBare = (w: World, ...args: string[]): string => execFileSync('git', ['--git-dir', w.bare, ...args], { encoding: 'utf8' }).trim();
export const inRepo = (w: World, ...args: string[]): string => git(w.repo, ...args).trim();
export const parentsOf = (w: World, commit: string): string[] => inRepo(w, 'rev-list', '--parents', '-n', '1', commit).split(' ').slice(1);
export const resumed = ({ argv }: { argv: string[] }): string | undefined => argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) ?? (argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : undefined);
export const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
export const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
export const quiet = (w: World): Promise<void> => until('the runner to end', async () => ((await exists(dirOf(w))) ? await runnerPids(dirOf(w)) : []).every((pid) => !alive(pid)));

// The job once in the state at the iteration; a stop on the way fails with its error.
export async function reach(w: World, state: string, iteration: number): Promise<Job> {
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
export function moveMain(site: Site, file: string, text: string): string {
  execFileSync('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', text, file], { cwd: site.seed });
  git(site.seed, 'add', '.');
  git(site.seed, 'commit', '-q', '-m', `main: ${file}`);
  git(site.seed, 'push', '-q', site.bare, 'main');
  return git(site.seed, 'rev-parse', 'HEAD').trim();
}

// The workspace on the workflow engine (or classic) over a bare origin GitHub's address leads to, and the
// job of its Task claimed there; the Implementer's turns are given. claim: claims it instead (claimApart).
export async function world(name: string, turns: unknown[], options: { command?: string; env?: Record<string, string>; classic?: boolean; front?: string; claim?: (w: World) => Promise<void> } = {}): Promise<World> {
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
export async function claimApart(w: World, overlay: string): Promise<void> {
  await mkdir(join(w.env.config, 'workflows'), { recursive: true });
  await writeFile(join(w.env.config, 'workflows', `${WS}.yaml`), overlay);
  const from = (path: string): string => JSON.stringify(new URL(`../../src/${path}`, import.meta.url).href);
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

// The claim's frozen cost cap, by default below what the run has spent. Only while nothing writes the checkpoint.
export async function capped(w: World, usd = 0.001): Promise<void> {
  const { payload } = JSON.parse(await readFile(join(dirOf(w), SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  payload.workflow.limits.cost_usd = usd;
  const digest = workflowSnapshotDigest(payload);
  await writeFile(join(dirOf(w), SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(join(dirOf(w), CHECKPOINT_FILE), `${JSON.stringify({ ...(await checkpointOf(w)), snapshot_digest: digest }, null, 2)}\n`);
}

// The landing's first pass: the push, the pull request (change is made as it opens, before the first
// merge check) and the check that fails; the retry waits. first: done with the ready job before the pass.
// The landing's ID.
export async function failOnce(w: World, change: () => Promise<unknown> | unknown, iteration = 1, first?: (ready: Job) => Promise<unknown> | unknown): Promise<string> {
  const ready = await reach(w, 'ready_for_human_review', iteration);
  await quiet(w);
  await first?.(ready);
  w.fake.hold.push({ match: /^POST .*\/pulls$/, run: async () => void await change() });
  await w.land.pass();
  const id = landingId({ workspace: WS, ticket: T, created_at: ready.created_at, iteration, sha: ready.prepared_commit! });
  assert.deepEqual([(await jobOf(w)).state, (await readLanding(w.env.state, id))?.status], ['pushed', 'retry_wait'], w.notes.join('\n'));
  return id;
}
export const recordOf = async (w: World, id: string): Promise<LandingRecord> => (await readLanding(w.env.state, id))!;
export const kill = async (w: World): Promise<void> => ((await exists(dirOf(w))) ? await runnerPids(dirOf(w)) : []).filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL'));
export const withWorld = async (w: World, work: () => Promise<void>): Promise<void> => {
  try {
    await work();
    await quiet(w);
  } finally {
    await kill(w).finally(() => w.fake.close());
  }
};

// origin's main as the host's merge of the recovered commit leaves it; and so once the merge is sent.
export const mergedInBare = (w: World, commit: string): string => {
  const merge = inBare(w, '-c', 'user.name=Host', '-c', 'user.email=host@example.invalid', 'commit-tree', `${commit}^{tree}`, '-p', 'main', '-p', commit, '-m', 'merge');
  inBare(w, 'update-ref', 'refs/heads/main', merge);
  return merge;
};
export const mergesIntoMain = (w: World, commit: string): void => void w.fake.hold.push({ match: /^PUT /, run: async () => void mergedInBare(w, commit) });

// The recovered revision as it stands ready on the workflow engine, one commit on parent, and its landing:
// the fast-forward push of the same pull request, and its merge with the exact new commit. reviews: the
// Claude reviews and last reviews of both iterations. fresh: the Fix ran in a session of its own. conflict:
// the merge was resolved first, in a turn of the original session. cut: the runner was killed once in the step.
export async function assertRecovered(w: World, id: string, before: { job: Job; checkpoint: WorkflowCheckpointV1; branch: string }, parent: string, base: string, { reviews = 2, fresh: own = false, conflict = false, cut = false } = {}): Promise<void> {
  const job = await reach(w, 'ready_for_human_review', 2);
  const checkpoint = await checkpointOf(w);
  const recovery = { landing_id: id, pushed_sha: before.job.prepared_commit, base_sha: base, fix_parent_sha: parent, mr: { host: 'github', number: 1, url: before.job.mr!.url } };
  assert.deepEqual([job.workflow_superseded, checkpoint.superseded, job.landing_recovery, job.base_commit, job.fixes, job.handoff_skipped?.code], [undefined, undefined, recovery, base, 1, 'landing_recovery']);
  // One decision back to Fix, no counter or edge charged; one Fix attempt, then the round, the checks and the commit again.
  assert.equal(checkpoint.decisions.applied.filter((each) => each === `landing-fix:${id}`).length, 1);
  assert.deepEqual(checkpoint.counters, before.checkpoint.counters);
  const fresh = Object.entries(checkpoint.attempts).filter(([attempt]) => before.checkpoint.attempts[attempt] === undefined).map(([, record]) => [record.stepId, record.disposition]);
  assert.deepEqual(fresh.filter(([step]) => ['fix', 'claude_review', 'codex_gate', 'tests', 'mr_text', 'evidence', 'commit'].includes(step!)), [...(cut ? [['fix', 'interrupted']] : []), ...['fix', 'claude_review', 'codex_gate', 'tests', 'mr_text', 'evidence', 'commit'].map((step) => [step, 'completed'])]);
  // The Fix went to the original session, or to one of its own, with the merge check's failure in the Task.
  const turns = await fakeLog(w.env);
  const fix = turns.at(-2)!;
  assert.deepEqual([turns.length, resumed(fix)], [conflict ? 5 : 4, own ? undefined : turns[0]!.sessionId]);
  if (conflict) assert.deepEqual([resumed(turns[2]!), turns[2]!.prompt.includes('stopped with conflicts in these files:\n- README.md\n')], [turns[0]!.sessionId, true]);
  assert.match(await readFile(join(w.repo, '.software-factory', `${T}.md`), 'utf8'), /## Fix 1\n[\s\S]*The merge check of the pushed branch ((failed|timed out) twice|conflicted with the base)/);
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
  const next = await recordOf(w, landingId({ workspace: WS, ticket: T, created_at: job.created_at, iteration: 2, sha: commit }));
  assert.deepEqual([next.status, next.mr?.number, next.steps[STARTED]], ['finished', 1, undefined], w.notes.join('\n'));
  assert.equal(inBare(w, 'rev-parse', job.branch), commit);
  assert.equal(inBare(w, 'merge-base', '--is-ancestor', before.branch, commit), '');
  // No pull request is opened; the one there is merged at the exact commit (the branch then deleted on the host).
  assert.deepEqual(w.fake.requests.filter((request) => !['GET', 'DELETE'].includes(request.method)).map((request) => [request.method, request.body]), [['PUT', { merge_method: 'merge', sha: commit }]]);
  assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.state]), [[1, 'merged']]);
}

export const landingOf = (ready: Job): string => landingId({ workspace: WS, ticket: T, created_at: ready.created_at, iteration: ready.iteration, sha: ready.prepared_commit! });
export const pins = async (w: World): Promise<unknown[]> => [(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded];
export const changes = (w: World): string[] => w.fake.requests.filter((request) => !['GET', 'DELETE'].includes(request.method)).map((request) => request.method);
export const AGAIN = [turn('world'), MR_TURN, turn('fixed reader'), MR_TURN];

export const archivedJob = async (w: World, record: LandingRecord): Promise<{ job: Job; checkpoint: WorkflowCheckpointV1; events: Array<Record<string, unknown>> }> => {
  const read = (file: string): Promise<string> => readFile(join(w.env.state, record.archive_dir!, file), 'utf8');
  return {
    job: JSON.parse(await read('job.json')) as Job, checkpoint: JSON.parse(await read(CHECKPOINT_FILE)) as WorkflowCheckpointV1,
    events: (await read('events.jsonl')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>),
  };
};

// A restarted sf serve: its recovery, then its landing's pass.
export async function restarted(w: World): Promise<World> {
  const later = open(w);
  await later.execution.recover();
  await later.land.pass();
  return later;
}
