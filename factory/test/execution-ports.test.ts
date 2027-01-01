// The seam of SF-143: a part of the job lifecycle is built from its ports alone, without Core and
// without the other parts. StatusPart takes a real JobStore on a temporary directory and hand-made
// fakes of its other ports; its check and status read through them.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Execution } from '../src/execution.js';
import type { Workspace } from '../src/registry.js';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { IMPLEMENTER_SCRATCH_KEY, IMPLEMENTER_SESSION, prepareAgentScratch, recordScratchSession } from '../src/agent-scratch.js';
import { type Config, loadConfig } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { GATE_REVIEWER } from '../src/gate.js';
import { type Job, JobStore, oldRun } from '../src/jobs.js';
import type { LastReviewComment } from '../src/last-review.js';
import { REVIEWER } from '../src/review.js';
import { Core } from '../src/execution/core.js';
import { moveParts } from '../src/execution/archive.js';
import { landingEvidence } from '../src/execution/auto-land-eligibility.js';
import { pendingFixLaunch } from '../src/execution/continuation-effects.js';
import type { JobStorePort, LivePort, LockPort, RunnerPort, SettingsPort } from '../src/execution/ports.js';
import type { RunningReview } from '../src/execution/shared.js';
import { StartPart, type StartPeers } from '../src/execution/start.js';
import { StatusPart } from '../src/execution/status.js';
import {
  phaseMove, phaseOf, stopAction, WorkflowDispatch, type WorkflowSide, type WorkflowStop, workflowStop,
} from '../src/execution/workflow-dispatch.js';
import { checkpointStore, servePickup, workflowReplay, validateRecovery, WorkflowRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { tryLock } from '../src/pid-lock.js';
import { enqueue, lockPath, type RunnerWork } from '../src/runner.js';
import { checkPushOids, readyStep } from '../src/execution/workflow-dispatch-adapters.js';
import { WorkflowSteps } from '../src/execution/workflow-dispatch-steps.js';
import { commandClassic, recordDeliveryResult, recordPublishedResult, writeResult } from '../src/review-result-store.js';
import { attemptId, commandResult, deliveryResult, metricsOf, simplifyResult, verdictResult } from '../src/review-results.js';
import { receiptKey } from '../src/workflow-hook-checkpoint.js';
import { hookRequest } from '../src/execution/workflow-hooks.js';
import { guardedStopMessage } from '../src/execution/workflow-guarded-decisions.js';
import { heldAt, rerunHeldRound } from '../src/execution/agent-holds.js';
import { rerunRound } from '../src/execution/workflow-dispatch-hooks.js';
import { mrTurn } from './support/handoff.js';
import { until } from './support/pause.js';
import { callSocket } from '../src/ipc.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import type { Launch } from '../src/runner-process.js';
import { call, codexScript, fakeBwrapBin, fakeCodex, git, newEnv, newRepo, putTask, reviewScript, runCli, runnerPids, script, serve, stop, temp, turnsStarted, waitFor } from './support/harness.js';
import { Redactor } from '../src/redact.js';
import { questionResult, recordImplementerResult } from '../src/implementer-results.js';
import { exists } from '../src/execution/shared.js';
import { jobActions, NO_FACTS, stopFields, WORKFLOW_COMMAND_SANDBOX_STOP } from '../src/stops.js';
import { buildWorkflow, loadWorkflow } from '../src/workflow.js';
import { positionOf, type WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { continueCommandChecks, retriedCheck } from '../src/execution/workflow-command-adapters.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

function job(ticket: string, extra: Partial<Job> = {}): Job {
  const at = '2026-11-08T10:00:00.000Z';
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state: 'working', iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: at, updated_at: at, mr: null, engine: 'workflow', ...extra,
  } as Job;
}

// The ports StatusPart takes: the job store over a real JobStore, the running reviews and the
// settings, each by hand. What StatusPart must not call throws.
async function ports(reviews: Map<string, RunningReview> = new Map()): Promise<{ jobs: JobStore; store: JobStorePort; sessions: LivePort; settings: SettingsPort }> {
  const root = await mkdtemp(join(tmpdir(), 'sf-execution-ports-'));
  roots.push(root);
  const jobs = new JobStore(root);
  const refused = (what: string) => (): never => {
    throw new Error(`StatusPart called ${what}`);
  };
  const store: JobStorePort = {
    jobs,
    job: async (workspace, ticket) => {
      const found = await jobs.read(workspace, ticket);
      if (found === undefined) {
        throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
      }
      return found;
    },
    transition: refused('transition'),
  };
  const sessions: LivePort = { live: new Map(), reviews, appendLive: refused('appendLive'), afterSession: refused('afterSession') };
  const config = { stateDir: root, checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true } } as Config;
  const settings: SettingsPort = { config, handbook: '', resolve: refused('resolve'), maxRunning: undefined, archiveTicket: undefined };
  return { jobs, store, sessions, settings };
}

async function publish(jobs: JobStore, ticket: string, report: string): Promise<void> {
  const at = '2026-11-08T10:30:00.000Z';
  await jobs.writeIteration('app', ticket, {
    report, patch: Buffer.from('diff --git a/x b/x\n'),
    meta: { iteration: 1, started_at: at, ended_at: at, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null },
  });
}

// ---------- The workflow's dispatch ----------

// The ports of the workflow's side over a real JobStore: transition writes the job in its new state
// with its error and records the change.
async function workflowPorts(): Promise<{ root: string; jobs: JobStore; ports: WorkflowPorts; changes: Array<[string, string, string, string | undefined]> }> {
  const root = await mkdtemp(join(tmpdir(), 'sf-execution-workflow-'));
  roots.push(root);
  const jobs = new JobStore(root);
  const changes: Array<[string, string, string, string | undefined]> = [];
  const store: JobStorePort = {
    jobs,
    job: async (workspace, ticket) => (await jobs.read(workspace, ticket))!,
    transition: async (current, to, action, error) => {
      changes.push([current.state, to, action, error?.code]);
      const { error: _old, ...rest } = current;
      const next = { ...rest, state: to, ...(error !== undefined ? { error } : {}) } as Job;
      await jobs.write(next);
      return next;
    },
  };
  return { root, jobs, changes, ports: { store, locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work() }, settings: { config: { stateDir: root } as Config } } };
}

