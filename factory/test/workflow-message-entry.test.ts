// A message at a stop that no Say edge of the workflow takes (src/execution/workflow-command.ts),
// through the real sf serve, runner and CLI with the fake Claude and Codex: the run stays on its frozen
// workflow and enters an Implementer step in a new attempt, what the stop left running is interrupted,
// what was completed stays, and the change goes through review and preparation again. A message to a
// working job (src/execution/working-messages.ts): told in the turn that runs, also after a killed runner
// or a Pause, or as a turn of its own, also after its sandbox refused it. The stops with a
// route of their own beside it, the refusals before anything is staged, a message whose turn fails or
// parks before it answers (a declared edge's park too), and the runner killed
// (test/support/fault.ts's kill mode) at each cut of the message's delivery, which sf serve's start
// picks up alone. A failed first turn and a failed Fix turn are in budget-failure-stops.test.ts.
import assert from 'node:assert/strict';
import { appendFile, link, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { scratchKey, scratchRoot } from '../src/agent-scratch.js';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { entryStep } from '../src/execution/workflow-command.js';
import { applyContinuation } from '../src/execution/workflow-continuations.js';
import { WorkflowRecovery } from '../src/execution/workflow-dispatch-recovery.js';
import { pinClassic } from '../src/execution/workflow-pin.js';
import { type Job, JobStore } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { saveRegistry } from '../src/registry.js';
import { enqueue, lockPath, takeRequest } from '../src/runner.js';
import { checkpointRedactor, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { type AttemptRecord, CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { isCommandEdge } from '../src/workflow-evaluator.js';
import { place } from '../src/workflow-graph.js';
import { isGroup, type Step } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { eventsOf, exists, gateEnv, iterationDir, mrText, until } from './support/gate.js';
import { call, codexLog, codexScript, type Env, FAKE, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, stop, temp, waitFor } from './support/harness.js';

const TIMEOUT = { timeout: 180_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
const PARALLEL = { concurrency: 4 };
const T = 'E-1';
const TITLE = 'Greet the reader';
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const FAILED = { subtype: 'error_during_execution', errors: ['It broke.'] };
// A turn or a review whose provider refuses the sign-in (signInClaude): the turn before it answered its
// prompt, or, LATE, after a tool call of its own.
const SIGN_IN_TURN = { loginExpired: {} };
const LATE_SIGN_IN_TURN = { loginExpired: {}, calls: [{ tool: 'Read', input: { file_path: 'README.md' } }] };
// A turn the usage limit ends before it answers (signInClaude leaves its answer out).
const NO_ANSWER = 'This text is never sent.';
const UNANSWERED_LIMIT_TURN = { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"], text: NO_ANSWER };
const SIGN_IN_REVIEW = { subtype: 'error_during_execution', errors: ['The sign-in failed.'] };
const SIGN_IN = 'workflow_auth_refresh_required';
const FIRST = { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' };
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
// A turn that tells it started (<name>.started) and waits for the test (<name>.go), then changes the README.
const held = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\n` }, text: `Report of ${name}`, startFile: `${name}.started`, waitFile: `${name}.go` });

interface World { env: Env; jobs: JobStore; dir: string; served: Served; repo: string }
interface Options { turns: unknown[]; reviews?: unknown[]; gates?: unknown[]; extra?: Record<string, string>; testEngine?: boolean; origin?: boolean }

// A job of workspace app started and stopped at the code.
async function stoppedAt(name: string, code: string, options: Options): Promise<World> {
  return startedJob(name, options, async (world) => {
    const stopped = await waitFor(world.served, T, 'needs_human');
    assert.equal((stopped.error as { code: string }).code, code, JSON.stringify(stopped.error));
    await runnerGone(world);
  });
}

// A job of workspace app at work, a command of its first turn (startFile first.started) running.
async function workingOn(name: string, turns: unknown[]): Promise<World> {
  return startedJob(name, { turns, reviews: [CLEAN] }, async (world) => {
    await started(world, 'first');
    await until('the command to run', async () => (await readFile(world.jobs.eventsPath('app', T), 'utf8')).includes('"type":"tool_use"'));
  });
}

// A job of workspace app at work on the Fix of one finding: its turn (fix added to its script) said the
// Report, FIX_ANSWERS, and its result waits for one message; then resumed runs, and MR preparation.
const FIX_ANSWERS = '| R1 | fixed | The reader is checked now. |';
async function fixReported(name: string, fix: Record<string, unknown>, resumed: Record<string, unknown>): Promise<World> {
  const finding = { output: { verdict: 'fix', summary: 'One finding.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' }], accepted_sensitive: [] } };
  const turns = [FIRST, { write: { 'README.md': 'hello checked reader\n' }, text: FIX_ANSWERS, messagesBeforeResult: 1, ...fix }, resumed, PREPARED];
  return startedJob(name, { turns, reviews: [finding, CLEAN] }, async (world) => {
    await until('the Report of the Fix', async () => (await readFile(world.jobs.eventsPath('app', T), 'utf8')).includes('"text":"| R1 | fixed'));
  });
}

// The iteration published after fixReported's job was resumed has the Fix turn's answers after the newer text, and they settled the finding.
async function assertFixPublished(w: World): Promise<void> {
  const report = await readFile(join(iterationDir(w.env, T, 2), 'report.md'), 'utf8');
  assert.ok(report.startsWith(`The reader is named.\n\n${FIX_ANSWERS}\n\n`), report);
  assert.deepEqual((await w.jobs.readLedger('app', T)).map((entry) => [entry.id, entry.status]), [['R1', 'fixed']]);
}

// A job of workspace app started, up to what reached waits for. Its claim is on the workflow engine
// (job.engine, whose agent turns are guarded launches), or, with testEngine, SF_TEST_ENGINE selects the
// engine of a job claimed on classic. gates: the Codex gate on, with its runs. origin: the repository has one.
async function startedJob(name: string, options: Options, reached: (world: World) => Promise<void>): Promise<World> {
  const env = await newEnv(name, {
    SF_REVIEW: 'on', ...(options.gates === undefined ? {} : gateEnv()), SF_CLAUDE: await signInClaude(name), ...(options.testEngine === true ? { SF_TEST_ENGINE: 'workflow' } : {}), ...options.extra,
  });
  if (options.testEngine !== true) {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  const repo = await newRepo(env, `${name}-repo`, options.origin === true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, T, TITLE);
  await script(env, options.turns);
  await reviewScript(env, options.reviews ?? []);
  await (options.gates === undefined ? undefined : codexScript(env, options.gates));
  const jobs = new JobStore(env.state);
  const world: World = { env, jobs, dir: jobs.dir('app', T), served: await serve(env), repo };
  try {
    await call(world.served, 'start', { workspace: 'app', ticket: T });
    await reached(world);
    assert.equal((await jobOf(world)).engine, options.testEngine === true ? 'classic' : 'workflow');
  } catch (error) {
    await stop(world.served);
    throw error;
  }
  return world;
}

// The fake Claude Code whose result of a refused sign-in follows the assistant message Claude Code
// reports it with (error authentication_failed), as the factory reads one, and which leaves out the
// answer of a turn whose text is NO_ANSWER.
async function signInClaude(name: string): Promise<string> {
  const path = join(temp, `${name}-claude.mjs`);
  await writeFile(path, `#!/usr/bin/env node
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const line = String(chunk);
  if (line.includes('"type":"assistant"') && line.includes(${JSON.stringify(NO_ANSWER)})) return true;
  if (line.includes('"type":"result"') && (line.includes('"api_error_status":401') || line.includes('The sign-in failed.'))) {
    const { session_id } = JSON.parse(line);
    write(JSON.stringify({ type: 'assistant', session_id, uuid: crypto.randomUUID(), parent_tool_use_id: null, error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: 'Please sign in.' }] } }) + '\\n');
  }
  return write(chunk, ...rest);
};
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`, { mode: 0o755 });
  return path;
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const runnerGone = (w: World): Promise<void> => until('the runner to end', async () => !(await exists(lockPath(w.dir))));
const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
async function say(w: World, message: string): Promise<void> {
  const said = await runCli(w.env, ['say', 'app', T, message]);
  assert.equal(said.code, 0, said.stdout + said.stderr);
}
// The prompts that carry a message, in their order.
const saysTold = async (w: World): Promise<Array<Record<string, unknown>>> => (await eventsOf(w.env, T)).filter((event) => typeof event.prompt === 'string' && event.say !== undefined);
// No message waits and no request is held, and the user_actions are as many as the messages.
async function assertNoneLeft(w: World, messages: number): Promise<void> {
  assert.deepEqual([await readdir(join(w.dir, 'messages')), (await readdir(join(w.dir, 'queue'))).filter((name) => !name.startsWith('.said-'))], [[], []]);
  assert.equal((await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'say').length, messages);
}
// The attempts in the order they began, each its step and disposition.
const attemptsOf = (checkpoint: WorkflowCheckpointV1): Array<[string, string]> => Object.keys(checkpoint.attempts).sort().map((id) => [checkpoint.attempts[id]!.stepId, checkpoint.attempts[id]!.disposition]);
// The steps begun after the checkpoint given, in their order, of those named.
const begunSince = (before: WorkflowCheckpointV1, after: WorkflowCheckpointV1, steps: readonly string[]): string[] =>
  Object.keys(after.attempts).sort().filter((id) => before.attempts[id] === undefined).map((id) => after.attempts[id]!.stepId).filter((step) => steps.includes(step));
const FLOW = ['implement', 'fix', 'review_round', 'mr_prep', 'mr_text'];

// What the run was at a stop, before a message.
interface Stop { job: Job; checkpoint: WorkflowCheckpointV1; snapshot: Buffer }
const stopOf = async (w: World): Promise<Stop> => ({ job: await jobOf(w), checkpoint: await checkpointOf(w), snapshot: await readFile(join(w.dir, SNAPSHOT_FILE)) });

// The entry a message at the stop took, read once it began its destination (while its turn waits, or
// later): the run unpinned, its snapshot as it was, one continuation of the stop's attempt with the entry's
// decision into the step and the stop's own error code, the message's one user_action, and that attempt
// with its joined children closed: those completed at the stop as they were, the others interrupted.
// atEntry: the read is at the entry's own turn, so the counters are the stop's still.
async function assertEntry(w: World, at: Stop, to: string, atEntry = true): Promise<ContinuationRecord> {
  const { job, checkpoint, snapshot } = await stopOf(w);
  assert.deepEqual([job.workflow_superseded, checkpoint.superseded], [undefined, undefined], 'no pin');
  assert.deepEqual(snapshot, at.snapshot, 'the frozen snapshot unchanged');
  const { stepId, attempt } = at.checkpoint.position;
  const record = checkpoint.continuations![`command:say:${attempt}`]!;
  assert.deepEqual([record.action, record.original_stop.code, record.route, record.input !== undefined], ['say', at.job.error!.code, 'workflow', true]);
  assert.ok(record.route === 'workflow');
  assert.deepEqual(record.decision, { source: { stepId, attempt, ...at.checkpoint.counters }, findings: [], iterationDelta: 0, kind: 'back', to, rule: { kind: 'entry' } });
  if (atEntry) {
    assert.deepEqual(checkpoint.counters, at.checkpoint.counters, 'the entry charges no counter');
    assert.deepEqual([checkpoint.position, checkpoint.attempts[record.destination_attempt!]!.disposition], [{ stepId: to, attempt: record.destination_attempt }, 'active']);
  }
  for (const [id, was] of Object.entries(at.checkpoint.attempts)) {
    const now = checkpoint.attempts[id]!;
    assert.deepEqual(was.disposition === 'active' ? now.disposition : now, was.disposition === 'active' ? 'interrupted' : was, `${was.stepId} ${id}`);
  }
  return record;
}

// Every message told so far carried out once: its continuation finalized with every effect done, its
// request retired, one user_action and one prompt of its own (sent: how many each had, a message sent
// again because no turn had answered it).
async function assertToldOnce(w: World, messages: number, sent: number[] = Array(messages).fill(1)): Promise<void> {
  assert.equal(sent.length, messages);
  await assertDelivered(w, sent);
  assert.equal((await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'say').length, messages);
}

// assertToldOnce but for the user_actions: the continuations, the retired requests (goOns: those of a
// held step's Go on beside them, which have no continuation) and the prompts.
async function assertDelivered(w: World, sent: number[], goOns: string[] = []): Promise<void> {
  const says = Object.values((await checkpointOf(w)).continuations ?? {}).filter((record) => record.action === 'say');
  assert.deepEqual(says.map((record) => [typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)]), sent.map(() => ['string', []]), JSON.stringify(says));
  const queue = (await readdir(join(w.dir, 'queue'))).sort();
  assert.deepEqual(queue, [...says.map((record) => record.input!.request_id), ...goOns].map((id) => `.said-${id}.json`).sort());
  const events = await eventsOf(w.env, T);
  assert.deepEqual(says.map(({ input }) => events.filter((event) => typeof event.prompt === 'string' && String(event.say).startsWith(`say: ${input!.request_id} `)).length), sent, 'the prompts of each message');
}

// The one message told so far not proved delivered: its continuation open with its say effect alone
// missing its proof, its request held.
async function assertUnproved(w: World): Promise<ContinuationRecord> {
  const [record, ...others] = Object.values((await checkpointOf(w)).continuations ?? {});
  assert.deepEqual([others, record!.continued_at, record!.intent!.effects.filter((effect) => !effect.done).map((effect) => effect.kind)], [[], null, ['say']]);
  assert.deepEqual(await readdir(join(w.dir, 'queue')), [`.say-${record!.input!.request_id}.json`]);
  return record!;
}

// The workflow's side of the job in this process, as its runner has it; replayed: the continuations
// its pickup would run again (none is).
function side(w: World): { core: Core; recovery: WorkflowRecovery; replayed: string[] } {
  const core = new Core({ stateDir: w.env.state } as Config, async () => assert.fail('no workspace'), () => undefined, '', {});
  const replayed: string[] = [];
  const replay = async (_job: Job, key: string): Promise<void> => void replayed.push(key);
  return { core, replayed, recovery: new WorkflowRecovery({ store: core, locks: core, settings: core }, () => ({ workspace: 'app', ticket: T }), async () => undefined, () => undefined, { replay }) };
}

describe('a message at a stop without a Say edge', PARALLEL, () => {
  test('mr_text_missing: the completed attempts stay completed, and Fix, a fresh review and MR preparation follow', TIMEOUT, async () => {
    const w = await stoppedAt('entry-mr-text', 'mr_text_missing', { turns: [FIRST, { text: 'no draft' }, held('fix'), PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      const at = await stopOf(w);
      const completed = Object.values(at.checkpoint.attempts).filter((record) => record.disposition === 'completed').map((record) => record.stepId);
      assert.ok(['implement', 'review_round', 'mr_prep', 'tests'].every((step) => completed.includes(step)), completed.join(', '));
      await say(w, 'Write the draft.');
      await started(w, 'fix');
      await assertEntry(w, at, 'fix');
      await release(w, 'fix');
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      await assertEntry(w, at, 'fix', false);
      assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w), FLOW), ['fix', 'review_round', 'mr_prep', 'mr_text']);
      assert.equal((await reviewLog(w.env)).length, 2);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('two messages sent together at the stop: one starts the Fix, the other is told in its turn; one continuation, one user_action each, no pin', TIMEOUT, async () => {
    const w = await stoppedAt('entry-together', 'mr_text_missing', { turns: [FIRST, { text: 'no draft' }, { ...held('fix'), messagesBeforeResult: 1 }, PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      const at = await stopOf(w);
      const messages = ['Write the draft.', 'And greet the reader.'];
      const both = await Promise.all(messages.map((message) => runCli(w.env, ['say', 'app', T, message])));
      await started(w, 'fix');
      assert.deepEqual(both.map((said) => said.code), [0, 0], JSON.stringify(both));
      await assertEntry(w, at, 'fix');
      await release(w, 'fix');
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      await assertEntry(w, at, 'fix', false);
      assert.equal(Object.keys((await checkpointOf(w)).continuations ?? {}).length, 1);
      const [first, second, ...others] = await saysTold(w);
      assert.deepEqual([others, second!.attempt, /^say: \S+$/.test(String(second!.say))], [[], first!.attempt, true]);
      assert.deepEqual(messages.filter((message) => String(first!.prompt).includes(message) || second!.prompt === message), messages, 'each in one of them');
      await assertNoneLeft(w, 2);
    } finally {
      await stop(w.served);
    }
  });

  test('one sf say while a command runs: told in the same session and turn after the command, never paused, one prompt and one user_action, no replay in the job\'s log, and the job gets ready', TIMEOUT, async () => {
    // The command ends by itself after a time long enough to send the message meanwhile.
    const w = await workingOn('working-say', [{ ...FIRST, startFile: 'first.started', hangTool: { endAfterMs: 15_000 } }, PREPARED]);
    try {
      const before = await stopOf(w);
      const said = await runCli(w.env, ['say', 'app', T, 'Name the reader.']);
      assert.equal(said.code, 0, said.stdout + said.stderr);
      assert.match(said.stdout, /state: working[\s\S]*queued: false/);
      const { continuations, position, attempts } = await checkpointOf(w);
      assert.deepEqual([continuations ?? {}, position, attempts], [before.checkpoint.continuations ?? {}, before.checkpoint.position, before.checkpoint.attempts]);
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      const events = await eventsOf(w.env, T);
      const [told, ...others] = await saysTold(w);
      const prompts = events.filter((event) => typeof event.prompt === 'string');
      assert.deepEqual([told!.prompt, told!.by, told!.attempt, others], ['Name the reader.', 'user', prompts[0]!.attempt, []]);
      assert.ok(!events.some((event) => (event.state as { to?: string } | undefined)?.to === 'paused'), 'never paused');
      assert.ok(!events.some((event) => (event.message as { isReplay?: boolean } | undefined)?.isReplay === true), 'no replay');
      // Its record stands between the command's result and the agent's answer.
      const at = events.findIndex((event) => event.say === told!.say);
      assert.deepEqual([events[at - 1]!, events[at + 1]!].map((event) => (event.message as { type: string }).type), ['user', 'assistant']);
      const runs = (await fakeLog(w.env)) as Array<{ argv?: string[]; told?: string }>;
      assert.deepEqual(runs.map((line) => line.told ?? (line.argv === undefined ? undefined : 'a turn')), ['a turn', 'Name the reader.', 'a turn']);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [undefined, undefined]);
      await assertNoneLeft(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('the runner and sf serve killed after the answer to sf say, before the message was told: a start of sf serve alone tells it and leads to ready, with one user_action', TIMEOUT, async () => {
    const w = await workingOn('working-killed', [{ startFile: 'first.started', hangTool: {} }, { ...FIRST, messagesBeforeResult: 1 }, PREPARED]);
    let served = w.served;
    try {
      await say(w, 'Name the reader.');
      assert.equal((await readdir(join(w.dir, 'messages'))).length, 1);
      for (const pid of await runnerPids(w.dir)) {
        process.kill(pid, 'SIGKILL');
      }
      await stop(served, 'SIGKILL');
      served = await serve(w.env);
      await waitFor(served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      assert.deepEqual((await saysTold(w)).map((event) => event.prompt), ['Name the reader.']);
      await assertNoneLeft(w, 1);
    } finally {
      await stop(served);
    }
  });

  test('a Pause in a message\'s own part, after the Report of a Fix: the part\'s turn is not measured by the Report\'s result, and the iteration a Resume publishes still has that Report, whose answers settle the findings', TIMEOUT, async () => {
    const w = await fixReported('working-report', { messageHang: {} }, { text: 'The reader is named.' });
    try {
      await say(w, 'Name the reader.');
      await until('the message\'s command to run', async () => (await readFile(w.jobs.eventsPath('app', T), 'utf8')).includes('"type":"tool_use"'));
      const paused = await runCli(w.env, ['pause', 'app', T]);
      assert.equal(paused.code, 0, paused.stdout + paused.stderr);
      await waitFor(w.served, T, 'paused');
      const [told, ...others] = await saysTold(w);
      const record = JSON.parse(await readFile(join(w.dir, `implementer.result-${String(told!.attempt)}.json`), 'utf8')) as { metrics: { cost_usd: unknown; tokens: unknown }; implementer: { outcome: string } };
      assert.deepEqual([others, record.implementer.outcome, record.metrics.cost_usd, record.metrics.tokens], [[], 'interrupted', null, null]);
      const resumed = await runCli(w.env, ['resume', 'app', T]);
      assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      await assertFixPublished(w);
      await assertNoneLeft(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a Pause after the Report\'s result of a Fix, while an accepted message still waits to be told: the message waits on, a Resume tells it, and the iteration it publishes still has that Report, whose answers settle the findings', TIMEOUT, async () => {
    // The Fix turn takes no message, so its stream stays open after its result.
    const w = await fixReported('working-report-waiting', { deaf: true }, { text: 'The reader is named.', messagesBeforeResult: 1, hangTool: { endAfterMs: 1_000 } });
    try {
      await say(w, 'Name the reader.');
      await until('the result of the Fix', async () => {
        const last = (await eventsOf(w.env, T)).findLast((event) => event.message !== undefined);
        return (last!.message as { type: string }).type === 'result' && last!.iteration === 2;
      });
      const paused = await runCli(w.env, ['pause', 'app', T]);
      assert.equal(paused.code, 0, paused.stdout + paused.stderr);
      await waitFor(w.served, T, 'paused');
      assert.deepEqual([(await readdir(join(w.dir, 'messages'))).length, await saysTold(w)], [1, []]);
      const resumed = await runCli(w.env, ['resume', 'app', T]);
      assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      assert.deepEqual((await saysTold(w)).map((event) => event.prompt), ['Name the reader.']);
      await assertFixPublished(w);
      await assertNoneLeft(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('two messages joined after the Report, the process ended before its result proves the older one: only the newer one is recorded and done with; Go on tells the older one, and the Report is published too', TIMEOUT, async () => {
    const turns = [{ ...FIRST, messagesBeforeResult: 2, joins: true, resultLists: true, messageLeaves: true }, { text: 'Both are done.', messagesBeforeResult: 1 }, PREPARED];
    const w = await startedJob('working-joined', { turns, reviews: [CLEAN] }, async (world) => {
      await until('the Report', async () => (await readFile(world.jobs.eventsPath('app', T), 'utf8')).includes(`"text":"${FIRST.text}"`));
    });
    try {
      await say(w, 'Name the reader.');
      await say(w, 'Greet twice.');
      await waitFor(w.served, T, 'needs_human');
      await runnerGone(w);
      assert.deepEqual((await saysTold(w)).map((event) => event.prompt), ['Greet twice.']);
      const [left, ...others] = await readdir(join(w.dir, 'messages'));
      assert.deepEqual([JSON.parse(await readFile(join(w.dir, 'messages', left!), 'utf8')), others], [{ message: 'Name the reader.' }, []]);
      await say(w, 'Go on.');
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      assert.ok((await saysTold(w)).map((event) => event.prompt).includes('Name the reader.'));
      const report = await readFile(join(iterationDir(w.env, T, 1), 'report.md'), 'utf8');
      assert.ok(report.includes(`Both are done.\n\n${FIRST.text}\n\n`), report);
      await assertNoneLeft(w, 3);
    } finally {
      await stop(w.served);
    }
  });

  test('a message that is a turn of its own, which the sandbox refuses: Retry sends it again as the user\'s message, told once to the agent, and the Report before it is published too', TIMEOUT, async () => {
    // The first turn takes no message and ends by itself, so the message is the next turn; that one's command ends after a while, when a message still waiting would be told.
    const w = await workingOn('working-refused', [{ ...FIRST, startFile: 'first.started', hangTool: { endAfterMs: 15_000 }, deaf: true, messagesBeforeResult: 1, leaves: true }, { text: 'The reader is named.', hangTool: { endAfterMs: 1_000 } }, PREPARED]);
    try {
      // A second name of a file the scratch mounts: the next launch refuses it.
      const second = join(w.env.home, 'second.claude.json');
      await link(join(scratchRoot(w.dir), scratchKey('implementer', 'implementer'), 'config', '.claude.json'), second);
      await say(w, 'Name the reader.');
      const stopped = await waitFor(w.served, T, 'needs_human');
      assert.equal((stopped.error as { code: string }).code, 'sandbox_unavailable', JSON.stringify(stopped.error));
      await runnerGone(w);
      assert.equal((await readdir(join(w.dir, 'messages'))).length, 1, 'the message waits');
      await unlink(second);
      const retried = await runCli(w.env, ['retry', 'app', T]);
      assert.equal(retried.code, 0, retried.stdout + retried.stderr);
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      const [refused, again, ...others] = await saysTold(w);
      assert.deepEqual([again!.prompt, again!.by, again!.say, others], ['Name the reader.', 'user', refused!.say, []]);
      const runs = (await fakeLog(w.env)) as Array<{ argv?: string[]; prompt?: string; told?: string }>;
      assert.deepEqual([runs.length, runs[1]!.prompt, runs.filter((line) => line.told !== undefined)], [3, 'Name the reader.', []]);
      const report = await readFile(join(iterationDir(w.env, T, 1), 'report.md'), 'utf8');
      assert.ok(report.startsWith(`The reader is named.\n\n${FIRST.text}\n\n`), report);
      await assertNoneLeft(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a Pause before the message was told: the job is paused with the message still waiting; a Resume without a message tells it', TIMEOUT, async () => {
    const w = await workingOn('working-paused', [{ startFile: 'first.started', hangTool: {} }, { ...FIRST, messagesBeforeResult: 1 }, PREPARED]);
    try {
      await say(w, 'Name the reader.');
      const paused = await runCli(w.env, ['pause', 'app', T]);
      assert.equal(paused.code, 0, paused.stdout + paused.stderr);
      await waitFor(w.served, T, 'paused');
      assert.deepEqual([(await readdir(join(w.dir, 'messages'))).length, await saysTold(w)], [1, []]);
      const resumed = await runCli(w.env, ['resume', 'app', T]);
      assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      assert.deepEqual((await saysTold(w)).map((event) => event.prompt), ['Name the reader.']);
      await assertNoneLeft(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('review_failed: sf say starts a Fix, then a fresh review; before it, a message whose held request is gone or changed, and one whose stop\'s bound result does not read back, are refused with nothing staged', TIMEOUT, async () => {
    const w = await stoppedAt('entry-review-failed', 'review_failed', { turns: [FIRST, held('fix'), PREPARED], reviews: [FAILED, CLEAN], gates: [CLEAN, CLEAN] });
    try {
      const at = await stopOf(w);
      await assertRefusals(w, at);
      await say(w, 'Look at it again.');
      await started(w, 'fix');
      await assertEntry(w, at, 'fix');
      await release(w, 'fix');
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w), FLOW), ['fix', 'review_round', 'mr_prep', 'mr_text']);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a stop with a Say edge takes the edge, but refuses a message without its held request; at the sign-in hold of the Implement turn it began after the first iteration, Go on runs Implement again in a new attempt and another message starts a Fix', TIMEOUT, async () => {
    const w = await stoppedAt('entry-held-implement', 'gate_failed', { turns: [FIRST, LATE_SIGN_IN_TURN, LATE_SIGN_IN_TURN, held('fix'), PREPARED], reviews: [CLEAN, CLEAN], gates: [{ exitCode: 1 }, CLEAN] });
    try {
      const declared = await stopOf(w);
      const lock = await runnerLock(w);
      try {
        for (const id of [undefined, '000000000000000-000000001-00000000']) {
          await assert.rejects(side(w).recovery.command(declared.job, { kind: 'say', message: 'Go on.' }, 'say', id),
            { code: 'invalid_state', message: 'The queued message is missing or changed, so it cannot be delivered. Send it again.' });
        }
      } finally {
        await lock.release();
      }
      assert.deepEqual(await stopOf(w), declared, 'nothing staged');
      await say(w, 'Go on.');
      const hold = async (attempts: number): Promise<Stop> => {
        await until(`sign-in hold ${attempts}`, async () => (await jobOf(w)).error?.code === SIGN_IN && attemptsOf(await checkpointOf(w)).filter(([step]) => step === 'implement').length === attempts);
        await runnerGone(w);
        return stopOf(w);
      };
      const first = await hold(2);
      const edge = first.checkpoint.continuations![`command:say:${declared.checkpoint.position.attempt}`]!;
      assert.ok(edge.route === 'workflow' && edge.decision.kind === 'back' && edge.decision.rule.kind === 'edge');
      assert.deepEqual([edge.decision.rule.edgeId, edge.decision.to, first.job.workflow_superseded], ['say_gate_failed_implement', 'implement', undefined]);
      assert.deepEqual([first.job.iteration, first.checkpoint.position.stepId, first.checkpoint.attempts[first.checkpoint.position.attempt!]!.disposition], [1, 'implement', 'active']);
      const saysOf = async (): Promise<string[]> => (await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'say').map((event) => String(event.request));
      const recorded = await saysOf();
      await say(w, 'Go on.');
      // The held turn again: no continuation, its attempt replaced, no counter charged; the request retired, recorded as the user's, and no turn has its words.
      const second = await hold(3);
      assert.deepEqual([second.checkpoint.continuations, second.checkpoint.counters, second.checkpoint.position.stepId, second.job.iteration], [first.checkpoint.continuations, first.checkpoint.counters, 'implement', 1]);
      assert.deepEqual([second.checkpoint.attempts[first.checkpoint.position.attempt!]!.disposition, second.job.workflow_superseded, second.checkpoint.superseded, second.snapshot], ['interrupted', undefined, undefined, first.snapshot]);
      const [goOn, ...more] = (await saysOf()).slice(recorded.length);
      assert.deepEqual([more, (await readdir(join(w.dir, 'queue'))).includes(`.said-${goOn}.json`)], [[], true]);
      assert.match((await fakeLog(w.env)).at(-1)!.prompt, /^Continue where you stopped\./);
      await say(w, 'Check the reader first.');
      await started(w, 'fix');
      await assertEntry(w, second, 'fix');
      await release(w, 'fix');
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      assert.deepEqual(begunSince(declared.checkpoint, await checkpointOf(w), FLOW), ['implement', 'implement', 'fix', 'review_round', 'mr_prep', 'mr_text']);
      // The edge's message, answered before its turn's sign-in failed, and the entry's: each sent once; the held Go on's request is retired beside theirs.
      const says = await saysOf();
      assert.deepEqual([says.length, says.filter((request) => request === goOn).length], [3, 1]);
      await assertDelivered(w, [1, 1], [goOn!]);
    } finally {
      await stop(w.served);
    }
  });

  test('the sign-in hold of a review round whose gate has its result: another message than Go on interrupts both reviewers and the round, keeps the gate\'s verdict file, and starts a Fix', TIMEOUT, async () => {
    const w = await heldRound('entry-held-round', [FIRST, held('fix'), PREPARED]);
    try {
      const at = await stopOf(w);
      const gate = await readFile(join(iterationDir(w.env, T, 1), 'gate.json'));
      await say(w, 'Name the reader.');
      await started(w, 'fix');
      await assertEntry(w, at, 'fix');
      assert.deepEqual(roundOf(at.checkpoint, await checkpointOf(w)), { round: 'interrupted', claude_review: 'interrupted', codex_gate: 'interrupted' });
      assert.deepEqual(await readFile(join(iterationDir(w.env, T, 1), 'gate.json')), gate);
      await release(w, 'fix');
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      const after = await checkpointOf(w);
      assert.deepEqual(begunSince(at.checkpoint, after, FLOW), ['fix', 'review_round', 'mr_prep', 'mr_text']);
      // The stopped round's gate measured 1100 tokens and the second round's as many: each charged once.
      assert.equal(after.usage.codex_tokens.total, 2 * (1000 + 100));
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('Go on at the same hold runs the review round again, with no Implementer turn', TIMEOUT, async () => {
    const w = await heldRound('entry-round-go-on', [FIRST, PREPARED]);
    try {
      await say(w, 'Go on.');
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      assert.deepEqual([(await fakeLog(w.env)).length, (await reviewLog(w.env)).length], [2, 2]);
      assert.deepEqual(Object.keys((await checkpointOf(w)).continuations ?? {}), []);
    } finally {
      await stop(w.served);
    }
  });

  test('the sign-in hold of MR preparation: another message than Go on starts a Fix; the checks that passed stay completed', TIMEOUT, async () => {
    const w = await stoppedAt('entry-held-mr', SIGN_IN, { turns: [FIRST, SIGN_IN_TURN, held('fix'), PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      const at = await stopOf(w);
      assert.equal(at.checkpoint.position.stepId, 'mr_text');
      await say(w, 'Say hello twice.');
      await started(w, 'fix');
      await assertEntry(w, at, 'fix');
      await release(w, 'fix');
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w), FLOW), ['fix', 'review_round', 'mr_prep', 'mr_text']);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('messages whose turns answer and then fail with the stop\'s own code: each is sent once, the next one starts an attempt of its own, and the run is never pinned', TIMEOUT, async () => {
    const w = await stoppedAt('entry-fails-again', 'turn_failed', { turns: [FAILED, FAILED, FAILED, FIRST, PREPARED], reviews: [CLEAN] });
    try {
      for (const [index, message] of ['Go on.', 'Try again.'].entries()) {
        const at = await stopOf(w);
        await say(w, message);
        await until(`the turn of ${message} to fail`, async () => (await jobOf(w)).state === 'needs_human' && Object.keys((await checkpointOf(w)).attempts).length === index + 2);
        await runnerGone(w);
        await assertEntry(w, at, 'implement');
        await assertToldOnce(w, index + 1);
      }
      await say(w, 'Once more.');
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      const after = await checkpointOf(w);
      assert.deepEqual(attemptsOf(after).filter(([step]) => step === 'implement').map(([, disposition]) => disposition), ['interrupted', 'interrupted', 'interrupted', 'completed']);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, after.superseded], [undefined, undefined]);
      await assertToldOnce(w, 3);
    } finally {
      await stop(w.served);
    }
  });

  test('a message whose turn failed before it answered: its initialization, its error and another turn\'s answer prove no delivery, so its continuation stays open and its request held; the next message\'s runner sends it again first, and the answer then settles it', TIMEOUT, async () => {
    const w = await stoppedAt('entry-unanswered', 'turn_failed', { turns: [FAILED, SIGN_IN_TURN, { text: 'Seen.' }, FIRST, PREPARED], reviews: [CLEAN] });
    try {
      const at = await stopOf(w);
      await say(w, 'Go on.');
      await until('the sign-in hold', async () => (await jobOf(w)).error?.code === SIGN_IN);
      await runnerGone(w);
      await assertEntry(w, at, 'implement');
      const { input } = await assertUnproved(w);
      const prompt = (await eventsOf(w.env, T)).find((event) => String(event.say).startsWith(`say: ${input!.request_id} `))!;
      const ran = (await eventsOf(w.env, T)).filter((event) => event.attempt === prompt.attempt && event.message !== undefined).map((event) => event.message as { type: string; subtype?: string; error?: string });
      assert.deepEqual(ran.map((message) => [message.type, message.subtype ?? message.error]), [['system', 'init'], ['assistant', 'authentication_failed'], ['result', 'success']]);
      // An answer of another turn after it: the runner's last step before it lets go, and its pickup, leave it unproved.
      const answer = { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Another turn.' }] } };
      const lock = await runnerLock(w);
      await appendFile(w.jobs.eventsPath('app', T), `${JSON.stringify({ ts: new Date().toISOString(), iteration: 0, message: answer, attempt: '20990101T000000000Z-00000001' })}\n`);
      const { recovery, replayed } = side(w);
      await recovery.finalize();
      await recovery.reconcile();
      await lock.release();
      await assertUnproved(w);
      assert.deepEqual(replayed, [`command:say:${at.checkpoint.position.attempt}`], 'the pickup sends it again');
      await say(w, 'Name the reader.');
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      await assertToldOnce(w, 2, [2, 1]);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [undefined, undefined]);
    } finally {
      await stop(w.served);
    }
  });

  // A message whose turn parks on the usage limit before it answers: at a stop with no Say edge, and at
  // gate_failed, whose edge leads to Implement.
  const AGAIN = { write: { 'README.md': 'hello again\n' }, text: 'Report of the turn resumed' };
  const parks = [
    { what: 'an entry\'s', rule: 'entry', code: 'turn_failed', iteration: 1, stopped: [FAILED], reviews: [CLEAN] },
    { what: 'a declared edge\'s', rule: 'edge', code: 'gate_failed', iteration: 2, stopped: [FIRST], reviews: [CLEAN, CLEAN], gates: [{ exitCode: 1 }, CLEAN] },
  ];
  for (const { what, rule, code, iteration, stopped, reviews, gates } of parks) {
    const parked = async (command: string, after: unknown[]): Promise<{ w: World; at: Stop }> => {
      const w = await stoppedAt(`entry-park-${rule}-${command}`, code, { turns: [...stopped, UNANSWERED_LIMIT_TURN, ...after], reviews, ...(gates === undefined ? {} : { gates }) });
      try {
        const at = await stopOf(w);
        await say(w, 'Go on.');
        await waitFor(w.served, T, 'waiting_limit');
        await runnerGone(w);
        const { decision } = (await checkpointOf(w)).continuations![`command:say:${at.checkpoint.position.attempt}`]! as Extract<ContinuationRecord, { route: 'workflow' }>;
        assert.ok(decision.kind === 'back');
        assert.deepEqual([decision.rule.kind, decision.to], [rule, 'implement']);
        const events = await eventsOf(w.env, T);
        const { attempt } = events.find((event) => String(event.say).startsWith('say: '))!;
        const ran = events.filter((event) => event.attempt === attempt && event.message !== undefined).map((event) => (event.message as { type: string; subtype?: string }));
        assert.deepEqual(ran.map((message) => [message.type, message.subtype]), [['system', 'init'], ['result', 'error_during_execution']], 'no answer');
        await assertToldOnce(w, 1);
        const told = await runCli(w.env, [command, 'app', T]);
        assert.equal(told.code, 0, told.stdout + told.stderr);
        return { w, at };
      } catch (error) {
        await stop(w.served);
        throw error;
      }
    };

    test(`${what} message whose turn parks on the usage limit before it answers is settled as the runner ends: Resume goes on in its session to ready, the message sent once`, TIMEOUT, async () => {
      const { w } = await parked('resume', [AGAIN, PREPARED]);
      try {
        await waitFor(w.served, T, 'ready_for_human_review', iteration);
        await runnerGone(w);
        await assertToldOnce(w, 1);
        const [sent, resumed] = (await fakeLog(w.env)).slice(1);
        assert.ok(resumed!.prompt.startsWith('Continue where you stopped.'), resumed!.prompt);
        assert.ok(resumed!.argv.includes(`--resume=${sent!.sessionId}`), 'the session that keeps the message');
        assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [undefined, undefined]);
      } finally {
        await stop(w.served);
      }
    });

    test(`${what} message whose turn parks before it answers: Restart starts a new run`, TIMEOUT, async () => {
      const { w, at } = await parked('restart', [FIRST, PREPARED]);
      try {
        await waitFor(w.served, T, 'ready_for_human_review', 1);
        assert.notEqual((await jobOf(w)).created_at, at.job.created_at);
        assert.deepEqual(Object.keys((await checkpointOf(w)).continuations ?? {}), []);
      } finally {
        await stop(w.served);
      }
    });
  }

  test('a frozen workflow without Say transitions: a message at gate_failed, whose stock edge would lead to Implement, enters Fix; the steps a message can enter are chosen in the frozen workflow\'s order', TIMEOUT, async () => {
    const w = await stoppedAt('entry-no-say', 'gate_failed', { turns: [FIRST, held('fix'), PREPARED], reviews: [CLEAN, CLEAN], gates: [{ exitCode: 1 }, CLEAN] });
    let served = w.served;
    try {
      await stop(served);
      await refreeze(w, (workflow) => void (workflow.transitions = (workflow.transitions ?? []).filter((transition) => !isCommandEdge(transition, 'say'))));
      served = await serve(w.env);
      const at = await stopOf(w);
      assertSteps(at);
      await say({ ...w, served }, 'Go on.');
      await started(w, 'fix');
      await assertEntry(w, at, 'fix');
      await release(w, 'fix');
      await waitFor(served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      await assertToldOnce(w, 1);
    } finally {
      await stop(served);
    }
  });
});

// A job at the sign-in hold of its first review round: Claude's sign-in failed, the gate has its result.
async function heldRound(name: string, turns: unknown[], extra: Record<string, string> = {}): Promise<World> {
  const w = await stoppedAt(name, SIGN_IN, { turns, reviews: [SIGN_IN_REVIEW, CLEAN], gates: [CLEAN, CLEAN], extra });
  const { checkpoint } = await stopOf(w);
  assert.deepEqual(roundOf(checkpoint, checkpoint), { round: 'active', claude_review: 'active', codex_gate: 'active' });
  assert.deepEqual([(await codexLog(w.env)).length, await exists(join(iterationDir(w.env, T, 1), 'gate.json'))], [1, true]);
  return w;
}

// The dispositions now of the round that was at the cursor, and of its reviewers.
function roundOf(at: WorkflowCheckpointV1, now: WorkflowCheckpointV1): Record<string, string> {
  const round = at.position.attempt!;
  const { childAttempts } = at.joins![round]!;
  return { round: now.attempts[round]!.disposition, ...Object.fromEntries(Object.entries(childAttempts).map(([step, id]) => [step, now.attempts[id]!.disposition])) };
}

// The messages refused in the runner before anything is staged, as WorkflowRecovery.command answers
// them; the checkpoint keeps its bytes and the job its stop.
async function assertRefusals(w: World, at: Stop): Promise<void> {
  const { recovery } = side(w);
  const refused = (code: string, message: string, id?: string): Promise<void> =>
    assert.rejects(recovery.command(at.job, { kind: 'say', message }, 'say', id), (error: { code?: string }) => (assert.equal(error.code, code), true));
  const bytes = await readFile(join(w.dir, CHECKPOINT_FILE));
  const lock = await runnerLock(w);
  try {
    await refused('invalid_state', 'Look at it again.');
    await refused('invalid_state', 'Look at it again.', '000000000000000-000000001-00000000');
    const id = await enqueue(w.dir, { kind: 'say', message: 'Look at it again.' });
    assert.equal((await takeRequest(w.dir))?.id, id);
    await refused('invalid_state', 'Another message.', id);
    const { attempts, joins, position } = at.checkpoint;
    const bound = Object.values(joins![position.attempt!]!.childAttempts).map((child) => attempts[child]!.resultRef).find((ref) => ref !== undefined)!;
    const file = join(w.dir, bound.path);
    const result = await readFile(file);
    await appendFile(file, ' ');
    await refused('workflow_recovery_invalid', 'Look at it again.', id);
    await writeFile(file, result);
    await rm(join(w.dir, 'queue', `.say-${id}.json`));
  } finally {
    await lock.release();
  }
  assert.deepEqual([await readFile(join(w.dir, CHECKPOINT_FILE)), await jobOf(w)], [bytes, at.job]);
}

// The runner's lock, taken once no runner holds it.
async function runnerLock(w: World): Promise<HeldLock> {
  let lock: HeldLock | undefined;
  await until('the runner\'s lock', async () => {
    const taken = await tryLock(lockPath(w.dir));
    lock = 'held' in taken ? taken.held : undefined;
    return lock !== undefined;
  });
  return lock!;
}

// The job's frozen workflow changed as another version could have frozen it, its checkpoint bound to it.
async function refreeze(w: World, change: (workflow: WorkflowSnapshotV1['workflow']) => void): Promise<void> {
  const lock = await runnerLock(w);
  const { payload } = JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  change(payload.workflow);
  const digest = workflowSnapshotDigest(payload);
  await writeFile(join(w.dir, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(join(w.dir, CHECKPOINT_FILE), `${JSON.stringify({ ...await checkpointOf(w), snapshot_digest: digest }, null, 2)}\n`);
  await lock.release();
}

// entryStep on the frozen workflow of a job at its review round, and on variants of it.
function assertSteps({ checkpoint, snapshot }: Stop): void {
  const frozen = (): WorkflowSnapshotV1['workflow'] => (JSON.parse(snapshot.toString('utf8')) as { payload: WorkflowSnapshotV1 }).payload.workflow;
  const node = (workflow: WorkflowSnapshotV1['workflow'], id: string): Step => place(workflow.flow).find((placed) => placed.node.id === id)!.node as Step;
  const workflow = frozen();
  assert.deepEqual([entryStep(workflow, checkpoint, true), entryStep(workflow, checkpoint, false)], ['fix', 'implement'], 'by the published iteration, not by the last bound Implementer attempt');
  // The other handler's step where the preferred one has none, and no step at all.
  const off = (...ids: string[]): WorkflowSnapshotV1['workflow'] => {
    const changed = frozen();
    ids.forEach((id) => void (node(changed, id).enabled = false));
    return changed;
  };
  assert.deepEqual([entryStep(off('fix'), checkpoint, true), entryStep(off('implement'), checkpoint, false), entryStep(off('fix', 'implement'), checkpoint, true)], ['implement', 'fix', undefined]);
  // A second Fix step after the template's: the first in the flow, unless the newest bound Fix attempt or the cursor is the second's; one that is off is passed over.
  const two = frozen();
  const parent = place(two.flow).find(({ node: each }) => isGroup(each) && each.children.some((child) => child.id === 'fix'))!.node;
  assert.ok(isGroup(parent));
  parent.children.splice(parent.children.findIndex((child) => child.id === 'fix') + 1, 0, { ...structuredClone(node(two, 'fix')), id: 'fix_again' });
  const bound = Object.values(checkpoint.attempts).find((record) => record.resultRef !== undefined)!.resultRef!;
  const attempt = (stepId: string, disposition: AttemptRecord['disposition']): AttemptRecord => ({ stepId, startedAt: '2099-01-01T00:00:00.000Z', usageKeys: ['claude'], disposition, artifacts: [], ...(disposition === 'completed' ? { adapterAttempt: bound.attempt, resultRef: bound } : {}) });
  const bothFixed = { ...checkpoint, attempts: { ...checkpoint.attempts, '20990101T000000000Z-00000001': attempt('fix', 'completed'), '20990101T000000001Z-00000001': attempt('fix_again', 'completed'), '20990101T000000002Z-00000001': attempt('fix', 'interrupted') } };
  const atSecond = { ...checkpoint, position: { stepId: 'fix_again', attempt: '20990101T000000001Z-00000001' } };
  assert.deepEqual([entryStep(two, checkpoint, true), entryStep(two, bothFixed, true), entryStep(two, atSecond, true)], ['fix', 'fix_again', 'fix_again']);
  node(two, 'fix_again').enabled = false;
  assert.deepEqual([entryStep(two, bothFixed, true), entryStep(two, atSecond, true)], ['fix', 'fix']);
}

// The fault preload in kill mode for the sf processes of a run (skip: the first matching writes that
// pass), and its marker.
async function killedAfter(writer: string, skip = 0): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const preload = new URL('./support/fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill', SF_TEST_FAULT_SKIP: String(skip) } };
}

// A preload for the sf processes of a run: as a staged continuation is about to run its handler
// (Core.continueOnFirstChange, a command's and a pickup's), every held request gets the bytes of the
// file at path, or is removed when that file is empty; once per file, which is removed.
async function swappedRequest(name: string): Promise<{ preload: string; path: string }> {
  const path = join(temp, `${name}.swap`);
  const module = join(temp, `${name}-swap.mjs`);
  await writeFile(module, `import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Core } from ${JSON.stringify(new URL('../src/execution/core.js', import.meta.url).href)};
const path = ${JSON.stringify(path)};
const original = Core.prototype.continueOnFirstChange;
Core.prototype.continueOnFirstChange = function (job, ...rest) {
  if (existsSync(path)) {
    const bytes = readFileSync(path);
    const queue = join(this.jobs.dir(job.workspace, job.ticket), 'queue');
    for (const name of readdirSync(queue).filter((each) => each.startsWith('.say-'))) {
      bytes.length === 0 ? rmSync(join(queue, name)) : writeFileSync(join(queue, name), bytes);
    }
    rmSync(path);
  }
  return original.call(this, job, ...rest);
};
`);
  return { preload: pathToFileURL(module).href, path };
}
const fired = async (mark: string): Promise<boolean> => (await readFile(mark, 'utf8').catch(() => '')).split('\n').some((line) => /^\d+$/.test(line));

// The message given (command: by it, not by sf say), its runner killed at the cut, sf serve stopped; sf
// serve started again carries it out alone, to ready in the iteration; a second start of sf serve adds
// nothing to the job's logs.
async function pickedUp(w: World, mark: string, message: string, iteration: number, atCut: (checkpoint: WorkflowCheckpointV1) => Promise<void>, command = ['say', 'app', T, message]): Promise<void> {
  try {
    await runCli(w.env, command);
    assert.ok(await fired(mark), 'the runner was killed');
  } finally {
    await stop(w.served);
  }
  await atCut(await checkpointOf(w));
  const logs = async (): Promise<string[]> => [...await Promise.all(['events.jsonl', 'decisions.jsonl', CHECKPOINT_FILE].map((name) => readFile(join(w.dir, name), 'utf8'))), ...await readdir(join(w.dir, 'queue'))];
  const restarted = await serve(w.env);
  try {
    await waitFor(restarted, T, 'ready_for_human_review', iteration);
    await runnerGone(w);
  } finally {
    await stop(restarted);
  }
  await assertToldOnce(w, 1);
  const before = await logs();
  const again = await serve(w.env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(), before, 'a second pickup adds nothing');
}

const PROMPTED = 'say: ';
describe('a message\'s entry whose runner is killed', PARALLEL, () => {
  // The Say's action is the second event its journal records, after the state change's.
  const cuts = [
    { what: 'it was staged', writer: 'intent:say', skip: 0, state: 'needs_human', applied: false, recorded: false },
    { what: 'working was published', writer: 'state:needs_human>working', skip: 0, state: 'working', applied: true, recorded: false },
    { what: 'its action was recorded, before its prompt', writer: 'record:event', skip: 1, state: 'working', applied: true, recorded: true },
  ];
  cuts.forEach(({ what, writer, skip, state, applied, recorded }, index) => {
    test(`right after ${what}: sf serve's start carries it out with no other command, once; a second start adds nothing`, TIMEOUT, async () => {
      const { extra, mark } = await killedAfter(writer, skip);
      const w = await stoppedAt(`entry-kill-${index}`, 'turn_failed', { turns: [FAILED, FIRST, PREPARED], reviews: [CLEAN], extra, testEngine: true });
      const at = await stopOf(w);
      await pickedUp(w, mark, 'Go on.', 1, async (cut) => {
        const key = `command:say:${at.checkpoint.position.attempt}`;
        const effects = cut.continuations![key]!.intent!.effects;
        assert.deepEqual([(await jobOf(w)).state, cut.decisions.applied.includes(key), cut.decisions.pending?.id], [state, applied, applied ? undefined : key]);
        assert.deepEqual(effects.filter((effect) => effect.selector === 'user_action/say').map((effect) => [effect.kind, effect.done]), recorded ? [['event', false]] : []);
        assert.ok(!(await eventsOf(w.env, T)).some((event) => String(event.say).startsWith(PROMPTED)), 'no prompt yet');
      });
      await assertEntry(w, at, 'implement', false);
      assert.deepEqual(attemptsOf(await checkpointOf(w)).filter(([step]) => step === 'implement').map(([, disposition]) => disposition).at(-1), 'completed');
      assert.equal((await fakeLog(w.env)).length, 3, 'the failed turn, the message\'s and the MR text\'s');
    });
  });

  // The message given, its runner killed right after its entry was staged, and sf serve stopped.
  const stagedCut = async (w: World, mark: string, message: string): Promise<{ key: string; record: ContinuationRecord; request: string }> => {
    try {
      await runCli(w.env, ['say', 'app', T, message]);
      assert.ok(await fired(mark), 'the runner was killed');
    } finally {
      await stop(w.served);
    }
    const { continuations, decisions } = await checkpointOf(w);
    const [key, record] = Object.entries(continuations!)[0]!;
    assert.equal(decisions.pending?.id, key);
    return { key, record, request: `.say-${record.input!.request_id}.json` };
  };
  // sf serve started again, once the runner of its pickup ended (runners: how many ended before).
  const restarted = async (w: World): Promise<Served> => {
    const ended = async (): Promise<number> => (await readFile(join(w.dir, 'runner.log'), 'utf8')).split(' ended\n').length;
    const before = await ended();
    const served = await serve(w.env);
    await until('the pickup\'s runner to end', async () => (await ended()) > before).catch(async (error: unknown) => (await stop(served), assert.fail(error as Error)));
    return served;
  };

  test('right after it was staged, its held request then changed: no pickup launches the changed message or binds it to the entry, and the message given next takes the entry with its own request', TIMEOUT, async () => {
    const { extra, mark } = await killedAfter('intent:say');
    const w = await stoppedAt('entry-kill-changed', 'turn_failed', { turns: [FAILED, FIRST, PREPARED], reviews: [CLEAN], extra, testEngine: true });
    const at = await stopOf(w);
    const { key, record, request } = await stagedCut(w, mark, 'Go on.');
    const changed = JSON.stringify({ kind: 'say', message: 'Something else.' });
    await writeFile(join(w.dir, 'queue', request), changed);
    const unchanged = async (): Promise<void> => {
      const { continuations, decisions, position } = await checkpointOf(w);
      assert.deepEqual([continuations, decisions.pending?.id, position, await jobOf(w)], [{ [key]: record }, key, at.checkpoint.position, at.job]);
      assert.deepEqual([await readdir(join(w.dir, 'queue')), await readFile(join(w.dir, 'queue', request), 'utf8'), (await fakeLog(w.env)).length], [[request], changed, 1]);
    };
    await stop(await restarted(w));
    await unchanged();
    const served = await restarted(w);
    try {
      await unchanged();
      // Taken again by its own ID, it is refused and the entry kept.
      const lock = await runnerLock(w);
      await assert.rejects(side(w).recovery.command(at.job, { kind: 'say', message: 'Something else.' }, 'say', record.input!.request_id), { code: 'invalid_state' });
      await lock.release();
      await unchanged();
      await say({ ...w, served }, 'Name the reader.');
      await waitFor(served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      const after = await assertEntry(w, at, 'implement', false);
      assert.notEqual(after.input!.request_id, record.input!.request_id);
      assert.ok(!(await eventsOf(w.env, T)).some((event) => typeof event.prompt === 'string' && /Something else|Go on\./.test(event.prompt)), 'neither text was sent');
      assert.deepEqual((await readdir(join(w.dir, 'queue'))).sort(), [request.replace('.say-', '.said-'), `.said-${after.input!.request_id}.json`].sort());
    } finally {
      await stop(served);
    }
  });

  test('right after it was staged, its held file then another request, cut off or gone: no pickup queues it or runs it as a request of its own, and the message given next takes the entry', TIMEOUT, async () => {
    const { extra, mark } = await killedAfter('intent:say');
    const w = await stoppedAt('entry-kill-no-say', 'review_failed', { turns: [FIRST, held('fix'), PREPARED], reviews: [FAILED, CLEAN], gates: [CLEAN, CLEAN], extra });
    const at = await stopOf(w);
    const { key, record, request } = await stagedCut(w, mark, 'Look at it again.');
    const file = join(w.dir, 'queue', request);
    // A review is a request the runner would take at this stop.
    for (const bytes of [JSON.stringify({ kind: 'review' }), '{"kind":"say","message":"Look at', undefined]) {
      await (bytes === undefined ? rm(file) : writeFile(file, bytes));
      await stop(await restarted(w));
      const { continuations, decisions, position, attempts } = await checkpointOf(w);
      assert.deepEqual([continuations, decisions.pending?.id, position, attempts, await jobOf(w)], [{ [key]: record }, key, at.checkpoint.position, at.checkpoint.attempts, at.job], bytes);
      assert.deepEqual(await readdir(join(w.dir, 'queue')), bytes === undefined ? [] : [request]);
      assert.equal(await readFile(file, 'utf8').catch(() => undefined), bytes);
      assert.equal(await exists(join(w.dir, 'replies', `${record.input!.request_id}.json`)), false, 'never answered as a request');
      assert.deepEqual([(await fakeLog(w.env)).length, (await reviewLog(w.env)).length], [1, 1]);
    }
    const served = await serve(w.env);
    try {
      await release(w, 'fix');
      await say({ ...w, served }, 'Name the reader.');
      await waitFor(served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      await assertEntry(w, at, 'fix', false);
      await assertToldOnce(w, 1);
    } finally {
      await stop(served);
    }
  });

  const published: Array<{ what: string; rule: string; code: string; options: Options }> = [
    { what: 'an entry\'s', rule: 'entry', code: 'turn_failed', options: { turns: [FAILED, FIRST, PREPARED], reviews: [CLEAN], testEngine: true } },
    { what: 'a declared edge\'s', rule: 'edge', code: 'gate_failed', options: { turns: [FIRST, FIRST, PREPARED], reviews: [CLEAN, CLEAN], gates: [{ exitCode: 1 }, CLEAN] } },
  ];
  for (const { what, rule, code, options } of published) {
    test(`right after ${what} working was published, its held file then changed, another request, cut off or gone: the pickup launches no turn, keeps the attempts and the open continuation, and stops the job with the reason`, TIMEOUT, async () => {
      const { extra, mark } = await killedAfter('state:needs_human>working');
      const w = await stoppedAt(`entry-kill-applied-${rule}`, code, { ...options, extra });
      try {
        await runCli(w.env, ['say', 'app', T, 'Go on.']);
        assert.ok(await fired(mark), 'the runner was killed');
      } finally {
        await stop(w.served);
      }
      const cut = await checkpointOf(w);
      const job = await readFile(join(w.dir, 'job.json'));
      const [record] = Object.values(cut.continuations!);
      assert.ok(record!.route === 'workflow' && record!.decision.kind === 'back');
      assert.deepEqual([record!.decision.rule.kind, (await jobOf(w)).state, cut.position.attempt], [rule, 'working', record!.destination_attempt]);
      const name = `.say-${record!.input!.request_id}.json`;
      const file = join(w.dir, 'queue', name);
      const launched = async (): Promise<number[]> => [(await fakeLog(w.env)).length, (await reviewLog(w.env).catch(() => [])).length, (await eventsOf(w.env, T)).filter((event) => typeof event.prompt === 'string').length];
      const before = await launched();
      // What the pickup leaves: nothing of the run moved, nothing launched, the message still owed.
      const untouched = async (bytes: string | undefined): Promise<void> => {
        const { attempts, position, usage, decisions, continuations } = await checkpointOf(w);
        assert.deepEqual([attempts, position, usage, decisions], [cut.attempts, cut.position, cut.usage, cut.decisions], bytes);
        assert.deepEqual(Object.values(continuations!).map((each) => [each.continued_at, each.intent!.effects.filter((effect) => !effect.done).map((effect) => effect.kind)]), [[null, ['say']]]);
        assert.deepEqual(await launched(), before, 'no turn, no review, no prompt');
        assert.deepEqual([await readdir(join(w.dir, 'queue')), await readFile(file, 'utf8').catch(() => undefined)], [bytes === undefined ? [] : [name], bytes]);
        assert.equal(await exists(join(w.dir, 'replies', `${record!.input!.request_id}.json`)), false, 'never answered as a request');
        const { state, error, workflow_superseded: pin } = await jobOf(w);
        assert.deepEqual([state, error?.code, pin], ['needs_human', 'workflow_recovery_invalid', undefined]);
        assert.match(error!.message, /The message sent to the job is missing or changed/);
      };
      for (const bytes of [JSON.stringify({ kind: 'say', message: 'Something else.' }), JSON.stringify({ kind: 'review' }), '{"kind":"say","message":"Go', undefined]) {
        await writeFile(join(w.dir, 'job.json'), job); // the job as the cut left it
        await (bytes === undefined ? rm(file) : writeFile(file, bytes));
        await stop(await restarted(w));
        await untouched(bytes);
      }
      // A second pickup adds nothing, and another message is refused: Abort ends the job.
      const served = await restarted(w);
      try {
        await untouched(undefined);
        const told = await runCli(w.env, ['say', 'app', T, 'Name the reader.']);
        assert.notEqual(told.code, 0);
        assert.match(told.stdout + told.stderr, /Only Abort and Reset change the job meanwhile/);
        await runnerGone(w);
        // The refused message's own request, retired as every refused one.
        const [refused, ...others] = await readdir(join(w.dir, 'queue'));
        assert.deepEqual([refused?.startsWith('.said-'), refused?.includes(record!.input!.request_id), others], [true, false, []]);
        await rm(join(w.dir, 'queue', refused!));
        await untouched(undefined);
        const aborted = await runCli(w.env, ['abort', 'app', T]);
        assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
        assert.equal((await jobOf(w)).state, 'aborted');
      } finally {
        await stop(served);
      }
    });
  }

  test('its held request changed or gone between the staging and the first change, at the pickup and at a new message: refused with no attempt closed, no decision applied and no turn, and never taken again', TIMEOUT, async () => {
    const { extra, mark } = await killedAfter('intent:say');
    const swap = await swappedRequest('entry-swapped');
    const w = await stoppedAt('entry-swapped', 'turn_failed', { turns: [FAILED, FIRST, PREPARED], reviews: [CLEAN], extra: { ...extra, NODE_OPTIONS: `${extra.NODE_OPTIONS} --import=${swap.preload}` }, testEngine: true });
    const at = await stopOf(w);
    assert.equal(at.checkpoint.attempts[at.checkpoint.position.attempt!]!.disposition, 'active');
    const changed = JSON.stringify({ kind: 'say', message: 'Something else.' });
    const retired: string[] = [];
    // The staging withdrawn, all else as it was at the stop; the changed request kept under its retired name.
    const refused = async (): Promise<void> => {
      await runnerGone(w);
      assert.equal(await exists(swap.path), false, 'the request was swapped');
      const { checkpoint, job } = await stopOf(w);
      assert.deepEqual([checkpoint.continuations ?? {}, checkpoint.decisions, checkpoint.position, checkpoint.attempts, checkpoint.usage, job], [{}, at.checkpoint.decisions, at.checkpoint.position, at.checkpoint.attempts, at.checkpoint.usage, at.job]);
      assert.deepEqual([(await readdir(join(w.dir, 'queue'))).sort(), (await fakeLog(w.env)).length], [[...retired].sort(), 1]);
    };
    const { request } = await stagedCut(w, mark, 'Go on.');
    await writeFile(swap.path, changed);
    const served = await restarted(w);
    try {
      retired.push(request.replace('.say-', '.said-'));
      await refused();
      for (const bytes of [changed, JSON.stringify({ kind: 'review' }), '']) {
        await writeFile(swap.path, bytes);
        const told = await runCli(w.env, ['say', 'app', T, 'Go on.']);
        assert.notEqual(told.code, 0);
        assert.match(told.stdout + told.stderr, /The queued message is missing or changed, so it cannot be delivered\. Send it again\./);
        if (bytes !== '') {
          retired.push((await readdir(join(w.dir, 'queue'))).find((name) => !retired.includes(name))!.replace('.say-', '.said-'));
        }
        await refused();
      }
      await say({ ...w, served }, 'Name the reader.');
      await waitFor(served, T, 'ready_for_human_review', 1);
      await runnerGone(w);
      await assertEntry(w, at, 'implement', false);
      const prompts = (await eventsOf(w.env, T)).flatMap((event) => (typeof event.say === 'string' ? [String(event.prompt)] : []));
      assert.deepEqual([prompts.length, prompts[0]!.includes('Name the reader.')], [1, true], 'the refused messages were never sent');
    } finally {
      await stop(served);
    }
  });

  test('right after it was staged, a bound result of its stop then changed: the pickup refuses it before it closes an attempt, moves the cursor or launches a turn; a staging withdrawn meanwhile closes nothing either', TIMEOUT, async () => {
    const { extra, mark } = await killedAfter('intent:say');
    const w = await stoppedAt('entry-kill-source', 'review_failed', { turns: [FIRST, held('fix'), PREPARED], reviews: [FAILED, CLEAN], gates: [CLEAN, CLEAN], extra });
    const at = await stopOf(w);
    const { key } = await stagedCut(w, mark, 'Look at it again.');
    // The staging withdrawn: applying it closes nothing of the round it would leave.
    const cut = await readFile(join(w.dir, CHECKPOINT_FILE));
    const lock = await runnerLock(w);
    const { core } = side(w);
    const store = new WorkflowCheckpointStore(w.dir, at.job, await checkpointRedactor({ worktree: at.job.worktree ?? '', stateDir: w.env.state }));
    await store.dropContinuation(key);
    const withdrawn = await checkpointOf(w);
    assert.deepEqual([withdrawn.decisions.pending, withdrawn.attempts], [null, at.checkpoint.attempts]);
    await applyContinuation({ store: core, locks: core, settings: core }, at.job, key);
    assert.deepEqual(await checkpointOf(w), withdrawn);
    await writeFile(join(w.dir, CHECKPOINT_FILE), cut);
    await lock.release();
    const { attempts, joins, position } = at.checkpoint;
    const bound = Object.values(joins![position.attempt!]!.childAttempts).map((child) => attempts[child]!.resultRef).find((ref) => ref !== undefined)!;
    await appendFile(join(w.dir, bound.path), ' ');
    await stop(await restarted(w));
    const after = await checkpointOf(w);
    assert.deepEqual([after.attempts, after.position, after.decisions.applied, after.continuations ?? {}], [attempts, position, at.checkpoint.decisions.applied, {}]);
    assert.deepEqual([await jobOf(w), (await fakeLog(w.env)).length, await exists(join(w.env.home, 'fix.started'))], [at.job, 1, false]);
  });

  test('between two closures of the review round it left: the reviewer closed before the cut stays as it is, the rest is closed at the restart, and no usage is charged twice', TIMEOUT, async () => {
    const { extra, mark } = await killedAfter('intent:say');
    const w = await heldRound('entry-kill-closing', [FIRST, held('fix'), PREPARED], extra);
    await release(w, 'fix');
    const at = await stopOf(w);
    let closed: AttemptRecord | undefined;
    await pickedUp(w, mark, 'Name the reader.', 2, async (cut) => {
      assert.deepEqual(roundOf(at.checkpoint, cut), { round: 'active', claude_review: 'active', codex_gate: 'active' });
      const lock = await runnerLock(w);
      const job = await jobOf(w);
      const store = new WorkflowCheckpointStore(w.dir, job, await checkpointRedactor({ worktree: job.worktree ?? '', stateDir: w.env.state }));
      const reviewer = at.checkpoint.joins![at.checkpoint.position.attempt!]!.childAttempts.claude_review!;
      closed = (await store.interruptAttempt(reviewer, {})).attempts[reviewer];
      await lock.release();
    });
    const after = await checkpointOf(w);
    assert.deepEqual(roundOf(at.checkpoint, after), { round: 'interrupted', claude_review: 'interrupted', codex_gate: 'interrupted' });
    assert.deepEqual(after.attempts[at.checkpoint.joins![at.checkpoint.position.attempt!]!.childAttempts.claude_review!], closed);
    assert.equal(after.usage.codex_tokens.total, 2 * (1000 + 100));
    await assertEntry(w, at, 'fix', false);
  });
});

