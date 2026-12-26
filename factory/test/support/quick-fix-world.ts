// A finished job of the workflow engine and its quick fixes, for the quick fix's tests
// (workflow-quick-fix.test.ts, workflow-quick-fix-kill.test.ts).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Job, JobStore } from '../../src/jobs.js';
import { saveRegistry } from '../../src/registry.js';
import { lockPath } from '../../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { rowWritten } from './decision-rows.js';
import { eventsOf, exists, mrText, until } from './gate.js';
import { call, codexScript, type Env, fakeCodex, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, type Served, stop, waitFor } from './harness.js';

export const TIMEOUT = { timeout: 240_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
export const PARALLEL = { concurrency: 4 };
export const T = 'E-1';
const TITLE = 'Greet the reader';
export const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
export const FINDING = { output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' }], accepted_sensitive: [] } };
export const turn = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\n` }, text: `Report of ${name}` });
// A change over the size a quick fix may have.
export const LARGE = { write: { 'README.md': Array.from({ length: 40 }, (_, line) => `line ${line} for the reader\n`).join('') }, text: 'Report of large' };
export const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };

export type Finished = 'ready_for_human_review' | 'handed_over';
export const READY = 'ready_for_human_review';
export interface World { env: Env; repo: string; jobs: JobStore; dir: string; served: Served }
export interface Options {
  // The turns and reviews after the first delivery's own.
  turns?: unknown[];
  reviews?: unknown[];
  // The first delivery's reviews, in place of one clean one.
  first?: unknown[];
  extra?: Record<string, string>;
  command?: string;
  scope?: string;
  origin?: boolean;
  gates?: unknown[];
  lastReview?: boolean;
  // The first delivery's turns, each an iteration but the last (the MR text), in place of one.
  delivery?: unknown[];
  // The workspace's settings file, saved before the job starts.
  overlay?: string;
}

// A job of workspace app brought to its first finished state by a workflow claim, its runner ended.
export async function finished(name: string, state: Finished, options: Options = {}): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_HANDOFF: state === 'handed_over' ? 'checkout' : 'off', ...(options.gates === undefined ? {} : { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex }), ...options.extra });
  const engines = join(env.state, 'workspace-engines');
  await mkdir(engines, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  const repo = await newRepo(env, `${name}-repo`, options.origin === true);
  const skill = join(env.home, 'team-review');
  if (options.lastReview === true) {
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: options.command ?? 'echo all tests passed', ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  if (options.overlay !== undefined) {
    await mkdir(join(env.config, 'workflows'), { recursive: true });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay);
  }
  await putTask(env, repo, T, TITLE, `main\nscope: [${options.scope ?? 'README.md'}]`);
  const delivery = options.delivery ?? [turn('reader'), PREPARED];
  await script(env, [...delivery, ...(options.turns ?? [turn('fix'), PREPARED])]);
  await reviewScript(env, [...(options.first ?? [CLEAN]), ...(options.reviews ?? [])]);
  if (options.gates !== undefined) {
    await codexScript(env, options.gates);
  }
  const jobs = new JobStore(env.state);
  const w: World = { env, repo, jobs, dir: jobs.dir('app', T), served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await reach(w, state, delivery.length - 1);
    assert.equal((await jobOf(w)).engine, 'workflow');
  } catch (error) {
    await stop(w.served);
    throw error;
  }
  return w;
}

export const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
export const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
export const runnerGone = (w: World): Promise<void> => until('the runner to end', async () => !(await exists(lockPath(w.dir))));
export const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
export const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
export async function reach(w: World, state: Finished, iteration: number): Promise<void> {
  await waitFor(w.served, T, state, iteration);
  await runnerGone(w);
}
type Told = Awaited<ReturnType<typeof runCli>>;
export const sf = async (w: World, ...words: string[]): Promise<void> => {
  const said = await runCli(w.env, words);
  assert.equal(said.code, 0, said.stdout + said.stderr);
};
export const quickfix = (w: World, message = 'Greet the user.'): Promise<Told> => runCli(w.env, ['quickfix', 'app', T, message]);
export async function asked(w: World, message?: string): Promise<void> {
  const said = await quickfix(w, message);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  assert.match(said.stdout, /^state: working$/m);
}
// sf serve stopped, and started again with these variables beside the job's own.
export async function restart(w: World, extra: Record<string, string> = {}): Promise<void> {
  await stop(w.served);
  w.env.extra = { ...w.env.extra, ...extra };
  w.served = await serve(w.env);
}
// The variables that make a writer of the runner fail once (support/fault.ts), its first skip calls passed.
export const failing = async (writer: string, skip = 0): Promise<Record<string, string>> => ({
  NODE_OPTIONS: `--import=${new URL('./fault.js', import.meta.url).href}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_SKIP: String(skip), SF_TEST_FAULT_MARK: join(await mkdtemp(join(tmpdir(), 'sf-fault-')), 'fired'),
});
// Those that kill a process right after a writer of its completed, once, its first skip calls passed, and whether it did.
export async function killedAfter(writer: string, skip: number): Promise<{ extra: Record<string, string>; fired: () => Promise<boolean> }> {
  const extra: Record<string, string> = { ...await failing(writer, skip), SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill' };
  return { extra, fired: async () => (await readFile(extra.SF_TEST_FAULT_MARK!, 'utf8').catch(() => '')).split('\n').some((line) => /^\d+$/.test(line)) };
}
export async function within(w: World, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await stop(w.served);
  }
}

export const reviewed = async (w: World): Promise<number> => (await reviewLog(w.env)).length;
export const unpinned = async (w: World): Promise<void> => assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [undefined, undefined], 'no pin');

// The quick fix's events, in order, and those of one asked for in iteration n and judged small in n + 1.
export const quickEvents = async (w: World): Promise<Array<Record<string, unknown>>> => (await eventsOf(w.env, T)).filter((event) => event.type === 'quick_fix').map(({ ts: _ts, type: _type, continuation: _continuation, effect: _effect, ...rest }) => rest);
export const actions = async (w: World): Promise<unknown[]> => (await quickEvents(w)).map((event) => event.action);
export const small = (iteration: number, from: Finished = READY, files = 1, lines = 2): Array<Record<string, unknown>> => [{ iteration, action: 'asked', from }, { iteration: iteration + 1, action: 'quick', files, lines }];

// Every quick fix asked so far carried out once: its continuation finalized with every effect done, its
// request retired, its prompt sent (prompts times), and no event of an ordinary message.
export async function assertAskedOnce(w: World, count = 1, prompts = 1): Promise<void> {
  const says = Object.values((await checkpointOf(w)).continuations ?? {}).filter((record) => record.action === 'say');
  assert.deepEqual(says.map((record) => [typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)]), Array(count).fill(['string', []]), JSON.stringify(says));
  const events = await eventsOf(w.env, T);
  assert.deepEqual(says.map(({ input }) => events.filter((event) => typeof event.prompt === 'string' && String(event.say).startsWith(`say: ${input!.request_id} `)).length), Array(count).fill(prompts), 'the prompts of each');
  assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, 0);
  assert.deepEqual((await readdir(join(w.dir, 'queue'))).sort(), says.map((record) => `.said-${record.input!.request_id}.json`).sort());
}

// The job's logs, its checkpoint and its queue, byte for byte.
export async function logsOf(w: World): Promise<string[]> {
  await rowWritten(w.dir);
  return [...await Promise.all(['events.jsonl', 'decisions.jsonl', CHECKPOINT_FILE].map((name) => readFile(join(w.dir, name), 'utf8'))), ...await readdir(join(w.dir, 'queue'))];
}