// The job's folder with the classic template frozen as its snapshot.
async function frozen(jobs: JobStore, ticket: string): Promise<void> {
  const workflow = (await loadWorkflow('app', await mkdtemp(join(tmpdir(), 'sf-execution-config-')))).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(jobs.dir('app', ticket), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
}

// The three old-run record variants used by refuseOldRun.
const OLD_RUNS: Array<[kind: string, old: (current: Job) => Job]> = [
  ['no engine', ({ engine: _engine, ...rest }) => rest],
  ['engine: classic', (current) => ({ ...current, engine: 'classic' })],
  ['workflow_superseded', (current) => ({ ...current, engine: 'workflow', workflow_superseded: 'move' })],
];
const oldRunRefusal = (ticket: string): { code: string; message: string } => ({
  code: 'invalid_state', message: `This run was made on the classic engine, which is gone. Start again with the files: sf abort app ${ticket}, then sf restart app ${ticket} --keep-files.`,
});

// A classic part and a workflow side that record what they are asked.
function routed(command: 'decided' | 'continue' | 'fallback' = 'fallback'): { classic: RunnerWork; side: WorkflowSide; calls: string[] } {
  const calls: string[] = [];
  const classic: RunnerWork = {
    idle: true,
    apply: async (request) => (calls.push(`classic:${request.kind}`), { classic: request.kind }),
    resume: async () => void calls.push('classic:resume()'),
    recover: async () => assert.fail('the classic part recovers nothing'),
    stop: async () => void calls.push('classic:stop()'),
  };
  const side: WorkflowSide = {
    recover: async () => void calls.push('workflow:recover'),
    firstTurn: async () => void calls.push('workflow:firstTurn'),
    command: async (_job, _request, kind, id) => {
      calls.push(`workflow:command:${kind}${id === undefined ? '' : `:${id}`}`);
      return command === 'decided' ? { kind: 'decided', result: { decided: kind } } : command === 'continue' ? { kind: 'continue', key: `command:${kind}:${id}` } : { kind: 'fallback' };
    },
    move: async () => (calls.push('workflow:move'), 'command:clean:attempt-1'),
    checkSend: async () => void calls.push('workflow:checkSend'),
    checkResume: async () => void calls.push('workflow:checkResume'),
    limitReset: async () => (calls.push('workflow:limitReset'), 'waiting'),
    resolveDecision: async () => (calls.push('workflow:resolveDecision'), { result: { request_id: '', resolution_id: '', state: 'aborted' } }),
    classicContinued: async (_job, request, key) => void calls.push(`workflow:classicContinued:${request}:${key}`),
    classicRefused: async (_job, request) => void calls.push(`workflow:classicRefused:${request}`),
  };
  return { classic, side, calls };
}

test('the dispatch refuses a command its workflow\'s side has no route for, whatever its kind, and says what works in the job\'s state; old runs are refused', async () => {
  const requests: Array<[Parameters<WorkflowDispatch['apply']>[0], string]> = [
    [{ kind: 'say', message: 'x' }, 'a message'], [{ kind: 'fix', content: 'x' }, 'a requested Fix'], [{ kind: 'clean', sensitive: [] }, 'the clean verdict'], [{ kind: 'review' }, 'Retry review'],
    [{ kind: 'accept' }, 'Accept'], [{ kind: 'settle', id: 'R1', decision: 'accept', note: '' }, 'Settle'], [{ kind: 'simplify' }, 'Simplify'], [{ kind: 'retry' }, 'Retry'],
  ];
  const files = 'start again with the files: sf restart app R-1 --keep-files.';
  const tell = 'Send a message instead: sf say app R-1 <message>. The agent reads it while it works.';
  const wait ='Wait until the reviews end, then send a message.';
  const change = 'Send a message that says what to change.';
  const byHand = 'Make the change by hand in the job\'s files, or start a new ticket for it.';
  // By state: the advice for a message, then for every other command.
  const advice: Array<[Job['state'], string, string]> = [
    ['needs_human', `Use Retry if the stop offers it, or ${files}`, `Send a message that says what to do next, or ${files}`],
    // A message to a working job is refused only where nothing takes it (no tellWorking, as here).
    ['working', '', tell], ['awaiting_review', wait, wait], ['ready_for_human_review', byHand, change], ['handed_over', byHand, change], ['preparing_mr', byHand, byHand],
  ];
  for (const [state, message, other] of advice) {
    for (const [request, name] of requests) {
      const { classic, side, calls } = routed();
      const dispatch = (current: Job): WorkflowDispatch => new WorkflowDispatch(classic, side, async () => current, async () => assert.fail('nothing is continued'));
      await assert.rejects(dispatch(job('R-1', { state })).apply(request), { code: 'invalid_state', message: `The workflow engine has no route for ${name} here. Nothing was changed. ${request.kind === 'say' ? message : other}`.trimEnd() });
      assert.deepEqual(calls.splice(0).filter((call) => !call.startsWith('workflow:')), []);
      for (const [kind, old] of OLD_RUNS) {
        await assert.rejects(dispatch(old(job('R-1', { state }))).apply(request), oldRunRefusal('R-1'), kind);
        assert.deepEqual(calls, [], kind);
      }
    }
  }
  // The advice reflects the state after the lock is acquired, including any old-run marker.
  const { classic, side, calls } = routed();
  const meanwhile = (left: Partial<Job>): WorkflowDispatch => {
    let current = job('R-1', { state: 'needs_human' });
    return new WorkflowDispatch(classic, { ...side, command: async () => ((current = job('R-1', left)), { kind: 'fallback' }) }, async () => current, async () => assert.fail('nothing is continued'));
  };
  await assert.rejects(meanwhile({ state: 'awaiting_review' }).apply({ kind: 'say', message: 'x' }), { code: 'invalid_state', message: `The workflow engine has no route for a message here. Nothing was changed. ${wait}` });
  await assert.rejects(meanwhile({ state: 'needs_human', workflow_superseded: 'delivery' }).apply({ kind: 'retry' }), oldRunRefusal('R-1'));
  assert.deepEqual(calls, ['workflow:checkSend']);
});

test('the dispatch asks the workflow\'s side before the classic handler runs; an old run is refused and nothing of either runs but its stop', async () => {
  const { classic, side, calls } = routed();
  side.reconcile = async () => void calls.push('workflow:reconcile');
  side.finalize = async () => void calls.push('workflow:finalize');
  for (const [kind, old] of OLD_RUNS) {
    const dispatch = new WorkflowDispatch(classic, side, async () => old(job('R-1')));
    for (const request of [{ kind: 'say', message: 'x' }, { kind: 'review' }, { kind: 'limit_reset', parkedAt: '2026-11-08T10:00:00.000Z', resume: true }] as const) {
      await assert.rejects(dispatch.apply(request), oldRunRefusal('R-1'), kind);
    }
    await dispatch.recover();
    await dispatch.resume();
    await dispatch.reconcile();
    await dispatch.finalize();
    await dispatch.stop();
    assert.deepEqual(calls.splice(0), ['classic:stop()'], kind);
  }
  const flow = new WorkflowDispatch(classic, side, async () => job('R-1'));
  await flow.apply({ kind: 'turn', prompt: 'p', images: [] });
  await flow.apply({ kind: 'resume', message: '' });
  // A command without a route is refused before its handler runs.
  await assert.rejects(flow.apply({ kind: 'say', message: 'x' }), { code: 'invalid_state', message: 'The workflow engine has no route for a message here. Nothing was changed.' });
  await flow.apply({ kind: 'move' });
  assert.equal(await flow.apply({ kind: 'limit_reset', parkedAt: '2026-11-08T10:00:00.000Z', resume: false }), 'waiting');
  await flow.recover();
  assert.deepEqual(calls.splice(0), [
    'workflow:firstTurn', 'classic:turn', 'workflow:checkResume', 'classic:resume', 'workflow:checkSend', 'workflow:move', 'classic:move',
    'workflow:limitReset', 'workflow:recover',
  ]);
  // A declared command's decision is the reply: the classic command never runs. A stock edge's
  // continuation runs the classic handler as its adapter, with its key and the request's ID.
  const decided = routed('decided');
  assert.deepEqual(await new WorkflowDispatch(decided.classic, decided.side, async () => job('R-1')).apply({ kind: 'retry' }), { decided: 'retry' });
  const continued = routed('continue');
  const adapters: string[] = [];
  const dispatch = new WorkflowDispatch(continued.classic, continued.side, async () => job('R-1', { state: 'needs_human' }),
    async (_job, key, work) => (adapters.push(key), work()));
  assert.deepEqual(await dispatch.apply({ kind: 'accept' }, 'request-1'), { classic: 'accept' });
  assert.deepEqual([decided.calls, continued.calls, adapters], [['workflow:command:retry'], ['workflow:command:accept:request-1', 'classic:accept'], ['command:accept:request-1']]);
  // A job that is gone is classic's to refuse.
  const gone = routed();
  await new WorkflowDispatch(gone.classic, gone.side, async () => undefined).apply({ kind: 'review' });
  assert.deepEqual(gone.calls, ['classic:review']);
});

test('the dispatch asks the workflow\'s side for the key of a part\'s move first and runs the classic handler under it; its refusal runs nothing', async () => {
  const ready = { state: 'ready_for_human_review' } as const;
  const { classic, side, calls } = routed();
  const under: WorkflowDispatch = new WorkflowDispatch(classic, side, async () => job('R-1', ready),
    async (_job, key, work) => (calls.push(`continue:${key}`), work()));
  assert.deepEqual([await under.apply({ kind: 'move' }), calls.splice(0)], [{ classic: 'move' }, ['workflow:move', 'continue:command:clean:attempt-1', 'classic:move']]);
  const refusal = new FactoryError('invalid_state', 'no');
  await assert.rejects(new WorkflowDispatch(classic, { ...side, move: () => Promise.reject(refusal) }, async () => job('R-1', ready), async () => assert.fail('nothing is continued')).apply({ kind: 'move' }), refusal);
  for (const [kind, old] of OLD_RUNS) {
    const dispatch = new WorkflowDispatch(classic, side, async () => old(job('R-1', ready)), async () => assert.fail('nothing is continued'));
    await assert.rejects(dispatch.apply({ kind: 'move' }), oldRunRefusal('R-1'), kind);
    assert.deepEqual(calls, [], kind);
  }
});

test('the dispatch hands a message to a working job to tellWorking with its request\'s ID, after checkSend, no command evaluated: its answer is the reply; undefined, the state the job is in by then decides; "Go on." is refused before it; an old run never asks it', async () => {
  const say = { kind: 'say' as const, message: 'Name the reader.' };
  // The job's states in turn (the last one stays), and what tellWorking answers in turn.
  const telling = (states: Job[], answers: Array<{ state: 'working'; queued: false } | undefined>, command: Parameters<typeof routed>[0] = 'fallback'): { dispatch: WorkflowDispatch; calls: string[] } => {
    const { classic, side, calls } = routed(command);
    const jobs = [...states];
    const move = (): void => void (jobs.length > 1 && jobs.shift());
    const evaluated = side.command;
    side.command = async (...args) => (move(), evaluated(...args));
    side.reconcile = async (request) => (calls.push(`workflow:reconcile:${request?.kind}`), Promise.reject(new Error('The checkpoint cannot be read.')));
    const tellWorking = async ({ id, message }: { id: string; message: string }) => (calls.push(`classic:tellWorking:${id}:${message}`), move(), answers.shift());
    return { calls, dispatch: new WorkflowDispatch({ ...classic, tellWorking }, side, async () => jobs[0], async (_job, _key, work) => work()) };
  };
  const told = { state: 'working', queued: false } as const;
  const asked = 'classic:tellWorking:q-1:Name the reader.';
  const working = job('R-1');
  const taken = telling([working], [told]);
  assert.deepEqual([await taken.dispatch.apply(say, 'q-1'), taken.calls], [told, ['workflow:checkSend', asked]]);

  // The job left working before the message was taken: applied from the start (a failed reconciliation is logged).
  const wait = 'Wait until the reviews end, then send a message.';
  const reviewed = telling([working, job('R-1', { state: 'awaiting_review' })], [undefined]);
  await assert.rejects(reviewed.dispatch.apply(say, 'q-1'), { code: 'invalid_state', message: `The workflow engine has no route for a message here. Nothing was changed. ${wait}` });
  assert.deepEqual(reviewed.calls, ['workflow:checkSend', asked, 'workflow:reconcile:say', 'workflow:checkSend', 'workflow:command:say:q-1']);
  const stopped = telling([working, job('R-1', { state: 'needs_human' })], [undefined], 'continue');
  assert.deepEqual([await stopped.dispatch.apply(say, 'q-1'), stopped.calls], [{ classic: 'say' }, ['workflow:checkSend', asked, 'workflow:reconcile:say', 'workflow:checkSend', 'workflow:command:say:q-1', 'classic:say']]);

  // No route, since the job went to working meanwhile.
  const moved = telling([job('R-1', { state: 'awaiting_review' }), working], [told]);
  assert.deepEqual([await moved.dispatch.apply(say, 'q-1'), moved.calls], [told, ['workflow:checkSend', 'workflow:command:say:q-1', asked]]);

  const goOn = telling([working], []);
  await assert.rejects(goOn.dispatch.apply({ kind: 'say', message: ' Go on.\n' }, 'q-1'), { code: 'invalid_state', message: 'The agent is already working. Nothing was changed.' });
  assert.deepEqual(goOn.calls, ['workflow:checkSend']);
  // Nobody can tell a message without its request's ID.
  const nameless = telling([working], []);
  await assert.rejects(nameless.dispatch.apply(say), { code: 'invalid_state', message: 'The workflow engine has no route for a message here. Nothing was changed.' });
  assert.deepEqual(nameless.calls, ['workflow:checkSend']);
  for (const [kind, old] of OLD_RUNS) {
    const { dispatch, calls } = telling([old(working)], []);
    await assert.rejects(dispatch.apply(say, 'q-1'), oldRunRefusal('R-1'), kind);
    assert.deepEqual(calls, [], kind);
  }
});

test('the dispatch hands a decision answer to the workflow\'s side alone: an old run refuses it; a classic-route continuation takes the workflow\'s own command route and is then carried out; one it misses is refused, the job back at its decision stop', async () => {
  const answer = { kind: 'resolve_decision' as const, request: 'a'.repeat(64), head: null, action: 'stop', payload: null, reason: 'r', actor: 'user' as const };
  const flow = routed();
  assert.deepEqual(await new WorkflowDispatch(flow.classic, flow.side, async () => job('D-1', { state: 'needs_human' })).apply(answer), { request_id: '', resolution_id: '', state: 'aborted' });
  assert.deepEqual(flow.calls, ['workflow:resolveDecision']);
  for (const [kind, old] of OLD_RUNS) {
    const { classic, side, calls } = routed();
    await assert.rejects(new WorkflowDispatch(classic, side, async () => old(job('D-1'))).apply(answer), oldRunRefusal('D-1'), kind);
    assert.deepEqual(calls, [], kind);
  }
  // A classic-route continuation (carried: what its resolution leaves) through a side whose command
  // comes to route: the calls and the adapters' keys.
  type Carried = NonNullable<Awaited<ReturnType<WorkflowSide['resolveDecision']>>['classic']>;
  const carriedOut = async (route: Parameters<typeof routed>[0], carried: Partial<Carried> = {}, change: (made: ReturnType<typeof routed>) => void = () => undefined): Promise<{ reply: unknown; calls: string[]; adapters: string[] }> => {
    const made = routed(route);
    made.side.resolveDecision = async () => (made.calls.push('workflow:resolveDecision'), { result: { request_id: 'r', resolution_id: 's', state: 'needs_human' }, classic: { key: 'decision:s', kind: 'accept', ...carried } });
    change(made);
    const adapters: string[] = [];
    const dispatch = new WorkflowDispatch(made.classic, made.side, async () => job('D-1', { state: 'needs_human' }), async (_job, key, work) => (adapters.push(key), work()));
    const reply = await dispatch.apply(answer).catch((error: unknown) => (error instanceof FactoryError ? `${error.code}: ${error.message}` : Promise.reject(error)));
    return { reply, calls: made.calls, adapters };
  };
  const receipt = { request_id: 'r', resolution_id: 's', state: 'needs_human' };
  const continued = `workflow:classicContinued:${answer.request}:decision:s`;
  const refused = `workflow:classicRefused:${answer.request}`;
  const refusal = (name: string): string => `invalid_state: The workflow engine has no route for ${name} here. Nothing was changed. Choose another answer, or start again with the files: sf abort app D-1, then sf restart app D-1 --keep-files.`;
  // Routed: a stock edge's native command as its continuation's adapter, a declared decision's outcome alone.
  assert.deepEqual(await carriedOut('continue'), { reply: receipt, calls: ['workflow:resolveDecision', 'workflow:command:accept', 'classic:accept', continued], adapters: ['command:accept:undefined'] });
  // A Retry's too, an opted-in e2e step's among them.
  assert.deepEqual(await carriedOut('continue', { kind: 'retry' }), { reply: receipt, calls: ['workflow:resolveDecision', 'workflow:command:retry', 'classic:retry', continued], adapters: ['command:retry:undefined'] });
  assert.deepEqual(await carriedOut('decided'), { reply: receipt, calls: ['workflow:resolveDecision', 'workflow:command:accept', continued], adapters: [] });
  // A miss is refused, the native command never run.
  for (const [kind, name] of [['accept', 'Accept'], ['simplify', 'Simplify'], ['retry', 'Retry']] as const) {
    assert.deepEqual(await carriedOut('fallback', { kind }), { reply: refusal(name), calls: ['workflow:resolveDecision', `workflow:command:${kind}`, refused], adapters: [] });
  }
  // A Retry that runs its held step again (heldStep) is that step's outcome; one that runs Clean again (native) is the classic
  // handler's; no command is evaluated for either.
  const heldAs = (held: { state: Job['state'] } | 'native') => (made: ReturnType<typeof routed>): void => void (made.side.heldStep = async () => held);
  assert.deepEqual(await carriedOut('continue', { kind: 'retry' }, heldAs({ state: 'preparing_mr' })), { reply: { ...receipt, state: 'preparing_mr' }, calls: ['workflow:resolveDecision', continued], adapters: [] });
  assert.deepEqual(await carriedOut('continue', { kind: 'retry' }, heldAs('native')), { reply: receipt, calls: ['workflow:resolveDecision', 'classic:retry', continued], adapters: [] });
  // A refusal, the command's own checks' (never handed to the native command) or the native command's: the job back
  // at its decision stop (the workflow side's classicRefused), then the reply; never carried out.
  const no = async (): Promise<never> => {
    throw new FactoryError('invalid_state', 'No.');
  };
  assert.deepEqual(await carriedOut('continue', {}, (made) => void (made.side.command = no)), { reply: 'invalid_state: No.', calls: ['workflow:resolveDecision', refused], adapters: [] });
  assert.deepEqual(await carriedOut('continue', {}, (made) => void (made.classic.apply = no)), { reply: 'invalid_state: No.', calls: ['workflow:resolveDecision', 'workflow:command:accept', refused], adapters: ['command:accept:undefined'] });
});

test('MR preparation\'s command steps: a workflow Retry\'s check runs even when its record settles it (an Accept over its unavailable run), the test run fresh (no earlier pass taken over); an ordinary preparation skips a settled check, but runs a stale pass on an older merge', async () => {
  const started: Array<boolean | undefined> = [];
  const tests = { start: (_job: unknown, _workspace: unknown, _command: string, context: { fresh?: boolean }) => void started.push(context.fresh), settled: async () => false };
  const e2e = { start: () => assert.fail('no e2e command'), settled: async () => false };
  const workspace = { name: 'app', readCheckout: '/r', workCheckout: '/w', testCommand: 'npm test' } as never;
  const passed = async () => assert.fail('the tests run first');
  await continueCommandChecks(tests as never, e2e as never, job('F-1'), workspace, { testCommand: 'npm test' }, { attempts: 1, passed, retried: 'tests' });
  await continueCommandChecks(tests as never, e2e as never, job('F-1'), workspace, { testCommand: 'npm test' }, { attempts: 1, passed });
  assert.deepEqual(started, [true, undefined]);
  // Settled (passed, or accepted_failing over an unavailable run): skipped by an ordinary preparation, run by the Retry.
  let went = 0;
  const settledTests = { ...tests, settled: async () => true };
  await continueCommandChecks(settledTests as never, e2e as never, job('F-1'), workspace, { testCommand: 'npm test' }, { attempts: 1, passed: async () => void (went += 1) });
  assert.deepEqual([started.length, went], [2, 1]);
  await continueCommandChecks(settledTests as never, e2e as never, job('F-1'), workspace, { testCommand: 'npm test' }, { attempts: 1, passed, retried: 'tests' });
  assert.deepEqual(started, [true, undefined, true]);
  // The e2e Retry: settled tests and a settled e2e record, yet the e2e command runs; an ordinary preparation goes on to the MR text.
  const ran: string[] = [];
  const settledE2e = { start: (_job: unknown, _workspace: unknown, run: { command: string }) => void ran.push(run.command), settled: async () => true };
  const both = { testCommand: 'npm test', e2eCommand: 'npm run e2e' };
  await continueCommandChecks(settledTests as never, settledE2e as never, job('F-1'), workspace, both, { attempts: 1, passed: async () => void (went += 1), retried: 'e2e' });
  await continueCommandChecks(settledTests as never, settledE2e as never, job('F-1'), workspace, both, { attempts: 1, passed: async () => void (went += 1) });
  assert.deepEqual([ran, went, started.length], [['npm run e2e'], 2, 3]);
  // A settled pass on an older merge than the job's pin (stale): an ordinary preparation runs it, not
  // fresh (a pass on the same tree may still be taken over); a settled e2e beside it stays skipped.
  const asked: string[] = [];
  const stale = async (_job: unknown, check: string) => (asked.push(check), check === 'tests');
  await continueCommandChecks(settledTests as never, settledE2e as never, job('F-1'), workspace, both, { attempts: 1, passed: async () => assert.fail('the tests run first'), stale });
  assert.deepEqual([started, ran, asked], [[true, undefined, true, undefined], ['npm run e2e'], ['tests']]);
  // Its pass then goes on past the settled e2e to the MR text.
  let afterTests: Promise<void> | undefined;
  const passedOn = { ...settledTests, start: (current: unknown, at: unknown, _command: string, context: { passed: (job: unknown, at: unknown) => Promise<void> }) => void (afterTests = context.passed(current, at)) };
  await continueCommandChecks(passedOn as never, settledE2e as never, job('F-1'), workspace, both, { attempts: 1, passed: async () => void (went += 1), stale });
  await afterTests;
  assert.deepEqual([ran, went, asked], [['npm run e2e'], 3, ['tests', 'tests', 'e2e']]);
  // A pickup's interrupted tests (rerun) beside a pending e2e Retry: the tests run fresh whatever their record says, then the e2e command.
  const fresh: Array<boolean | undefined> = [];
  const interrupted = { settled: async () => true, start: (current: unknown, at: unknown, _command: string, context: { fresh?: boolean; passed: (job: unknown, at: unknown) => Promise<void> }) => void (fresh.push(context.fresh), afterTests = context.passed(current, at)) };
  await continueCommandChecks(interrupted as never, settledE2e as never, job('F-1'), workspace, both, { attempts: 1, passed: async () => assert.fail('the e2e Retry runs first'), retried: 'e2e', rerun: ['tests'] });
  await afterTests;
  assert.deepEqual([fresh, ran], [[true], ['npm run e2e', 'npm run e2e']]);
});

test('retriedCheck: the check a Retry continuation\'s destination attempt runs again (tests_unavailable: tests, e2e_unavailable: e2e) while its child is not completed; none once completed, for another attempt or without a Retry', () => {
  const at = (code: string, destination: string | null, child: 'active' | 'completed', action = 'retry'): WorkflowCheckpointV1 => ({
    position: { stepId: 'mr_prep', attempt: 'P2', iterations: 1, edgeUses: {} },
    continuations: { 'command:retry:P1': { action, original_stop: { code, message: 'm' }, continued_at: 'x', route: 'workflow', decision: {}, destination_attempt: destination } },
    joins: { P2: { childAttempts: { tests: 'T2', e2e: 'E2' } } },
    attempts: { T2: { disposition: child }, E2: { disposition: child } },
  } as unknown as WorkflowCheckpointV1);
  assert.equal(retriedCheck(at('tests_unavailable', 'P2', 'active')), 'tests');
  assert.equal(retriedCheck(at('e2e_unavailable', 'P2', 'active')), 'e2e');
  assert.equal(retriedCheck(at('tests_unavailable', 'P2', 'completed')), undefined);
  assert.equal(retriedCheck(at('tests_unavailable', 'P1', 'active')), undefined);
  assert.equal(retriedCheck(at('tests_unavailable', 'P2', 'active', 'accept')), undefined);
  assert.equal(retriedCheck(undefined), undefined);
});

test('retriedCheck after a held after hook\'s Retry: the check whose child is not completed while an interrupted attempt of it, begun no earlier than the join\'s attempt, has its original staged; none once the child completed, or when that attempt is older than the join', () => {
  const JOINED = '2026-12-15T10:00:00.000Z';
  const at = (check: 'tests' | 'e2e', child: 'active' | 'completed', heldAt: string, staged = true): WorkflowCheckpointV1 => ({
    position: { stepId: 'mr_prep', attempt: 'P2', iterations: 1, edgeUses: {} },
    joins: { P2: { childAttempts: { tests: 'T2', e2e: 'E2' } } },
    attempts: {
      P2: { stepId: 'mr_prep', startedAt: JOINED, disposition: 'active' },
      T2: { stepId: 'tests', startedAt: JOINED, disposition: check === 'tests' ? child : 'completed' }, E2: { stepId: 'e2e', startedAt: JOINED, disposition: check === 'e2e' ? child : 'active' },
      H1: { stepId: check, startedAt: heldAt, disposition: 'interrupted' },
    },
    ...(staged ? { hook_results: { H1: { original: { stepId: check, attempt: 'H1', status: 'pass', findings: [] }, ref: null } } } : {}),
  } as unknown as WorkflowCheckpointV1);
  assert.equal(retriedCheck(at('tests', 'active', JOINED)), 'tests', 'begun with the join');
  assert.equal(retriedCheck(at('e2e', 'active', '2026-12-15T10:05:00.000Z')), 'e2e', 'begun after the join');
  assert.equal(retriedCheck(at('tests', 'completed', JOINED)), undefined, 'the child completed');
  assert.equal(retriedCheck(at('tests', 'active', '2026-12-15T09:59:59.999Z')), undefined, 'older than the join');
  assert.equal(retriedCheck(at('tests', 'active', JOINED, false)), undefined, 'nothing staged');
});

test('the stop table: each reason\'s job.error with the actions the job offers for it, or a bare hold', () => {
  const edge = { edgeId: 'x', edgeIndex: 0 };
  // Without the Claude review, Accept does not wait for a clean one.
  const offered = (stop: WorkflowStop): [string, string, string[]] => {
    assert.ok(stop.kind === 'stop');
    const stopped = job('S-1', { state: 'needs_human', iteration: 2, claude_review: false, error: stop.error });
    return [stop.error.code, stop.error.message, jobActions(stopped, NO_FACTS, new Date()).actions.map((item) => item.action)];
  };
  const classicPair = { code: 'tests_unavailable', message: 'The tests could not run.' };
  assert.deepEqual(offered(workflowStop({ code: 'result_mismatch' }, 'a')), ['workflow_result_mismatch', 'Workflow result does not match the current attempt.', ['say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'result_needs_human' }, 'a')), ['workflow_result_needs_human', 'A workflow result needs your decision.', ['say', 'abort']]);
  // An unavailable check offers no Accept.
  assert.deepEqual(offered(workflowStop({ code: 'result_needs_human' }, 'tests', classicPair)), ['tests_unavailable', 'The tests could not run.', ['retry', 'say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'result_needs_human' }, 'e2e', { code: 'e2e_unavailable', message: 'm' })), ['e2e_unavailable', 'm', ['retry', 'say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'unhandled_result' }, 'a')), ['workflow_unhandled_result', 'No workflow transition handles this result.', ['say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'unhandled_result' }, 'a', { code: 'review_failed', message: 'm' })), ['review_failed', 'm', ['review', 'say', 'abort']]);
  assert.deepEqual(workflowStop({ code: 'manual_reset' }, 'a'), { kind: 'hold' });
  assert.deepEqual(workflowStop({ code: 'human_step' }, 'review_stop'), { kind: 'hold' });
  assert.deepEqual(offered(workflowStop({ code: 'human_step', ...edge }, 'ask')), ['workflow_human_step', 'The workflow is waiting for your decision.', ['say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'edge_cap', edgeId: 'tests_fix', edgeIndex: 2, cap: 2 }, 'tests', undefined, 'The tests still fail.')), ['tests_failed', 'The tests still fail.', ['accept', 'say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'edge_cap', edgeId: 'e2e_fix', edgeIndex: 3, cap: 2 }, 'e2e', undefined, 'The specs still fail.')), ['e2e_failed', 'The specs still fail.', ['accept', 'say', 'abort']]);
  // The review round's own message at its edge's cap (iterationLimitMessage); the limit of the whole job keeps its own.
  assert.deepEqual(offered(workflowStop({ code: 'edge_cap', edgeId: 'review_fix', edgeIndex: 0, cap: 2 }, 'review_round', undefined, '2 rounds made no progress.')), ['iteration_limit', '2 rounds made no progress.', ['accept', 'goon', 'say', 'restart', 'abort']]);
  assert.match(offered(workflowStop({ code: 'iteration_cap', edgeId: 'review_fix', edgeIndex: 0, cap: 2 }, 'review_round', undefined, '2 rounds made no progress.'))[1], /^This job reached its limit of 2 rounds\./);
  // Without a message, the limit of Fix rounds in words, by its cap; at review_fix what goes on from there follows.
  const limitActions = ['accept', 'goon', 'say', 'restart', 'abort'];
  const goesOn = 'The findings of the last round stay open. Go on gives it another round, a message gives that round a direction, and Accept takes the iteration as it is.';
  const reviewFix = { edgeId: 'review_fix', edgeIndex: 0 };
  for (const [cap, sent, limit] of [
    [8, 'The reviews sent this job 8 Fix rounds, the most it gets.', 'This job reached its limit of 8 rounds.'],
    [1, 'The reviews sent this job 1 Fix round, the most it gets.', 'This job reached its limit of 1 round.'],
  ] as const) {
    assert.deepEqual(offered(workflowStop({ code: 'edge_cap', ...reviewFix, cap }, 'review_round')), ['iteration_limit', `${sent}\n${goesOn}`, limitActions]);
    assert.deepEqual(offered(workflowStop({ code: 'iteration_cap', ...reviewFix, cap }, 'review_round')), ['iteration_limit', `${limit}\n${goesOn}`, limitActions]);
    assert.deepEqual(offered(workflowStop({ code: 'iteration_cap', ...edge, cap }, 'a')), ['iteration_limit', limit, limitActions]);
  }
  assert.deepEqual(offered(workflowStop({ code: 'edge_cap', ...edge, cap: 1 }, 'a')), ['workflow_edge_cap', 'Workflow edge x reached limit 1.', ['say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'unresolved_edge_cap', ...edge }, 'a')), ['workflow_unresolved_edge_cap', 'Workflow edge x has no resolved limit.', ['say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'cost_cap', usage: 'claude_usd' }, 'a')), ['workflow_cost_cap', 'Workflow cost limit reached for claude_usd.', ['say', 'abort']]);
  assert.deepEqual(offered(workflowStop({ code: 'usage_incomplete', usage: 'codex_tokens' }, 'a')), ['workflow_usage_incomplete', 'Workflow usage is incomplete for codex_tokens.', ['say', 'abort']]);
});

test('the phase moves: publish, review Fix, MR preparation and a check\'s Fix; same-phase routing none; a stop\'s action by the state it leaves', async () => {
  assert.deepEqual(phaseMove('working', 'awaiting_review'), { to: 'awaiting_review', action: 'publish' });
  assert.deepEqual(phaseMove('awaiting_review', 'working'), { to: 'working', action: 'fix' });
  assert.deepEqual(phaseMove('awaiting_review', 'preparing_mr'), { to: 'preparing_mr', action: 'prepare_mr' });
  assert.deepEqual(phaseMove('preparing_mr', 'working'), { to: 'working', action: 'tests' });
  assert.equal(phaseMove('awaiting_review', 'awaiting_review'), undefined);
  assert.equal(phaseMove('working', undefined), undefined);
  assert.equal(phaseMove('preparing_mr', 'awaiting_review'), undefined);
  assert.deepEqual([stopAction('working'), stopAction('awaiting_review'), stopAction('preparing_mr'), stopAction('paused')], ['publish', 'verdict', 'mr_turn_end', undefined]);
  const workflow = (await loadWorkflow('app', await mkdtemp(join(tmpdir(), 'sf-execution-phases-')))).workflow;
  assert.deepEqual(['implement', 'fix', 'review_round', 'review_stop', 'clean', 'simplify', 'delivery', 'mr_prep', 'tests', 'commit', 'handover', 'job'].map((id) => phaseOf(workflow, id)), [
    'working', 'working', 'awaiting_review', 'awaiting_review', 'awaiting_review', 'awaiting_review', 'preparing_mr', 'preparing_mr', 'preparing_mr', 'preparing_mr', 'preparing_mr', 'working',
  ]);
});

test('validation and the first turn: no snapshot is invalid; a snapshot without a checkpoint only on the initial working run with its first turn at the queue\'s head; the first turn begins the root\'s first step', async () => {
  const { jobs, ports } = await workflowPorts();
  const first = job('V-1', { worktree: '/work/app' });
  await jobs.write(first);
  await assert.rejects(validateRecovery(ports, first), { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
  await frozen(jobs, 'V-1');
  await assert.rejects(validateRecovery(ports, first), { code: 'workflow_recovery_invalid' });
  await enqueue(jobs.dir('app', 'V-1'), { kind: 'turn', prompt: 'p' });
  assert.equal((await validateRecovery(ports, first)).checkpoint, undefined);
  await assert.rejects(validateRecovery(ports, { ...first, iteration: 1 }), { code: 'workflow_recovery_invalid' });
  await assert.rejects(validateRecovery(ports, { ...first, state: 'awaiting_review' }), { code: 'workflow_recovery_invalid' });
  const held = await tryLock(lockPath(jobs.dir('app', 'V-1')));
  assert.ok('held' in held);
  try {
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'V-1' }), async () => undefined);
    await side.firstTurn(first);
    const checkpoint = (await validateRecovery(ports, first)).checkpoint!;
    assert.equal(checkpoint.position.stepId, 'implement');
    assert.equal(checkpoint.attempts[checkpoint.position.attempt!]!.disposition, 'active');
    assert.deepEqual(checkpoint.decisions.applied, ['entry:start']);
    // Again: the checkpoint stands as it is.
    await side.firstTurn(first);
    assert.deepEqual((await validateRecovery(ports, first)).checkpoint, checkpoint);
    // A checkpoint whose bytes are broken is invalid, and Send refuses with that error.
    await writeFile(join(jobs.dir('app', 'V-1'), CHECKPOINT_FILE), '{');
    await assert.rejects(side.checkSend(first), { code: 'workflow_recovery_invalid' });
  } finally {
    await held.held.release();
  }
});

test('the pickups: sf serve leaves owned, paused and parked jobs, and stops a running workflow job whose data is invalid; the runner\'s pickup does the same', async () => {
  const { jobs, ports, changes } = await workflowPorts();
  for (const [ticket, state] of [['P-1', 'awaiting_review'], ['P-2', 'paused'], ['P-3', 'waiting_limit'], ['P-4', 'preparing_mr']] as const) {
    await jobs.write(job(ticket, { state, iteration: 1 }));
  }
  // Left to the classic handling: the job given back as it is.
  const left = async (ticket: string, owned: boolean): Promise<void> => {
    const found = (await jobs.read('app', ticket))!;
    assert.equal(await servePickup(ports, found, owned), found);
  };
  await left('P-1', true);
  await left('P-2', false);
  await left('P-3', false);
  assert.deepEqual(changes, []);
  assert.equal(await servePickup(ports, (await jobs.read('app', 'P-1'))!, false), undefined);
  assert.deepEqual(changes.splice(0), [['awaiting_review', 'needs_human', 'recover', 'workflow_recovery_invalid']]);
  // Stopped already: a second pickup changes nothing.
  await left('P-1', false);
  const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'P-4' }), async () => undefined);
  await side.recover();
  assert.deepEqual(changes.splice(0), [['preparing_mr', 'needs_human', 'recover', 'workflow_recovery_invalid']]);
  assert.deepEqual((await jobs.read('app', 'P-4'))!.error, { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
});

test('sf serve\'s pickup reads the recovery data of a working job up to four times, 100 ms apart, before it stops the job; another error is thrown at once, and other states read once', async (t) => {
  const { jobs, ports, changes } = await workflowPorts();
  // A working job on a valid checkpoint, whose bytes are then broken.
  const working = async (ticket: string): Promise<{ record: Job; file: string; bytes: string }> => {
    const record = job(ticket, { worktree: '/work/app' });
    await jobs.write(record);
    await frozen(jobs, ticket);
    await enqueue(jobs.dir('app', ticket), { kind: 'turn', prompt: 'p' });
    const taken = await tryLock(lockPath(jobs.dir('app', ticket)));
    assert.ok('held' in taken);
    await new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket }), async () => undefined).firstTurn(record);
    await taken.held.release();
    const file = join(jobs.dir('app', ticket), CHECKPOINT_FILE);
    const bytes = await readFile(file, 'utf8');
    await writeFile(file, '{');
    return { record, file, bytes };
  };
  const [mended, broken, waiting] = [await working('R-1'), await working('R-2'), await working('R-3')];
  let pauses: number[] = [];
  let duringPause = (): void => undefined;
  t.mock.method(globalThis, 'setTimeout', (resolve: () => void, ms: number) => {
    pauses.push(ms);
    duringPause();
    return setImmediate(resolve);
  });
  // Readable again at the fourth read: nothing stops.
  duringPause = () => (pauses.length === 3 ? writeFileSync(mended.file, mended.bytes) : undefined);
  assert.equal(await servePickup(ports, mended.record, false), mended.record);
  assert.deepEqual([pauses, changes], [[100, 100, 100], []]);
  // Unreadable four times: the job stops.
  [pauses, duringPause] = [[], () => undefined];
  assert.equal(await servePickup(ports, broken.record, false), undefined);
  assert.deepEqual([pauses, changes.splice(0)], [[100, 100, 100], [['working', 'needs_human', 'recover', 'workflow_recovery_invalid']]]);
  // One read in another state, and none after an error that is not about the recovery data.
  pauses = [];
  const reviewed: Job = { ...waiting.record, state: 'awaiting_review', iteration: 1 };
  await jobs.write(reviewed);
  assert.equal(await servePickup(ports, reviewed, false), undefined);
  assert.deepEqual([pauses, changes.splice(0)], [[], [['awaiting_review', 'needs_human', 'recover', 'workflow_recovery_invalid']]]);
  const failing = Object.assign(Object.create(jobs) as JobStore, { dir: () => { throw new Error('No disk.'); } });
  await assert.rejects(servePickup({ ...ports, store: { ...ports.store, jobs: failing } }, mended.record, false), { message: 'No disk.' });
  assert.deepEqual([pauses, changes], [[], []]);
});

