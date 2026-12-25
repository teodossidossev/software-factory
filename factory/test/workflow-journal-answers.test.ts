// The user's answers to a workflow decision on the real runner (sf serve, sf run, the fake Claude), each
// beside the direct command it stands for, at the same proved stock stop: Accept at the Fix round
// limit, Skip and Simplify at the simplification's offer, Retry after a test command that could not
// run. The workspace's overlay binds the stop's category for the answer and is absent for the direct
// command: both take the same stock command edge, with the same effects, on a run never pinned to
// classic. A real round at the limit asks for Stop alone (the edge's counted cap), so the answered
// Accept's request is staged on that stopped job by the factory's own requestHold (limitRequested). Then each answer's runner SIGKILLed (test/support/fault.ts's kill mode) between the
// answer's consumption and its command, and a Retry's at its command's own checkpoint writes: sf
// serve's restart carries the answer out once, with nothing answered again; a second start adds nothing.
// A Skip cut so whose budget is spent since, with no request bound for it: the restart publishes the
// native budget stop and leaves the answer unfinished.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { requestHold } from '../src/execution/workflow-decisions.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { type Job, JobStore } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { call, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop } from './support/harness.js';

const TIMEOUT = { timeout: 120_000 };
// Cases that share nothing (each its own environment, repository and marker), three at a time.
const PARALLEL = { concurrency: 3 };
type Env = Awaited<ReturnType<typeof newEnv>>;
type Served = Awaited<ReturnType<typeof serve>>;

// The workspace overlay: classic, with the categories of the three stops bound in human mode.
const OVERLAY = [
  'schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
  '    caps: { category_handler: cap_reached, mode: human, rule_version: v1, actions: { stop: stop, accept: accept } }',
  '    offers: { category_handler: simplify_offered, mode: human, rule_version: v1, actions: { skip: skip, simplify: simplify } }',
  '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }', '',
].join('\n');