// sf settle fix of a risk the arbiter accepted (src/execution/reviews.ts): the message it becomes, its
// ledger and its settlement, each written once.
const RISK: LedgerEntry = {
  id: 'R1', iteration: 1, reviewer: 'codex', severity: 'major', path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', status: 'accepted_risk', response: '', evidence: '', reopened: 0,
  asked: 0, caused_by: '', dispute: null, settled: { decision: 'accept', note: 'Accepted over review_churn in iteration 1.', at: '2026-12-14T10:00:00.000Z', by: 'arbiter', reason: 'Only a rare edge.', resolution: 'f'.repeat(64) },
};
const REOPEN = ['settle', 'app', T, 'R1', 'fix', 'Name them.'];
const REOPENED = `The user reopened R1, a risk the arbiter accepted, to fix.

Fix this finding, and answer it in the Report's \`## Fix 1 items\` table, as for a Fix section:
- [R1, major] \`README.md\`: It greets anyone. Expected: Check the reader first. The user decided: fix. Name them.`;
const FIXED = { write: { 'README.md': 'hello named reader\n' }, text: '| R1 | fixed | Named. |' };
const entriesOf = async (w: World): Promise<unknown[]> => (await w.jobs.readLedger('app', T)).map(({ id, status, asked, settled }) => [id, status, asked, settled?.by]);
const settlesOf = async (w: World): Promise<unknown[]> => (await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'settle').map((event) => [event.id, event.decision]);