test('the key of a cut-off Fix launch is found over a checkpoint that cannot be read for a moment: up to four reads, 100 ms apart', async (t) => {
  const { jobs, ports } = await workflowPorts();
  const working = job('F-1', { engine: 'workflow', iteration: 1, worktree: '/work/app' });
  await openEntry(ports, jobs, working);
  // No launch of a Fix in the journal: no key.
  assert.equal(await pendingFixLaunch(ports, working), undefined);
  const store = await checkpointStore(ports, working);
  const [key] = Object.keys((await store.load())!.continuations!);
  const held = await tryLock(lockPath(jobs.dir('app', 'F-1')));
  assert.ok('held' in held);
  await store.recordContinuationEffect(key!, { kind: 'launch', selector: 'fix', input_sha256: null });
  await held.held.release();
  const file = join(jobs.dir('app', 'F-1'), CHECKPOINT_FILE);
  const bytes = await readFile(file, 'utf8');
  // readable: the pause in which the checkpoint can be read again (undefined: never).
  for (const [readable, expected] of [[1, key], [3, key], [undefined, undefined]] as const) {
    await writeFile(file, '{');
    const pauses: number[] = [];
    const clock = t.mock.method(globalThis, 'setTimeout', (resolve: () => void, ms: number) => {
      if (pauses.push(ms) === readable) {
        writeFileSync(file, bytes);
      }
      return setImmediate(resolve);
    });
    assert.equal(await pendingFixLaunch(ports, working), expected);
    clock.mock.restore();
    assert.deepEqual(pauses, Array<number>(readable ?? 3).fill(100));
  }
});

test('the workflow\'s reset: skipped unless still parked as the queue saw it; waiting before the reset; manual stamps reset_seen and holds; auto resumes once', async () => {
  const { jobs, ports } = await workflowPorts();
  const parkedAt = '2026-11-08T10:00:00.000Z';
  const past = '2026-11-08T10:30:00.000Z';
  const parked = job('L-1', { state: 'waiting_limit', iteration: 1, paused: { from: 'awaiting_review', step: 'review', at: parkedAt }, limit: { provider: 'claude', resets_at: past } });
  await jobs.write(parked);
  let resumed = 0;
  const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'L-1' }), async () => void (resumed += 1));
  assert.equal(await side.limitReset(parked, { kind: 'limit_reset', parkedAt: '2026-11-08T09:00:00.000Z', resume: true }), 'skipped');
  await jobs.write({ ...parked, limit: { provider: 'claude', resets_at: '2999-01-01T00:00:00.000Z' } });
  assert.equal(await side.limitReset(parked, { kind: 'limit_reset', parkedAt, resume: false }), 'waiting');
  assert.equal((await jobs.read('app', 'L-1'))!.limit!.reset_seen, undefined);
  await jobs.write(parked);
  assert.equal(await side.limitReset(parked, { kind: 'limit_reset', parkedAt, resume: false }), 'waiting');
  const stamped = (await jobs.read('app', 'L-1'))!;
  assert.equal(stamped.limit!.reset_seen, true);
  assert.equal(typeof stamped.limit!.notified_at, 'string');
  // A duplicate reset after the stamp is skipped.
  assert.equal(await side.limitReset(stamped, { kind: 'limit_reset', parkedAt, resume: true }), 'skipped');
  // The auto policy on a job without recovery data stops it as invalid, never resumes it.
  await jobs.write(parked);
  assert.equal(await side.limitReset(parked, { kind: 'limit_reset', parkedAt, resume: true }), 'failed');
  assert.equal((await jobs.read('app', 'L-1'))!.error?.code, 'workflow_recovery_invalid');
  assert.equal(resumed, 0);
});

test('the push\'s recorded commits: an explicit Approve or Create MR pushes only from full object ids (SHA-1 or SHA-256): the target, the prepared and the hand-over\'s commit', () => {
  const full = 'a'.repeat(40);
  const ready = { prepared_commit: full, handover: undefined };
  assert.doesNotThrow(() => checkPushOids(ready, full));
  assert.doesNotThrow(() => checkPushOids({ ...ready, prepared_commit: 'b'.repeat(64) }, 'c'.repeat(64)));
  assert.doesNotThrow(() => checkPushOids({ ...ready, prepared_commit: null }, full));
  assert.doesNotThrow(() => checkPushOids({ prepared_commit: full, handover: { saved: 'd'.repeat(40) } } as never, full));
  const refused = { code: 'invalid_state', message: 'The recorded commit is not a full object id.' };
  for (const [job, target] of [
    [ready, 'a'.repeat(39)], [ready, 'A'.repeat(40)], [ready, `${full}0`], [ready, 'a'.repeat(63)], [ready, 'main'], [ready, ''],
    [{ ...ready, prepared_commit: 'a'.repeat(41) }, full], [{ ...ready, prepared_commit: 'a'.repeat(50) }, full],
  ] as const) {
    assert.throws(() => checkPushOids(job, target), refused);
  }
  assert.throws(() => checkPushOids({ prepared_commit: null, handover: { saved: 'abc123' } } as never, full), refused);
});

// A job whose frozen workflow declares Accept on a's failure (to b), at a's completed attempt with a
// bound delivery result of the status given; the store held as its runner.
async function declared(ports: WorkflowPorts, jobs: JobStore, ticket: string, status: 'fail' | 'needs_human'): Promise<{ current: Job; attempt: string; adapter: string; path: string; release: () => Promise<void> }> {
  const template = {
    schema_version: 1, id: 'mini', facts: ['command_accept'], limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }, { id: 'b', executor: 'claude', action: 'think' }] },
    transitions: [{ id: 'accept_a', from: { node: 'a', status: 'fail' }, to: 'b', when: { fact: 'command_accept', equals: true } }],
  };
  const workflow = buildWorkflow('mini', JSON.stringify(template)).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const dir = jobs.dir('app', ticket);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  const current = job(ticket, { state: 'needs_human', iteration: 1, worktree: '/work/app', error: { code: 'tests_failed', message: 'm' } });
  await jobs.write(current);
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  const store = await checkpointStore(ports, current);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  await store.initialize({ stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
  const attempt = (await store.beginAttempt({ stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, '2026-11-08T11:00:00.000Z', [])).position.attempt!;
  const adapter = '20261108T110001000Z-0000000a';
  const written = await recordDeliveryResult(dir, deliveryResult('commit', 1, { status, reason: status === 'fail' ? 'commit failed' : 'rebase conflict' }, { startedAt: '2026-11-08T11:00:01.000Z', endedAt: '2026-11-08T11:00:02.000Z' }, adapter));
  assert.ok(written !== undefined);
  const sha256 = createHash('sha256').update(await readFile(join(dir, written.path))).digest('hex');
  await store.bindResult(attempt, { adapterAttempt: adapter, resultRef: { ...written, step: 'commit', iteration: 1, sha256 } });
  await store.completeAttempt({ stepId: 'a', attempt, status: 'fail', findings: [] }, {});
  return { current, attempt, adapter, path: join(dir, written.path), release: () => held.held.release() };
}

test('a declared command: the owner rechecks the classic guards first; the cursor\'s bound result is verified; an Accept of tests_failed over a failed commit result (not the stop\'s check) is refused', async () => {
  const { jobs, ports } = await workflowPorts();
  const guarded: string[] = [];
  let refuse = true;
  const guard = (current: Job, request: { kind: string }): void => {
    guarded.push(`${current.ticket}:${request.kind}`);
    if (refuse) {
      throw new FactoryError('invalid_state', 'not now');
    }
  };
  const proved = await declared(ports, jobs, 'D-1', 'fail');
  try {
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'D-1' }), async () => undefined, guard);
    const store = await checkpointStore(ports, proved.current);
    const before = await store.load();
    await assert.rejects(side.command(proved.current, { kind: 'accept' }, 'accept'), { code: 'invalid_state', message: 'not now' });
    assert.deepEqual(await store.load(), before);
    // An undeclared command its guard refuses changes nothing: no pin.
    await assert.rejects(side.command(proved.current, { kind: 'review' }, 'review'), { code: 'invalid_state', message: 'not now' });
    assert.deepEqual(await store.load(), before);
    assert.equal((await jobs.read('app', 'D-1'))!.workflow_superseded, undefined);
    refuse = false;
    // A sidecar changed since it was bound: invalid, nothing routed.
    const bytes = await readFile(proved.path);
    await writeFile(proved.path, Buffer.concat([bytes, Buffer.from(' ')]));
    await assert.rejects(side.command(proved.current, { kind: 'accept' }, 'accept'), { code: 'workflow_recovery_invalid' });
    assert.deepEqual(await store.load(), before);
    await writeFile(proved.path, bytes);
    // A tests_failed stop credits only the tests child of the current preparation attempt: a failed
    // commit's result (the cursor's own, no join) is refused, nothing staged or routed.
    await assert.rejects(side.command(proved.current, { kind: 'accept' }, 'accept'), { code: 'invalid_state', message: /^An Accept counts only over a proved failure/u });
    assert.deepEqual(await store.load(), before);
    assert.equal((await jobs.read('app', 'D-1'))!.workflow_decision, undefined);
    // The guard admits Review, but no declared edge handles it.
    assert.deepEqual(await side.command((await jobs.read('app', 'D-1'))!, { kind: 'review' }, 'review'), { kind: 'fallback' });
    assert.equal((await jobs.read('app', 'D-1'))!.workflow_superseded, undefined);
    assert.deepEqual(guarded, ['D-1:accept', 'D-1:review', 'D-1:accept', 'D-1:accept', 'D-1:review']);
  } finally {
    await proved.release();
  }
  const unproved = await declared(ports, jobs, 'D-2', 'needs_human');
  try {
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'D-2' }), async () => undefined, () => undefined);
    const store = await checkpointStore(ports, unproved.current);
    const before = await store.load();
    await assert.rejects(side.command(unproved.current, { kind: 'accept' }, 'accept'), { code: 'invalid_state', message: /^An Accept counts only over a proved failure/u });
    assert.deepEqual(await store.load(), before);
  } finally {
    await unproved.release();
  }
});

test('Accept over an unavailable check: hidden and refused with invalid_state', async () => {
  // Without the Claude review (the gate is the review), Accept applies at a tests stop.
  const stopped = job('U-1', { state: 'needs_human', iteration: 2, claude_review: false, error: { code: 'tests_unavailable', message: 'the backend is down' } });
  const facts = { ledger: [], review: undefined, gate: undefined, mrHost: null };
  const { actions, availability } = jobActions(stopped, facts, new Date());
  assert.deepEqual(actions.map((item) => item.action), ['retry', 'say', 'abort']);
  assert.match(availability.accept, /^an Accept counts only over a failed run/u);
  const e2e = { ...stopped, error: { code: 'e2e_unavailable', message: 'm' } };
  assert.ok(!jobActions(e2e, facts, new Date()).actions.some((item) => item.action === 'accept'));
  // A failed run's stop keeps its Accept.
  assert.ok(jobActions({ ...stopped, error: { code: 'tests_failed', message: 'm' } }, facts, new Date()).actions.some((item) => item.action === 'accept'));
  // The runner refuses the Accept, and the checkpoint stays as it was.
  const { jobs, ports } = await workflowPorts();
  await jobs.write({ ...stopped, worktree: '/work/app' });
  await frozen(jobs, 'U-1');
  await jobs.writeTests('app', 'U-1', 2, { command: 'npm test', started_at: '2026-11-08T10:00:00.000Z', ended_at: '2026-11-08T10:01:00.000Z', outcome: 'unavailable', reason: 'the backend is down' } as never);
  const held = await tryLock(lockPath(jobs.dir('app', 'U-1')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, stopped);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    await store.initialize({ stepId: 'job', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'U-1' }), async () => undefined, () => undefined);
    await assert.rejects(side.command(stopped, { kind: 'accept' }, 'accept'), { code: 'invalid_state', message: /^The test command could not run on iteration 2; an Accept counts only over a failed run/u });
    assert.equal((await jobs.read('app', 'U-1'))!.workflow_superseded, undefined);
    assert.equal((await store.load())!.superseded, undefined);
  } finally {
    await held.held.release();
  }
});