const MR_TEXT = [
  'feat(K-1): Greet the reader', '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
const PREPARED = { write: { '.software-factory/K-1.mr.md': MR_TEXT }, text: 'prepared' };
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const fix = (problem: string): unknown => ({ output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem, expected: 'Check the reader first.', severity: 'blocker' }], accepted_sensitive: [] } });
const FIX = fix('It greets anyone.');
const SUGGESTED = { output: { summary: 'One guard too many.', suggestions: [{ path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] }] } };
const FIRST = { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' };
const FIXED = { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' };
// The Fix round limit's rounds: the first review and three more, each with another finding and none open fewer than before, and the Fixes between them.
const ROUNDS = [1, 2, 3, 4];
const LIMIT_REVIEWS = ROUNDS.map((round) => fix(`It greets reader ${round} unchecked.`));
const LIMIT_TURNS = [FIRST, ...ROUNDS.slice(1).map((round) => ({ write: { 'README.md': `hello reader ${round}\n` }, text: `| R${round - 1} | fixed | Checked now. |` })), PREPARED];

// One stock answer: its stop, the direct command that answers it, and what both come to: the edge, its
// destination, the first state change, the state the job settles in and the one effect it leaves.
interface Answer {
  action: 'accept' | 'skip' | 'simplify' | 'retry';
  code: string;
  command: 'accept' | 'simplify' | 'retry';
  testCommand: string;
  env: Record<string, string>;
  // The bound stop's request staged again as the Fix round limit's own (limitRequested).
  restaged?: true;
  // Claimed on the workflow engine, so its limits are its own: the limit's request needs one the claim froze.
  claimed?: true;
  turns: unknown[];
  reviews: unknown[];
  edge: string;
  to: string;
  state: 'preparing_mr' | 'working';
  // The events of the answer's own effect, each carrying the command's key; none for a Retry, whose effect is its state change.
  effect: (event: Record<string, unknown>) => boolean;
  effects: number;
  done: (job: Job) => boolean;
}
const ready = (job: Job): boolean => job.state === 'ready_for_human_review';
const ANSWERS: Answer[] = [
  {
    action: 'accept', code: 'iteration_limit', command: 'accept', testCommand: 'echo all tests passed', env: { SF_MAX_ITERATIONS: '3' }, restaged: true, claimed: true, turns: LIMIT_TURNS, reviews: LIMIT_REVIEWS,
    edge: 'accept_iteration_limit', to: 'mr_prep', state: 'preparing_mr', effect: (event) => event.type === 'gate_overridden', effects: 1, done: ready,
  },
  {
    action: 'skip', code: 'simplify_offered', command: 'accept', testCommand: 'echo all tests passed', env: { SF_SIMPLIFY: 'on' }, turns: [FIRST, FIXED, PREPARED], reviews: [FIX, CLEAN, SUGGESTED],
    edge: 'skip_simplify', to: 'mr_prep', state: 'preparing_mr', effect: (event) => event.type === 'simplify_chosen' && event.choice === 'skip', effects: 1, done: ready,
  },
  {
    action: 'simplify', code: 'simplify_offered', command: 'simplify', testCommand: 'echo all tests passed', env: { SF_SIMPLIFY: 'on' }, turns: [FIRST, FIXED, { write: { 'guard.txt': 'guard\n' }, text: 'Simplified.' }, PREPARED], reviews: [FIX, CLEAN, SUGGESTED, CLEAN],
    edge: 'apply_simplify', to: 'fix', state: 'working', effect: (event) => event.type === 'simplify_chosen' && event.choice === 'simplify', effects: 1, done: ready,
  },
  {
    // The test command never runs: MR preparation goes again and stops there again, at its second attempt.
    action: 'retry', code: 'tests_unavailable', command: 'retry', testCommand: 'exit 127', env: {}, turns: [FIRST, PREPARED], reviews: [CLEAN],
    edge: 'retry_tests_unavailable', to: 'mr_prep', state: 'preparing_mr', effect: () => false, effects: 0, done: (job) => job.state === 'needs_human' && job.mr_attempts === 2,
  },
];

const checkpointOf = async (jobs: JobStore): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const eventsOf = async (jobs: JobStore): Promise<Array<Record<string, unknown>>> =>
  (await readFile(jobs.eventsPath('app', 'K-1'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
// The job's records a pickup may add to: its events, its decision rows, and its checkpoint's continuations and answers.
async function records(jobs: JobStore): Promise<unknown[]> {
  const { continuations, decision_requests, decisions } = await checkpointOf(jobs);
  return [await readFile(jobs.eventsPath('app', 'K-1'), 'utf8'), await readFile(join(jobs.dir('app', 'K-1'), 'decisions.jsonl'), 'utf8'), continuations, decision_requests, decisions];
}

// Waits (polling) until check holds; fails after 60 s with what it last saw.
async function eventually(what: string, check: () => Promise<boolean>, seen: () => Promise<unknown>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}: ${JSON.stringify(await seen())}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const settled = (jobs: JobStore, what: string, done: (job: Job) => boolean): Promise<void> => {
  const read = (): Promise<Job | undefined> => jobs.read('app', 'K-1');
  return eventually(what, async () => ((job) => job !== undefined && done(job))(await read()), async () => {
    const [job, checkpoint] = [await read(), await checkpointOf(jobs).catch(() => undefined)];
    return [job?.state, job?.error, job?.workflow_superseded, checkpoint?.superseded, checkpoint?.position, Object.keys(checkpoint?.continuations ?? {})];
  });
};

// The fault preload in kill mode for the sf processes of a run, and its marker.
async function killedAfter(writer: string): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const preload = new URL('./support/fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill' } };
}

// The workflow's ports over the environment's job store, for a change made here while no process of the job runs.
function portsOf(env: Env): WorkflowPorts {
  const core = new Core({ stateDir: env.state } as Config, () => Promise.reject(new Error('no workspace is resolved here')), () => undefined, '', {});
  return { store: core, locks: core, settings: { config: core.config, engine: () => 'workflow' } };
}

// The job's runner lock, taken once its runner ended on its own after sf serve did (its journals finalized).
async function runnerEnded(jobs: JobStore): Promise<HeldLock> {
  let held: HeldLock | undefined;
  await eventually('the runner ended', async () => {
    const taken = await tryLock(lockPath(jobs.dir('app', 'K-1')));
    held = 'held' in taken ? taken.held : undefined;
    return held !== undefined;
  }, async () => (await jobs.read('app', 'K-1'))?.state);
  return held!;
}

// The job at review_fix's reached cap, held for the Fix round limit's own request instead (no process
// of the job running). The review stops there as the edge's counted cap, whose request offers Stop
// alone; the limit's request, which offers Accept, is the one the factory's requestHold makes of this
// stopped job: its frozen limit, its rounds without progress with the last one counted, its open
// findings and its round's proved results. The stop's code, message and position stay the job's own.
async function limitRequested(env: Env, jobs: JobStore): Promise<void> {
  const ports = portsOf(env);
  const held = await runnerEnded(jobs);
  try {
    const job = { ...(await jobs.read('app', 'K-1'))!, stalled_fixes: ROUNDS.length - 1 };
    const [counted] = Object.values((await checkpointOf(jobs)).decision_requests!);
    assert.deepEqual([counted!.request.cause.kind === 'cap' && counted!.request.cause.code, counted!.request.offers.map((offer) => offer.action)], ['edge_cap', ['stop']]);
    await (await checkpointStore(ports, job)).amend((next) => ((next.decision_requests = {}), true));
    const error = await requestHold(ports, job, { code: counted!.request.stop_code, message: counted!.request.stop_message ?? '' });
    await jobs.write({ ...job, error });
  } finally {
    await held.release();
  }
  const [limit] = Object.values((await checkpointOf(jobs)).decision_requests!);
  assert.deepEqual([limit!.request.cause, limit!.request.offers.map((offer) => offer.action)], [{ kind: 'cap', code: 'iteration_limit', limit: 3, used: 3, waived_ids: ['R4'] }, ['stop', 'accept']]);
}

// The simplification offer's category alone bound, under a calibrated budget: a budget stop has no request, so the native one stands.
const CAPPED = ['schema_version: 1', 'extends: classic', 'limits: { calibrated_budget: true }', 'bindings:', '  decisions:', ...OVERLAY.split('\n').filter((line) => line.startsWith('    offers:')), ''].join('\n');

const ago = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();
// The workspace switched to the workflow engine: its claims freeze the job's limits and its budget.
async function switched(env: Env): Promise<void> {
  const engines = join(env.state, 'workspace-engines');
  await mkdir(engines, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: ago(7), actor: 'user', via: 'cli', canaries: [`C-1@${ago(9)}`, `C-2@${ago(9)}`] }];
  await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
}

// The budget calibrated: five landed 3-point runs of 1 USD each and the Task at 3 points, so its claim freezes a Claude stop at 3 USD.
async function calibrated(env: Env, repo: string): Promise<void> {
  const jobs = new JobStore(env.state);
  await switched(env);
  for (const ticket of ['H-1', 'H-2', 'H-3', 'H-4', 'H-5']) {
    const [started, landed] = [ago(6), ago(1)];
    await mkdir(jobs.dir('app', ticket), { recursive: true });
    await writeFile(join(jobs.dir('app', ticket), 'job.json'), JSON.stringify({
      workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
      mr_attempts: 0, mr_conflict_turn: false, state: 'pushed', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: started, updated_at: landed, mr: null, points: 3,
    }));
    await jobs.writeIteration('app', ticket, {
      report: 'Report.', patch: Buffer.from(''),
      meta: { iteration: 1, started_at: started, ended_at: started, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: 1, cost_usd_total: null, duration_ms: null },
    });
    await jobs.appendEvent('app', ticket, { ts: landed, iteration: 1, type: 'merged_on_target', commit: null, target: 'main' });
  }
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'K-1', '---\nticket: K-1\ntitle: Greet the reader\nbase: main\npoints: 3\n---\n\n# K-1: Greet the reader\n\nChange the README.\n', jobs);
}

// A job of the real flow at the answer's stop: bound (the overlay), held for a decision, its request's
// ID given; else at the native stop. capped: bound by CAPPED, its budget calibrated. served: sf serve, running.
async function atStop(name: string, answer: Answer, bound: boolean, extra: Record<string, string> = {}, capped = false): Promise<{ env: Env; jobs: JobStore; served: Served; request: string }> {
  const env = await newEnv(name, { SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', ...answer.env, ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: answer.testCommand } } }, env.config);
  if (bound) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), capped ? CAPPED : OVERLAY);
  }
  await putTask(env, repo, 'K-1', 'Greet the reader');
  await (capped ? calibrated(env, repo) : answer.claimed ? switched(env) : undefined);
  await script(env, answer.turns);
  await reviewScript(env, answer.reviews);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
    await settled(jobs, `the stop ${answer.code}`, (job) => job.state === 'needs_human' && job.error?.code === (bound ? 'decision_requested' : answer.code));
  } catch (error) {
    await stop(served);
    throw error;
  }
  if (bound && answer.restaged) {
    await stop(served);
    await limitRequested(env, jobs);
    served = await serve(env);
  }
  const requests = Object.values((await checkpointOf(jobs)).decision_requests ?? {});
  assert.deepEqual(requests.map((each) => each.request.stop_code), bound ? [answer.code] : []);
  return { env, jobs, served, request: requests[0]?.request.id ?? '' };
}
const resolveArgs = (answer: Answer, request: string): string[] => ['decision', 'resolve', 'app', 'K-1', request, 'none', answer.action, 'none', 'By hand.'];

