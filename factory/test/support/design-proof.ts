// What the design proof's tests share (test/workflow-principles.test.ts, test/workflow-design-commit.test.ts
// and test/workflow-design-pickup.test.ts): a workflow claim with its Design review, the job driven to
// its settled states, the hold's checks, and the preloads that act at one moment of a runner.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Job, JobStore } from '../../src/jobs.js';
import { saveRegistry } from '../../src/registry.js';
import { STOPS } from '../../src/stops.js';
import { lockPath } from '../../src/runner.js';
import { writeTask } from '../../src/task-file.js';
import { CHECKPOINT_FILE, type DesignProofV1, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../../src/workflow-snapshot.js';
import { call, codexScript, type Env, fakeCodex, git, newEnv, newRepo, reviewScript, runCli, script, serve, type Served, stop, task, temp } from './harness.js';
import { mrTurn } from './handoff.js';

export const REDESIGN = 'redesign_from_first_principles';
export const LEVER = 'build_the_lever';

export const pass = (rationale: string, paths = ['src/a.ts']) => ({ verdict: 'pass', rationale, paths });
export const finding = (rationale: string, paths = ['src/a.ts']) => ({ verdict: 'findings', rationale, paths });
export const GOOD = { [REDESIGN]: pass('src/a.ts follows the problem.'), [LEVER]: pass('src/a.ts repeats nothing.') };

// ---------- The delivery's design proof, end to end over IPC (src/execution/workflow-design-proof.ts) ----------

export const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
export async function until(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(50);
  }
}
export const ENABLED = 'schema_version: 1\nextends: classic\nsteps:\n  design_review: {enabled: true}\n';
export const CLEAN_GATE = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
export const PASSED = { output: GOOD };
export const HELD = { output: { ...GOOD, [LEVER]: finding('src/a.ts is copied by hand') } };
export const SETTLED = ['ready_for_human_review', 'handed_over', 'needs_human', 'failed'];
export const checkpointIn = async (dir: string): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
export const stepAttempts = (checkpoint: WorkflowCheckpointV1, step: string): string[] => Object.values(checkpoint.attempts).filter((each) => each.stepId === step).map((each) => each.disposition);
export const proofs = (checkpoint: WorkflowCheckpointV1): DesignProofV1[] => Object.values(checkpoint.attempts).flatMap((each) => each.design_proof ?? []);

// The job's snapshot without its design policy, its digest right for what it holds: valid, but not the run's.
export async function policyFree(dir: string): Promise<string> {
  const { payload } = JSON.parse(await readFile(join(dir, 'workflow.snapshot.json'), 'utf8')) as { payload: WorkflowSnapshotV1 };
  const { design_principles: _policy, ...free } = payload;
  return JSON.stringify({ digest: workflowSnapshotDigest(free as WorkflowSnapshotV1), payload: free });
}

export interface Claim { env: Env; repo: string; origin: string; jobs: JobStore; dir: string; served: Served; ticket: string; job: () => Promise<Job>; settled: (iteration?: number) => Promise<Job>; restart: () => Promise<void> }