test('sf serve marks a workflow job\'s interrupted delivery step (the commit) under the runner lock it takes, before the classic recovery stops the job, and pins nothing; MR preparation\'s checks are replayed instead; a live owner\'s job is left', async () => {
  const { jobs, ports } = await workflowPorts();
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  // A job whose cursor is at the step given, its attempt begun.
  const at = async (ticket: string, stepId: string): Promise<Job> => {
    const preparing = job(ticket, { engine: 'workflow', state: 'preparing_mr', iteration: 1, worktree: '/work/app' });
    await jobs.write(preparing);
    await frozen(jobs, ticket);
    const held = await tryLock(lockPath(jobs.dir('app', ticket)));
    assert.ok('held' in held);
    const store = await checkpointStore(ports, preparing);
    const position = { stepId, attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const begun = await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', []);
    if (stepId === 'mr_prep') {
      await store.beginJoin({ groupId: 'mr_prep', groupAttempt: begun.position.attempt!, childIds: ['tests'] }, '2026-11-08T11:00:00.000Z', () => []);
    }
    await held.held.release();
    return preparing;
  };
  const committing = await at('M-1', 'commit');
  // A live owner's job is left to that runner.
  assert.equal(await servePickup(ports, committing, true), committing);
  const picked = await servePickup(ports, committing, false);
  assert.ok(picked !== undefined && !oldRun(picked));
  const store = await checkpointStore(ports, committing);
  const marked = (await store.load())!;
  assert.deepEqual([marked.superseded, marked.attempts[marked.position.attempt!]!.disposition], [undefined, 'interrupted']);
  assert.equal(await exists(lockPath(jobs.dir('app', 'M-1'))), false);
  // MR preparation's checks: its runner replays them.
  const checking = await at('M-2', 'mr_prep');
  assert.equal(await servePickup(ports, checking, false), checking);
  assert.equal((await (await checkpointStore(ports, checking)).load())!.superseded, undefined);
  assert.equal(await workflowReplay(ports, checking), true);
  assert.equal(await workflowReplay(ports, committing), false);
});

test('a commit that does not succeed: the gate completes its attempt with that status, decides nothing and pins nothing; its classic outcome stands (ADR 0006\'s delivery exception)', async () => {
  const { jobs, ports } = await workflowPorts();
  const preparing = job('K-9', { state: 'preparing_mr', iteration: 1, worktree: '/work/app' });
  await jobs.write(preparing);
  await frozen(jobs, 'K-9');
  const held = await tryLock(lockPath(jobs.dir('app', 'K-9')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, preparing);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const position = { stepId: 'commit', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const attempt = (await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', [])).position.attempt!;
    const answer = await new WorkflowSteps(ports).gate(preparing, 'commit', { status: 'needs_human' });
    // The Go on continuation runs.
    assert.deepEqual([answer.go, answer.job.workflow_superseded], [true, undefined]);
    assert.equal((await jobs.read('app', 'K-9'))!.workflow_superseded, undefined);
    const ended = (await store.load())!;
    assert.deepEqual([ended.superseded, ended.attempts[attempt]!.disposition, ended.results.commit?.status, ended.position.attempt, ended.decisions], [undefined, 'completed', 'needs_human', attempt, { pending: null, last: null, applied: [] }]);
  } finally {
    await held.held.release();
  }
});

// A job's checkout: main, and the job's branch with its one prepared commit.
async function preparedRepo(root: string, ticket: string): Promise<{ repo: string; target: string }> {
  const repo = join(root, 'repo');
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  await mkdir(repo);
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'hello\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const target = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', `${ticket}-x`);
  await writeFile(join(repo, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-q', '-m', `feat(${ticket}): Hand it over`);
  git('checkout', '-q', 'main');
  return { repo, target };
}

test('a successful hand-over whose result cannot be bound: the classic outcome stands (ADR 0006\'s delivery exception) through the real Core.transition: handed_over, its record kept, the run at its completed end', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-execution-handover-'));
  roots.push(root);
  const { repo, target } = await preparedRepo(root, 'K-8');
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo, handoff: 'checkout' } as Workspace;
  const config = { stateDir: root, review: true, gate: { on: false }, handoff: 'checkout', sensitivePaths: [] } as unknown as Config;
  const core = new Core(config, async () => workspace, () => undefined, '', { runner: { workspace: 'app', ticket: 'K-8' } });
  const preparing = job('K-8', { state: 'preparing_mr', iteration: 1, branch: 'K-8-x', worktree: repo, base_commit: target, target_commit: target });
  await core.jobs.write(preparing);
  await frozen(core.jobs, 'K-8');
  const dir = core.jobs.dir('app', 'K-8');
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  try {
    // The commit's attempt begun, its result published (the gate binds it); the hand-over will publish none.
    const store = await checkpointStore({ store: core, locks: core, settings: core }, preparing);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const position = { stepId: 'commit', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const begun = await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', []);
    const commit = begun.position.attempt!;
    assert.ok((await recordDeliveryResult(dir, deliveryResult('commit', 1, { status: 'pass', reason: null }, { startedAt: begun.attempts[commit]!.startedAt, endedAt: '2026-11-08T11:00:01.000Z' }, commit))) !== undefined);
    const record = { branch: 'K-8-x', saved: target, base: target, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-08T11:00:02.000Z', checked_at: null, step: null };
    let handedOver = 0;
    await readyStep({
      store: core, sessions: core, settings: core, lastFiles: async () => [], steps: core.steps,
      // The hand-over succeeds (its record written) and publishes no result.
      handOver: async (ready) => {
        handedOver += 1;
        const handed = { ...ready, handover: record } as Job;
        await core.jobs.write(handed);
        return { ok: true, job: handed };
      },
    }, preparing, repo, workspace, 'feat(K-8): Hand it over\n\nThe change.\n');
    const done = (await core.jobs.read('app', 'K-8'))!;
    assert.deepEqual([done.state, done.error, done.workflow_superseded, done.handover, handedOver], ['handed_over', undefined, undefined, record, 1]);
    const ended = (await store.load())!;
    assert.deepEqual([ended.superseded, ended.position.stepId, ended.results.handover?.status, (ended.decisions.last?.decision as { rule?: unknown } | undefined)?.rule], [undefined, 'handover', 'pass', { kind: 'complete' }]);
    assert.equal(ended.attempts[commit]!.resultRef?.step, 'commit');
  } finally {
    await held.held.release();
  }
});

test('the runner\'s pickup republishes a turn\'s applied decision whose publication was cut off: the review round begun, the job still working', async () => {
  const { jobs, ports } = await workflowPorts();
  const working = job('U-2', { engine: 'workflow', state: 'working', iteration: 1, worktree: '/work/app' });
  await jobs.write(working);
  await frozen(jobs, 'U-2');
  const held = await tryLock(lockPath(jobs.dir('app', 'U-2')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, working);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const implement = { stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(implement, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const attempt = (await store.beginAttempt(implement, '2026-11-08T11:00:00.000Z', ['claude'])).position.attempt!;
    await store.completeAttempt({ stepId: 'implement', attempt, status: 'pass', findings: [] }, { claude: 0 });
    await store.stageDecision(`result:${attempt}`, { source: { ...implement, attempt }, findings: [], iterationDelta: 0, kind: 'advance', to: 'review_round', rule: { kind: 'sequential' } });
    const moved = await store.applyDecision(`result:${attempt}`);
    const group = (await store.beginAttempt({ ...moved.position, ...moved.counters }, '2026-11-08T11:01:00.000Z', [])).position.attempt!;
    await store.beginJoin({ groupId: 'review_round', groupAttempt: group, childIds: ['codex_gate'] }, '2026-11-08T11:01:00.000Z', () => ['codex']);
    assert.equal(await workflowReplay(ports, working), true);
    const republished: string[] = [];
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'U-2' }), async () => undefined, () => undefined, {
      republishTurn: async (current) => void republished.push(current.state), resend: async () => assert.fail('no turn to send again'),
    });
    await side.recover();
    assert.deepEqual(republished, ['working']);
  } finally {
    await held.held.release();
  }
});

// A job working on a one-off template (implement, then the steps given), its snapshot published,
// the implement attempt begun; the lock held by this process.
async function onMini(ports: WorkflowPorts, jobs: JobStore, ticket: string, steps: readonly Record<string, unknown>[], fields: Partial<Job> = {}, recordAt: string | null = '2026-11-08T11:00:01.000Z'): Promise<{ current: Job; store: WorkflowCheckpointStore; release: () => Promise<void> }> {
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' } },
      actions: Object.fromEntries(['implement', 'claude_review', 'fix'].map((handler) => [handler, { executor: 'claude', handler }])),
    },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', executor: 'claude', action: 'implement', session: 'fresh' }, ...steps] },
  };
  const workflow = buildWorkflow('mini', JSON.stringify(template)).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const dir = jobs.dir('app', ticket);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  const current = job(ticket, { state: 'working', iteration: 1, worktree: '/work/app', session_id: 'session-1', ...fields });
  await jobs.write(current);
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  const store = await checkpointStore(ports, current);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const position = { stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} };
  await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
  await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', ['claude']);
  // The turn's own record, as a turn's end publishes it (the gate binds it); none with recordAt null.
  if (recordAt !== null) {
    await turnRecord(dir, recordAt);
  }
  return { current, store, release: () => held.held.release() };
}

test('a pin in the checkpoint alone has no effect: the pickup goes on with the workflow and writes no pin', async () => {
  const { jobs, ports } = await workflowPorts();
  const { current, store, release } = await onMini(ports, jobs, 'P-5', [], { engine: 'workflow' }, null);
  try {
    const file = join(jobs.dir('app', 'P-5'), CHECKPOINT_FILE);
    await writeFile(file, JSON.stringify({ ...(await store.load())!, superseded: 'quick_fix' }));
    // sf serve's pickup hands the job to a runner that replays it.
    assert.deepEqual(await servePickup(ports, current, false), current);
    assert.equal(await workflowReplay(ports, current), true);
    // The runner's: the interrupted attempt is replaced and its turn sent again.
    const before = (await store.load())!.position.attempt;
    let resent = 0;
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'P-5' }), async () => undefined, () => undefined, {
      resend: async (_job, replace) => {
        await replace();
        resent += 1;
      },
    });
    await side.recover();
    const after = (await store.load())!;
    assert.deepEqual([resent, after.position.stepId, after.position.attempt === before, after.superseded], [1, 'implement', false, 'quick_fix']);
    assert.equal((await jobs.read('app', 'P-5'))!.workflow_superseded, undefined);
  } finally {
    await release();
  }
});

// An Implementer record of iteration 1 that started at the time given, in the job's folder.
async function turnRecord(dir: string, at: string): Promise<void> {
  await recordImplementerResult(dir, questionResult(attemptId(at), 1, at, null));
}

// The end of both stops of a workflow that the engine cannot run: what helps the job that stands there.
const KEEPS_WORKFLOW = 'This job keeps the workflow it started with. Change the workflow file, then restart the job (sf restart), or abort it.';

test('sessions and effort through workflow-agent.ts: a review step\'s own effort reaches its launch as the attempt\'s override; the turn\'s session is recorded; a review step that resumes a session stops the job (workflow_setting_unsupported)', async () => {
  const { jobs, ports } = await workflowPorts();
  Object.assign(ports.settings.config, { reviewEffort: 'low', review: true, gate: { on: false } });
  const { current, store, release } = await onMini(ports, jobs, 'E-1', [{ id: 'claude_review', executor: 'claude', action: 'claude_review', effort: 'high', session: 'fresh' }]);
  try {
    const steps = new WorkflowSteps(ports);
    assert.equal((await steps.gate(current, 'turn', { status: 'pass' })).go, true);
    assert.equal((await jobs.read('app', 'E-1'))!.error ?? null, null);
    assert.equal((await store.load())!.sessions.claude?.implement?.reference, 'session-1');
    // The Claude review's launch takes high (SF_REVIEW_EFFORT is low); no other launch is overridden.
    assert.deepEqual(await steps.override(current, 'claude_review'), { effort: 'high', fresh: true, launch: { stepId: 'claude_review', attempt: (await store.load())!.position.attempt! } });
    assert.equal(await steps.override(current, 'codex_gate'), undefined);
  } finally {
    await release();
  }
  const resuming = await onMini(ports, jobs, 'E-2', [{ id: 'claude_review', executor: 'claude', action: 'claude_review', session: { resume: 'implement' } }]);
  try {
    assert.equal((await new WorkflowSteps(ports).gate(resuming.current, 'turn', { status: 'pass' })).go, false);
    const stopped = (await jobs.read('app', 'E-2'))!;
    assert.deepEqual([stopped.state, stopped.error?.code], ['needs_human', 'workflow_setting_unsupported']);
    assert.match(stopped.error!.message, /the step claude_review resumes a session, which a review session does not take/);
    assert.ok(stopped.error!.message.endsWith(`. ${KEEPS_WORKFLOW}`), stopped.error!.message);
  } finally {
    await resuming.release();
  }
});

test('the gate fails closed: a completed turn with no readable record inside its start-time bound (none, or an earlier run\'s) is not routed on; the job stops with workflow_result_mismatch on the other row', async () => {
  const { jobs, ports } = await workflowPorts();
  Object.assign(ports.settings.config, { review: true, gate: { on: false } });
  const review = [{ id: 'claude_review', executor: 'claude', action: 'claude_review', session: 'fresh' }];
  // No record at all; then a record that started before the attempt began (an earlier run's).
  for (const [ticket, recordAt] of [['E-5', null], ['E-6', '2026-11-08T10:59:00.000Z']] as const) {
    const { current, store, release } = await onMini(ports, jobs, ticket, review, {}, recordAt);
    try {
      assert.equal((await new WorkflowSteps(ports).gate(current, 'turn', { status: 'pass' })).go, false);
      const stopped = (await jobs.read('app', ticket))!;
      assert.deepEqual([stopped.state, stopped.error?.code, stopFields(stopped, new Date()).stop_code], ['needs_human', 'workflow_result_mismatch', 'other']);
      // Not routed: the turn's attempt stays as it was, unbound, no decision applied.
      const kept = (await store.load())!;
      const attempt = kept.attempts[kept.position.attempt!]!;
      assert.deepEqual([kept.position.stepId, attempt.disposition, attempt.resultRef, kept.decisions.applied], ['implement', 'active', undefined, []]);
    } finally {
      await release();
    }
  }
});

test('a step completed in passing (the simplification pass at MR preparation\'s gate) binds only a result inside its start-time bound: the start of the attempt whose decision led to it (Clean\'s); an earlier run\'s stops the job (workflow_result_mismatch)', async () => {
  const { jobs, ports } = await workflowPorts();
  Object.assign(ports.settings.config, { review: true, gate: { on: false } });
  const scrub = new Redactor({ cwd: '/work/app', secrets: [] });
  for (const [ticket, ranAt] of [['S-1', '2026-11-08T11:00:30.000Z'], ['S-2', '2026-11-08T10:59:00.000Z']] as const) {
    const preparing = job(ticket, { state: 'preparing_mr', iteration: 1, worktree: '/work/app', simplify_iteration: 1 });
    await jobs.write(preparing);
    await frozen(jobs, ticket);
    // The pass's own result: after Clean's attempt began (S-1), or before it (S-2).
    const iterations = join(jobs.dir('app', ticket), 'iterations', '001');
    await mkdir(iterations, { recursive: true });
    await writeResult(join(iterations, 'simplify.json'), ranAt, (attempt) => simplifyResult(1, [], 'simplify', metricsOf({ startedAt: ranAt, endedAt: ranAt, role: 'advisory' }, scrub), scrub, attempt));
    const held = await tryLock(lockPath(jobs.dir('app', ticket)));
    assert.ok('held' in held);
    try {
      const store = await checkpointStore(ports, preparing);
      const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
      const position = { stepId: 'clean', attempt: null, iterations: 0, edgeUses: {} };
      await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
      await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', []);
      await new WorkflowSteps(ports).gate(preparing, 'prepare', { status: 'pass' }, { expect: ['tests', 'e2e', 'mr_text'] });
      const after = (await store.load())!;
      const simplify = Object.values(after.attempts).find((attempt) => attempt.stepId === 'simplify')!;
      if (ticket === 'S-1') {
        assert.deepEqual([simplify.disposition, simplify.resultRef?.step], ['completed', 'simplify']);
      } else {
        assert.deepEqual([simplify.disposition, simplify.resultRef, (await jobs.read('app', ticket))!.error?.code], ['active', undefined, 'workflow_result_mismatch']);
      }
    } finally {
      await held.held.release();
    }
  }
});

test('a check whose classic record attaches a result that started before the check\'s attempt is not bound or routed: the job stops (workflow_result_mismatch)', async () => {
  const { jobs, ports } = await workflowPorts();
  Object.assign(ports.settings.config, { review: true, gate: { on: false } });
  const preparing = job('S-3', { state: 'preparing_mr', iteration: 1, worktree: '/work/app' });
  await jobs.write(preparing);
  await frozen(jobs, 'S-3');
  const dir = jobs.dir('app', 'S-3');
  // An earlier run's passing result, valid at its canonical path, attached by the tests record.
  const ranAt = '2026-11-08T10:59:00.000Z';
  const passed = { status: 'pass' as const, reason: null, classicReason: null, reusedFrom: null };
  const written = await writeResult(commandClassic(dir, 'tests', 1), ranAt, (attempt) => commandResult('tests', 1, passed, { evidence: [], omissions: [] }, { startedAt: ranAt, endedAt: ranAt }, undefined, attempt));
  const attached = basename(written).replace(/^tests-1\.result-|\.json$/g, '');
  await jobs.writeTests('app', 'S-3', 1, { command: 'npm test', started_at: ranAt, ended_at: ranAt, outcome: 'passed', workflow_result: { attempt: attached } } as never);
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, preparing);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const position = { stepId: 'mr_prep', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const group = (await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', [])).position.attempt!;
    await store.beginJoin({ groupId: 'mr_prep', groupAttempt: group, childIds: ['tests'] }, '2026-11-08T11:00:00.000Z', () => []);
    assert.equal((await new WorkflowSteps(ports).gate(preparing, 'tests', { status: 'pass' })).go, false);
    assert.equal((await jobs.read('app', 'S-3'))!.error?.code, 'workflow_result_mismatch');
    const kept = (await store.load())!;
    const tests = kept.attempts[kept.joins![group]!.childAttempts.tests!]!;
    assert.deepEqual([tests.disposition, tests.resultRef], ['active', undefined]);
  } finally {
    await held.held.release();
  }
});

test('sessions through workflow-agent.ts: a Fix step that runs fresh makes the Fix round start a fresh session though the job\'s fix_session resumes', async () => {
  const { jobs, ports } = await workflowPorts();
  Object.assign(ports.settings.config, { review: true, gate: { on: false } });
  const { current, store, release } = await onMini(ports, jobs, 'E-3', [{ id: 'fix', executor: 'claude', action: 'fix', session: 'fresh' }], { fix_session: 'resume' });
  try {
    const steps = new WorkflowSteps(ports);
    // Before the Fix step's attempt begins, the launch keeps its own settings.
    assert.equal(await steps.override(current, 'fix'), undefined);
    assert.equal((await steps.gate(current, 'turn', { status: 'pass' })).go, true);
    assert.equal((await store.load())!.position.stepId, 'fix');
    assert.deepEqual(await steps.override(current, 'fix'), { fresh: true, launch: { stepId: 'fix', attempt: (await store.load())!.position.attempt! } });
  } finally {
    await release();
  }
});

// A workflow job awaiting review whose cursor is at the review round, its join planning the gate
// alone, the iteration's gate skipped by its gate level (so the gate's own record says nothing); the
// lock held by this process; the release returned.
async function atReview(ports: WorkflowPorts, jobs: JobStore, ticket: string): Promise<{ current: Job; release: () => Promise<void> }> {
  Object.assign(ports.settings.config, { review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 });
  const current = job(ticket, { state: 'awaiting_review', iteration: 1, worktree: '/work/app', claude_review: false });
  await jobs.write(current);
  await frozen(jobs, ticket);
  await publish(jobs, ticket, `# Report: ${ticket}, iteration 1`);
  await jobs.writeGateLevel('app', ticket, 1, { level: 'none', reasons: ['small'], ran: false, files: 1, lines: 1, at: '2026-11-08T11:00:00.000Z' });
  const held = await tryLock(lockPath(jobs.dir('app', ticket)));
  assert.ok('held' in held);
  const store = await checkpointStore(ports, current);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const position = { stepId: 'review_round', attempt: null, iterations: 0, edgeUses: {} };
  await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: { SF_MAX_ITERATIONS: 3, SF_GATE_MAX_ROUNDS: 5 } });
  const group = (await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', [])).position.attempt!;
  await store.beginJoin({ groupId: 'review_round', groupAttempt: group, childIds: ['codex_gate'] }, '2026-11-08T11:00:00.000Z', () => ['codex']);
  return { current, release: () => held.held.release() };
}

