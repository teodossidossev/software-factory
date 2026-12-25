// A finished job of the workflow engine and the changes asked for in it, for the change request's tests
// (workflow-change-request.test.ts, workflow-change-request-kill.test.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Job, JobStore } from '../../src/jobs.js';
import { saveRegistry } from '../../src/registry.js';
import { lockPath } from '../../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, type WorkflowSnapshotV1 } from '../../src/workflow-snapshot.js';
import { eventsOf, exists, mrText, until } from './gate.js';
import { call, type Env, git, newEnv, newRepo, processEnv, putTask, reviewScript, runCli, script, serve, type Served, stop, waitFor } from './harness.js';

export const TIMEOUT = { timeout: 240_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
export const PARALLEL = { concurrency: 4 };
export const T = 'E-1';
const TITLE = 'Greet the reader';
export const BRANCH = 'E-1-greet-the-reader';
export const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
export const turn = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\n` }, text: `Report of ${name}` });
export const FIRST = turn('reader');
export const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
// A turn that tells it started (<name>.started) and waits for the test (<name>.go), then changes the README.
export const held = (name: string): Record<string, unknown> => ({ ...turn(name), startFile: `${name}.started`, waitFile: `${name}.go` });

export type Finished = 'ready_for_human_review' | 'handed_over';
export interface World { env: Env; repo: string; jobs: JobStore; dir: string; served: Served }
export interface Options {
  // The turns and reviews after the first delivery's own.
  turns?: unknown[];
  reviews?: unknown[];
  // The first delivery's, in place of one turn, one clean review and the MR text; its last iteration.
  first?: { turns: unknown[]; reviews: unknown[]; iteration: number };
  extra?: Record<string, string>;
  overlay?: string;
  command?: string;
  lastReview?: boolean;
  engine?: 'classic';
  // What main has before the job starts, beside the repository's own files.
  prepare?: (env: Env, repo: string) => Promise<void>;
}

// A job of workspace app brought to its first finished state by a workflow claim (a classic one, with
// engine), its runner ended.
export async function finished(name: string, state: Finished, options: Options = {}): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_HANDOFF: state === 'handed_over' ? 'checkout' : 'off', ...options.extra });
  if (options.engine === undefined) {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  const repo = await newRepo(env, `${name}-repo`, false);
  await options.prepare?.(env, repo);
  const skill = join(env.home, 'team-review');
  if (options.lastReview === true) {
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: options.command ?? 'echo all tests passed', ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  if (options.overlay !== undefined) {
    await saveOverlay(env, options.overlay);
  }
  await putTask(env, repo, T, TITLE);
  const first = options.first ?? { turns: [FIRST, PREPARED], reviews: [CLEAN], iteration: 1 };
  await script(env, [...first.turns, ...(options.turns ?? [held('fix'), PREPARED])]);
  await reviewScript(env, [...first.reviews, ...(options.reviews ?? [CLEAN])]);
  const jobs = new JobStore(env.state);
  const w: World = { env, repo, jobs, dir: jobs.dir('app', T), served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await reach(w, state, first.iteration);
    assert.equal((await jobOf(w)).engine, options.engine === undefined ? 'workflow' : 'classic');
  } catch (error) {
    await stop(w.served);
    throw error;
  }
  return w;
}

export async function saveOverlay(env: Env, overlay: string): Promise<void> {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), overlay);
}

export const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
export const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
export const workflowOf = async (w: World): Promise<WorkflowSnapshotV1['workflow']> => (JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 }).payload.workflow;
export const runnerGone = (w: World): Promise<void> => until('the runner to end', async () => !(await exists(lockPath(w.dir))));
export const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
export const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
export async function reach(w: World, state: Finished, iteration: number): Promise<void> {
  await waitFor(w.served, T, state, iteration);
  await runnerGone(w);
}
export const say = (w: World, message: string): Promise<{ code: number | null; stdout: string; stderr: string }> => runCli(w.env, ['say', 'app', T, message]);
export async function told(w: World, message: string): Promise<void> {
  const said = await say(w, message);
  assert.equal(said.code, 0, said.stdout + said.stderr);
}
// sf serve stopped, and started again with these variables beside the job's own.
export async function restart(w: World, extra: Record<string, string> = {}): Promise<void> {
  await stop(w.served);
  w.env.extra = { ...w.env.extra, ...extra };
  w.served = await serve(w.env);
}

// What the run was in its finished state, before a message.
export interface At { job: Job; checkpoint: WorkflowCheckpointV1; snapshot: Buffer }
export const atOf = async (w: World): Promise<At> => ({ job: await jobOf(w), checkpoint: await checkpointOf(w), snapshot: await readFile(join(w.dir, SNAPSHOT_FILE)) });
const FLOW = ['implement', 'fix', 'review_round', 'mr_prep', 'mr_text', 'last_review', 'last_review_triage', 'commit', 'handover'];
export const begunSince = (before: WorkflowCheckpointV1, after: WorkflowCheckpointV1): string[] =>
  Object.keys(after.attempts).sort().filter((id) => before.attempts[id] === undefined).map((id) => after.attempts[id]!.stepId).filter((step) => FLOW.includes(step));

// The entry a message in the finished state took: the run unpinned, its snapshot as it was, one
// continuation of the delivery's attempt with the entry's decision into fix and the job's state as its
// stop, and every earlier attempt with its result and evidence as it was. atEntry: read while its turn waits,
// so the checkpoint is what the entry left: fix_due, no result of the finished delivery, and no use of an
// edge a setting caps, every other use kept.
export async function assertEntry(w: World, at: At, atEntry: boolean): Promise<void> {
  const { job, checkpoint, snapshot } = await atOf(w);
  assert.deepEqual([job.workflow_superseded, checkpoint.superseded], [undefined, undefined], 'no pin');
  assert.deepEqual(snapshot, at.snapshot, 'the frozen snapshot unchanged');
  const { stepId, attempt } = at.checkpoint.position;
  assert.equal(stepId, Object.values(at.checkpoint.attempts).some((each) => each.stepId === 'handover') ? 'handover' : 'commit', 'the end of the delivery');
  const record = checkpoint.continuations![`command:say:${attempt}`]!;
  assert.ok(record.route === 'workflow');
  assert.deepEqual([record.action, record.original_stop.code, record.intent?.iteration], ['say', at.job.state, at.job.iteration]);
  assert.deepEqual(record.decision, { source: { stepId, attempt, ...at.checkpoint.counters }, findings: [], iterationDelta: 0, kind: 'back', to: 'fix', rule: { kind: 'entry' } });
  for (const [id, was] of Object.entries(at.checkpoint.attempts)) {
    assert.deepEqual(checkpoint.attempts[id], was, `${was.stepId} ${id}`);
  }
  if (atEntry) {
    assert.deepEqual([checkpoint.position, checkpoint.attempts[record.destination_attempt!]!.disposition], [{ stepId: 'fix', attempt: record.destination_attempt }, 'active']);
    assert.equal(checkpoint.context.facts.fix_due, true);
    assert.deepEqual(['tests', 'mr_text', 'last_review', 'evidence'].filter((step) => checkpoint.results[step] !== undefined), []);
    assert.equal(checkpoint.counters.iterations, at.checkpoint.counters.iterations);
    const { transitions } = await workflowOf(w);
    const kept = Object.entries(at.checkpoint.counters.edgeUses).map(([index, uses]) => [index, typeof transitions![Number(index)]!.cap === 'number' ? uses : 0]);
    assert.deepEqual(checkpoint.counters.edgeUses, Object.fromEntries(kept));
  }
}

// Every message told so far carried out once: its continuation finalized with every effect done, its
// request retired, one user_action and one prompt of its own.
export async function assertToldOnce(w: World, messages: number): Promise<void> {
  const says = Object.values((await checkpointOf(w)).continuations ?? {}).filter((record) => record.action === 'say');
  assert.deepEqual(says.map((record) => [typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)]), Array(messages).fill(['string', []]), JSON.stringify(says));
  assert.deepEqual((await readdir(join(w.dir, 'queue'))).sort(), says.map((record) => `.said-${record.input!.request_id}.json`).sort());
  const events = await eventsOf(w.env, T);
  assert.deepEqual(says.map(({ input }) => events.filter((event) => typeof event.prompt === 'string' && String(event.say).startsWith(`say: ${input!.request_id} `)).length), Array(messages).fill(1), 'one prompt of each message');
  assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, messages);
}

// A git first on the PATH of the sf processes, which runs the shell lines before Git (its arguments in
// $*), then the machine's own Git with them ($real).
export async function ownGit(w: World, lines: string): Promise<Record<string, string>> {
  const bin = join(w.env.home, 'own-git');
  await mkdir(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\nreal='${real}'\n${lines}\nexec "$real" "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  return { PATH: `${bin}:${processEnv(w.env).PATH}` };
}

// main goes on, in a worktree of its own, while the checkout is on the job's branch. change stages it.
export async function onMain(w: World, change: (main: string) => Promise<void>): Promise<void> {
  const main = join(w.env.home, 'main');
  git(w.repo, 'worktree', 'add', '-q', main, 'main');
  await change(main);
  git(main, 'commit', '-q', '-m', 'main goes on');
  git(w.repo, 'worktree', 'remove', '--force', main);
}

// The fault preload in kill mode for the sf processes of a run, and its marker.
export async function killedAfter(writer: string): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const preload = new URL('./fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill' } };
}
export const fired = async (mark: string): Promise<boolean> => (await readFile(mark, 'utf8').catch(() => '')).split('\n').some((line) => /^\d+$/.test(line));

// sf serve started again carries the message out alone, back to the finished state; a second start of
// sf serve adds nothing to the job's logs.
export async function pickedUp(w: World, at: At): Promise<void> {
  w.served = await serve(w.env);
  await reach(w, at.job.state as Finished, 2);
  await assertEntry(w, at, false);
  await assertToldOnce(w, 1);
  assert.equal(begunSince(at.checkpoint, await checkpointOf(w)).filter((step) => step === 'commit').length, 1);
  const logs = async (): Promise<string[]> => [...await Promise.all(['events.jsonl', 'decisions.jsonl', CHECKPOINT_FILE].map((name) => readFile(join(w.dir, name), 'utf8'))), ...await readdir(join(w.dir, 'queue'))];
  const before = await logs();
  await restart(w);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual(await logs(), before, 'a second pickup adds nothing');
}
