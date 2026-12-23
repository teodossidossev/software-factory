// Consumed workflow decisions whose real runner (sf run, started by sf serve) is SIGKILLed right after
// one write of their journaled continuation (test/support/fault.ts's kill mode): a Stop (Core's
// Abort), a classic-route Skip (the stock command edge's continuation, its native command the adapter) and a settlement of two disputed
// entries (one ledger write, one settle event per entry, cut at each). The workspace's overlay binds
// the cap and dispute categories, so the real flow stages the decision request at its stop; the answer
// goes through sf decision resolve. sf serve's restart carries each on from its saved resolution, with
// nothing answered again, every write made once, the request and continuation finalized together; a
// second start adds nothing, decision rows included. Kept apart so each file stays within the test
// runner's time per file.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { call, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop } from './support/harness.js';

const TIMEOUT = { timeout: 120_000 };
type Env = Awaited<ReturnType<typeof newEnv>>;

// The workspace overlay: classic, with the cap and dispute categories bound in human mode.
const OVERLAY = [
  'schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
  '    caps: { category_handler: cap_reached, mode: human, rule_version: v1, actions: { stop: stop, accept: accept } }',
  '    disputes: { category_handler: reviewer_dispute, mode: human, rule_version: v1, actions: { settle_findings: settle_findings, rerun_review: rerun_review } }',
  '    offers: { category_handler: simplify_offered, mode: human, rule_version: v1, actions: { skip: skip, simplify: simplify } }', '',
].join('\n');