test('a classic Fix round while every reviewer is clean (the factory\'s own items, the ledger) still takes review_fix: the join blocks with the round\'s Fix item, the cursor goes to fix', async () => {
  const { jobs, ports } = await workflowPorts();
  const { current, release } = await atReview(ports, jobs, 'X-1');
  try {
    const answer = await new WorkflowSteps(ports).gate(current, 'review', { status: 'findings' }, { expect: ['fix'] });
    assert.equal(answer.go, true);
    const checkpoint = (await (await checkpointStore(ports, current)).load())!;
    assert.deepEqual([checkpoint.position.stepId, checkpoint.counters.edgeUses[0]], ['fix', 1]);
    assert.deepEqual(checkpoint.results.codex_gate?.findings.map((finding) => [finding.severity, finding.source]), [['major', 'factory']]);
  } finally {
    await release();
  }
});

// A reviewer's clean record and unified result of iteration 1 published at the time given: Claude's
// (its cost 0.5) or the gate's (its tokens).
async function reviewerRecord(jobs: JobStore, current: Job, step: 'claude_review' | 'codex_gate', at: string): Promise<void> {
  const tokens = { input: 300, cached_input: 0, output: 200 };
  const output = { verdict: 'clean' as const, summary: 'Read.', items: [], accepted_sensitive: [] };
  const ref = await recordPublishedResult(jobs, current, step, 1, at, (scrub, attempt) => verdictResult(step, 1, output, step === 'claude_review' ? 'claude' : 'codex', metricsOf({
    startedAt: at, endedAt: at, ...(step === 'codex_gate' ? { tokens } : { costUsd: 0.5 }), role: 'joint',
  }, scrub), scrub, attempt), () => undefined);
  assert.ok(ref !== undefined);
  await (step === 'claude_review' ? jobs.writeReview('app', current.ticket, 1, { reviewer: 'claude', ...output, cost_usd: 0.5, started_at: at, ended_at: at, result_attempt: ref })
    : jobs.writeGate('app', current.ticket, 1, { reviewer: 'codex', ...output, tokens, started_at: at, ended_at: at, result_attempt: ref }));
}

// A workflow job awaiting review whose round plans both reviewers, its frozen workflow giving Claude's
// review a during and an after hook whose script is in no settings folder (so it fails without a
// sandbox); each reviewer's record and unified result published (Claude's cost, the gate's tokens);
// the lock held by this process. hooked false: the classic workflow as it is, no hook.
async function atHookedReview(ports: WorkflowPorts, jobs: JobStore, ticket: string, hooked = true): Promise<{ current: Job; children: Record<string, string>; group: string; store: WorkflowCheckpointStore; release: () => Promise<void> }> {
  Object.assign(ports.settings.config, { review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5, worktreeRoot: join(ports.settings.config.stateDir, 'worktrees') });
  const current = job(ticket, { state: 'awaiting_review', iteration: 1, worktree: '/work/app', engine: 'workflow' } as Partial<Job>);
  await jobs.write(current);
  const workflow = (await loadWorkflow('app', await mkdtemp(join(tmpdir(), 'sf-execution-config-')))).workflow;
  const flow = JSON.parse(JSON.stringify(workflow.flow)) as { children: Array<{ id: string; children?: Array<Record<string, unknown>> }> };
  flow.children.find((node) => node.id === 'review_round')!.children![0]!.hooks = { during: { started: ['gone'] }, after: ['gone'] };
  const withHooks = { ...workflow, bindings: { ...workflow.bindings, hooks: { gone: { script: 'gone-hook', sha256: '0'.repeat(64), timeout_ms: 1000 } } }, flow } as unknown as typeof workflow;
  const frozenWorkflow = hooked ? withHooks : workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow: frozenWorkflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(jobs.dir('app', ticket), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  await publish(jobs, ticket, `# Report: ${ticket}, iteration 1`);
  for (const step of ['claude_review', 'codex_gate'] as const) {
    await reviewerRecord(jobs, current, step, '2026-11-08T11:30:00.000Z');
  }
  const held = await tryLock(lockPath(jobs.dir('app', ticket)));
  assert.ok('held' in held);
  const store = await checkpointStore(ports, current);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const position = { stepId: 'review_round', attempt: null, iterations: 0, edgeUses: {} };
  await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: { SF_MAX_ITERATIONS: 3, SF_GATE_MAX_ROUNDS: 5 } });
  const group = (await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', [])).position.attempt!;
  const joined = await store.beginJoin({ groupId: 'review_round', groupAttempt: group, childIds: ['claude_review', 'codex_gate'] }, '2026-11-08T11:00:00.000Z', (childId) => (childId === 'codex_gate' ? ['codex'] : ['claude']));
  return { current, children: joined.joins![group]!.childAttempts, group, store, release: () => held.held.release() };
}

test('a parallel review whose reviewer\'s hook failed: the other reviewer, ended too, drains with its published original and measured usage; no join decides; the job holds on hook_failed (an after hook failing at the boundary, or a stop recorded before it)', async () => {
  for (const when of ['after', 'during'] as const) {
    const { jobs, ports } = await workflowPorts();
    const ticket = when === 'after' ? 'X-8' : 'X-9';
    const { current, children, group, store, release } = await atHookedReview(ports, jobs, ticket);
    try {
      if (when === 'during') {
        // Claude's review's during hook failed while it ran: the run's durable stop, recorded before the boundary.
        await store.recordHookReceipt({
          schema_version: 1, key: receiptKey(children.claude_review!, 'during', 'started', 'gone'), attempt: children.claude_review!, step_id: 'claude_review', trigger: 'during', event: 'started',
          hook_id: 'gone', started_at: '2026-11-08T11:10:00.000Z', ended_at: '2026-11-08T11:10:00.000Z', outcome: 'failed', reason: 'script_missing', additions: null,
        });
      }
      const answer = await new WorkflowSteps(ports).gate(current, 'review', { status: 'pass' }, { expect: ['clean'] });
      assert.equal(answer.go, false, when);
      const stopped = (await jobs.read('app', ticket))!;
      assert.deepEqual([stopped.state, stopped.error?.code], ['needs_human', 'hook_failed'], when);
      const checkpoint = (await store.load())!;
      // The gate, ended with its tokens, drained: completed with its own result and usage.
      assert.deepEqual([checkpoint.attempts[children.codex_gate!]!.disposition, checkpoint.results.codex_gate?.status, checkpoint.usage.codex_tokens], ['completed', 'pass', { total: 500, complete: true }], when);
      assert.equal(checkpoint.attempts[children.claude_review!]!.disposition, 'completed', when);
      if (when === 'during') {
        assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.5, complete: true }, 'drained with its cost');
      }
      // No join decided: the round's attempt is still active, no decision made.
      assert.deepEqual([checkpoint.attempts[group]!.disposition, checkpoint.decisions.last], ['active', null], when);
      assert.deepEqual(checkpoint.hook_receipts!.map((receipt) => [receipt.step_id, receipt.trigger, receipt.outcome]), [['claude_review', when, 'failed']], when);
    } finally {
      await release();
    }
  }
});

test('a parallel review whose reviewer\'s after hook is held (its sandbox could not start, or a protected path changed), the first or the later one: the job stops at needs_human with that hold; Go on, or the stop\'s Retry, reruns the round, every reviewer on a new attempt, and each after hook runs there', { timeout: 600_000 }, async () => {
  const cases: Array<[string, readonly string[], 'say' | 'retry', 'unavailable' | 'changed']> = [
    ['H-1', ['claude_review', 'codex_gate'], 'say', 'unavailable'], ['H-2', ['codex_gate'], 'say', 'unavailable'],
    ['H-3', ['claude_review', 'codex_gate'], 'retry', 'unavailable'], ['H-4', ['claude_review', 'codex_gate'], 'retry', 'changed'],
  ];
  for (const [ticket, after, how, hold] of cases) {
    await heldReviewRetry(ticket, after, how, hold);
  }
});

test('an after hook held at the tests (a test command configured; the hook\'s sandbox does not start) or at the MR text (a protected path changed): sf retry runs the step again on a new attempt, which the hook\'s ok receipt names, and the job reaches ready', { timeout: 600_000 }, async () => {
  await heldReviewRetry('H-5', ['tests'], 'retry', 'unavailable');
  await heldReviewRetry('H-6', ['mr_text'], 'retry', 'changed');
});

// A review round's after hook hold as #halted publishes it, cut short at the given point: the job at
// needs_human with the hook's native stop, its state change logged at since (heldAt reads it). The
// gate's attempt was completed before the hold, as a sibling that ended first is; Claude's review is
// the held one (active). cut: none (the hold published, no reviewer begun anew) or half (Claude's
// review replaced since, the gate's completed attempt not yet).
async function heldRound(ports: WorkflowPorts, jobs: JobStore, ticket: string, cut: 'none' | 'half', hooked = true): Promise<{ held: Job; since: string; children: Record<string, string>; group: string; store: WorkflowCheckpointStore; release: () => Promise<void> }> {
  const { current, children, group, store, release } = await atHookedReview(ports, jobs, ticket, hooked);
  await store.completeChild(group, { stepId: 'codex_gate', attempt: children.codex_gate!, status: 'pass', findings: [] }, [], { codex: 500 });
  const since = new Date().toISOString();
  const error = { code: 'sandbox_unavailable', message: WORKFLOW_COMMAND_SANDBOX_STOP };
  const held = { ...current, state: 'needs_human', error, updated_at: since } as Job;
  await jobs.write(held);
  await jobs.appendEvent('app', ticket, { ts: since, iteration: 1, state: { from: 'awaiting_review', to: 'needs_human', error } });
  if (cut === 'half') {
    await store.replaceChild(group, 'claude_review', new Date(Date.parse(since) + 1).toISOString(), { claude: 0.5 }, ['claude']);
  }
  return { held, since, children, group, store, release };
}

test('rerunRound since the hold (heldAt), on a round as the hold left it and on one half replaced: every reviewer ends on an attempt begun at or after the hold, its usage charged once, no completion left; a second call writes nothing and keeps a completion made since', async () => {
  for (const cut of ['none', 'half'] as const) {
    const { jobs, ports } = await workflowPorts();
    const ticket = cut === 'none' ? 'R-1' : 'R-2';
    const { held, children, group, store, release } = await heldRound(ports, jobs, ticket, cut);
    try {
      const since = (await heldAt(jobs, held))!;
      assert.equal(since, held.updated_at, cut);
      const rerun = await rerunRound(ports, held, group, since);
      const fresh = rerun.joins![group]!.childAttempts;
      for (const childId of ['claude_review', 'codex_gate']) {
        const record = rerun.attempts[fresh[childId]!]!;
        assert.notEqual(fresh[childId], children[childId], `${cut}: ${childId} on a new attempt`);
        assert.ok(record.disposition === 'active' && record.startedAt >= since, `${cut}: ${childId} begun at or after the hold`);
      }
      assert.deepEqual([rerun.usage.claude_usd, rerun.usage.codex_tokens, rerun.joins![group]!.completions], [{ total: 0.5, complete: true }, { total: 500, complete: true }, []], cut);
      assert.equal(rerun.attempts[children.claude_review!]!.disposition, 'interrupted', cut);
      // A reviewer of the rerun completes; the call again changes nothing, that completion kept.
      await store.completeChild(group, { stepId: 'codex_gate', attempt: fresh.codex_gate!, status: 'pass', findings: [] }, [], {});
      const file = join(jobs.dir('app', ticket), CHECKPOINT_FILE);
      const bytes = await readFile(file);
      const again = await rerunRound(ports, held, group, since);
      assert.ok(bytes.equals(await readFile(file)), `${cut}: the second call writes nothing`);
      assert.equal(again.joins![group]!.completions.length, 1, `${cut}: the completion made since kept`);
    } finally {
      await release();
    }
  }
});

test('rerunHeldRound at a reviewer\'s after hook hold, as the hold left it and half replaced: every reviewer starts the rerun on a new attempt, and the rerun\'s review gate binds its results with no checkpoint_conflict', async () => {
  for (const cut of ['none', 'half'] as const) {
    const { jobs, ports } = await workflowPorts();
    const ticket = cut === 'none' ? 'R-3' : 'R-4';
    const { held, since, children, group, store, release } = await heldRound(ports, jobs, ticket, cut, false);
    try {
      let reviewed: Job | undefined;
      const startReview = async (next: Job): Promise<void> => {
        // The rerun's reviewers: each round's attempt begun anew before its new record and result.
        const checkpoint = (await store.load())!;
        for (const childId of ['claude_review', 'codex_gate']) {
          const record = checkpoint.attempts[checkpoint.joins![group]!.childAttempts[childId]!]!;
          assert.ok(record.disposition === 'active' && record.startedAt >= since && checkpoint.joins![group]!.childAttempts[childId] !== children[childId], `${cut}: ${childId} begun anew`);
        }
        const at = new Date(Date.now() + 1000).toISOString();
        for (const step of ['claude_review', 'codex_gate'] as const) {
          await reviewerRecord(jobs, next, step, at);
        }
        reviewed = next;
      };
      const answer = await rerunHeldRound(ports, startReview, held, 'Go on.');
      assert.deepEqual(answer, { state: 'awaiting_review', queued: false }, cut);
      const gated = await new WorkflowSteps(ports).gate(reviewed!, 'review', { status: 'pass' }, { expect: ['clean'] });
      assert.equal(gated.go, true, `${cut}: ${JSON.stringify(gated.job.error ?? null)}`);
      const done = (await store.load())!;
      const fresh = done.joins?.[group]?.childAttempts ?? {};
      for (const childId of ['claude_review', 'codex_gate']) {
        const record = done.attempts[fresh[childId] ?? '']!;
        assert.ok(record.disposition === 'completed' && record.resultRef !== undefined && record.startedAt >= since, `${cut}: ${childId} bound on its new attempt`);
      }
      assert.equal(done.attempts[group]!.disposition, 'completed', `${cut}: the round decided on the rerun`);
    } finally {
      await release();
    }
  }
});

// One held after hook through sf serve and its runner: a workflow job whose steps' after hooks are the
// given ones' (the first to run is held until allowed: its sandbox does not start, or it changes a
// protected path, the worktree's .codex), the hold published, then Go on (sf say) or the stop's Retry
// (sf retry) as the command. At the review round's reviewers it reruns the round; at the tests or the
// MR text (sf retry) it runs that step again on a new attempt. The job then goes on to ready.
async function heldReviewRetry(ticket: string, after: readonly string[], how: 'say' | 'retry', hold: 'unavailable' | 'changed'): Promise<void> {
  const atRound = after.every((id) => id === 'claude_review' || id === 'codex_gate');
  // A bwrap that holds a hook's run until the allow file exists (exits before the start, having
  // written a file under .codex in the run's folder when the hold is a change); every other run, and the hook's
  // once allowed, goes to the tests' fake bwrap.
  const bin = await mkdtemp(join(tmpdir(), 'sf-execution-held-'));
  roots.push(bin);
  const allow = join(bin, 'allow');
  await writeFile(join(bin, 'bwrap'), [
    '#!/bin/sh', 'hook=0', 'chdir=', 'prev=', 'for arg in "$@"; do', '  [ "$prev" = "--chdir" ] && chdir="$arg"', '  case "$arg" in *sf-test-held-hook*) hook=1 ;; esac', '  prev="$arg"', 'done',
    `if [ "$hook" = 1 ] && [ ! -e "${allow}" ]; then`, ...(hold === 'changed' ? ['  mkdir -p "$chdir/.codex" && touch "$chdir/.codex/sf-test-held"'] : []), '  exit 1', 'fi', `exec "${join(fakeBwrapBin, 'bwrap')}" "$@"`, '',
  ].join('\n'), { mode: 0o755 });
  const env = await newEnv(`held-review-${ticket}`, {
    SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex, PATH: `${bin}${delimiter}${fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`,
  });
  const repo = await newRepo(env, `held-review-${ticket}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  // The registered hook (it answers with nothing to add) and the workspace's overlay giving the reviewers their after hooks.
  const hook = Buffer.from('#!/bin/sh\n# sf-test-held-hook\necho \'{"schema_version":1}\'\n');
  await mkdir(join(env.config, 'hooks'), { recursive: true });
  await writeFile(join(env.config, 'hooks', 'lint.sh'), hook);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), [
    'schema_version: 1', 'extends: classic', 'bindings:', '  hooks:', `    lint: {script: lint, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 30000}`,
    'steps:', ...after.flatMap((id) => [`  ${id}:`, '    hooks: {after: [lint]}']), '',
  ].join('\n'));
  await putTask(env, repo, ticket, 'Held');
  const mr = [
    `feat(${ticket}): Held`, '', '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
  // The MR text's turn runs again when its own after hook was held.
  const mrTurn = { write: { [`.software-factory/${ticket}.mr.md`]: mr }, text: 'prepared' };
  await script(env, [{ write: { 'a.txt': '1\n' } }, mrTurn, ...(after.includes('mr_text') ? [mrTurn] : [])]);
  const clean = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  await reviewScript(env, [clean, clean]);
  await codexScript(env, [clean, clean]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket });
    // The hold: published at needs_human (its sandbox's native stop), the job never left waiting at awaiting_review.
    const held = await waitFor(served, ticket, 'needs_human');
    const stopped = (await jobs.read('app', ticket))!;
    const native = hold === 'changed' ? ['sandbox_integrity_changed', guardedStopMessage('sandbox_integrity_changed')] : ['sandbox_unavailable', WORKFLOW_COMMAND_SANDBOX_STOP];
    assert.deepEqual([stopped.state, stopped.error?.code, stopped.error?.message], ['needs_human', ...native], `${ticket}: ${JSON.stringify(held)}`);
    const checkpointNow = async (): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
    if (!atRound) {
      // The held step's attempt (the cursor's, or its child of MR preparation's join): active, its original staged, no receipt.
      const step = after[0]!;
      const holding = await checkpointNow();
      const cursor = holding.position.attempt!;
      const heldAttempt = holding.position.stepId === step ? cursor : holding.joins![cursor]!.childAttempts[step]!;
      assert.deepEqual([holding.attempts[heldAttempt]!.disposition, holding.hook_results?.[heldAttempt] !== undefined, holding.hook_receipts], ['active', true, undefined], ticket);
      // The stop's Retry once the hook may run: the step runs again on a new attempt, which the hook's ok receipt names.
      await rm(join(stopped.worktree!, '.codex', 'sf-test-held'), { force: true });
      await writeFile(allow, '');
      const retried = await runCli(env, ['retry', 'app', ticket]);
      assert.equal(retried.code, 0, retried.stderr);
      await waitFor(served, ticket, 'ready_for_human_review');
      const done = await checkpointNow();
      const receipts = (done.hook_receipts ?? []).filter((receipt) => receipt.step_id === step);
      assert.deepEqual(receipts.map((receipt) => [receipt.outcome, receipt.attempt !== heldAttempt, done.attempts[receipt.attempt]?.stepId, done.attempts[receipt.attempt]?.disposition]), [['ok', true, step, 'completed']], ticket);
      assert.equal(done.attempts[heldAttempt]!.disposition, 'interrupted', `${ticket}: the held attempt replaced`);
      return;
    }
    // Every reviewer then has a new active attempt waiting for the rerun (begun once the hold was published); no receipt, the round undecided.
    // Told by its start, at or after the hold's time (its event's, appended after job.json): the reviewers are replaced one
    // by one after the hold is published, and an attempt still to be replaced is active without a result too.
    await until('the round\'s reviewers begun anew', async () => {
      const since = await heldAt(jobs, stopped);
      const now = await checkpointNow();
      const join = now.joins?.[now.position.attempt ?? ''];
      return since !== undefined && join !== undefined && Object.values(join.childAttempts).every((attempt) => {
        const record = now.attempts[attempt];
        return record?.disposition === 'active' && record.resultRef === undefined && record.startedAt >= since;
      });
    });
    const before = await checkpointNow();
    const round = before.position.attempt!;
    const fresh = before.joins![round]!.childAttempts;
    assert.deepEqual(Object.values(fresh).map((attempt) => before.attempts[attempt]!.disposition), ['active', 'active'], ticket);
    assert.deepEqual([before.position.stepId, before.joins![round]!.completions, before.hook_receipts], ['review_round', [], undefined], ticket);
    // Go on, or the stop's Retry, as the command, once the hook may run (the file the held run wrote under .codex
    // removed, as the user would): the round runs again through the real path.
    await rm(join(stopped.worktree!, '.codex', 'sf-test-held'), { force: true });
    await writeFile(allow, '');
    const asked = await runCli(env, how === 'say' ? ['say', 'app', ticket, 'Go on.'] : ['retry', 'app', ticket]);
    assert.equal(asked.code, 0, asked.stderr);
    await waitFor(served, ticket, 'ready_for_human_review');
    const done = JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
    // Each reviewer completed on its new attempt, and each after hook ran there.
    assert.deepEqual(Object.values(fresh).map((attempt) => done.attempts[attempt]!.disposition), ['completed', 'completed'], ticket);
    assert.deepEqual((done.hook_receipts ?? []).map((receipt) => [receipt.step_id, receipt.attempt === fresh[receipt.step_id], receipt.outcome]), after.map((id) => [id, true, 'ok']), ticket);
    assert.equal(done.attempts[round]!.disposition, 'completed', `${ticket}: the round decided on the rerun's results`);
  } finally {
    await stop(served);
  }
}