describe('a message that reopens a risk the arbiter accepted', PARALLEL, () => {
  const cuts = [
    { what: 'working was published, before the ledger is written', writer: 'state:needs_human>working', entry: ['R1', 'accepted_risk', 0, 'arbiter'], settles: 0 },
    { what: 'the ledger was written, before the settlement is recorded and the turn starts', writer: 'ledger', entry: ['R1', 'user_fix', 1, undefined], settles: 0 },
    { what: 'the settlement was recorded, before the turn starts', writer: 'event:user_action', entry: ['R1', 'user_fix', 1, undefined], settles: 1 },
  ];
  cuts.forEach(({ what, writer, entry, settles }, index) => {
    test(`its runner killed right after ${what}: sf serve's start sends it once, with the finding, and the log has one settlement`, TIMEOUT, async () => {
      const { extra, mark } = await killedAfter(writer);
      const w = await stoppedAt(`reopen-kill-${index}`, 'mr_text_missing', { turns: [FIRST, { text: 'no draft' }, FIXED, PREPARED], reviews: [CLEAN, CLEAN], extra });
      await w.jobs.writeLedger('app', T, [RISK]);
      await pickedUp(w, mark, REOPENED, 2, async () => {
        assert.deepEqual([(await jobOf(w)).state, await entriesOf(w), (await settlesOf(w)).length, await saysTold(w)], ['working', [entry], settles, []]);
      }, REOPEN);
      const [told, ...others] = await saysTold(w);
      assert.ok(String(told!.prompt).startsWith(REOPENED), String(told!.prompt));
      assert.deepEqual([others, await settlesOf(w), await entriesOf(w)], [[], [['R1', 'fix']], [['R1', 'fixed', 1, undefined]]]);
    });
  });

  // At the Fix round limit the job's ledger has a finding beside the risk that the refused Fix held back (R2).
  const limitCuts = [
    { what: 'working was published, before the ledger is written', writer: 'state:needs_human>working', entry: ['R9', 'accepted_risk', 0, 'arbiter'] },
    { what: 'the ledger was written, before the turn starts', writer: 'ledger', entry: ['R9', 'user_fix', 2, undefined] },
  ];
  limitCuts.forEach(({ what, writer, entry }, index) => {
    test(`at the Fix round limit, its runner killed right after ${what}: the message sent at sf serve's start has the risk and the other finding the limit held back, each once`, TIMEOUT, async () => {
      const { extra, mark } = await killedAfter(writer);
      const finding = (path: string): unknown => ({ output: { verdict: 'fix', summary: 'One finding.', items: [{ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity: 'major' }], accepted_sensitive: [] } });
      const turns = [FIRST, { write: { 'README.md': 'hello all\n' }, text: '| R1 | fixed | Done. |' }, { write: { 'README.md': 'hello named reader\n' }, text: '| R2 | fixed | Done. |\n| R9 | fixed | Named. |' }, PREPARED];
      const w = await stoppedAt(`reopen-limit-${index}`, 'iteration_limit', { turns, reviews: [finding('README.md'), finding('a.txt'), CLEAN], extra: { ...extra, SF_MAX_ITERATIONS: '1' } });
      await w.jobs.writeLedger('app', T, [...await w.jobs.readLedger('app', T), { ...RISK, id: 'R9' }]);
      await pickedUp(w, mark, '', 3, async () => {
        assert.deepEqual([(await jobOf(w)).state, await entriesOf(w), await saysTold(w)], ['working', [['R1', 'fixed', 1, undefined], ['R2', 'open', 2, undefined], entry], []]);
      }, ['settle', 'app', T, 'R9', 'fix', 'Name them.']);
      const [told, ...others] = await saysTold(w);
      const prompt = String(told!.prompt);
      assert.ok(prompt.startsWith('The user reopened R9, a risk the arbiter accepted, to fix.\n\nThe factory held back Fix 2 at the Fix round limit.'), prompt);
      assert.deepEqual([...prompt.matchAll(/^- \[(R\d+), major\]/gm)].map(([, id]) => id), ['R2', 'R9'], prompt);
      assert.ok(prompt.includes('The user decided: fix. Name them.') && !prompt.includes('Fix this finding,'), prompt);
      assert.deepEqual([others, await settlesOf(w), await entriesOf(w)], [[], [['R9', 'fix']], [['R1', 'fixed', 1, undefined], ['R2', 'fixed', 2, undefined], ['R9', 'fixed', 2, undefined]]]);
    });
  });

  test('refused while the user\'s checkout holds the branch: the ledger, the log and the job as they were, and the same command works once the branch is free', TIMEOUT, async () => {
    const w = await stoppedAt('reopen-branch', 'mr_text_missing', { turns: [FIRST, { text: 'no draft' }, FIXED, PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      await w.jobs.writeLedger('app', T, [RISK]);
      const job = await jobOf(w);
      git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', job.branch);
      const refused = await runCli(w.env, REOPEN);
      assert.equal(refused.code, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /is checked out in your checkout/);
      await runnerGone(w);
      assert.deepEqual([await w.jobs.readLedger('app', T), await jobOf(w), await settlesOf(w), await saysTold(w)], [[RISK], job, [], []]);
      git(w.repo, 'switch', '-q', 'main');
      const settled = await runCli(w.env, REOPEN);
      assert.equal(settled.code, 0, settled.stdout + settled.stderr);
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      assert.deepEqual([await entriesOf(w), await settlesOf(w), (await saysTold(w)).length], [[['R1', 'fixed', 1, undefined]], [['R1', 'fix']], 1]);
    } finally {
      await stop(w.served);
    }
  });

  test('at a stop whose Fix is saved and not applied: the saved Fix\'s turn goes first and the message after it; the ledger keeps what the saved Fix changed and has the risk reopened, with one settlement', TIMEOUT, async () => {
    const name = 'reopen-saved-fix';
    const run = [['git', 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git')]];
    const turns = [{ ...FIRST, run }, { write: { 'README.md': 'hello checked reader\n' }, text: 'Fixed as saved.' }, { ...held('reopened'), text: `${FIXED.text}\n| R2 | fixed | Done. |` }, PREPARED];
    const w = await stoppedAt(name, 'fetch_failed', { turns, reviews: [CLEAN, CLEAN], origin: true });
    try {
      // What a stop right after the Fix's fix.md leaves at iteration 1; its ledger has a finding more than the job's.
      const raised: LedgerEntry = { ...RISK, id: 'R2', path: 'a.txt', status: 'open', asked: 1, settled: null };
      await w.jobs.writeLedger('app', T, [RISK]);
      await w.jobs.writeLegacyFixIndex('app', T, []);
      await w.jobs.writeFixLedger('app', T, 1, { ledger: [RISK, raised], action: 'tests', by: 'factory', counts: {}, note: { results: ['tests-1.json'] } });
      await w.jobs.writeFix('app', T, { kind: 'iteration', n: 1 }, '## Fix 1: Tests\n\nThe tests failed before the stop.\n');
      git(w.repo, 'remote', 'set-url', 'origin', join(temp, `${name}-repo-origin.git`));
      const settled = await runCli(w.env, REOPEN);
      assert.equal(settled.code, 0, settled.stdout + settled.stderr);
      await started(w, 'reopened');
      assert.deepEqual(await w.jobs.readLedger('app', T).then((ledger) => ledger.map((entry) => [entry.id, entry.status, entry.asked, entry.settled?.note])), [['R1', 'user_fix', 1, 'Name them.'], ['R2', 'open', 1, undefined]]);
      assert.deepEqual(await settlesOf(w), [['R1', 'fix']]);
      await release(w, 'reopened');
      await waitFor(w.served, T, 'ready_for_human_review', 2);
      await runnerGone(w);
      const prompts = (await fakeLog(w.env)).map((each) => each.prompt);
      assert.ok(prompts[1]!.startsWith(`/implement .software-factory/${T}.md Fix 1\n`), prompts[1]);
      assert.ok(prompts[2]!.startsWith(REOPENED), prompts[2]);
      assert.deepEqual([await entriesOf(w), await settlesOf(w), (await saysTold(w)).length], [[['R1', 'fixed', 1, undefined], ['R2', 'fixed', 1, undefined]], [['R1', 'fix']], 1]);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('taken after its run was pinned to the classic engine, so outside a journal: refused, its request dropped, and the ledger, the log and the job as they were', TIMEOUT, async () => {
    const w = await stoppedAt('reopen-pinned', 'mr_text_missing', { turns: [FIRST, { text: 'no draft' }], reviews: [CLEAN] });
    try {
      await w.jobs.writeLedger('app', T, [RISK]);
      const lock = await runnerLock(w);
      const { core } = side(w);
      const pinned = await core.locked(async () => pinClassic({ store: core, locks: core, settings: core }, await jobOf(w), 'command'));
      await lock.release();
      assert.equal(pinned.workflow_superseded, 'command');
      const now = async (): Promise<unknown[]> => [await w.jobs.readLedger('app', T), await readFile(join(w.dir, 'events.jsonl'), 'utf8'), await jobOf(w)];
      const before = await now();
      // As the command queues it when the run was pinned after the command checked it.
      const id = await enqueue(w.dir, { kind: 'say', message: 'The user reopened R1, a risk the arbiter accepted, to fix.', reopens: { id: 'R1', note: 'Name them.' } });
      const ran = await runCli(w.env, ['run', 'app', T]);
      assert.equal(ran.code, 0, ran.stdout + ran.stderr);
      assert.deepEqual(JSON.parse(await readFile(join(w.dir, 'replies', `${id}.json`), 'utf8')), { ok: false, error: { code: 'invalid_state', message: 'The run is on the classic engine now. Nothing was changed. Send sf settle again.' } });
      assert.deepEqual([await now(), await readdir(join(w.dir, 'queue'))], [before, [`.said-${id}.json`]]);
    } finally {
      await stop(w.served);
    }
  });

  test('taken by the runner once the job is working: refused, told to no turn, and the risk stays accepted', TIMEOUT, async () => {
    const w = await workingOn('reopen-working', [{ ...FIRST, startFile: 'first.started', hangTool: { endAfterMs: 15_000 } }, PREPARED]);
    try {
      await w.jobs.writeLedger('app', T, [RISK]);
      // As the command queues it when the job left its stop after the command checked it.
      const id = await enqueue(w.dir, { kind: 'say', message: 'The user reopened R1, a risk the arbiter accepted, to fix.', reopens: { id: 'R1', note: 'Name them.' } });
      const reply = join(w.dir, 'replies', `${id}.json`);
      await until('the reply', () => exists(reply));
      assert.deepEqual(JSON.parse(await readFile(reply, 'utf8')), { ok: false, error: { code: 'invalid_state', message: 'sf settle needs needs_human; the job is working.' } });
      assert.deepEqual([(await jobOf(w)).state, await w.jobs.readLedger('app', T), await settlesOf(w)], ['working', [RISK], []]);
      await waitFor(w.served, T, 'ready_for_human_review', 1);
      assert.deepEqual([await w.jobs.readLedger('app', T), await saysTold(w)], [[RISK], []]);
    } finally {
      await stop(w.served);
    }
  });
});