// The one stock command continuation of the job: its key and its record.
async function commandOf(jobs: JobStore): Promise<[string, Extract<ContinuationRecord, { route: 'workflow' }>]> {
  const found = Object.entries((await checkpointOf(jobs)).continuations ?? {}).filter(([key]) => key.startsWith('command:'));
  assert.equal(found.length, 1, JSON.stringify(found));
  const [key, record] = found[0]!;
  assert.ok(record.route === 'workflow');
  return [key, record];
}

// What a command came to, by its records, in the form a direct command's and an answer's compare in:
// the edge's decision, the journal's effects in order, each done, the state changes from the stop on,
// the answer's own events, the counters, and both pin fields.
async function outcome(jobs: JobStore, answer: Answer): Promise<Record<string, unknown>> {
  const [key, record] = await commandOf(jobs);
  const checkpoint = await checkpointOf(jobs);
  const job = (await jobs.read('app', 'K-1'))!;
  const events = await eventsOf(jobs);
  const decision = record.decision;
  const states = events.map((event) => event.state as { from: string; to: string } | undefined).filter((state) => state !== undefined);
  return {
    decision: { kind: decision.kind, to: 'to' in decision ? decision.to : undefined, rule: 'rule' in decision ? decision.rule : undefined, charged: [decision.iterationDelta, decision.incrementEdgeIndex] },
    effects: record.intent!.effects.map((effect) => [effect.kind, effect.selector, effect.done]),
    carriedOut: [record.action, typeof record.continued_at, record.original_stop.code, key === `command:${answer.command}:${decision.source.attempt}`],
    states: states.slice(states.findIndex((state) => state.from === 'needs_human')).map((state) => `${state.from}>${state.to}`),
    own: events.filter(answer.effect).map((event) => event.continuation === key),
    counters: checkpoint.counters, attempts: [job.iteration, job.mr_attempts], state: job.state,
    pins: ['workflow_superseded' in job, 'superseded' in checkpoint],
  };
}
// The table's own words for that outcome: the edge and its next state, no counter charged, one logical effect, no pin.
function expected(answer: Answer, got: Record<string, unknown>): void {
  const { decision, states, own, pins, carriedOut } = got as { decision: { to: string; rule: { edgeId: string }; charged: unknown[] }; states: string[]; own: boolean[]; pins: boolean[]; carriedOut: unknown[] };
  assert.deepEqual([decision.rule.edgeId, decision.to, decision.charged, states[0]], [answer.edge, answer.to, [0, undefined], `needs_human>${answer.state}`]);
  assert.equal(states.filter((state) => state.startsWith('needs_human>')).length, 1, states.join(' '));
  assert.deepEqual([own, pins, carriedOut], [Array.from({ length: answer.effects }, () => true), [false, false], [answer.action, 'string', answer.code, true]]);
}
// The answer as recorded once by the user, carried out with its journal, which holds the restored stop alone.
async function answeredOnce(jobs: JobStore, request: string, answer: Answer): Promise<void> {
  const checkpoint = await checkpointOf(jobs);
  const entry = checkpoint.decision_requests![request]!;
  assert.deepEqual([entry.resolutions.map((each) => [each.id, each.actor, each.action]), entry.continued], [[[entry.consumed, 'user', answer.action]], true]);
  const own = Object.entries(checkpoint.continuations!).filter(([key]) => key.startsWith('decision:'));
  assert.deepEqual(own.map(([key, record]) => [key, record.route, typeof record.continued_at, record.intent!.effects.map((effect) => `${effect.kind}:${effect.selector}:${effect.done}`)]),
    [[`decision:${entry.consumed}`, 'classic', 'string', ['job_write:restore_stop:true']]]);
}
const carriedOut = (jobs: JobStore, request: string): Promise<void> => {
  const open = async (): Promise<unknown[]> => Object.entries((await checkpointOf(jobs)).continuations ?? {}).filter(([, record]) => record.continued_at === null).map(([key]) => key);
  return eventually('the answer carried out', async () => (await checkpointOf(jobs)).decision_requests?.[request]?.continued === true && (await open()).length === 0, open);
};