test('the route check: a step the evaluator selects that the classic continuation does not run stops the job (workflow_route_unsupported) before anything runs', async () => {
  const { jobs, ports } = await workflowPorts();
  const { current, release } = await atReview(ports, jobs, 'X-2');
  try {
    // The round asked for a Fix, but the caller's continuation runs Clean.
    const answer = await new WorkflowSteps(ports).gate(current, 'review', { status: 'findings' }, { expect: ['clean'] });
    assert.equal(answer.go, false);
    const stopped = (await jobs.read('app', 'X-2'))!;
    assert.deepEqual([stopped.state, stopped.error?.code], ['needs_human', 'workflow_route_unsupported']);
    assert.equal(stopped.error!.message, `The workflow selects the step fix, which the factory does not run at this point (it runs clean). ${KEEPS_WORKFLOW}`);
  } finally {
    await release();
  }
});

test('the replay of an interrupted turn resumes only a session owned by the run', async () => {
  const { jobs, ports } = await workflowPorts();
  const cases: Array<[string, string | null, string | undefined, 'resume' | 'fresh']> = [
    ['P-1', 'session-1', 'session-1', 'resume'],
    ['P-2', 'session-1', 'session-old', 'fresh'],
    ['P-3', 'session-1', undefined, 'resume'],
    ['P-4', null, undefined, 'fresh'],
    // The job and the attempt name the same session, and no scratch owns it.
    ['P-5', 'session-1', 'session-1', 'fresh'],
  ];
  for (const [ticket, sessionId, recorded, expected] of cases) {
    const working = job(ticket, { engine: 'workflow', state: 'working', iteration: 0, worktree: '/work/app', session_id: sessionId });
    await jobs.write(working);
    await frozen(jobs, ticket);
    const held = await tryLock(lockPath(jobs.dir('app', ticket)));
    assert.ok('held' in held);
    try {
      if (sessionId !== null && ticket !== 'P-5') {
        const jobDir = jobs.dir('app', ticket);
        const owner = { workspace: 'app', ticket, created_at: working.created_at, vendor: 'claude' as const, step_id: IMPLEMENTER_SESSION };
        const scratch = await prepareAgentScratch({ jobDir, key: IMPLEMENTER_SCRATCH_KEY, owner });
        try {
          await recordScratchSession(jobDir, scratch.key, owner, sessionId);
        } finally {
          await scratch.end();
        }
      }
      const store = await checkpointStore(ports, working);
      const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
      const position = { stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} };
      await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
      const attempt = (await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', ['claude'])).position.attempt!;
      if (recorded !== undefined) {
        await store.recordSession(attempt, { provider: 'claude', sourceStepId: 'implement', reference: recorded });
      }
      const sent: string[] = [];
      const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket }), async () => undefined, () => undefined, {
        resend: async (_current, replace, session) => {
          await replace();
          sent.push(session);
        },
      });
      await side.recover();
      assert.deepEqual(sent, [expected], ticket);
    } finally {
      await held.held.release();
    }
  }
});

test('a check\'s Fix decision applied, its Fix turn never sent: sf serve hands the job to its runner, whose pickup sends the classic Fix', async () => {
  const { jobs, ports } = await workflowPorts();
  const preparing = job('X-3', { engine: 'workflow', state: 'preparing_mr', iteration: 1, worktree: '/work/app' });
  await jobs.write(preparing);
  await frozen(jobs, 'X-3');
  const held = await tryLock(lockPath(jobs.dir('app', 'X-3')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, preparing);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const position = { stepId: 'fix', attempt: null, iterations: 1, edgeUses: { 2: 1 } };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', ['claude']);
    assert.equal(await workflowReplay(ports, preparing), true);
    const sent: string[] = [];
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'X-3' }), async () => undefined, () => undefined, {
      replayCheckFix: async (current) => void sent.push(current.state), resend: async () => assert.fail('not a working turn'),
    });
    await side.recover();
    assert.deepEqual(sent, ['preparing_mr']);
  } finally {
    await held.held.release();
  }
});

test('a pinned run stays pinned: a later write of the same run without workflow_superseded keeps it; a new run does not inherit it', async () => {
  const { jobs } = await workflowPorts();
  await jobs.write(job('K-1', { workflow_superseded: 'command' }));
  await jobs.write(job('K-1', { state: 'needs_human' }));
  assert.deepEqual([(await jobs.read('app', 'K-1'))!.state, (await jobs.read('app', 'K-1'))!.workflow_superseded], ['needs_human', 'command']);
  await jobs.write(job('K-1', { created_at: '2026-11-09T10:00:00.000Z' }));
  assert.equal((await jobs.read('app', 'K-1'))!.workflow_superseded, undefined);
});

test('two stops of one job never have the same time, also when the clock was set back; a time that the caller names stays', async () => {
  const { root, jobs } = await workflowPorts();
  const core = new Core({ stateDir: root } as Config, async () => assert.fail('no registry'), () => undefined, '', { runner: { workspace: 'app', ticket: 'N-3' } });
  let current = job('N-3', { state: 'running_step', updated_at: '2999-01-01T00:00:00.000Z' });
  await jobs.write(current);
  const times: string[] = [];
  for (const [to, action] of [['needs_human', 'stop_step'], ['running_step', 'retry_step'], ['needs_human', 'stop_step']] as const) {
    current = await core.transition(current, to, action, to === 'needs_human' ? { code: 'own_step_failed', message: 'm' } : undefined);
    times.push((await jobs.read('app', 'N-3'))!.updated_at);
  }
  assert.deepEqual(times, ['2999-01-01T00:00:00.001Z', '2999-01-01T00:00:00.002Z', '2999-01-01T00:00:00.003Z']);
  const named = '2026-12-27T10:00:00.000Z';
  assert.equal((await core.transition(current, 'running_step', 'retry_step', undefined, undefined, undefined, named)).updated_at, named);
});

test('Core\'s write hook: a staged stock continuation is applied once, just before its work\'s first change of the job\'s files (an event append is none); work that refuses before any change leaves it unapplied', async () => {
  const { root, jobs, ports } = await workflowPorts();
  const running = job('N-1', { state: 'needs_human', iteration: 1, worktree: '/work/app' });
  await jobs.write(running);
  await frozen(jobs, 'N-1');
  const held = await tryLock(lockPath(jobs.dir('app', 'N-1')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, running);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const start = { stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(start, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const attempt = (await store.beginAttempt(start, '2026-11-08T10:00:00.000Z', ['claude'])).position.attempt!;
    const position = positionOf(await store.completeAttempt({ stepId: 'implement', attempt, status: 'needs_human', findings: [] }, {}));
    const core = new Core({ stateDir: root } as Config, async () => assert.fail('no registry'), () => undefined, '', { runner: { workspace: 'app', ticket: 'N-1' } });
    const key = `command:retry:${attempt}`;
    const stage = () => store.stageContinuation(key, {
      action: 'retry', original_stop: { code: 'tests_unavailable', message: 'm' }, continued_at: null, route: 'workflow', destination_attempt: null,
      decision: { source: position, findings: [], iterationDelta: 0, kind: 'retry', to: 'implement', rule: { kind: 'edge', edgeId: 'again', edgeIndex: 0 } },
    });
    // What the hook finds each time it runs, on Core's own applyInFlight: whether the change that asked for it is there, and the decision applied once it returns.
    const appliedNow = async (): Promise<string[]> => (await store.load())!.decisions.applied;
    const hooked: Array<[boolean, string[]]> = [];
    const ledger = join(jobs.dir('app', 'N-1'), 'ledger.json');
    const applyInFlight = core.applyInFlight.bind(core);
    core.applyInFlight = async (scope) => {
      const written = await exists(ledger);
      await applyInFlight(scope);
      hooked.push([written, await appliedNow()]);
    };
    await stage();
    await assert.rejects(core.continueOnFirstChange(running, key, async () => {
      await core.jobs.appendEvent('app', 'N-1', { ts: '2026-11-08T10:00:00.000Z', iteration: 1, type: 'note' } as never);
      assert.deepEqual([hooked, await appliedNow()], [[], []]);
      throw new FactoryError('invalid_state', 'refused');
    }), { code: 'invalid_state' });
    const refused = (await store.load())!;
    assert.deepEqual([hooked, refused.decisions, refused.continuations?.[key], positionOf(refused)], [[], { pending: null, last: null, applied: [] }, undefined, position]);
    // The first change applies it before it is made; the ones after it apply nothing more.
    await stage();
    await core.continueOnFirstChange(running, key, async () => {
      await core.jobs.appendEvent('app', 'N-1', { ts: '2026-11-08T10:00:01.000Z', iteration: 1, type: 'note' } as never);
      assert.deepEqual([hooked, await appliedNow()], [[], []]);
      await core.jobs.writeLedger('app', 'N-1', []);
      assert.deepEqual(hooked, [[false, [key]]]);
      await core.jobs.write({ ...running, state: 'needs_human', iteration: 1 });
      assert.deepEqual(hooked, [[false, [key]], [true, [key]]]);
    });
    const carried = (await store.load())!;
    assert.notEqual(carried.position.attempt, attempt);
    assert.deepEqual([carried.decisions.applied, carried.position.stepId, Object.keys(carried.attempts), carried.continuations![key]!.continued_at !== null], [[key], 'implement', [attempt, carried.position.attempt], true]);
    // Carried out, nothing is in flight: a later change applies nothing.
    await core.jobs.writeLedger('app', 'N-1', []);
    const after = (await store.load())!;
    assert.deepEqual([after, after.superseded, (await jobs.read('app', 'N-1'))!.workflow_superseded], [carried, undefined, undefined]);
  } finally {
    await held.held.release();
  }
});

test('an undeclared command its classic handler refuses before any change (Retry, its worktree missing) leaves the run unpinned', async () => {
  const { root, jobs, ports } = await workflowPorts();
  const stopped = job('W-1', { state: 'needs_human', iteration: 1, mr_attempts: 1, worktree: join(root, 'gone'), error: { code: 'fetch_failed', message: 'm' } });
  await jobs.write(stopped);
  await frozen(jobs, 'W-1');
  const held = await tryLock(lockPath(jobs.dir('app', 'W-1')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, stopped);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    await store.initialize({ stepId: 'job', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const execution = new Execution({ stateDir: root, worktreeRoot: join(root, 'worktrees'), review: true, gate: { on: true } } as Config, async () => assert.fail('no registry'), () => undefined, '', {
      runner: { workspace: 'app', ticket: 'W-1' },
    });
    await assert.rejects(execution.apply({ kind: 'retry' }), { code: 'invalid_state', message: /worktree .* is missing/u });
    assert.equal((await jobs.read('app', 'W-1'))!.workflow_superseded, undefined);
    assert.equal((await store.load())!.superseded, undefined);
  } finally {
    await held.held.release();
  }
});

test('a replay that fails stops the running job with its own reason (here the runner lock not held), and returns', async () => {
  const { jobs, ports, changes } = await workflowPorts();
  const running = job('F-1', { state: 'awaiting_review', iteration: 1, worktree: '/work/app' });
  await jobs.write(running);
  await frozen(jobs, 'F-1');
  const held = await tryLock(lockPath(jobs.dir('app', 'F-1')));
  assert.ok('held' in held);
  const store = await checkpointStore(ports, running);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const root = { stepId: 'job', attempt: null, iterations: 0, edgeUses: {} };
  await store.initialize(root, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
  await store.stageDecision('command:say:none', { source: root, findings: [], iterationDelta: 0, kind: 'advance', to: 'implement', rule: { kind: 'entry' } });
  await held.held.release();
  const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'F-1' }), async () => undefined);
  await side.recover();
  assert.deepEqual(changes, [['awaiting_review', 'needs_human', 'recover', 'checkpoint_lock_required']]);
  assert.equal((await jobs.read('app', 'F-1'))!.error?.message, 'The runner lock is required.');
});

// ---------- An old run (workflow-dispatch.ts's refuseOldRun) ----------

test('an old run of each kind: the dispatch refuses every request of the runner in the same words, whatever holds the job, and neither the workflow\'s side nor the classic part is called, by a pickup, a reconciliation or a finalization either', async () => {
  type Request = Parameters<WorkflowDispatch['apply']>[0];
  // One of each kind: a kind added to RunnerRequest fails the type check here.
  const requests: { [Kind in Request['kind']]: Extract<Request, { kind: Kind }> } = {
    turn: { kind: 'turn', prompt: 'p' }, say: { kind: 'say', message: 'x' }, fix: { kind: 'fix', content: 'x' }, clean: { kind: 'clean', sensitive: [] },
    review: { kind: 'review' }, accept: { kind: 'accept' }, settle: { kind: 'settle', id: 'R1', decision: 'accept', note: '' }, simplify: { kind: 'simplify' }, resume: { kind: 'resume', message: '' },
    retry: { kind: 'retry' }, answer: { kind: 'answer', answer: 'yes', text: '', at: '2026-11-08T10:00:00.000Z' }, move: { kind: 'move' }, limit_reset: { kind: 'limit_reset', parkedAt: '2026-11-08T10:00:00.000Z', resume: true },
    resolve_decision: { kind: 'resolve_decision', request: 'a'.repeat(64), head: null, action: 'stop', payload: null, reason: 'r', actor: 'user' },
    confirm_decision_batch: { kind: 'confirm_decision_batch', batch: 'b'.repeat(64), answer: 'yes', actor: 'user' }, recover_landing: { kind: 'recover_landing', landing_id: 'l', fix: 'x' },
  };
  const states: Array<Partial<Job>> = [
    { state: 'working' }, { state: 'ready_for_human_review' },
    ...['skill_unavailable', 'design_proof_required', 'hook_failed', 'decision_requested'].map((code): Partial<Job> => ({ state: 'needs_human', error: { code, message: 'm' } })),
  ];
  for (const [kind, old] of OLD_RUNS) {
    for (const fields of states) {
      const { classic, side, calls } = routed('continue');
      side.confirmDecisionBatch = async () => assert.fail('the batch');
      side.reconcile = async () => void calls.push('workflow:reconcile');
      side.finalize = async () => void calls.push('workflow:finalize');
      const dispatch = new WorkflowDispatch(classic, side, async () => old(job('R-1', { engine: 'workflow', ...fields })), async () => assert.fail('nothing is continued'));
      const label = `${kind}, ${fields.state} ${fields.error?.code ?? ''}`;
      for (const request of Object.values(requests)) {
        await assert.rejects(dispatch.apply(request, 'q-1'), oldRunRefusal('R-1'), `${label}: ${request.kind}`);
      }
      await dispatch.recover();
      await dispatch.reconcile({ kind: 'say', message: 'x' });
      await dispatch.resume();
      await dispatch.finalize();
      assert.deepEqual(calls, [], label);
    }
  }
});

// The job's folder as sf serve's refusal must leave it: its record, its event log and what waits for its runner (each file of the queue with its bytes), and no runner of its own.
async function untouched(jobs: JobStore, ticket: string): Promise<unknown[]> {
  const dir = jobs.dir('app', ticket);
  const names = (await readdir(join(dir, 'queue')).catch(() => [] as string[])).sort();
  const queue = await Promise.all(names.map(async (name) => [name, await readFile(join(dir, 'queue', name), 'utf8')]));
  return [await readFile(join(dir, 'job.json'), 'utf8'), await readFile(jobs.eventsPath('app', ticket), 'utf8').catch(() => ''), queue, await runnerPids(dir)];
}

// The job's record on disk as the kind of old run left it, written past the store (which keeps a pin).
const writeRecord = (jobs: JobStore, record: Job): Promise<void> => writeFile(join(jobs.dir('app', record.ticket), 'job.json'), `${JSON.stringify(record, null, 2)}\n`);

test('sf serve refuses an old run of each kind say, retry, accept, settle, resume, approve, mr create, mr merge and the hand-over in the same words: job.json, the event log and the queue stay byte for byte, no runner starts and nothing is pushed; Archive and Reset work on a finished one', { timeout: 180_000 }, async () => {
  const env = await newEnv('old-run-refused', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'old-run-refused-repo', true, 'echo all tests passed');
  const origin = join(temp, 'old-run-refused-repo-origin.git');
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  await script(env, [{ write: { 'README.md': 'hello old\n' }, text: 'iteration 1' }, mrTurn('O-1')]);
  await putTask(env, repo, 'O-1', 'Old run');
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  const ask = (command: string, args: string[] = []) => callSocket(env.state, { command, args: ['app', 'O-1', ...args] });
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'O-1' });
    await waitFor(served, 'O-1', 'ready_for_human_review', 1);
    await until('the runner of O-1 to end', async () => (await runnerPids(jobs.dir('app', 'O-1'))).length === 0);
    const ready = (await jobs.read('app', 'O-1'))!;
    assert.deepEqual([ready.engine, ready.workflow_superseded], ['workflow', undefined]);
    const commit = ['--commit', ready.prepared_commit!];
    const refs = git(origin, 'for-each-ref');
    const stoppedAt = (code: string): Job => ({ ...ready, state: 'needs_human', error: { code, message: 'm' } });
    const pushed: Job = { ...ready, state: 'pushed', mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'open' } };
    const cases: Array<[record: Job, commands: Array<[command: string, args?: string[]]>]> = [
      [ready, [['say', ['Go on.']], ['retry'], ['accept'], ['settle', ['R1', 'fix', 'Again.']], ['resume'], ['approve', commit], ['approve'], ['mr-create', commit], ['handover']]],
      [pushed, [['mr-create'], ['mr-merge']]],
      [stoppedAt('mr_push_failed'), [['retry'], ['approve', commit], ['mr-create', commit]]],
      // Whatever it stopped at, the refusal is the same: no pending decision and no failed hook speaks first.
      [stoppedAt('decision_requested'), [['say', ['Go on.']], ['accept'], ['settle', ['R1', 'accept', '']], ['settle', ['R1', 'fix', 'Again.']], ['approve', commit]]],
      [stoppedAt('hook_failed'), [['say', ['Go on.']], ['retry'], ['mr-create', commit]]],
    ];
    // A message its last runner took and never delivered lies in the queue for every command; a request that still waits there, for
    // each command that does not wait for the job's runner first (mr create and mr merge do, and answer that it is busy).
    const queue = join(jobs.dir('app', 'O-1'), 'queue');
    const waiting = join(queue, `${'0'.repeat(15)}-000000002-bbbbbbbb.json`);
    await mkdir(queue, { recursive: true });
    await writeFile(join(queue, `.say-${'0'.repeat(15)}-000000001-aaaaaaaa.json`), JSON.stringify({ kind: 'say', message: 'Held.' }));
    for (const [kind, old] of OLD_RUNS) {
      for (const [record, commands] of cases) {
        await writeRecord(jobs, old(record));
        for (const queued of [false, true]) {
          await (queued ? writeFile(waiting, JSON.stringify({ kind: 'say', message: 'Queued.' })) : rm(waiting, { force: true }));
          const before = await untouched(jobs, 'O-1');
          for (const [command, args] of commands.filter(([name]) => !queued || !name.startsWith('mr-'))) {
            const label = `${kind}, ${record.state} ${record.error?.code ?? ''}${queued ? ', a request queued' : ''}: ${command}`;
            assert.deepEqual(await ask(command, args), { ok: false, error: oldRunRefusal('O-1') }, label);
            assert.deepEqual(await untouched(jobs, 'O-1'), before, label);
          }
        }
      }
    }
    assert.equal(git(origin, 'for-each-ref'), refs);

    // A finished one is archived, by Archive and by Reset.
    const execution = new Execution(loadConfig({ SF_STATE_DIR: env.state }), (name) => resolveWorkspace(name, env.config));
    for (const [index, [kind, old]] of OLD_RUNS.entries()) {
      const [archived, reset] = [`D-${index}1`, `D-${index}2`];
      for (const ticket of [archived, reset]) {
        await jobs.write(old(job(ticket, { engine: 'workflow', state: 'aborted', iteration: 1 })));
      }
      await execution.archiveFinished('app', archived);
      const answer = await callSocket(env.state, { command: 'reset', args: ['app', reset] });
      assert.equal(answer.ok, true, `${kind}: ${JSON.stringify(answer)}`);
      assert.deepEqual([await jobs.read('app', archived), await jobs.read('app', reset)], [undefined, undefined], kind);
    }
  } finally {
    await stop(served);
  }
});