const MR_TEXT = [
  'feat(K-1): Greet the reader', '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
const PREPARED = { write: { '.software-factory/K-1.mr.md': MR_TEXT }, text: 'prepared' };
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const ITEM = (path: string): Record<string, string> => ({ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity: 'blocker' });

const checkpointOf = async (jobs: JobStore): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const eventsOf = async (jobs: JobStore): Promise<Array<Record<string, unknown>>> =>
  (await readFile(jobs.eventsPath('app', 'K-1'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
const logs = async (jobs: JobStore): Promise<string[]> => Promise.all([readFile(jobs.eventsPath('app', 'K-1'), 'utf8'), readFile(join(jobs.dir('app', 'K-1'), 'decisions.jsonl'), 'utf8').catch(() => '')]);
const moves = (events: Array<Record<string, unknown>>, from: string, to: string): number =>
  events.filter((event) => (event.state as { from?: string } | undefined)?.from === from && (event.state as { to?: string }).to === to).length;

// Waits (polling) until the job meets the condition; fails after 60 s with the job as it is.
async function settled(jobs: JobStore, done: (job: Job) => boolean): Promise<Job> {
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

// Waits (polling) until check holds; fails after 60 s naming what.
async function eventually(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// A job of the real flow held for a decision (decision_requested), the fault preload set in kill
// mode (skip: the first matching writes that pass); the request's ID.
async function heldForDecision(name: string, writer: string, skip: number, turns: unknown[], reviews: unknown[], extraEnv: Record<string, string> = {}):
  Promise<{ env: Env; jobs: JobStore; mark: string; request: string; served: Awaited<ReturnType<typeof serve>> }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const preload = new URL('./support/fault.js', import.meta.url).href;
  const env = await newEnv(name, {
    SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', ...extraEnv,
    NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill', SF_TEST_FAULT_SKIP: String(skip),
  });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), OVERLAY);
  await putTask(env, repo, 'K-1', 'Greet the reader');
  await script(env, turns);
  await reviewScript(env, reviews);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
  await settled(jobs, (job) => job.state === 'needs_human' && job.error?.code === 'decision_requested');
  const listed = await runCli(env, ['decision', 'list', 'app', 'K-1']);
  const request = /request ([0-9a-f]{64}) /.exec(listed.stdout)?.[1];
  assert.ok(request !== undefined, listed.stdout + listed.stderr);
  return { env, jobs, mark, request, served };
}

// The answer given once through sf decision resolve, the runner killed at the fault; sf serve
// restarted until the job meets done; the request and its continuation finalized, every effect of its
// journal done; a second start of sf serve changes none of the job's logs (events, decision rows).
async function resolvedAndPickedUp(env: Env, jobs: JobStore, served: Awaited<ReturnType<typeof serve>>, mark: string, request: string, answer: string[], done: (job: Job) => boolean): Promise<string> {
  try {
    const resolved = await runCli(env, ['decision', 'resolve', 'app', 'K-1', request, 'none', ...answer]);
    assert.ok(await stat(mark).then(() => true, () => false), `the runner was killed: ${resolved.stdout}${resolved.stderr}`);
  } finally {
    await stop(served);
  }
  const restarted = await serve(env);
  try {
    // The job where the decision leads, and the request carried out (its continuation finalized with it).
    await settled(jobs, done);
    await eventually('the request carried out', async () => (await checkpointOf(jobs).catch(() => undefined))?.decision_requests?.[request]?.continued === true);
  } finally {
    await stop(restarted);
  }
  const checkpoint = await checkpointOf(jobs);
  const entry = checkpoint.decision_requests![request]!;
  const key = `decision:${entry.consumed}`;
  assert.deepEqual([entry.continued, typeof checkpoint.continuations![key]!.continued_at, checkpoint.continuations![key]!.intent!.effects.filter((effect) => !effect.done)], [true, 'string', []], JSON.stringify(checkpoint.continuations![key]));
  const before = await logs(jobs);
  const again = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(jobs), before, 'a second pickup adds nothing, decision rows included');
  return key;
}

// At the Fix round limit: the review asks for the same fix twice, SF_MAX_ITERATIONS 1.
const AT_LIMIT = { turns: [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello you\n' }, text: '| R1 | fixed | Checked. |' }, PREPARED], reviews: [{ output: { verdict: 'fix', summary: 'Unchecked.', items: [ITEM('README.md')], accepted_sensitive: [] } }, { output: { verdict: 'fix', summary: 'Unchecked.', items: [ITEM('README.md')], accepted_sensitive: [] } }] };

for (const [index, writer] of ['intent:decision', 'record:job_write', 'write:aborted', 'final'].entries()) {
  test(`a Stop decision whose real runner is SIGKILLed right after ${writer}: sf serve's restart aborts the job once from the saved resolution; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, request, served } = await heldForDecision(`dec-stop-${index}`, writer, 0, AT_LIMIT.turns, AT_LIMIT.reviews, { SF_MAX_ITERATIONS: '1' });
    await resolvedAndPickedUp(env, jobs, served, mark, request, ['stop', 'none', 'Enough.'], (job) => job.state === 'aborted');
    assert.equal(moves(await eventsOf(jobs), 'needs_human', 'aborted'), 1);
  });
}

// The simplification's offer: implemented, fixed once, the pass offering one suggestion.
const OFFERED = {
  turns: [{ write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' }, { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' }, PREPARED],
  reviews: [{ output: { verdict: 'fix', summary: 'Unchecked.', items: [ITEM('README.md')], accepted_sensitive: [] } }, CLEAN,
    { output: { summary: 'One guard too many.', suggestions: [{ path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] }] } }],
};

for (const [index, writer] of ['record:job_write', 'effect:job_write', 'record:skip', 'record:launch'].entries()) {
  test(`a classic-route Skip decision whose real runner is SIGKILLed right after ${writer}: sf serve's restart takes the stock command edge once, never pinned, through MR preparation; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, request, served } = await heldForDecision(`dec-skip-${index}`, writer, 0, OFFERED.turns, OFFERED.reviews, { SF_SIMPLIFY: 'on' });
    const decision = await resolvedAndPickedUp(env, jobs, served, mark, request, ['skip', 'none', 'Not now.'], (job) => job.state === 'ready_for_human_review');
    const events = await eventsOf(jobs);
    assert.equal(moves(events, 'needs_human', 'preparing_mr'), 1);
    // The answer's stock command, from the attempt its request holds: the one continuation beside the answer's own, carried out.
    const checkpoint = await checkpointOf(jobs);
    const key = `command:accept:${checkpoint.decision_requests![request]!.request.origin.attempt}`;
    assert.deepEqual(Object.entries(checkpoint.continuations!).map(([each, record]) => [each, record.action, typeof record.continued_at]), [[decision, 'skip', 'string'], [key, 'skip', 'string']]);
    assert.deepEqual(events.filter((event) => event.type === 'simplify_chosen').map((event) => [event.choice, event.continuation]), [['skip', key]]);
    assert.deepEqual([(await jobs.read('app', 'K-1'))!.workflow_superseded, checkpoint.superseded], [undefined, undefined]);
  });
}

// Two entries escalated by the Implementer: a dispute; settled together (both risks accepted), the
// round runs again.
const ESCALATED = {
  turns: [{ write: { 'README.md': 'hello world\n', 'guard.txt': 'guard\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello reader\n' }, text: '## Fix 1 items\n| R1 | escalated | Which reader? |\n| R2 | escalated | Which guard? |' }, PREPARED],
  reviews: [{ output: { verdict: 'fix', summary: 'Unchecked.', items: [ITEM('README.md'), ITEM('guard.txt')], accepted_sensitive: [] } }, CLEAN],
};
const SETTLE = ['settle_findings', JSON.stringify([{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'accept_risk' }]), 'Both are rare.'];

for (const [index, [writer, skip]] of ([['intent:decision', 0],['ledger', 0], ['event:user_action', 0], ['event:user_action', 1], ['final', 0]] as const).entries()) {
  test(`a settlement decision whose real runner is SIGKILLed right after ${writer}${skip > 0 ? ' (the second settle event)' : ''}: sf serve's restart completes it once: one ledger write, one settle event per entry, the round again; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, request, served } = await heldForDecision(`dec-settle-${index}`, writer, skip, ESCALATED.turns, ESCALATED.reviews);
    const key = await resolvedAndPickedUp(env, jobs, served, mark, request, SETTLE, (job) => job.state === 'ready_for_human_review');
    assert.deepEqual((await jobs.readLedger('app', 'K-1')).map((entry) => `${entry.id}:${entry.status}`), ['R1:accepted_risk', 'R2:accepted_risk']);
    const settles = (await eventsOf(jobs)).filter((event) => event.type === 'user_action' && event.action === 'settle');
    assert.deepEqual(settles.map((event) => [event.id, event.continuation, event.effect]), [['R1', key, 'event:user_action/settle/R1'], ['R2', key, 'event:user_action/settle/R2']]);
  });
}