describe('a user\'s answer beside its direct command', PARALLEL, () => ANSWERS.forEach((answer) => {
  test(`the user's ${answer.action} at ${answer.code} takes the stock edge ${answer.edge} as sf ${answer.command} does: the same decision, state changes, effects and counters, never pinned`, TIMEOUT, async () => {
    const run = async (bound: boolean): Promise<Record<string, unknown>> => {
      const { env, jobs, served, request } = await atStop(`answer-${answer.action}-${bound ? 'decision' : 'direct'}`, answer, bound);
      try {
        const replied = await runCli(env, bound ? resolveArgs(answer, request) : [answer.command, 'app', 'K-1']);
        assert.equal(replied.code, 0, replied.stdout + replied.stderr);
        await settled(jobs, `the outcome of ${answer.action}`, answer.done);
        await (bound ? carriedOut(jobs, request) : undefined);
      } finally {
        await stop(served);
      }
      await (bound ? answeredOnce(jobs, request, answer) : undefined);
      return outcome(jobs, answer);
    };
    const [direct, decided] = [await run(false), await run(true)];
    expected(answer, direct);
    assert.deepEqual(decided, direct);
  });
}));

// Each answer cut right after its consumption (intent:decision: nothing of its command staged, the
// native command not run), and the Retry cut once its command's continuation was staged (intent:retry)
// and once its decision was applied (apply:retry), with sf serve's own pickup putting the hold back.
const CUTS: Array<[Answer, string]> = [...ANSWERS.map((answer): [Answer, string] => [answer, 'intent:decision']), ...['intent:retry', 'apply:retry'].map((writer): [Answer, string] => [ANSWERS[3]!, writer])];
describe('a user\'s answer, its runner killed', PARALLEL, () => CUTS.forEach(([answer, writer]) => {
  test(`the user's ${answer.action} at ${answer.code} whose runner is SIGKILLed right after ${writer}: sf serve's restart carries it out once by ${answer.edge}, as the user's, never pinned; a second pickup adds nothing`, TIMEOUT, async () => {
    const { extra, mark } = await killedAfter(writer);
    const { env, jobs, served, request } = await atStop(`answer-cut-${answer.action}-${writer.replace(':', '-')}`, answer, true, extra);
    try {
      const cut = await runCli(env, resolveArgs(answer, request));
      assert.ok(await stat(mark).then(() => true, () => false), `the runner was killed: ${cut.stdout}${cut.stderr}`);
    } finally {
      await stop(served);
    }
    const left = await checkpointOf(jobs);
    assert.deepEqual([left.decision_requests![request]!.consumed !== null, left.decision_requests![request]!.continued, Object.keys(left.continuations!).filter((key) => key.startsWith('command:')).length],
      [true, false, writer === 'intent:decision' ? 0 : 1]);
    const restarted = await serve(env);
    try {
      await settled(jobs, `the outcome of ${answer.action}`, answer.done);
      await carriedOut(jobs, request);
    } finally {
      await stop(restarted);
    }
    await answeredOnce(jobs, request, answer);
    expected(answer, await outcome(jobs, answer));
    const before = await records(jobs);
    const again = await serve(env);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    } finally {
      await stop(again);
    }
    assert.deepEqual(await records(jobs), before, 'a second pickup adds nothing, decision rows included');
  });
}));