// A workflow claim of a Task with these front-matter lines, on the overlay given, in a repository with
// an origin: its first turn writes src/a.ts (paused at its start with hold, until go-1), its MR text
// turns and its Design reviews follow the scripts.
export async function claim(name: string, ticket: string, reviews: unknown[], options: { lines?: string[]; overlay?: string | null; turns?: unknown[]; hold?: boolean; handoff?: boolean; gates?: number | object[]; hooks?: Record<string, string>; auth?: string; engine?: 'workflow' | 'classic'; first?: Record<string, unknown>; part?: boolean; lastReview?: boolean; extra?: Record<string, string> } = {}): Promise<Claim> {
  const env = await newEnv(name, { ...options.extra, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket', ...(options.handoff === true ? { SF_HANDOFF: 'checkout' } : {}) });
  await mkdir(env.config, { recursive: true });
  if (options.auth !== undefined) await writeFile(join(env.config, 'secrets.env'), options.auth, { mode: 0o600 });
  const repo = await newRepo(env, `${name}-repo`, true);
  const skill = join(env.home, 'team-review');
  if (options.lastReview === true) {
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', ...(options.handoff === true ? { handoff: 'checkout' } : {}), ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  if (options.engine !== 'classic') {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  if (options.overlay !== null) {
    await mkdir(join(env.config, 'workflows'), { recursive: true });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay ?? ENABLED);
  }
  for (const [hook, text] of Object.entries(options.hooks ?? {})) {
    await mkdir(join(env.config, 'hooks'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'hooks', `${hook}.sh`), text, { mode: 0o700 });
  }
  const jobs = new JobStore(env.state);
  const lines = options.lines ?? ['plan_flags: [redesign, nontrivial]'];
  if (options.part === true) {
    // A part on Q-1, whose job is ready with its one commit (part1.txt); Q-9 is another job, for a second pass of the moves.
    git(repo, 'checkout', '-q', '-b', 'Q-1-part', 'main');
    await writeFile(join(repo, 'part1.txt'), 'part one\n');
    git(repo, 'add', 'part1.txt');
    git(repo, 'commit', '-q', '-m', 'feat(Q-1): Part one');
    git(repo, 'checkout', '-q', 'main');
    const at = new Date().toISOString();
    for (const [part, state] of [['Q-1', 'ready_for_human_review'], ['Q-9', 'pushed']] as const) {
      await jobs.write({
        workspace: 'app', ticket: part, branch: 'Q-1-part', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: git(repo, 'rev-parse', 'main').trim(), target_commit: null, worktree: null,
        prepared_commit: git(repo, 'rev-parse', 'Q-1-part').trim(), mr_attempts: 1, mr_conflict_turn: false, state, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: at, updated_at: at, mr: null,
      });
    }
    lines.push('builds_on: Q-1');
  }
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, task(ticket, 'Prove it').replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`), jobs);
  await script(env, [{ write: { 'src/a.ts': 'export const a = 1;\n', ...options.first }, ...(options.hold === true ? { startFile: 'started-1', waitFile: 'go-1' } : {}), text: '# Report\n\nDone.' }, ...(options.turns ?? [mrTurn(ticket)])]);
  await codexScript(env, Array.isArray(options.gates) ? options.gates : Array.from({ length: options.gates ?? 1 }, () => CLEAN_GATE));
  await reviewScript(env, reviews);
  const dir = jobs.dir('app', ticket);
  const job = async (): Promise<Job> => (await jobs.read('app', ticket))!;
  const at: Claim = {
    env, repo, origin: join(temp, `${name}-repo-origin.git`), jobs, dir, ticket, job, served: await serve(env),
    settled: async (iteration) => {
      await until(`${ticket} to settle`, async () => {
        const now = await jobs.read('app', ticket);
        return now !== undefined && SETTLED.includes(now.state) && (iteration === undefined || now.iteration === iteration);
      });
      await until('its runner to end', async () => !(await exists(lockPath(dir))));
      return job();
    },
    restart: async () => {
      await stop(at.served);
      at.served = await serve(env);
    },
  };
  await call(at.served, 'start', { workspace: 'app', ticket });
  return at;
}

export const HOLD_COMMANDS = (ticket: string): string[][] => [['say', 'app', ticket, 'go', 'on'], ['say', 'app', ticket, 'Go on.'], ['retry', 'app', ticket], ['accept', 'app', ticket], ['handover', 'app', ticket], ['approve', 'app', ticket], ['approve', 'app', ticket, '--as-is'], ['mr', 'create', 'app', ticket]];

// The delivery's hold: its code, what its reason says, only Restart and Abort offered, every other
// command refused with nothing changed, nothing committed for the user and nothing on origin.
export async function assertHeld(at: Claim, reason: RegExp): Promise<Job> {
  const job = await at.job();
  assert.deepEqual([job.state, job.error?.code, job.prepared_commit], ['needs_human', 'design_proof_required', null], JSON.stringify(job.error));
  assert.match(job.error!.message, reason);
  assert.match(job.error!.message, /Restart or abort the job\.$/);
  assert.deepEqual(STOPS.design_proof_required.actions.map((action) => action.label), ['Restart…', 'Abort…']);
  for (const args of HOLD_COMMANDS(at.ticket)) {
    const refused = await runCli(at.env, args);
    assert.equal(refused.code, 1, `${args.join(' ')}: ${refused.stdout}`);
  }
  assert.deepEqual(await at.job(), job);
  assert.equal(git(at.origin, 'branch', '--list', job.branch).trim(), '');
  return job;
}

// At the hold with a commit of the factory's own on the branch: one more by hand refuses the Restart
// and changes nothing, so does the factory's amended by hand; without them the Restart delivers.
export async function restartsOver(at: Claim): Promise<void> {
  const held = await at.job();
  const worktree = held.worktree!;
  const own = git(worktree, 'rev-parse', 'HEAD').trim();
  assert.deepEqual([(await checkpointIn(at.dir)).branch_tip, own === held.base_commit], [own, false]);
  for (const args of [['--allow-empty', '-m', 'by hand'], ['--amend', '-m', 'by hand']]) {
    git(worktree, 'commit', '-q', ...args);
    const refused = await runCli(at.env, ['restart', 'app', at.ticket]);
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /has \d+ commit\(s\) beyond the base/);
    assert.deepEqual(await at.job(), held);
    git(worktree, 'reset', '-q', '--soft', own);
  }
  const restarted = await runCli(at.env, ['restart', 'app', at.ticket]);
  assert.equal(restarted.code, 0, restarted.stderr);
  await until('the new run', async () => (await at.job()).created_at !== held.created_at);
  const again = await at.settled();
  assert.deepEqual([again.state, again.error, (await checkpointIn(at.dir)).delivered_commit?.oid], ['ready_for_human_review', undefined, again.prepared_commit]);
}
export const AGAIN = (ticket: string): unknown[] => [{ write: { 'src/a.ts': 'export const a = 9;\n' }, text: '# Report\n\nDone.' }, mrTurn(ticket)];

// The part's base merged on origin with these files (part1.txt as the part had it), and said so: the
// part is moved onto it.
export async function landBase(at: Claim, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries({ 'part1.txt': 'part one\n', ...files })) await upstream(at, file, text);
  await at.jobs.write({ ...(await at.jobs.read('app', 'Q-1'))!, state: 'pushed' });
  await sayMerged(at, 'Q-1');
}
export async function sayMerged(at: Claim, ticket: string): Promise<void> {
  const done = await runCli(at.env, ['handed-done', 'app', ticket, '--merged']);
  assert.equal(done.code, 0, done.stderr);
}

// A preload of the sf processes with this module text, which may use the node:fs functions imported here,
// Core, WorkflowCheckpointStore and die(): the process killed as by a crash, once across the test's processes.
export async function preload(text: string): Promise<{ env: Record<string, string>; died: () => Promise<boolean> }> {
  const dir = await mkdtemp(join(temp, 'preload-'));
  const mark = join(dir, 'died');
  const from = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
  await writeFile(join(dir, 'preload.mjs'), `import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Core } from ${from('../../src/execution/core.js')};
import { WorkflowCheckpointStore } from ${from('../../src/workflow-checkpoint.js')};
const dead = () => existsSync(${JSON.stringify(mark)});
const die = () => {
  if (!dead()) {
    writeFileSync(${JSON.stringify(mark)}, '');
    process.kill(process.pid, 'SIGKILL');
  }
};
${text}`);
  return { env: { NODE_OPTIONS: `--import=${join(dir, 'preload.mjs')}` }, died: () => exists(mark) };
}

// The tree of a commit with one more file at its root.
export async function treeWith(repo: string, commit: string, file: string, text: string): Promise<string> {
  const path = join(await mkdtemp(join(temp, 'blob-')), file);
  await writeFile(path, text);
  const blob = git(repo, 'hash-object', '-w', path).trim();
  const listing = join(await mkdtemp(join(temp, 'index-')), 'index');
  const at = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_INDEX_FILE: listing }, encoding: 'utf8' });
  at('read-tree', commit);
  at('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`);
  return at('write-tree').trim();
}

// A commit on origin's main of one changed file, from another clone.
export async function upstream(at: Claim, file: string, text: string): Promise<void> {
  const clone = await mkdtemp(join(temp, 'upstream-'));
  git(temp, 'clone', '-q', at.origin, clone);
  await mkdir(dirname(join(clone, file)), { recursive: true });
  await writeFile(join(clone, file), text);
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'upstream');
  git(clone, 'push', '-q', 'origin', 'main');
}