test('Pause works on an old run at work, and its Resume is refused, the record, the log and the queue as they were; Abort, then Restart with --keep-files, works on one of each kind that needs you, and so does the Restart alone at a pending decision or a failed hook: a new run with the files', { timeout: 120_000 }, async () => {
  const env = await newEnv('old-run-paused');
  const repo = await newRepo(env, 'old-run-paused-repo', false);
  const RESTARTS = OLD_RUNS.flatMap(([kind, old]) => [[old, kind, 'escalated', true], [old, kind, 'decision_requested', false], [old, kind, 'hook_failed', false]] as const);
  await script(env, [{ text: 'never', startFile: 'turn.started', waitFile: 'turn.go' }, ...RESTARTS.map(([, kind]) => ({ text: `restarted after ${kind}` }))]);
  await putTask(env, repo, 'O-2', 'Old run');
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  const ask = (command: string, args: string[] = []) => callSocket(env.state, { command, args: ['app', 'O-2', ...args] });
  const now = async (): Promise<Job> => (await jobs.read('app', 'O-2'))!;
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'O-2' });
    await until('the turn to start', () => exists(join(env.home, 'turn.started')));
    await writeRecord(jobs, { ...(await now()), engine: 'classic' });
    const paused = await ask('pause');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.deepEqual([(await now()).state, (await now()).engine], ['paused', 'classic']);
    const before = await untouched(jobs, 'O-2');
    assert.deepEqual(await ask('resume'), { ok: false, error: oldRunRefusal('O-2') });
    assert.deepEqual(await untouched(jobs, 'O-2'), before);

    // Each kind aborted first, then restarted right at its stop: neither the pending decision nor the failed hook holds the Restart back.
    for (const [index, [old, kind, code, abort]] of RESTARTS.entries()) {
      const { paused: _paused, ...at } = await now();
      await writeRecord(jobs, old({ ...at, state: 'needs_human', error: { code, message: 'm' } }));
      await writeFile(join(at.worktree!, `kept-${index}.txt`), `${kind}\n`);
      if (abort) {
        const aborted = await ask('abort');
        assert.deepEqual([aborted.ok, (await now()).state], [true, 'aborted'], `${kind}: ${JSON.stringify(aborted)}`);
      }
      const restarted = await ask('restart', ['--keep-files']);
      assert.equal(restarted.ok, true, `${kind}: ${JSON.stringify(restarted)}`);
      await waitFor(served, 'O-2', 'awaiting_review', 1);
      await until('the runner of O-2 to end', async () => (await runnerPids(jobs.dir('app', 'O-2'))).length === 0);
      const again = await now();
      assert.deepEqual([again.engine, again.workflow_superseded, again.created_at !== at.created_at], ['workflow', undefined, true], kind);
      assert.equal(await readFile(join(again.worktree!, `kept-${index}.txt`), 'utf8'), `${kind}\n`);
    }
  } finally {
    await stop(served);
  }
});

// Pickup reconciles a Retry applied in the journal and never carried out.
async function openEntry(ports: WorkflowPorts, jobs: JobStore, current: Job): Promise<void> {
  await jobs.write(current);
  await frozen(jobs, current.ticket);
  const held = await tryLock(lockPath(jobs.dir('app', current.ticket)));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, current);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const start = { stepId: 'implement', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(start, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const attempt = (await store.beginAttempt(start, '2026-11-08T10:00:00.000Z', ['claude'])).position.attempt!;
    const source = positionOf(await store.completeAttempt({ stepId: 'implement', attempt, status: 'needs_human', findings: [] }, {}));
    await store.stageContinuation(`command:retry:${attempt}`, {
      action: 'retry', original_stop: { code: 'tests_unavailable', message: 'm' }, continued_at: null, route: 'workflow', destination_attempt: null, intent: { iteration: 1, effects: [] },
      decision: { source, findings: [], iterationDelta: 0, kind: 'retry', to: 'implement', rule: { kind: 'edge', edgeId: 'again', edgeIndex: 0 } },
    });
    await store.applyDecision(`command:retry:${attempt}`);
  } finally {
    await held.held.release();
  }
}

test('a restart of sf serve starts no runner for an old run: one that needs you, is paused, parked or ready keeps its record, with an open entry in its journal too, and sf run on it launches nothing; one at work stops with the refusal\'s words, and a start cut off fails as any does', { timeout: 120_000 }, async (t) => {
  const env = await newEnv('old-run-restart');
  await newRepo(env, 'old-run-restart-repo', false);
  const jobs = new JobStore(env.state);
  const at = '2026-11-08T10:00:00.000Z';
  const { ports } = await workflowPorts();
  const own: WorkflowPorts = { ...ports, store: { ...ports.store, jobs }, settings: { config: { stateDir: env.state } as Config } };
  const kept: Array<Partial<Job>> = [
    { state: 'needs_human', error: { code: 'escalated', message: 'm' } }, { state: 'paused', paused: { from: 'working', step: 'turn', at } }, { state: 'ready_for_human_review' },
    // One waiting for the sandbox's leftover config lock: the pass that hands such jobs over passes it over.
    { state: 'ready_for_human_review', prepared_commit: 'a'.repeat(40), base_commit: 'b'.repeat(40), handoff_skipped: { code: 'config_locked', message: 'm' } },
    { state: 'waiting_limit', paused: { from: 'working', step: 'turn', at }, limit: { provider: 'claude', resets_at: '2099-01-01T00:00:00.000Z' } },
  ];
  const still: string[] = [];
  const stopped: Array<[ticket: string, from: Job['state']]> = [];
  for (const [index, [, old]] of OLD_RUNS.entries()) {
    for (const [number, fields] of kept.entries()) {
      const record = old(job(`A${index}-${number + 1}`, { engine: 'workflow', iteration: 1, ...fields }));
      await openEntry(own, jobs, { ...record, engine: 'workflow' });
      await writeRecord(jobs, record);
      still.push(record.ticket);
    }
    // They sort last: once these have stopped, the pass has seen every job above.
    for (const [number, state] of (['working', 'awaiting_review', 'preparing_mr'] as const).entries()) {
      const record = old(job(`Z${index}-${number + 1}`, { engine: 'workflow', iteration: 1, state }));
      await jobs.write(record);
      stopped.push([record.ticket, state]);
    }
  }
  await jobs.write(job('Z9-9', { state: 'starting', engine: undefined }));
  const before = new Map(await Promise.all(still.map(async (ticket) => [ticket, await untouched(jobs, ticket)] as const)));
  const served = await serve(env);
  try {
    const cut = await waitFor(served, 'Z9-9', 'failed');
    assert.deepEqual(cut.error, { code: 'serve_restarted', message: 'sf serve restarted while the job was starting.' });
    for (const [ticket, from] of stopped) {
      const { state, error } = (await jobs.read('app', ticket))!;
      assert.deepEqual([state, error], ['needs_human', { code: 'serve_restarted', message: oldRunRefusal(ticket).message }], `${ticket}, from ${from}`);
    }
    const nothing = async (): Promise<void> => {
      for (const ticket of still) {
        assert.deepEqual(await untouched(jobs, ticket), before.get(ticket), ticket);
      }
      for (const ticket of [...still, ...stopped.map(([one]) => one)]) {
        assert.equal(await exists(join(jobs.dir('app', ticket), 'runner.log')), false, ticket);
      }
    };
    await nothing();
    // A runner started for one by hand launches nothing, reconciles nothing and ends.
    const ran = await runCli(env, ['run', 'app', still[0]!]);
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    await nothing();
    assert.equal(await exists(join(env.home, 'fake-claude.log')), false);
    // The update starts no call for an old run. The open entry on a workflow record gets one.
    const launched: string[] = [];
    const launch: Launch = (_workspace, ticket) => (launched.push(ticket), spawn(process.execPath, ['-e', '']));
    const control = job('W-1', { engine: 'workflow', iteration: 1, state: 'needs_human', error: { code: 'escalated', message: 'm' } });
    await openEntry(own, jobs, control);
    const execution = new Execution(loadConfig({ SF_STATE_DIR: env.state }), (name) => resolveWorkspace(name, env.config), undefined, undefined, { launch });
    await execution.ensureResumable();
    assert.deepEqual(launched, ['W-1']);
    // The pass that hands over the jobs waiting for the config lock passes one over: it logs no refusal.
    const logged = t.mock.method(console, 'error', () => undefined);
    await execution.handOverLocked();
    logged.mock.restore();
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments), []);
    await nothing();
  } finally {
    await stop(served);
  }
});

// A failed before hook with an unanswered request offering Stop.
async function atHookRequest(ports: WorkflowPorts, jobs: JobStore, ticket: string): Promise<Job> {
  const current = job(ticket, { engine: 'workflow', state: 'needs_human', iteration: 1, error: { code: 'hook_failed', message: 'A workflow hook failed.' } });
  await jobs.write(current);
  const base = (await loadWorkflow('app', await mkdtemp(join(tmpdir(), 'sf-execution-config-')))).workflow;
  const infra = { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } };
  const flow = JSON.parse(JSON.stringify(base.flow)) as { children: Array<{ id: string; hooks?: unknown }> };
  flow.children.find((node) => node.id === 'implement')!.hooks = { before: ['gone'] };
  const workflow = { ...base, flow, bindings: { ...base.bindings, hooks: { gone: { script: 'gone-hook', sha256: '0'.repeat(64), timeout_ms: 1000 } }, decisions: { infra } } } as unknown as typeof base;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(jobs.dir('app', ticket), Buffer.from(JSON.stringify({ digest, payload })));
  const held = await tryLock(lockPath(jobs.dir('app', ticket)));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, current);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const start = { stepId: 'implement', attempt: null, iterations: 1, edgeUses: {} };
    await store.initialize(start, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const attempt = (await store.beginAttempt(start, '2026-11-08T11:00:00.000Z', ['claude'])).position.attempt!;
    const at = '2026-11-08T11:00:01.000Z';
    const receipt = { schema_version: 1 as const, key: receiptKey(attempt, 'before', null, 'gone'), attempt, step_id: 'implement', trigger: 'before' as const, event: null, hook_id: 'gone', started_at: at, ended_at: at, outcome: 'failed' as const, reason: 'script_missing' as const, additions: null };
    const request = hookRequest(workflow, digest, current, receipt, 1);
    assert.ok(request !== undefined);
    await store.recordHookReceipt(receipt, request);
    await store.completeAttempt({ stepId: 'implement', attempt, status: 'needs_human', findings: [] }, { claude: 0 });
  } finally {
    await held.held.release();
  }
  return current;
}

test('Abort leaves a failed hook’s request pending on old runs and answers it with Stop during workflow execution', async () => {
  const { root, jobs, ports } = await workflowPorts();
  const workCheckout = join(root, 'checkout');
  execFileSync('git', ['init', '--quiet', workCheckout]);
  const execution = new Execution({ stateDir: root } as Config, async () => ({ workCheckout }) as Workspace);
  const requestOf = async (ticket: string) => {
    const checkpoint = JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
    const entries = Object.values(checkpoint.decision_requests ?? {});
    assert.equal(entries.length, 1, ticket);
    return entries[0]!;
  };
  for (const [index, [kind, old]] of OLD_RUNS.entries()) {
    const ticket = `H-${index}`;
    await writeRecord(jobs, old(await atHookRequest(ports, jobs, ticket)));
    const path = join(jobs.dir('app', ticket), CHECKPOINT_FILE);
    const before = await readFile(path, 'utf8');
    assert.equal((await execution.abort('app', ticket, false)).state, 'aborted', kind);
    assert.equal((await jobs.read('app', ticket))!.state, 'aborted', kind);
    assert.equal(await readFile(path, 'utf8'), before, kind);
    const entry = await requestOf(ticket);
    assert.deepEqual([entry.resolutions.length, entry.consumed, entry.continued], [0, null, false], kind);
  }
  await atHookRequest(ports, jobs, 'H-9');
  assert.equal((await execution.abort('app', 'H-9', false)).state, 'aborted');
  const answered = await requestOf('H-9');
  assert.deepEqual([answered.resolutions.map((resolution) => resolution.action), answered.consumed !== null, answered.continued], [['stop'], true, true]);
});

test('A failed hook allows last-review dismissal on an old run but blocks it during workflow execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-execution-dismiss-'));
  roots.push(root);
  const jobs = new JobStore(root);
  const execution = new Execution({ stateDir: root } as Config, async () => assert.fail('no registry'));
  const at = '2026-11-08T11:00:00.000Z';
  const comment: LastReviewComment = { id: 'C1', path: 'README.md', line: 1, text: 'Name it.', kind: 'question' };
  const stopped = async (ticket: string, old: (current: Job) => Job): Promise<void> => {
    await jobs.write(old(job(ticket, { engine: 'workflow', state: 'needs_human', iteration: 1, error: { code: 'hook_failed', message: 'm' } })));
    await mkdir(jobs.iterationDir('app', ticket, 1), { recursive: true });
    await jobs.writeLastReview('app', ticket, 1, { reviewer: 'last review', summary: 's', comments: [comment], dropped: 0, skill: null, cost_usd: null, model: null, started_at: at, ended_at: at });
  };
  await stopped('L-9', (current) => current);
  await assert.rejects(execution.dismissLastReview('app', 'L-9', 1, ['C1']), { code: 'invalid_state' });
  for (const [index, [kind, old]] of OLD_RUNS.entries()) {
    await stopped(`L-${index}`, old);
    assert.deepEqual(await execution.dismissLastReview('app', `L-${index}`, 1, ['C1']), { dismissed: 1 }, kind);
  }
});