// A Skip cut after its consumption and once its command's decision was applied, its budget spent before the restart, cap_reached unbound (CAPPED).
describe('a user\'s answer, its runner killed and the budget spent', PARALLEL, () => ['intent:decision', 'apply:accept'].forEach((writer) => {
  test(`the user's skip whose runner is SIGKILLed right after ${writer}, the cost cap reached since and cap_reached unbound: sf serve's restart publishes the native budget stop, runs nothing and leaves the answer unfinished, its runner's own finalization included; a second start adds nothing`, TIMEOUT, async () => {
    const answer = ANSWERS[1]!;
    const { extra, mark } = await killedAfter(writer);
    const { env, jobs, served, request } = await atStop(`answer-spent-${writer.replace(':', '-')}`, answer, true, extra, true);
    try {
      const cut = await runCli(env, resolveArgs(answer, request));
      assert.ok(await stat(mark).then(() => true, () => false), `the runner was killed: ${cut.stdout}${cut.stderr}`);
    } finally {
      await stop(served);
    }
    const lock = await runnerEnded(jobs);
    try {
      await (await checkpointStore(portsOf(env), (await jobs.read('app', 'K-1'))!)).amend((next) => ((next.usage.claude_usd.total = 3.5), true));
    } finally {
      await lock.release();
    }
    const unfinished = async (): Promise<unknown[]> => {
      const [job, checkpoint] = [(await jobs.read('app', 'K-1'))!, await checkpointOf(jobs)];
      const entry = checkpoint.decision_requests![request]!;
      assert.deepEqual([job.state, job.error?.code, job.mr_attempts, 'workflow_superseded' in job, 'superseded' in checkpoint], ['needs_human', 'workflow_cost_cap', 0, false, false]);
      assert.deepEqual([entry.resolutions.map((each) => [each.id, each.actor]), entry.continued, Object.keys(checkpoint.decision_requests!)], [[[entry.consumed, 'user']], false, [request]]);
      assert.deepEqual(Object.entries(checkpoint.continuations!).map(([key, record]) => [key.split(':')[0], record.continued_at]), writer === 'apply:accept' ? [['decision', null], ['command', null]] : [['decision', null]]);
      return records(jobs);
    };
    const restarted = async (): Promise<unknown[]> => {
      const again = await serve(env);
      try {
        await settled(jobs, 'the native budget stop', (job) => job.error?.code === 'workflow_cost_cap');
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      } finally {
        await stop(again);
      }
      await (await runnerEnded(jobs)).release();
      return unfinished();
    };
    const first = await restarted();
    assert.deepEqual(await restarted(), first, 'a second start adds nothing, decision rows included');
  });
}));
