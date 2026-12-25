// A workflow job whose runner is SIGKILLed right after one of its writes, for the journals' tests
// (workflow-journal-kill.test.ts, workflow-journal-guard.test.ts).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Job, JobStore } from '../../src/jobs.js';
import { saveRegistry } from '../../src/registry.js';
import { lockPath } from '../../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { call, fakeCodex, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop } from './harness.js';

export const TIMEOUT = { timeout: 120_000 };
// Cases that share nothing (each its own environment, repository and marker), three at a time.
export const PARALLEL = { concurrency: 3 };
export type Env = Awaited<ReturnType<typeof newEnv>>;

// The fault preload in kill mode for the sf processes of a run, and its marker; skip: the first
// matching writes that pass.
export async function killedAfter(writer: string, skip = 0): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const preload = new URL('./fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill', SF_TEST_FAULT_SKIP: String(skip) } };
}

// A workflow job of the real flow (sf serve, the fake Claude) stopped at the code: the workspace's
// settings, the Implementer's turns and the reviews given, the fault preload set.
export async function stoppedAt(name: string, writer: string, workspace: Record<string, unknown>, turns: unknown[], reviews: unknown[], code: string, extraEnv: Record<string, string> = {}, skip = 0, task?: (repo: string, env: Env) => Promise<void>, canary = false):
  Promise<Started> {
  const started = await startedWith(name, writer, workspace, turns, reviews, extraEnv, skip, task, canary);
  await settled(started.jobs, (job) => job.state === 'needs_human' && job.error?.code === code);
  return started;
}

interface Started { env: Env; jobs: JobStore; repo: string; mark: string; served: Awaited<ReturnType<typeof serve>> }
// stoppedAt's job, just started.
export async function startedWith(name: string, writer: string, workspace: Record<string, unknown>, turns: unknown[], reviews: unknown[], extraEnv: Record<string, string> = {}, skip = 0, task?: (repo: string, env: Env) => Promise<void>, canary = false): Promise<Started> {
  const { extra, mark } = await killedAfter(writer, skip);
  // canary: a recorded workflow claim (the production selector), which the guarded builtins and stops need.
  const env = await newEnv(name, { ...(canary ? {} : { SF_TEST_ENGINE: 'workflow' }), SF_REVIEW: 'on', ...extraEnv, ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, ...workspace } } }, env.config);
  await putTask(env, repo, 'K-1', 'Greet the reader');
  await task?.(repo, env);
  await script(env, turns);
  await reviewScript(env, reviews);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  await (canary ? runCli(env, ['start', 'app', 'K-1', '--workflow-canary']) : call(served, 'start', { workspace: 'app', ticket: 'K-1' }));
  return { env, jobs, repo, mark, served };
}

export const moves = (events: Array<Record<string, unknown>>, from: string, to: string): number =>
  events.filter((event) => (event.state as { from?: string } | undefined)?.from === from && (event.state as { to?: string }).to === to).length;

// Waits (polling) until check holds; fails after 60 s naming what.
export async function eventually(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Waits (polling) until the job meets the condition; fails after 60 s with the job as it is.
export async function settled(jobs: JobStore, done: (job: Job) => boolean): Promise<Job> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const job = await jobs.read('app', 'K-1');
    if (job !== undefined && done(job)) {
      return job;
    }
    assert.ok(Date.now() < deadline, `timed out: ${JSON.stringify({ state: job?.state, error: job?.error })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const checkpointOf = async (jobs: JobStore): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
export const eventsOf = async (jobs: JobStore): Promise<Array<Record<string, unknown>>> =>
  (await readFile(jobs.eventsPath('app', 'K-1'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
export const logs = async (jobs: JobStore): Promise<string[]> => Promise.all([readFile(jobs.eventsPath('app', 'K-1'), 'utf8'), readFile(join(jobs.dir('app', 'K-1'), 'decisions.jsonl'), 'utf8').catch(() => '')]);

// The continuation of the action, finalized with every effect of its journal done; its key.
export async function finalized(jobs: JobStore, action: string): Promise<string> {
  const found = Object.entries((await checkpointOf(jobs)).continuations ?? {}).find(([, record]) => record.action === action);
  assert.ok(found !== undefined && found[1].intent !== undefined, JSON.stringify((await checkpointOf(jobs)).continuations));
  assert.deepEqual([typeof found[1].continued_at, found[1].intent.effects.filter((effect) => !effect.done)], ['string', []], JSON.stringify(found[1]));
  return found[0];
}

// The command given once (undefined: none, the start's own run goes on to the fault), the runner killed
// at the fault (cuts: a sequence's, each later one in the pickup restarted after the one before;
// between: run once the runner is gone, before the pickup); sf serve restarted until the job meets
// done; then a second start of sf serve changes none of the job's logs.
export async function killedAndPickedUp(env: Env, jobs: JobStore, served: Awaited<ReturnType<typeof serve>>, mark: string, command: string[] | undefined, done: (job: Job) => boolean, cuts = 1, between?: () => Promise<void>): Promise<void> {
  const fired = async (): Promise<number> => (await readFile(mark, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '' && !line.startsWith('skip')).length;
  try {
    await (command === undefined ? eventually('the runner killed', async () => (await fired()) >= 1) : runCli(env, command));
    assert.ok((await stat(mark)).isFile(), 'the runner was killed');
  } finally {
    await stop(served);
  }
  await between?.();
  for (let cut = 2; cut <= cuts; cut += 1) {
    const recovering = await serve(env);
    try {
      await eventually(`the pickup's runner killed at cut ${cut}`, async () => (await fired()) >= cut);
    } finally {
      await stop(recovering);
    }
  }
  const restarted = await serve(env);
  try {
    await settled(jobs, done);
    // The runner writes the last rows after the state that ends the wait above.
    await eventually('its runner to end', async () => (await stat(lockPath(jobs.dir('app', 'K-1'))).catch(() => undefined)) === undefined);
  } finally {
    await stop(restarted);
  }
  const before = await logs(jobs);
  const again = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(jobs), before, 'a second pickup adds nothing');
}

export const MR_TEXT = [
  'feat(K-1): Greet the reader', '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
export const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };

export const FIX_ITEM = { path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' };
export const FIX = { output: { verdict: 'fix', summary: 'Unchecked.', items: [FIX_ITEM], accepted_sensitive: [] } };
export const PREPARED = { write: { '.software-factory/K-1.mr.md': MR_TEXT }, text: 'prepared' };

// The fake Codex is made by the harness's before hook: read when a test runs.
export const gated = (): Record<string, string> => ({ SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