test('the start\'s recovery of an old run: one its runner still owns is left alone; a cut-off step of its hand-over is repaired and nothing else happens, whatever its state', async () => {
  const { jobs, ports, changes } = await workflowPorts();
  let owner: number | undefined;
  const repaired: string[] = [];
  const no = (what: string) => (): never => assert.fail(what);
  const runners = { owner: async () => owner, ensure: no('a runner starts') };
  const start = new StartPart(ports.store, ports.locks as LockPort, { serveRunners: () => runners, runnerJob: no('no runner mode'), runners } as unknown as RunnerPort, { ...ports.settings, resolve: no('the workspace') } as unknown as SettingsPort, {
    handover: { repairHandover: async (current: Job) => void repaired.push(current.ticket), cleanSavedRefs: async () => undefined, worktreePath: no('a worktree') },
  } as unknown as StartPeers);
  const handover = { branch: 'H-1-x', saved: 'a'.repeat(40), base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-08T10:00:00.000Z', checked_at: null };
  // Three old records for earlier parts.
  const records = [job('H-1', { engine: undefined, state: 'ready_for_human_review', handover: { ...handover, step: 'handing_over' } }), job('H-2', { engine: undefined, state: 'working', handover: { ...handover, step: 'asking' } }), job('H-3', { state: 'working', engine: 'classic' })];
  for (const record of records) {
    await jobs.write(record);
  }
  const before = await Promise.all(records.map((record) => untouched(jobs, record.ticket)));
  owner = process.pid;
  await start.recover();
  assert.deepEqual([repaired, changes, await Promise.all(records.map((record) => untouched(jobs, record.ticket)))], [[], [], before]);
  owner = undefined;
  await start.recover();
  assert.deepEqual([repaired, changes], [['H-1', 'H-2'], [['working', 'needs_human', 'recover', 'serve_restarted']]]);
});

test('After an earlier ticket merges, the pass reclaims an eligible part’s checkout and skips old runs without reading further', async () => {
  const { jobs, ports } = await workflowPorts();
  const merged = '2026-11-08T12:00:00.000Z';
  await jobs.write(job('P-1', { engine: 'workflow', state: 'pushed', prepared_commit: 'a'.repeat(40), mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged', merged_at: merged } }));
  const part = (ticket: string, state: Job['state']): Job => job(ticket, { engine: 'workflow', state, iteration: 1, builds_on: 'P-1', builds_on_commit: 'a'.repeat(40), base_commit: 'a'.repeat(40), prepared_commit: 'b'.repeat(40) });
  const asked: string[] = [];
  let reads = 0;
  const failures = new Set<string>();
  const pass = (): Promise<void> => moveParts({
    store: ports.store, locks: ports.locks as LockPort,
    settings: { ...ports.settings, resolve: async () => ((reads += 1), { name: 'app', workCheckout: '/gone' } as Workspace) } as unknown as SettingsPort,
    archive: async () => assert.fail('an archive'), markHandedDone: async () => assert.fail('the hand-over'), drainFindings: () => undefined,
    takeback: async (_workspace, ticket) => void asked.push(`takeback ${ticket}`), move: async (_workspace, ticket) => void asked.push(`move ${ticket}`),
  }, failures);
  for (const [index, [, old]] of OLD_RUNS.entries()) {
    await jobs.write(old(part(`Q-${index}1`, 'ready_for_human_review')));
    await jobs.write(old(part(`Q-${index}2`, 'handed_over')));
  }
  await pass();
  assert.deepEqual([asked, reads, [...failures]], [[], 0, []]);
  await jobs.write(part('R-1', 'ready_for_human_review'));
  await jobs.write(part('R-2', 'handed_over'));
  await pass();
  assert.deepEqual([asked, reads, [...failures]], [['move R-1', 'takeback R-2', 'move R-2'], 2, []]);
});

// ---------- What an earlier release left of a change it passed on without its reviews ----------

const QUICK = { from: 'handed_over', tree: 'a'.repeat(40), accepted: [] as string[] } satisfies NonNullable<Job['quick_fix']>;

// The job's files as that release left them: quick_fix in job.json, review facts that ask for no reviewer
// and no stop for the person, and the last review round without a reviewer. The round stays as open or as completed as it was.
async function asQuickFix(jobs: JobStore, ticket: string, quickFix: NonNullable<Job['quick_fix']> = QUICK): Promise<void> {
  const current = (await jobs.read('app', ticket))!;
  await jobs.write({ ...current, quick_fix: quickFix });
  const path = join(jobs.dir('app', ticket), CHECKPOINT_FILE);
  const checkpoint = JSON.parse(await readFile(path, 'utf8')) as WorkflowCheckpointV1;
  Object.assign(checkpoint.context.facts, { claude_review_eligible: false, gate_eligible: false, review_enabled: true, last_review_configured: false });
  const round = Object.keys(checkpoint.joins ?? {}).filter((id) => checkpoint.attempts[id]?.stepId === 'review_round').sort().at(-1);
  if (round !== undefined) {
    const join = checkpoint.joins![round]!;
    for (const [childId, attempt] of Object.entries(join.childAttempts)) {
      delete checkpoint.attempts[attempt];
      delete checkpoint.results[childId];
    }
    checkpoint.joins![round] = { plan: { ...join.plan, childIds: [] }, childAttempts: {}, completions: [] };
  }
  await writeFile(path, JSON.stringify(checkpoint));
}

const checkpointIn = async (jobs: JobStore, ticket: string): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const reviewed = (checkpoint: WorkflowCheckpointV1): Array<Array<[string, string]>> => Object.keys(checkpoint.joins ?? {}).filter((id) => checkpoint.attempts[id]?.stepId === 'review_round').sort()
  .map((id) => Object.entries(checkpoint.joins![id]!.childAttempts).map(([childId, attempt]): [string, string] => [childId, checkpoint.attempts[attempt]!.disposition]).sort());
const BOTH_COMPLETED = [['claude_review', 'completed'], ['codex_gate', 'completed']];
const CLEAN_VERDICT = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };

// A workspace whose jobs get both reviews, its test command passing.
async function reviewedEnv(name: string, ticket: string, extra: Record<string, string> = {}): Promise<{ env: Awaited<ReturnType<typeof newEnv>>; repo: string; jobs: JobStore }> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex, SF_SIMPLIFY: 'off', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false, 'echo all tests passed');
  await putTask(env, repo, ticket, 'Rename');
  return { env, repo, jobs: new JobStore(env.state) };
}

// sf serve and the job's runner end at once, as in a crash, and nothing of the runner is left.
async function crash(served: Awaited<ReturnType<typeof serve>>, dir: string): Promise<void> {
  const runner = Number((await readFile(lockPath(dir), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-runner, 'SIGKILL');
  await until('the runner to end', async () => !(await exists(`/proc/${runner}`)));
}

for (const how of ['pickup', 'resume'] as const) {
  test(`an open review round that an earlier release left without a reviewer gets both reviewers on ${how === 'pickup' ? 'pickup after a crash' : 'Resume from a pause'}, and a blocking finding takes the ordinary Fix`, { timeout: 300_000 }, async () => {
    const ticket = how === 'pickup' ? 'L-1' : 'L-2';
    const { env, jobs } = await reviewedEnv(`old-round-${how}`, ticket);
    await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' } }, mrTurn(ticket)]);
    const finding = { output: { verdict: 'fix', summary: 'Wrong number.', items: [{ path: 'a.txt', problem: 'It says 1.', expected: 'It says 2.', severity: 'major' }], accepted_sensitive: [] } };
    // The first review of each kind is cut; the change was never judged.
    await reviewScript(env, [{ delayMs: 120_000, ...CLEAN_VERDICT }, finding, CLEAN_VERDICT]);
    await codexScript(env, [{ delayMs: 120_000, ...CLEAN_VERDICT }, CLEAN_VERDICT, CLEAN_VERDICT]);
    const counted = async (name: string): Promise<number> => Number(await readFile(join(env.home, `${name}.count`), 'utf8').catch(() => '0'));
    let served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket });
      await until('both reviewers to start', async () => (await counted('fake-review')) === 1 && (await counted('fake-codex')) === 1, 60_000);
      if (how === 'pickup') {
        await crash(served, jobs.dir('app', ticket));
      } else {
        const paused = await runCli(env, ['pause', 'app', ticket]);
        assert.equal(paused.code, 0, paused.stderr);
        await until('the runner to end', async () => (await runnerPids(jobs.dir('app', ticket))).length === 0);
      }
      await asQuickFix(jobs, ticket);
      const left = (await jobs.read('app', ticket))!;
      assert.deepEqual([left.paused?.from ?? left.state, left.iteration, reviewed(await checkpointIn(jobs, ticket))], ['awaiting_review', 1, [[]]]);
      if (how === 'pickup') {
        served = await serve(env);
      } else {
        const resumed = await runCli(env, ['resume', 'app', ticket]);
        assert.equal(resumed.code, 0, resumed.stderr);
      }
      await waitFor(served, ticket, 'ready_for_human_review', 2);
    } finally {
      await stop(served);
    }
    assert.deepEqual(reviewed(await checkpointIn(jobs, ticket)), [BOTH_COMPLETED, BOTH_COMPLETED]);
    assert.deepEqual([await counted('fake-review'), await counted('fake-codex')], [3, 3]);
    const first = (await jobs.readReview('app', ticket, 1))!;
    assert.deepEqual(['verdict' in first ? first.verdict : first, (await jobs.read('app', ticket))!.fixes], ['fix', 1]);
  });
}

test('a working job with quick_fix and a one-line change takes the ordinary review, and a path that the old field accepted is asked again', { timeout: 300_000 }, async () => {
  const { env, jobs } = await reviewedEnv('old-working', 'L-3');
  const line = { write: { 'package.json': '{"name":"app"}\n' } };
  await script(env, [{ delayMs: 120_000, ...line }, line, { waitFile: 'fix.go', text: 'The file is needed.' }, mrTurn('L-3')]);
  // Nobody accepts package.json in the first round.
  const accepted = { output: { ...CLEAN_VERDICT.output, accepted_sensitive: ['package.json'] } };
  await reviewScript(env, [CLEAN_VERDICT, accepted]);
  await codexScript(env, [CLEAN_VERDICT, accepted]);
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-3' });
    await turnsStarted(env, 1);
    await crash(served, jobs.dir('app', 'L-3'));
    await asQuickFix(jobs, 'L-3', { ...QUICK, accepted: ['package.json'] });
    assert.equal((await jobs.read('app', 'L-3'))!.state, 'working');
    served = await serve(env);
    await turnsStarted(env, 3);
    // The field was there for the whole round that asked for the Fix.
    const fixing = (await jobs.read('app', 'L-3'))!;
    assert.deepEqual([fixing.quick_fix?.accepted, fixing.state, fixing.fixes], [['package.json'], 'working', 1]);
    await writeFile(join(env.home, 'fix.go'), '');
    await waitFor(served, 'L-3', 'ready_for_human_review', 2);
  } finally {
    await stop(served);
  }
  assert.deepEqual(reviewed(await checkpointIn(jobs, 'L-3')), [BOTH_COMPLETED, BOTH_COMPLETED]);
  assert.match((await jobs.readFix('app', 'L-3', { kind: 'iteration', n: 1 }))!, /package\.json/);
  const events = (await readFile(jobs.eventsPath('app', 'L-3'), 'utf8')).trim().split('\n').map((each) => JSON.parse(each) as { type?: string });
  assert.deepEqual(events.filter(({ type }) => type === 'quick_fix'), []);
});

test('with reviews off a job with quick_fix that waits for its review stays there: no reviewer, no preparation', { timeout: 300_000 }, async () => {
  const { env, jobs } = await reviewedEnv('old-off', 'L-4', { SF_REVIEW: 'off', SF_GATE: 'off' });
  await script(env, [{ write: { 'a.txt': '1\n' } }, mrTurn('L-4')]);
  const dir = jobs.dir('app', 'L-4');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-4' });
    await waitFor(served, 'L-4', 'awaiting_review', 1);
    await until('the runner to end', async () => !(await exists(lockPath(dir))));
  } finally {
    await stop(served);
  }
  const ordinary = await checkpointIn(jobs, 'L-4');
  await asQuickFix(jobs, 'L-4');
  const run = await runCli(env, ['run', 'app', 'L-4']);
  assert.equal(run.code, 0, run.stderr);
  const after = (await jobs.read('app', 'L-4'))!;
  assert.deepEqual([after.state, after.iteration, after.prepared_commit, await readFile(join(env.home, 'fake-claude.count'), 'utf8'), after.quick_fix], ['awaiting_review', 1, null, '1', QUICK]);
  // The run stands where any job with reviews off waits for the person.
  const waiting = await checkpointIn(jobs, 'L-4');
  assert.deepEqual([waiting.position, waiting.joins, waiting.context.facts], [ordinary.position, ordinary.joins, ordinary.context.facts]);
});

test('a job with quick_fix in preparation goes on there without a new round, runs the configured last review, and its round is no proof for an automatic landing', { timeout: 300_000 }, async () => {
  const { env, repo, jobs } = await reviewedEnv('old-preparing', 'L-5', { SF_GATE: 'off' });
  const skill = join(env.home, 'team-review');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, last_review_skill: skill, test_command: 'echo all tests passed' } } }, env.config);
  await script(env, [{ write: { 'a.txt': '1\n' } }, { delayMs: 120_000, ...mrTurn('L-5') }, mrTurn('L-5')]);
  await reviewScript(env, [CLEAN_VERDICT, { waitFile: 'read.go', output: { summary: 'Nothing to say.', comments: [] } }]);
  const reviews = async (): Promise<string> => readFile(join(env.home, 'fake-review.count'), 'utf8').catch(() => '0');
  const dir = jobs.dir('app', 'L-5');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-5' });
    await turnsStarted(env, 2);
    const paused = await runCli(env, ['pause', 'app', 'L-5']);
    assert.equal(paused.code, 0, paused.stderr);
    await until('the runner to end', async () => (await runnerPids(dir)).length === 0);
    // The earlier release had run no review of this iteration.
    await asQuickFix(jobs, 'L-5');
    const iteration = jobs.iterationDir('app', 'L-5', 1);
    await Promise.all((await readdir(iteration)).filter((name) => /^(review|gate)\./.test(name)).map((name) => rm(join(iteration, name), { recursive: true })));
    const resumed = await runCli(env, ['resume', 'app', 'L-5']);
    assert.equal(resumed.code, 0, resumed.stderr);
    await until('the last review to start', async () => (await reviews()) === '2', 60_000);
    assert.deepEqual((await jobs.read('app', 'L-5'))!.quick_fix, QUICK);
    await writeFile(join(env.home, 'read.go'), '');
    await waitFor(served, 'L-5', 'ready_for_human_review', 1);
    assert.deepEqual([await exists(join(iteration, 'last-review.json')), await jobs.readReview('app', 'L-5', 1), reviewed(await checkpointIn(jobs, 'L-5'))], [true, undefined, [[]]]);
  } finally {
    await stop(served);
  }
  const ready = (await jobs.read('app', 'L-5'))!;
  assert.equal(await reviews(), '2');
  const workspace = await resolveWorkspace('app', env.config);
  assert.equal(await landingEvidence(jobs, ready, workspace, ready.prepared_commit!), 'the Claude review of the iteration has no clean result');
});

test('a job with quick_fix from handed_over whose workspace has the hand-over off: Commit ends at ready_for_human_review with the workspace\'s own reason, and nothing is handed over', async () => {
  const { root, jobs, ports } = await workflowPorts();
  Object.assign(ports.settings.config, { review: true, gate: { on: false }, handoff: 'checkout', sensitivePaths: [] });
  const { repo, target } = await preparedRepo(root, 'L-6');
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo, handoff: 'off' } as Workspace;
  const preparing = job('L-6', { state: 'preparing_mr', iteration: 1, worktree: repo, base_commit: target, target_commit: target, quick_fix: QUICK });
  await jobs.write(preparing);
  await frozen(jobs, 'L-6');
  const held = await tryLock(lockPath(jobs.dir('app', 'L-6')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, preparing);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const position = { stepId: 'commit', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    await store.beginAttempt(position, '2026-11-08T11:00:00.000Z', []);
    await readyStep({
      store: ports.store, settings: { config: ports.settings.config, resolve: async () => workspace }, lastFiles: async () => [], sessions: { live: new Map() }, steps: new WorkflowSteps(ports), handOver: async () => assert.fail('no hand-over'),
    }, preparing, repo, workspace, 'feat(L-6): Rename\n\nThe change.\n');
    const ready = (await jobs.read('app', 'L-6'))!;
    assert.deepEqual([ready.state, ready.handoff_skipped], ['ready_for_human_review', {
      code: 'handoff_off', message: 'L-6: ready; hand-over off for this workspace (handoff "off" in workspaces.json)',
    }]);
    const ended = (await store.load())!;
    assert.deepEqual([ended.position.stepId, ended.results.handover], ['commit', undefined]);
  } finally {
    await held.held.release();
  }
});

// Pickup of a job that waits for its review, its lock held by this process.
const pickUp = (ports: WorkflowPorts, ticket: string): Promise<void> => new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket }), async () => undefined).recover();

test('an old round that lacks a reviewer keeps the one that ended with its result, gets only the missing one, and a second pickup adds nothing', async () => {
  const { jobs, ports } = await workflowPorts();
  const { current, children, group, store, release } = await atHookedReview(ports, jobs, 'L-7', false);
  try {
    await store.completeChild(group, { stepId: 'codex_gate', attempt: children.codex_gate!, status: 'pass', findings: [] }, [], { codex: 500 });
    const path = join(jobs.dir('app', 'L-7'), CHECKPOINT_FILE);
    const old = JSON.parse(await readFile(path, 'utf8')) as WorkflowCheckpointV1;
    delete old.attempts[children.claude_review!];
    old.joins![group] = { ...old.joins![group]!, plan: { ...old.joins![group]!.plan, childIds: ['codex_gate'] }, childAttempts: { codex_gate: children.codex_gate! } };
    Object.assign(old.context.facts, { claude_review_eligible: false, gate_eligible: false, review_enabled: true });
    await writeFile(path, JSON.stringify(old));
    await jobs.write({ ...current, quick_fix: QUICK });
    await pickUp(ports, 'L-7');
    const once = (await store.load())!;
    const round = once.joins![group]!;
    assert.deepEqual([once.position.attempt, round.plan.childIds, round.childAttempts.codex_gate, round.completions], [group, ['claude_review', 'codex_gate'], children.codex_gate, old.joins![group]!.completions]);
    assert.deepEqual([once.attempts[round.childAttempts.claude_review!]!.disposition, once.attempts[children.codex_gate!]!.disposition, once.results.codex_gate], ['active', 'completed', old.results.codex_gate]);
    assert.deepEqual([once.context.facts.claude_review_eligible, once.context.facts.gate_eligible, once.context.facts.review_enabled], [true, true, true]);
    await pickUp(ports, 'L-7');
    assert.deepEqual((await store.load())!.joins, once.joins);
  } finally {
    await release();
  }
});

test('an old round that ended without a reviewer opens again while the job waits for its review, and never once its preparation began', async () => {
  for (const state of ['awaiting_review', 'preparing_mr'] as const) {
    const { jobs, ports } = await workflowPorts();
    const ticket = state === 'awaiting_review' ? 'L-8' : 'L-9';
    const { current, group, store, release } = await atHookedReview(ports, jobs, ticket, false);
    try {
      await asQuickFix(jobs, ticket);
      const passed = await new WorkflowSteps(ports).gate((await jobs.read('app', ticket))!, 'review', { status: 'pass' }, { expect: ['clean'] });
      assert.equal(passed.go, true, JSON.stringify(passed));
      // The earlier release saved its own facts at that gate.
      await asQuickFix(jobs, ticket);
      await jobs.write({ ...current, state, quick_fix: QUICK });
      const before = (await store.load())!;
      assert.deepEqual([before.attempts[group]!.disposition, before.position.stepId === 'review_round'], ['completed', false]);
      await pickUp(ports, ticket);
      const after = (await store.load())!;
      const rounds = Object.keys(after.joins!).filter((id) => after.attempts[id]!.stepId === 'review_round').sort();
      if (state === 'preparing_mr') {
        assert.deepEqual([rounds, after.joins![group]!.plan.childIds], [[group], []]);
        continue;
      }
      assert.deepEqual([rounds.length, after.position], [2, { stepId: 'review_round', attempt: rounds[1] }]);
      assert.deepEqual([after.joins![group]!.plan.childIds, reviewed(after)[1]], [[], [['claude_review', 'active'], ['codex_gate', 'active']]]);
    } finally {
      await release();
    }
  }
});

test('StatusPart is built from its ports alone: status lists the store\'s jobs and reads one through the job store port', async () => {
  const { jobs, store, sessions, settings } = await ports();
  await jobs.write(job('A-1'));
  await jobs.write(job('A-2', { state: 'needs_human', iteration: 1 }));
  const status = new StatusPart(store, sessions, settings);
  assert.deepEqual((await status.status()).map((one) => one.ticket).sort(), ['A-1', 'A-2']);
  assert.deepEqual((await status.status('app', 'A-2')).map((one) => one.state), ['needs_human']);
  await assert.rejects(status.status('app', 'A-3'), { code: 'job_not_found' });
});

test('check takes its wait from the settings port: the start\'s before the first iteration, the Fix\'s after', async () => {
  const { jobs, store, sessions, settings } = await ports();
  await jobs.write(job('B-1'));
  await jobs.write(job('B-2', { iteration: 1 }));
  const status = new StatusPart(store, sessions, settings);
  const first = await status.check('app', 'B-1');
  assert.equal(first.check_after_minutes, 15);
  assert.equal(first.report, undefined);
  assert.equal((await status.check('app', 'B-2')).check_after_minutes, 5);
});

test('check reads the running review from the live port, the Report from the job store, and the gate\'s status with the review settings', async () => {
  const reviews = new Map<string, RunningReview>([['app/C-1', { reviewer: REVIEWER, iteration: 1, controller: new AbortController() }]]);
  const { jobs, store, sessions, settings } = await ports(reviews);
  await jobs.write(job('C-1', { state: 'awaiting_review', iteration: 1 }));
  await publish(jobs, 'C-1', '# Report: C-1, iteration 1');
  const status = new StatusPart(store, sessions, settings);
  const result = await status.check('app', 'C-1');
  assert.equal(result.report, '# Report: C-1, iteration 1');
  assert.deepEqual(result.review, { status: 'running' });
  // Without the Claude review the gate's status shows; the running gate is the live port's.
  reviews.set('app/C-1', { reviewer: GATE_REVIEWER, iteration: 1, controller: new AbortController() });
  await jobs.write(job('C-1', { state: 'awaiting_review', iteration: 1, claude_review: false }));
  assert.deepEqual((await status.check('app', 'C-1')).review, { status: 'off', gate: { status: 'running' } });
  // With the review off in the settings, no gate status.
  const off = new StatusPart(store, sessions, { ...settings, config: { ...settings.config, review: false } });
  assert.deepEqual((await off.check('app', 'C-1')).review, { status: 'off' });
});
