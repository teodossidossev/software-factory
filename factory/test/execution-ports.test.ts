// The seam of SF-143: a part of the job lifecycle is built from its ports alone, without Core and
// without the other parts. StatusPart takes a real JobStore on a temporary directory and hand-made
// fakes of its other ports; its check and status read through them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Execution } from '../src/execution.js';
import type { Workspace } from '../src/registry.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { GATE_REVIEWER } from '../src/gate.js';
import { type Job, JobStore } from '../src/jobs.js';
import { REVIEWER } from '../src/review.js';
import { Core } from '../src/execution/core.js';
import type { JobStorePort, LivePort, SettingsPort } from '../src/execution/ports.js';
import type { RunningReview } from '../src/execution/shared.js';
import { StatusPart } from '../src/execution/status.js';
import {
  type EngineSelector, jobEngine, phaseMove, phaseOf, runEngine, stopAction, WorkflowDispatch, type WorkflowSide, type WorkflowStop, workflowStop,
} from '../src/execution/workflow-dispatch.js';
import { checkpointStore, pinClassic, servePickup, workflowReplay, validateRecovery, WorkflowRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { tryLock } from '../src/pid-lock.js';
import { enqueue, lockPath, type RunnerWork } from '../src/runner.js';
import { checkPushOids, readyStep } from '../src/execution/workflow-dispatch-adapters.js';
import { WorkflowSteps } from '../src/execution/workflow-dispatch-steps.js';
import { commandClassic, recordDeliveryResult, recordPublishedResult, writeResult } from '../src/review-result-store.js';
import { attemptId, commandResult, deliveryResult, metricsOf, simplifyResult, verdictResult } from '../src/review-results.js';
import { receiptKey } from '../src/workflow-hook-checkpoint.js';
import { guardedStopMessage } from '../src/execution/workflow-guarded-decisions.js';
import { heldAt, rerunHeldRound } from '../src/execution/agent-holds.js';
import { rerunRound } from '../src/execution/workflow-dispatch-hooks.js';
import { until } from './support/pause.js';
import { saveRegistry } from '../src/registry.js';
import { call, codexScript, FAKE, fakeBwrapBin, fakeCodex, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, temp, waitFor } from './support/harness.js';
import { Redactor } from '../src/redact.js';
import { questionResult, recordImplementerResult } from '../src/implementer-results.js';
import { exists } from '../src/execution/shared.js';
import { jobActions, stopFields, WORKFLOW_COMMAND_SANDBOX_STOP } from '../src/stops.js';
import { buildWorkflow, loadWorkflow } from '../src/workflow.js';
import type { WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { continueCommandChecks, retriedCheck } from '../src/execution/workflow-command-adapters.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { commitConflictIdle, conflictFailure, enterCommitConflict, readConflictRecord } from '../src/execution/workflow-commit-conflict.js';
import { commandFacts } from '../src/execution/workflow-dispatch-adapters.js';
import { attemptSessions, pendingOf, refusalProvesZero, settleSessions } from '../src/execution/workflow-sessions.js';
import { admitConflictTurn, refuseConflictHold } from '../src/turn-admission.js';
import { STOCK_EDGES } from '../src/workflow-graph.js';
import { turnResult } from '../src/implementer-results.js';
import { type IdleOutcome, ImplementerSession, type SessionOptions } from '../src/session.js';
import { createImplementerSession } from '../src/execution/implementer-adapter.js';
import { NO_FACTS } from '../src/stops.js';

// The stop table's facts of a workflow run.
const NO_FACTS_ENGINE = { ...NO_FACTS, engine: 'workflow' as const };

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

function job(ticket: string, extra: Partial<Job> = {}): Job {
  const at = '2026-11-08T10:00:00.000Z';
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state: 'working', iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: at, updated_at: at, mr: null, ...extra,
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

// ---------- The engine selector and the workflow's dispatch ----------

// The ports of the workflow's side over a real JobStore: transition writes the job in its new state
// with its error and records the change.
async function workflowPorts(engine?: EngineSelector): Promise<{ root: string; jobs: JobStore; ports: WorkflowPorts; changes: Array<[string, string, string, string | undefined]> }> {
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
  return { root, jobs, changes, ports: { store, locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work() }, settings: { config: { stateDir: root } as Config, ...(engine !== undefined ? { engine } : {}) } } };
}

// The job's folder with the classic template frozen as its snapshot.
async function frozen(jobs: JobStore, ticket: string): Promise<void> {
  const workflow = (await loadWorkflow('app', await mkdtemp(join(tmpdir(), 'sf-execution-config-')))).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(jobs.dir('app', ticket), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
}

const workflowAll: EngineSelector = () => 'workflow';

test('the selector: production\'s jobEngine answers classic; Core takes ExecutionOptions.engine, else jobEngine, and keeps a legacy job (no frozen workflow) classic; a pinned run is classic whatever it says', async () => {
  assert.equal(jobEngine(job('S-1')), 'classic');
  const root = await mkdtemp(join(tmpdir(), 'sf-execution-core-'));
  roots.push(root);
  const config = { stateDir: root } as Config;
  const resolve = async (): Promise<never> => assert.fail('no registry');
  assert.equal(new Core(config, resolve, () => undefined, '', {}).engine, jobEngine);
  const core = new Core(config, resolve, () => undefined, '', { engine: workflowAll });
  // A legacy job: no workflow.snapshot.json in its folder.
  assert.equal(core.engine(job('S-1')), 'classic');
  await frozen(core.jobs, 'S-1');
  assert.equal(core.engine(job('S-1')), 'workflow');
  assert.equal(new Core(config, resolve, () => undefined, '', { engine: () => 'classic' }).engine(job('S-1')), 'classic');
  assert.equal(runEngine(workflowAll, job('S-1')), 'workflow');
  assert.equal(runEngine(workflowAll, job('S-1', { workflow_superseded: 'quick_fix' })), 'classic');
  assert.equal(runEngine(workflowAll, job('S-1', { workflow_superseded: 'move' })), 'classic');
  assert.equal(runEngine(jobEngine, job('S-1')), 'classic');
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

test('the dispatch refuses a command its workflow\'s side has no route for, whatever its kind, and says what works in the job\'s state; a classic claim and a pinned run run its classic command', async () => {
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
      const dispatch = (select: typeof workflowAll, extra: Partial<Job> = {}): WorkflowDispatch =>
        new WorkflowDispatch(classic, side, select, async () => job('R-1', { state, ...extra }), async () => assert.fail('the run is not pinned'));
      await assert.rejects(dispatch(workflowAll).apply(request), { code: 'invalid_state', message: `The workflow engine has no route for ${name} here. Nothing was changed. ${request.kind === 'say' ? message : other}`.trimEnd() });
      assert.deepEqual(calls.splice(0).filter((call) => !call.startsWith('workflow:')), []);
      for (const before of [dispatch(jobEngine), dispatch(workflowAll, { workflow_superseded: 'move' })]) {
        assert.deepEqual([await before.apply(request), calls.splice(0)], [{ classic: request.kind }, [`classic:${request.kind}`]]);
      }
    }
  }
  // The turn or the landing that ended while the command waited for the lock: the advice is for the state it left; a run it pinned takes the command.
  const { classic, side, calls } = routed();
  const meanwhile = (left: Partial<Job>): WorkflowDispatch => {
    let current = job('R-1', { state: 'needs_human' });
    return new WorkflowDispatch(classic, { ...side, command: async () => ((current = job('R-1', left)), { kind: 'fallback' }) }, workflowAll, async () => current, async () => assert.fail('the run is not pinned'));
  };
  await assert.rejects(meanwhile({ state: 'awaiting_review' }).apply({ kind: 'say', message: 'x' }), { code: 'invalid_state', message: `The workflow engine has no route for a message here. Nothing was changed. ${wait}` });
  assert.deepEqual(await meanwhile({ state: 'needs_human', workflow_superseded: 'delivery' }).apply({ kind: 'retry' }), { classic: 'retry' });
  assert.deepEqual(calls, ['workflow:checkSend', 'classic:retry']);
});

test('the dispatch routes by the run\'s engine: classic jobs and pinned runs to the classic part, workflow jobs through the workflow\'s side first', async () => {
  const classicJob = job('R-1');
  const { classic, side, calls } = routed();
  const byClassic = new WorkflowDispatch(classic, side, jobEngine, async () => classicJob);
  assert.deepEqual(await byClassic.apply({ kind: 'say', message: 'x' }), { classic: 'say' });
  await byClassic.recover();
  await byClassic.resume();
  await byClassic.stop();
  await assert.rejects(byClassic.apply({ kind: 'limit_reset', parkedAt: '2026-11-08T10:00:00.000Z', resume: true }), { code: 'invalid_state' });
  assert.deepEqual(calls.splice(0), ['classic:say', 'classic:resume()', 'classic:stop()']);
  // The same selector with a pinned run: classic all the same.
  const pinned = new WorkflowDispatch(classic, side, workflowAll, async () => job('R-1', { workflow_superseded: 'move' }));
  await pinned.apply({ kind: 'review' });
  await pinned.recover();
  assert.deepEqual(calls.splice(0), ['classic:review']);
  const flow = new WorkflowDispatch(classic, side, workflowAll, async () => job('R-1'));
  await flow.apply({ kind: 'turn', prompt: 'p', images: [] });
  await flow.apply({ kind: 'resume', message: '' });
  // A command its workflow side has no route for is refused, never handed to the classic engine.
  await assert.rejects(flow.apply({ kind: 'say', message: 'x' }), { code: 'invalid_state', message: 'The workflow engine has no route for a message here. Nothing was changed.' });
  await assert.rejects(flow.apply({ kind: 'quick_fix', message: 'x' }), { code: 'invalid_state', message: 'The workflow engine has no route for a quick fix here. Nothing was changed. Send a message instead: sf say app R-1 <message>. The agent reads it while it works.' });
  await flow.apply({ kind: 'move' });
  assert.equal(await flow.apply({ kind: 'limit_reset', parkedAt: '2026-11-08T10:00:00.000Z', resume: false }), 'waiting');
  await flow.recover();
  assert.deepEqual(calls.splice(0), [
    'workflow:firstTurn', 'classic:turn', 'workflow:checkResume', 'classic:resume', 'workflow:checkSend', 'workflow:checkSend', 'workflow:command:say', 'workflow:move', 'classic:move',
    'workflow:limitReset', 'workflow:recover',
  ]);
  // A declared command's decision is the reply: the classic command never runs. A stock edge's
  // continuation runs the classic handler as its adapter, with its key and the request's ID, never pinned.
  const decided = routed('decided');
  assert.deepEqual(await new WorkflowDispatch(decided.classic, decided.side, workflowAll, async () => job('R-1')).apply({ kind: 'retry' }), { decided: 'retry' });
  const continued = routed('continue');
  const adapters: string[] = [];
  const dispatch = new WorkflowDispatch(continued.classic, continued.side, workflowAll, async () => job('R-1', { state: 'needs_human' }),
    async () => assert.fail('a continuation is never pinned'), async (_job, key, work) => (adapters.push(key), work()));
  assert.deepEqual(await dispatch.apply({ kind: 'accept' }, 'request-1'), { classic: 'accept' });
  assert.deepEqual([decided.calls, continued.calls, adapters], [['workflow:command:retry'], ['workflow:command:accept:request-1', 'classic:accept'], ['command:accept:request-1']]);
  // A job that is gone is classic's to refuse.
  const gone = routed();
  await new WorkflowDispatch(gone.classic, gone.side, workflowAll, async () => undefined).apply({ kind: 'review' });
  assert.deepEqual(gone.calls, ['classic:review']);
});

test('the dispatch asks the workflow\'s side for the key of a part\'s move first and runs the classic handler under it, never pinned; its refusal runs nothing; a classic and a pinned run go straight to the classic handler', async () => {
  const ready = { state: 'ready_for_human_review' } as const;
  const { classic, side, calls } = routed();
  const under: WorkflowDispatch = new WorkflowDispatch(classic, side, workflowAll, async () => job('R-1', ready), async () => assert.fail('a move is never pinned'),
    async (_job, key, work) => (calls.push(`continue:${key}`), work()));
  assert.deepEqual([await under.apply({ kind: 'move' }), calls.splice(0)], [{ classic: 'move' }, ['workflow:move', 'continue:command:clean:attempt-1', 'classic:move']]);
  const refusal = new FactoryError('invalid_state', 'no');
  await assert.rejects(new WorkflowDispatch(classic, { ...side, move: () => Promise.reject(refusal) }, workflowAll, async () => job('R-1', ready), undefined, async () => assert.fail('nothing is continued')).apply({ kind: 'move' }), refusal);
  for (const [select, extra] of [[jobEngine, {}], [workflowAll, { workflow_superseded: 'move' }]] as const) {
    const straight = new WorkflowDispatch(classic, side, select, async () => job('R-1', { ...ready, ...extra }), async () => assert.fail('the run is not pinned'), async () => assert.fail('nothing is continued'));
    assert.deepEqual([await straight.apply({ kind: 'move' }), calls.splice(0)], [{ classic: 'move' }, ['classic:move']]);
  }
});

test('the dispatch hands a message to a working job on the workflow engine to tellWorking with its request\'s ID, after checkSend, no command evaluated: its answer is the reply; undefined, the state the job is in by then decides; "Go on." is refused before it; a classic and a pinned run never ask it', async () => {
  const say = { kind: 'say' as const, message: 'Name the reader.' };
  // The job's states in turn (the last one stays), and what tellWorking answers in turn.
  const telling = (states: Array<Partial<Job>>, answers: Array<{ state: 'working'; queued: false } | undefined>, command: Parameters<typeof routed>[0] = 'fallback', select = workflowAll): { dispatch: WorkflowDispatch; calls: string[] } => {
    const { classic, side, calls } = routed(command);
    const jobs = [...states];
    const move = (): void => void (jobs.length > 1 && jobs.shift());
    const evaluated = side.command;
    side.command = async (...args) => (move(), evaluated(...args));
    side.reconcile = async (request) => (calls.push(`workflow:reconcile:${request?.kind}`), Promise.reject(new Error('The checkpoint cannot be read.')));
    const tellWorking = async ({ id, message }: { id: string; message: string }) => (calls.push(`classic:tellWorking:${id}:${message}`), move(), answers.shift());
    return { calls, dispatch: new WorkflowDispatch({ ...classic, tellWorking }, side, select, async () => job('R-1', jobs[0]), async () => assert.fail('the run is not pinned'), async (_job, _key, work) => work()) };
  };
  const told = { state: 'working', queued: false } as const;
  const asked = 'classic:tellWorking:q-1:Name the reader.';
  const taken = telling([{}], [told]);
  assert.deepEqual([await taken.dispatch.apply(say, 'q-1'), taken.calls], [told, ['workflow:checkSend', asked]]);

  // The job left working before the message was taken: applied from the start (a failed reconciliation is logged).
  const wait = 'Wait until the reviews end, then send a message.';
  const reviewed = telling([{}, { state: 'awaiting_review' }], [undefined]);
  await assert.rejects(reviewed.dispatch.apply(say, 'q-1'), { code: 'invalid_state', message: `The workflow engine has no route for a message here. Nothing was changed. ${wait}` });
  assert.deepEqual(reviewed.calls, ['workflow:checkSend', asked, 'workflow:reconcile:say', 'workflow:checkSend', 'workflow:command:say:q-1']);
  const stopped = telling([{}, { state: 'needs_human' }], [undefined], 'continue');
  assert.deepEqual([await stopped.dispatch.apply(say, 'q-1'), stopped.calls], [{ classic: 'say' }, ['workflow:checkSend', asked, 'workflow:reconcile:say', 'workflow:checkSend', 'workflow:command:say:q-1', 'classic:say']]);

  // No route, since the job went to working meanwhile.
  const moved = telling([{ state: 'awaiting_review' }, {}], [told]);
  assert.deepEqual([await moved.dispatch.apply(say, 'q-1'), moved.calls], [told, ['workflow:checkSend', 'workflow:command:say:q-1', asked]]);

  const goOn = telling([{}], []);
  await assert.rejects(goOn.dispatch.apply({ kind: 'say', message: ' Go on.\n' }, 'q-1'), { code: 'invalid_state', message: 'The agent is already working. Nothing was changed.' });
  assert.deepEqual(goOn.calls, ['workflow:checkSend']);
  // Nobody can tell a message without its request's ID.
  const nameless = telling([{}], []);
  await assert.rejects(nameless.dispatch.apply(say), { code: 'invalid_state', message: 'The workflow engine has no route for a message here. Nothing was changed.' });
  assert.deepEqual(nameless.calls, ['workflow:checkSend']);
  for (const [select, extra] of [[jobEngine, {}], [workflowAll, { workflow_superseded: 'move' }]] as const) {
    const classic = telling([extra], [], 'fallback', select);
    assert.deepEqual([await classic.dispatch.apply(say, 'q-1'), classic.calls], [{ classic: 'say' }, ['classic:say']]);
  }
});

test('the dispatch hands a decision answer to the workflow\'s side alone: a classic run refuses it; a classic-route continuation takes the workflow\'s own command route, never pinned, and is then carried out; one it misses is refused, the job back at its decision stop', async () => {
  const answer = { kind: 'resolve_decision' as const, request: 'a'.repeat(64), head: null, action: 'stop', payload: null, reason: 'r', actor: 'user' as const };
  const flow = routed();
  assert.deepEqual(await new WorkflowDispatch(flow.classic, flow.side, workflowAll, async () => job('D-1', { state: 'needs_human' })).apply(answer), { request_id: '', resolution_id: '', state: 'aborted' });
  assert.deepEqual(flow.calls, ['workflow:resolveDecision']);
  for (const select of [jobEngine, workflowAll]) {
    const classic = routed();
    const pinnedOrClassic = new WorkflowDispatch(classic.classic, classic.side, select, async () => job('D-1', select === workflowAll ? { workflow_superseded: 'move' } : {}));
    await assert.rejects(pinnedOrClassic.apply(answer), { code: 'invalid_state', message: 'Decision requests are a workflow job\'s; this job runs on the classic engine.' });
    assert.deepEqual(classic.calls, []);
  }
  // A classic-route continuation (carried: what its resolution leaves) through a side whose command
  // comes to route: the calls, the pins and the adapters' keys.
  type Carried = NonNullable<Awaited<ReturnType<WorkflowSide['resolveDecision']>>['classic']>;
  const carriedOut = async (route: Parameters<typeof routed>[0], carried: Partial<Carried> = {}, change: (made: ReturnType<typeof routed>) => void = () => undefined): Promise<{ reply: unknown; calls: string[]; pins: string[]; adapters: string[] }> => {
    const made = routed(route);
    made.side.resolveDecision = async () => (made.calls.push('workflow:resolveDecision'), { result: { request_id: 'r', resolution_id: 's', state: 'needs_human' }, classic: { key: 'decision:s', kind: 'accept', ...carried } });
    change(made);
    const pins: string[] = [];
    const adapters: string[] = [];
    const dispatch = new WorkflowDispatch(made.classic, made.side, workflowAll, async () => job('D-1', { state: 'needs_human' }), async (_job, kind, work) => (pins.push(kind), work()), async (_job, key, work) => (adapters.push(key), work()));
    const reply = await dispatch.apply(answer).catch((error: unknown) => (error instanceof FactoryError ? `${error.code}: ${error.message}` : Promise.reject(error)));
    return { reply, calls: made.calls, pins, adapters };
  };
  const receipt = { request_id: 'r', resolution_id: 's', state: 'needs_human' };
  const continued = `workflow:classicContinued:${answer.request}:decision:s`;
  const refused = `workflow:classicRefused:${answer.request}`;
  const refusal = (name: string): string => `invalid_state: The workflow engine has no route for ${name} here. Nothing was changed. Choose another answer, or start again with the files: sf abort app D-1, then sf restart app D-1 --keep-files.`;
  // Routed: a stock edge's native command as its continuation's adapter, a declared decision's outcome alone.
  assert.deepEqual(await carriedOut('continue'), { reply: receipt, calls: ['workflow:resolveDecision', 'workflow:command:accept', 'classic:accept', continued], pins: [], adapters: ['command:accept:undefined'] });
  assert.deepEqual(await carriedOut('decided'), { reply: receipt, calls: ['workflow:resolveDecision', 'workflow:command:accept', continued], pins: [], adapters: [] });
  // A miss is refused, the native command never run.
  for (const [kind, name] of [['accept', 'Accept'], ['simplify', 'Simplify'], ['retry', 'Retry']] as const) {
    assert.deepEqual(await carriedOut('fallback', { kind }), { reply: refusal(name), calls: ['workflow:resolveDecision', `workflow:command:${kind}`, refused], pins: [], adapters: [] });
  }
  // On a run pinned to classic before (native), the native command goes on in the answer's journal, no edge looked for; but the
  // Retry of an opted-in e2e step's request (workflowRetry), which the routed edge alone carries.
  assert.deepEqual(await carriedOut('continue', { native: true }), { reply: receipt, calls: ['workflow:resolveDecision', 'classic:accept', continued], pins: ['command'], adapters: [] });
  const opted = (made: ReturnType<typeof routed>): void => void (made.side.workflowRetry = async () => true);
  assert.deepEqual((await carriedOut('continue', { kind: 'retry', native: true }, opted)).adapters, ['command:retry:undefined']);
  assert.deepEqual(await carriedOut('fallback', { kind: 'retry', native: true }, opted), { reply: refusal('Retry'), calls: ['workflow:resolveDecision', 'workflow:command:retry', refused], pins: [], adapters: [] });
  // A refusal, the command's own checks' (never handed to the native command) or the native command's: the job back
  // at its decision stop (the workflow side's classicRefused), then the reply; never carried out.
  const no = async (): Promise<never> => {
    throw new FactoryError('invalid_state', 'No.');
  };
  assert.deepEqual(await carriedOut('continue', {}, (made) => void (made.side.command = no)), { reply: 'invalid_state: No.', calls: ['workflow:resolveDecision', refused], pins: [], adapters: [] });
  assert.deepEqual(await carriedOut('continue', {}, (made) => void (made.classic.apply = no)), { reply: 'invalid_state: No.', calls: ['workflow:resolveDecision', 'workflow:command:accept', refused], pins: [], adapters: ['command:accept:undefined'] });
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

test('the stop table: each reason\'s job.error and stop row with its actions, or a hold with its own', () => {
  const edge = { edgeId: 'x', edgeIndex: 0 };
  const row = (stop: WorkflowStop): unknown => (stop.kind === 'stop' ? [stop.error.code, stop.error.message, stop.row, stop.actions.map((action) => action.id)] : [stop.state, stop.actions.map((action) => action.id)]);
  const classicPair = { code: 'tests_unavailable', message: 'The tests could not run.' };
  assert.deepEqual(row(workflowStop({ code: 'result_mismatch' }, 'a')), ['workflow_result_mismatch', 'Workflow result does not match the current attempt.', 'other', ['say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'result_needs_human' }, 'a')), ['workflow_result_needs_human', 'A workflow result needs your decision.', 'other', ['say', 'abort']]);
  // An unavailable check offers no Accept on the workflow engine.
  assert.deepEqual(row(workflowStop({ code: 'result_needs_human' }, 'tests', classicPair)), ['tests_unavailable', 'The tests could not run.', 'tests_unavailable', ['retry', 'say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'result_needs_human' }, 'e2e', { code: 'e2e_unavailable', message: 'm' })), ['e2e_unavailable', 'm', 'e2e_unavailable', ['retry', 'say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'unhandled_result' }, 'a')), ['workflow_unhandled_result', 'No workflow transition handles this result.', 'other', ['say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'unhandled_result' }, 'a', { code: 'review_failed', message: 'm' })), ['review_failed', 'm', 'review_failed', ['review', 'say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'manual_reset' }, 'a')), ['waiting_limit', ['resume', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'human_step' }, 'review_stop')), ['awaiting_review', ['clean']]);
  assert.deepEqual(row(workflowStop({ code: 'human_step', ...edge }, 'ask')), ['workflow_human_step', 'The workflow is waiting for your decision.', 'other', ['say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'edge_cap', edgeId: 'tests_fix', edgeIndex: 2, cap: 2 }, 'tests', undefined, 'The tests still fail.')), ['tests_failed', 'The tests still fail.', 'tests_failed', ['accept', 'say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'edge_cap', edgeId: 'e2e_fix', edgeIndex: 3, cap: 2 }, 'e2e', undefined, 'The specs still fail.')), ['e2e_failed', 'The specs still fail.', 'e2e_failed', ['accept', 'say', 'abort']]);
  // The review round's own message at its edge's cap (iterationLimitMessage); the limit of the whole job keeps its own.
  assert.deepEqual(row(workflowStop({ code: 'edge_cap', edgeId: 'review_fix', edgeIndex: 0, cap: 2 }, 'review_round', undefined, '2 rounds made no progress.')), ['iteration_limit', '2 rounds made no progress.', 'iteration_limit', ['accept', 'goon', 'say', 'restart', 'abort']]);
  assert.match((row(workflowStop({ code: 'iteration_cap', edgeId: 'review_fix', edgeIndex: 0, cap: 2 }, 'review_round', undefined, '2 rounds made no progress.')) as string[])[1]!, /^This job reached its limit of 2 rounds\./);
  // Without a message, the limit of Fix rounds in words, by its cap; at review_fix what goes on from there follows.
  const limitActions = ['accept', 'goon', 'say', 'restart', 'abort'];
  const goesOn = 'The findings of the last round stay open. Go on gives it another round, a message gives that round a direction, and Accept takes the iteration as it is.';
  const reviewFix = { edgeId: 'review_fix', edgeIndex: 0 };
  for (const [cap, sent, limit] of [
    [8, 'The reviews sent this job 8 Fix rounds, the most it gets.', 'This job reached its limit of 8 rounds.'],
    [1, 'The reviews sent this job 1 Fix round, the most it gets.', 'This job reached its limit of 1 round.'],
  ] as const) {
    assert.deepEqual(row(workflowStop({ code: 'edge_cap', ...reviewFix, cap }, 'review_round')), ['iteration_limit', `${sent}\n${goesOn}`, 'iteration_limit', limitActions]);
    assert.deepEqual(row(workflowStop({ code: 'iteration_cap', ...reviewFix, cap }, 'review_round')), ['iteration_limit', `${limit}\n${goesOn}`, 'iteration_limit', limitActions]);
    assert.deepEqual(row(workflowStop({ code: 'iteration_cap', ...edge, cap }, 'a')), ['iteration_limit', limit, 'iteration_limit', limitActions]);
  }
  assert.deepEqual(row(workflowStop({ code: 'edge_cap', ...edge, cap: 1 }, 'a')), ['workflow_edge_cap', 'Workflow edge x reached limit 1.', 'other', ['say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'unresolved_edge_cap', ...edge }, 'a')), ['workflow_unresolved_edge_cap', 'Workflow edge x has no resolved limit.', 'other', ['say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'cost_cap', usage: 'claude_usd' }, 'a')), ['workflow_cost_cap', 'Workflow cost limit reached for claude_usd.', 'other', ['say', 'abort']]);
  assert.deepEqual(row(workflowStop({ code: 'usage_incomplete', usage: 'codex_tokens' }, 'a')), ['workflow_usage_incomplete', 'Workflow usage is incomplete for codex_tokens.', 'other', ['say', 'abort']]);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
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

test('the pickups: sf serve leaves owned, classic, paused and parked jobs, and stops a running workflow job whose data is invalid; the runner\'s pickup does the same', async () => {
  const { jobs, ports, changes } = await workflowPorts(workflowAll);
  for (const [ticket, state] of [['P-1', 'awaiting_review'], ['P-2', 'paused'], ['P-3', 'waiting_limit'], ['P-4', 'preparing_mr']] as const) {
    await jobs.write(job(ticket, { state, iteration: 1 }));
  }
  // Left to the classic handling: the job given back as it is.
  const left = async (ticket: string, owned: boolean, at: WorkflowPorts = ports): Promise<void> => {
    const found = (await jobs.read('app', ticket))!;
    assert.equal(await servePickup(at, found, owned), found);
  };
  await left('P-1', true);
  await left('P-1', false, { ...ports, settings: { config: ports.settings.config } });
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

test('the pin: a workflow run\'s checkpoint records superseded once and job.json mirrors it; a classic or pinned run is left as it is; pickup repairs a missing mirror', async () => {
  const { jobs, ports } = await workflowPorts(workflowAll);
  const running = job('Q-1', { worktree: '/work/app' });
  await jobs.write(running);
  await frozen(jobs, 'Q-1');
  await enqueue(jobs.dir('app', 'Q-1'), { kind: 'turn', prompt: 'p' });
  const held = await tryLock(lockPath(jobs.dir('app', 'Q-1')));
  assert.ok('held' in held);
  try {
    const side = new WorkflowRecovery(ports, () => ({ workspace: 'app', ticket: 'Q-1' }), async () => undefined);
    await side.firstTurn(running);
    const pinned = await pinClassic(ports, running, 'quick_fix');
    assert.equal(pinned.workflow_superseded, 'quick_fix');
    assert.equal((await jobs.read('app', 'Q-1'))!.workflow_superseded, 'quick_fix');
    const store = await checkpointStore(ports, running);
    assert.equal((await store.load())!.superseded, 'quick_fix');
    assert.equal(await pinClassic(ports, pinned, 'move'), pinned);
    assert.equal((await store.load())!.superseded, 'quick_fix');
    // A mirror lost (job.json written without it) is repaired by the runner's pickup.
    await jobs.write(running);
    const before = await store.load();
    await side.recover();
    assert.equal((await jobs.read('app', 'Q-1'))!.workflow_superseded, 'quick_fix');
    // The superseded checkpoint is not replayed: its attempt stays as it was.
    assert.deepEqual(await store.load(), before);
    const classicJob = job('Q-2');
    assert.equal(await pinClassic({ ...ports, settings: { config: ports.settings.config } }, classicJob, 'move'), classicJob);
  } finally {
    await held.held.release();
  }
});

test('the workflow\'s reset: skipped unless still parked as the queue saw it; waiting before the reset; manual stamps reset_seen and holds; auto resumes once', async () => {
  const { jobs, ports } = await workflowPorts(workflowAll);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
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
    // An undeclared command its guard lets through is the classic handler's; the side pins nothing
    // (the dispatch pins at the handler's first change).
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

test('Accept over an unavailable check: hidden on a workflow job\'s row (shown on a classic one), and refused with invalid_state before any pin', async () => {
  // Without the Claude review (the gate is the review), Accept applies at a tests stop.
  const stopped = job('U-1', { state: 'needs_human', iteration: 2, claude_review: false, error: { code: 'tests_unavailable', message: 'the backend is down' } });
  const facts = { ledger: [], review: undefined, gate: undefined, mrHost: null };
  const ids = (engine?: 'classic' | 'workflow'): string[] => jobActions(stopped, { ...facts, ...(engine !== undefined ? { engine } : {}) }, new Date()).actions.map((item) => item.action);
  assert.ok(ids().includes('accept'));
  assert.ok(ids('classic').includes('accept'));
  assert.deepEqual(ids('workflow'), ['retry', 'say', 'abort']);
  assert.match(jobActions(stopped, { ...facts, engine: 'workflow' }, new Date()).availability.accept, /^on the workflow engine an Accept counts only over a failed run/u);
  const e2e = { ...stopped, error: { code: 'e2e_unavailable', message: 'm' } };
  assert.ok(!jobActions(e2e, { ...facts, engine: 'workflow' }, new Date()).actions.some((item) => item.action === 'accept'));
  // A failed run's stop keeps its Accept on both engines.
  assert.ok(jobActions({ ...stopped, error: { code: 'tests_failed', message: 'm' } }, { ...facts, engine: 'workflow' }, new Date()).actions.some((item) => item.action === 'accept'));
  // The runner refuses the Accept (the classic one an undeclared command would get) before pinning.
  const { jobs, ports } = await workflowPorts(workflowAll);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  // A job whose cursor is at the step given, its attempt begun.
  const at = async (ticket: string, stepId: string): Promise<Job> => {
    const preparing = job(ticket, { state: 'preparing_mr', iteration: 1, worktree: '/work/app' });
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
  assert.equal(picked?.workflow_superseded, undefined);
  const store = await checkpointStore(ports, committing);
  const marked = (await store.load())!;
  assert.deepEqual([marked.superseded, marked.attempts[marked.position.attempt!]!.disposition], [undefined, 'interrupted']);
  assert.equal(await exists(lockPath(jobs.dir('app', 'M-1'))), false);
  assert.equal(runEngine(workflowAll, picked!), 'workflow');
  // MR preparation's checks: its runner replays them.
  const checking = await at('M-2', 'mr_prep');
  assert.equal(await servePickup(ports, checking, false), checking);
  assert.equal((await (await checkpointStore(ports, checking)).load())!.superseded, undefined);
  assert.equal(await workflowReplay(ports, checking), true);
  assert.equal(await workflowReplay(ports, committing), false);
});

test('a commit that does not succeed: the gate completes its attempt with that status, decides nothing and pins nothing; its classic outcome stands (ADR 0006\'s delivery exception)', async () => {
  const { jobs, ports } = await workflowPorts(workflowAll);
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
    // The classic continuation runs (go), the run still the workflow's.
    assert.deepEqual([answer.go, answer.job.workflow_superseded], [true, undefined]);
    assert.equal((await jobs.read('app', 'K-9'))!.workflow_superseded, undefined);
    const ended = (await store.load())!;
    assert.deepEqual([ended.superseded, ended.attempts[attempt]!.disposition, ended.results.commit?.status, ended.position.attempt, ended.decisions], [undefined, 'completed', 'needs_human', attempt, { pending: null, last: null, applied: [] }]);
  } finally {
    await held.held.release();
  }
});

test('a successful hand-over whose result cannot be bound: the classic outcome stands (ADR 0006\'s delivery exception) through the real Core.transition: handed_over, its record kept, the run at its completed end', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-execution-handover-'));
  roots.push(root);
  // The job's checkout: main, and the job's branch with its one prepared commit.
  const repo = join(root, 'repo');
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  await mkdir(repo);
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'hello\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const target = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'K-8-x');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-q', '-m', 'feat(K-8): Hand it over');
  git('checkout', '-q', 'main');
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo, handoff: 'checkout' } as Workspace;
  const config = { stateDir: root, review: true, gate: { on: false }, handoff: 'checkout', sensitivePaths: [] } as unknown as Config;
  const core = new Core(config, async () => workspace, () => undefined, '', { runner: { workspace: 'app', ticket: 'K-8' }, engine: workflowAll });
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
  const { jobs, ports } = await workflowPorts(workflowAll);
  const working = job('U-2', { state: 'working', iteration: 1, worktree: '/work/app' });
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

// An Implementer record of iteration 1 that started at the time given, in the job's folder.
async function turnRecord(dir: string, at: string): Promise<void> {
  await recordImplementerResult(dir, questionResult(attemptId(at), 1, at, null));
}

// The end of both stops of a workflow that the engine cannot run: what helps the job that stands there.
const KEEPS_WORKFLOW = 'This job keeps the workflow it started with. Change the workflow file, then restart the job (sf restart), or abort it.';

test('sessions and effort through workflow-agent.ts: a review step\'s own effort reaches its launch as the attempt\'s override; the turn\'s session is recorded; a review step that resumes a session stops the job (workflow_setting_unsupported)', async () => {
  const { jobs, ports } = await workflowPorts(workflowAll);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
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
  const { jobs, ports } = await workflowPorts(workflowAll);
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
    const { jobs, ports } = await workflowPorts(workflowAll);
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
    const { jobs, ports } = await workflowPorts(workflowAll);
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
    const { jobs, ports } = await workflowPorts(workflowAll);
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
  // The workspace on the workflow engine, as its switch leaves it: the job's claim freezes it (job.engine).
  const at = new Date().toISOString();
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify({
    schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history: [{ mode: 'workflow', revision: 1, at, actor: 'user', via: 'cli', canaries: [`C-1@${at}`, `C-2@${at}`] }],
  }));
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
  const { jobs, ports } = await workflowPorts(workflowAll);
  const { current, release } = await atReview(ports, jobs, 'X-2');
  try {
    // The round asked for a Fix, but the caller's continuation runs Clean.
    const answer = await new WorkflowSteps(ports).gate(current, 'review', { status: 'findings' }, { expect: ['clean'] });
    assert.equal(answer.go, false);
    const stopped = (await jobs.read('app', 'X-2'))!;
    assert.deepEqual([stopped.state, stopped.error?.code], ['needs_human', 'workflow_route_unsupported']);
    assert.equal(stopped.error!.message, `The workflow selects the step fix, which the classic continuation here does not run (it runs clean). ${KEEPS_WORKFLOW}`);
  } finally {
    await release();
  }
});

test('the replay of an interrupted turn probes the recorded session as classic Go on does: the job\'s own session resumes; another one, or none at all, starts fresh', async () => {
  const { jobs, ports } = await workflowPorts(workflowAll);
  const cases: Array<[string, string | null, string | undefined, 'resume' | 'fresh']> = [
    ['P-1', 'session-1', 'session-1', 'resume'],
    ['P-2', 'session-1', 'session-old', 'fresh'],
    ['P-3', 'session-1', undefined, 'resume'],
    ['P-4', null, undefined, 'fresh'],
  ];
  for (const [ticket, sessionId, recorded, expected] of cases) {
    const working = job(ticket, { state: 'working', iteration: 0, worktree: '/work/app', session_id: sessionId });
    await jobs.write(working);
    await frozen(jobs, ticket);
    const held = await tryLock(lockPath(jobs.dir('app', ticket)));
    assert.ok('held' in held);
    try {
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
  const { jobs, ports } = await workflowPorts(workflowAll);
  const preparing = job('X-3', { state: 'preparing_mr', iteration: 1, worktree: '/work/app' });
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

test('Core\'s pending pin: recorded once, just before work\'s first change of the job\'s files (an event append is none); work that changes nothing leaves the run unpinned', async () => {
  const { root, jobs, ports } = await workflowPorts(workflowAll);
  const running = job('N-1', { state: 'needs_human', iteration: 1, worktree: '/work/app' });
  await jobs.write(running);
  await frozen(jobs, 'N-1');
  const held = await tryLock(lockPath(jobs.dir('app', 'N-1')));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore(ports, running);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    await store.initialize({ stepId: 'job', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const core = new Core({ stateDir: root } as Config, async () => assert.fail('no registry'), () => undefined, '', { runner: { workspace: 'app', ticket: 'N-1' }, engine: workflowAll });
    await assert.rejects(core.pinOnFirstChange(running, 'command', async () => {
      await core.jobs.appendEvent('app', 'N-1', { ts: '2026-11-08T10:00:00.000Z', iteration: 1, type: 'note' } as never);
      throw new FactoryError('invalid_state', 'refused');
    }), { code: 'invalid_state' });
    assert.equal((await jobs.read('app', 'N-1'))!.workflow_superseded, undefined);
    assert.equal((await store.load())!.superseded, undefined);
    // The first change pins; the stale job written after it keeps the pin.
    await core.pinOnFirstChange(running, 'command', async () => {
      await core.jobs.writeLedger('app', 'N-1', []);
      assert.equal((await jobs.read('app', 'N-1'))!.workflow_superseded, 'command');
      await core.jobs.write({ ...running, state: 'needs_human', iteration: 1 });
    });
    assert.equal((await jobs.read('app', 'N-1'))!.workflow_superseded, 'command');
    assert.equal((await store.load())!.superseded, 'command');
    // Once settled, nothing is pending: a later change pins nothing more.
    await core.jobs.writeLedger('app', 'N-1', []);
    assert.equal((await store.load())!.superseded, 'command');
  } finally {
    await held.held.release();
  }
});

test('an undeclared command its classic handler refuses before any change (Retry, its worktree missing) leaves the run unpinned', async () => {
  const { root, jobs, ports } = await workflowPorts(workflowAll);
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
      runner: { workspace: 'app', ticket: 'W-1' }, engine: workflowAll,
    });
    await assert.rejects(execution.apply({ kind: 'retry' }), { code: 'invalid_state', message: /worktree .* is missing/u });
    assert.equal((await jobs.read('app', 'W-1'))!.workflow_superseded, undefined);
    assert.equal((await store.load())!.superseded, undefined);
  } finally {
    await held.held.release();
  }
});

test('a replay that fails stops the running job with its own reason (here the runner lock not held), and returns', async () => {
  const { jobs, ports, changes } = await workflowPorts(workflowAll);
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

// ---------- A rebase conflict at a workflow run's Commit (src/execution/workflow-commit-conflict.ts) ----------

const gitIn = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' },
}).trim();

// A worktree whose rebase onto its target stopped on a conflict in a.txt: the base, the reviewed head and its tree, the target.
// twice: the branch's second commit conflicts again once the first is resolved (its continue fails); linked: the job's worktree
// is a linked one (its Git folder elsewhere); apply: the rebase runs Git's apply backend.
async function conflictedWorktree(options: { twice?: boolean; linked?: boolean; apply?: boolean } = {}): Promise<{ cwd: string; base: string; head: string; tree: string; target: string }> {
  const main = await mkdtemp(join(tmpdir(), 'sf-commit-conflict-'));
  roots.push(main);
  gitIn(main, 'init', '-q', '-b', 'main');
  await writeFile(join(main, 'a.txt'), 'one\n');
  gitIn(main, 'add', 'a.txt');
  gitIn(main, 'commit', '-q', '-m', 'base');
  const base = gitIn(main, 'rev-parse', 'HEAD');
  const cwd = options.linked === true ? join(main, '..', `${basename(main)}-wt`) : main;
  if (options.linked === true) {
    roots.push(cwd);
    gitIn(main, 'worktree', 'add', '-q', '-b', 'CC-x', cwd);
    gitIn(main, 'checkout', '-q', 'main');
  } else {
    gitIn(cwd, 'checkout', '-q', '-b', 'CC-x');
  }
  await writeFile(join(cwd, 'a.txt'), 'mine\n');
  gitIn(cwd, 'commit', '-q', '-am', 'change');
  if (options.twice === true) {
    await writeFile(join(cwd, 'a.txt'), 'mine again\n');
    gitIn(cwd, 'commit', '-q', '-am', 'change again');
  }
  const [head, tree] = [gitIn(cwd, 'rev-parse', 'HEAD'), gitIn(cwd, 'rev-parse', 'HEAD^{tree}')];
  if (options.linked !== true) gitIn(cwd, 'checkout', '-q', 'main');
  await writeFile(join(main, 'a.txt'), 'theirs\n');
  gitIn(main, 'commit', '-q', '-am', 'target');
  const target = gitIn(main, 'rev-parse', 'main');
  if (options.linked !== true) gitIn(cwd, 'checkout', '-q', 'CC-x');
  assert.throws(() => gitIn(cwd, 'rebase', ...(options.apply === true ? ['--apply'] : []), '--onto', target, base));
  return { cwd, base, head, tree, target };
}

// The stock Say routes of a conflict, which its resolution does not need.
const CONFLICT_ROUTES = ['say_mr_conflict_implement', 'say_mr_conflict_fix'] as const;

// The classic template frozen with the stock conflict Say routes given (both by default), its limits as given.
// infrastructureBinding: an infrastructure decision binding frozen too (the user's hold for an infrastructure stop).
async function frozenConflict(jobs: JobStore, ticket: string, routes: readonly string[] = CONFLICT_ROUTES, limits: Partial<WorkflowSnapshotV1['workflow']['limits']> = {}, infrastructureBinding = false): Promise<void> {
  const loaded = (await loadWorkflow('app', await mkdtemp(join(tmpdir(), 'sf-execution-config-')))).workflow;
  const conflictEdge = (id: string): boolean => (CONFLICT_ROUTES as readonly string[]).includes(id);
  const others = (loaded.transitions ?? []).filter((edge) => !conflictEdge(edge.id));
  const wanted = STOCK_EDGES.filter((edge) => conflictEdge(edge.id) && routes.includes(edge.id));
  // The conflict's fact after escalated, as the template declares it.
  const facts = (loaded.facts ?? []).includes('mr_conflict') ? loaded.facts : (loaded.facts ?? []).flatMap((fact) => (fact === 'escalated' ? [fact, 'mr_conflict'] : [fact]));
  const infra = { infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } } };
  const bindings = infrastructureBinding ? { ...loaded.bindings, decisions: { ...loaded.bindings.decisions, ...infra } } : loaded.bindings;
  const workflow = { ...loaded, facts, bindings, transitions: [...others, ...wanted], limits: { ...loaded.limits, ...limits } } as WorkflowSnapshotV1['workflow'];
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(jobs.dir('app', ticket), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
}

const CONFLICT_STARTED = '2026-11-08T11:00:00.000Z';

// A workflow job preparing its MR, its rebase stopped on a conflict, the checkpoint's cursor at Commit with its attempt active and
// (detection, unless null) that attempt's delivery result recorded; the runner's lock held by this process.
async function atCommit(ticket: string, options: { routes?: readonly string[]; detection?: { status: 'needs_human' | 'fail'; reason: 'rebase conflict' | 'unreviewed change' } | null; limits?: Partial<WorkflowSnapshotV1['workflow']['limits']>; repo?: Parameters<typeof conflictedWorktree>[0]; infrastructureBinding?: boolean } = {}) {
  const { jobs, ports, changes } = await workflowPorts(workflowAll);
  Object.assign(ports.settings.config, { review: true, gate: { on: true } }); // the facts of the round it goes back to
  const repo = await conflictedWorktree(options.repo);
  const preparing = job(ticket, { state: 'preparing_mr', iteration: 1, worktree: repo.cwd, base_commit: repo.base, target_commit: repo.target });
  await jobs.write(preparing);
  await jobs.writeIteration('app', ticket, {
    report: '# Report\n', patch: Buffer.from('diff --git a/a.txt b/a.txt\n'),
    meta: { iteration: 1, started_at: CONFLICT_STARTED, ended_at: CONFLICT_STARTED, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null, base_commit: repo.base, commit_tree: repo.tree },
  });
  await frozenConflict(jobs, ticket, options.routes ?? CONFLICT_ROUTES, options.limits ?? {}, options.infrastructureBinding === true);
  const held = await tryLock(lockPath(jobs.dir('app', ticket)));
  assert.ok('held' in held);
  const store = await checkpointStore(ports, preparing);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const position = { stepId: 'commit', attempt: null, iterations: 1, edgeUses: {} };
  await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
  const attempt = (await store.beginAttempt(position, CONFLICT_STARTED, [])).position.attempt!;
  if (options.detection !== null) {
    await recordDeliveryResult(jobs.dir('app', ticket), deliveryResult('commit', 1, options.detection ?? { status: 'needs_human', reason: 'rebase conflict' }, { startedAt: CONFLICT_STARTED, endedAt: CONFLICT_STARTED }, attempt));
  }
  const enter = (given = attempt) => enterCommitConflict(ports, preparing, repo.cwd, { attempt: { id: given, startedAt: CONFLICT_STARTED }, files: ['a.txt'], targetRef: 'main', targetCommit: repo.target });
  let locked = true;
  const release = async (): Promise<void> => {
    if (locked) await held.held.release();
    locked = false;
  };
  return { jobs, ports, changes, repo, preparing, store, attempt, dir: jobs.dir('app', ticket), enter, release };
}

// A turn as the session takes it from the queue at time.
const turnId = (time: string): string => attemptId(time, '0000c0de');
const takenAt = (time: string) => ({ attempt: turnId(time), startedAt: time, continued: 0, stalls: 0 });
const CONFLICT_TURN = '2026-11-08T11:05:00.000Z';
// The conflict entered and its turn admitted (stamped) at CONFLICT_TURN: the turn.
async function enteredAndStamped(at: Awaited<ReturnType<typeof atCommit>>): Promise<ReturnType<typeof takenAt>> {
  assert.equal(await at.enter(), 'entered');
  const turn = takenAt(CONFLICT_TURN);
  await admitConflictTurn(at.ports, at.preparing, turn);
  return turn;
}
const inProgress = (cwd: string): boolean => execFileSync('git', ['status'], { cwd, encoding: 'utf8' }).includes('rebase in progress');
// The job's rollback record rewritten with the fields given (still a valid record, no longer the bytes bound at the entry).
async function rewriteRecord(at: Awaited<ReturnType<typeof atCommit>>, change: Record<string, unknown>): Promise<void> {
  const path = join(at.dir, 'commit-conflict.json');
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), ...change }));
}

// The Implementer record of a turn (its kind, iteration and measured USD), written as the adapter writes it.
async function conflictTurnRecord(dir: string, turn: ReturnType<typeof takenAt>, kind: 'rebase' | 'implementation', iteration: number, costUsd: number | null): Promise<{ path: string; sha256: string }> {
  const finished = { ...turn, end: { kind: 'done' as const }, result: undefined, model: undefined, costUsd };
  return recordImplementerResult(dir, turnResult(finished, { iteration, kind, endedAt: turn.startedAt, model: undefined }, { freeText: (text: string) => text }));
}

const liveAt = (cwd: string) => ({ workspace: {} as Workspace, session: {} as ImplementerSession, cwd });
// The ends of the conflict turn (turn: the settled turn's id, the stamped one's by default).
const failedTurn = (extra: Record<string, unknown> = {}, turn = turnId(CONFLICT_TURN)) => ({ ok: false as const, code: 'turn_failed', message: 'The turn failed.', startedAt: CONFLICT_STARTED, settled: { turn }, ...extra });
const doneTurn = (turn = turnId(CONFLICT_TURN)) => ({ ok: true as const, sessionId: 's-1', text: 'Resolved.', denials: [], startedAt: CONFLICT_STARTED, result: { total_cost_usd: 0 } as unknown as SDKResultMessage, settled: { turn } });

// The conflict's end with stubs for the publication and the review's start, each call kept.
function conflictDeps(ports: WorkflowPorts) {
  const published: Array<{ job: Job; sections: string[] }> = [];
  const reviews: Job[] = [];
  return {
    published, reviews,
    deps: {
      ports,
      publish: async (current: Job, _live: unknown, _outcome: unknown, _built: unknown, sections: string[]) => (published.push({ job: current, sections }), { job: { ...current, iteration: current.iteration + 1 }, changes: [] }),
      startReview: async (current: Job) => void reviews.push(current),
    },
  };
}

test('Commit\'s conflict entry: proved (a verified snapshot, an in-progress rebase with unmerged files, the active commit attempt\'s needs_human rebase conflict result), the record written and the result bound, the attempt left active with Claude expected, with the stock Say routes of a conflict and without them; missing or mismatched proof stops at workflow_recovery_invalid', async () => {
  const at = await atCommit('CC-1');
  try {
    assert.equal(await at.enter(), 'entered');
    assert.deepEqual(await readConflictRecord(at.dir), {
      kind: 'valid', sha256: createHash('sha256').update(await readFile(join(at.dir, 'commit-conflict.json'))).digest('hex'), record: {
        schema_version: 1, workspace: 'app', ticket: 'CC-1', created_at: at.preparing.created_at, snapshot_digest: (await at.store.snapshot())!.digest, commit_step: 'commit', commit_attempt: at.attempt,
        source_iteration: 1, pre_rebase_oid: at.repo.head, target_ref: 'main', target_oid: at.repo.target, files: ['a.txt'],
      },
    });
    const checkpoint = (await at.store.load())!;
    const record = checkpoint.attempts[at.attempt]!;
    // Bound, active at the cursor, its workflow result pending; the job still preparing.
    assert.deepEqual([checkpoint.position, record.disposition, record.adapterAttempt, record.resultRef?.step, record.usageKeys, checkpoint.results.commit], [{ stepId: 'commit', attempt: at.attempt }, 'active', at.attempt, 'commit', ['claude'], undefined]);
    // The record's bytes bound to the attempt (written after that change).
    assert.deepEqual(record.conflict_record, { sha256: createHash('sha256').update(await readFile(join(at.dir, 'commit-conflict.json'))).digest('hex') });
    assert.deepEqual([(await at.jobs.read('app', 'CC-1'))!.state, at.changes], ['preparing_mr', []]);
  } finally {
    await at.release();
  }
  // A snapshot missing either route, or both: entered as well (a message at the conflict's stop enters an Implementer step).
  for (const [ticket, routes] of [['CC-2a', ['say_mr_conflict_fix']], ['CC-2b', ['say_mr_conflict_implement']], ['CC-2c', []]] as const) {
    const without = await atCommit(ticket, { routes });
    try {
      assert.equal(await without.enter(), 'entered', ticket);
      assert.deepEqual([(await readConflictRecord(without.dir)).kind, (await without.store.load())!.attempts[without.attempt]!.adapterAttempt, inProgress(without.repo.cwd)], ['valid', without.attempt, true], ticket);
    } finally {
      await without.release();
    }
  }
  // No rebase in progress: the conflict is not proved.
  const over = await atCommit('CC-2h');
  try {
    execFileSync('git', ['rebase', '--abort'], { cwd: over.repo.cwd });
    assert.equal(await over.enter(), 'stopped');
    assert.deepEqual([(await over.jobs.read('app', 'CC-2h'))!.error?.code, (await readConflictRecord(over.dir)).kind], ['workflow_recovery_invalid', 'none']);
  } finally {
    await over.release();
  }
  // A workflow run whose snapshot does not verify: never the classic turn; the recovery stop.
  const unverified = await atCommit('CC-2d');
  try {
    await writeFile(join(unverified.dir, 'workflow.snapshot.json'), '{"digest":"0","payload":{}}');
    assert.equal(await unverified.enter(), 'stopped');
    assert.deepEqual([(await unverified.jobs.read('app', 'CC-2d'))!.error?.code, (await readConflictRecord(unverified.dir)).kind], ['workflow_recovery_invalid', 'none']);
  } finally {
    await unverified.release();
  }
  // A linked worktree's conflict, and one of Git's apply backend: the original head read from the backend that stopped.
  for (const [ticket, repo] of [['CC-2e', { linked: true }], ['CC-2f', { apply: true }], ['CC-2g', { linked: true, apply: true }]] as const) {
    const other = await atCommit(ticket, { repo });
    try {
      assert.equal(await other.enter(), 'entered', ticket);
      const read = await readConflictRecord(other.dir);
      assert.equal(read.kind === 'valid' && read.record.pre_rebase_oid, other.repo.head, ticket);
    } finally {
      await other.release();
    }
  }
  // No detection result, another outcome, another attempt: workflow_recovery_invalid, no record.
  for (const [ticket, options, given] of [['CC-3', { detection: null }, undefined], ['CC-4', { detection: { status: 'needs_human', reason: 'unreviewed change' } }, undefined], ['CC-5', {}, attemptId('2026-11-08T11:00:30.000Z')]] as const) {
    const bad = await atCommit(ticket, options);
    try {
      assert.equal(await bad.enter(given ?? bad.attempt), 'stopped', ticket);
      assert.deepEqual([(await bad.jobs.read('app', ticket))!.error?.code, (await readConflictRecord(bad.dir)).kind], ['workflow_recovery_invalid', 'none'], ticket);
    } finally {
      await bad.release();
    }
  }
});

test('Commit\'s conflict entry past the frozen budget (pending usage included): the rebase aborted, the attempt completed with its bound detection result, the budget stop published and no record left', async () => {
  const at = await atCommit('CC-6', { limits: { cost_usd: 1 } });
  try {
    // Marks taken by the state change that publishes them, as Core's are; a gate's mark for the move into Commit still pending.
    const steps = new WorkflowSteps(at.ports);
    (at.ports.settings as { steps?: unknown }).steps = steps;
    const transition = at.ports.store.transition;
    at.ports.store.transition = async (current, to, action, error) => {
      const mark = steps.takeMark(current);
      return transition(mark === undefined ? current : { ...current, workflow_decision: mark }, to, action, error);
    };
    steps.markDecision(at.preparing, 'result:earlier');
    await at.store.amend((next) => ((next.usage.claude_usd.total = 2), true));
    assert.equal(await at.enter(), 'stopped');
    assert.equal((await at.jobs.read('app', 'CC-6'))!.workflow_decision, `budget:${at.attempt}`);
    assert.equal(execFileSync('git', ['status'], { cwd: at.repo.cwd, encoding: 'utf8' }).includes('rebase in progress'), false);
    const checkpoint = (await at.store.load())!;
    assert.deepEqual([checkpoint.attempts[at.attempt]!.disposition, checkpoint.results.commit?.status, checkpoint.attempts[at.attempt]!.adapterAttempt], ['completed', 'needs_human', at.attempt]);
    const stopped = (await at.jobs.read('app', 'CC-6'))!;
    assert.deepEqual([stopped.state, stopped.mr_conflict_turn, (await readConflictRecord(at.dir)).kind], ['needs_human', false, 'none']);
    assert.ok(checkpoint.decisions.applied.includes(`budget:${at.attempt}`), JSON.stringify(checkpoint.decisions));
  } finally {
    await at.release();
  }
});

test('the conflict turn\'s dequeue admission and accounting: no record refuses before any stamp; the stamp names the turn on an unfused run, once; only the stamped turn\'s verified rebase record of the next iteration counts, pending and settled once; an unstamped attempt has no session; a missing or wrong-kind record of an ended turn is unknown', async () => {
  const at = await atCommit('CC-7');
  try {
    const turn = takenAt('2026-11-08T11:05:00.000Z');
    await assert.rejects(admitConflictTurn(at.ports, at.preparing, turn), (error: unknown) => error instanceof FactoryError && error.code === 'workflow_recovery_invalid');
    assert.equal((await at.store.load())!.attempts[at.attempt]!.turn_stamp, undefined);
    assert.equal(await at.enter(), 'entered');
    const recordOf = async () => (await at.store.load())!.attempts[at.attempt]!;
    // Unstamped: no session, so the attempt settles zero.
    assert.deepEqual(await attemptSessions(at.jobs, at.preparing, 'commit', await recordOf(), true), []);
    await admitConflictTurn(at.ports, at.preparing, turn);
    assert.deepEqual((await recordOf()).turn_stamp, { role: 'rebase', turn: turn.attempt, at: turn.startedAt, iteration: 2, iterations: 1 });
    await admitConflictTurn(at.ports, at.preparing, turn);
    await assert.rejects(admitConflictTurn(at.ports, at.preparing, takenAt('2026-11-08T11:06:00.000Z')), (error: unknown) => error instanceof FactoryError && error.code === 'workflow_recovery_invalid');
    // Running, no record yet: nothing pending; ended: unknown, keyed by the turn.
    assert.deepEqual(await attemptSessions(at.jobs, at.preparing, 'commit', await recordOf(), false), []);
    assert.deepEqual(await attemptSessions(at.jobs, at.preparing, 'commit', await recordOf(), true), [{ id: turn.attempt, readings: { claude: null } }]);
    // A record of another kind under the turn's id is no reading of it.
    await conflictTurnRecord(at.dir, turn, 'implementation', 2, 0.75);
    assert.deepEqual(await attemptSessions(at.jobs, at.preparing, 'commit', await recordOf(), true), [{ id: turn.attempt, readings: { claude: null } }]);
    await rm(join(at.dir, `implementer.result-${turn.attempt}.json`));
    // An unrelated rebase record (another turn) counts for nothing.
    await conflictTurnRecord(at.dir, takenAt('2026-11-08T11:07:00.000Z'), 'rebase', 2, 9);
    await conflictTurnRecord(at.dir, turn, 'rebase', 2, 0.75);
    assert.deepEqual(await attemptSessions(at.jobs, at.preparing, 'commit', await recordOf(), false), [{ id: turn.attempt, readings: { claude: 0.75 } }]);
    const workflow = (await at.store.snapshot())!.payload.workflow;
    assert.deepEqual(await pendingOf(at.jobs, at.preparing, (await at.store.load())!, workflow), [{ claude: 0.75 }]);
    // Settled twice: charged once.
    for (let round = 0; round < 2; round += 1) {
      const sessions = (await attemptSessions(at.jobs, at.preparing, 'commit', await recordOf(), true))!;
      await at.store.amend((next) => settleSessions(next, next.attempts[at.attempt]!, sessions));
    }
    const settled = (await at.store.load())!;
    assert.deepEqual([settled.usage.claude_usd, settled.attempts[at.attempt]!.settled_sessions], [{ total: 0.75, complete: true }, [turn.attempt]]);
    assert.deepEqual(await pendingOf(at.jobs, at.preparing, settled, workflow), []);
  } finally {
    await at.release();
  }
});

test('the conflict turn\'s admission checks the record against the job and its Commit before any stamp: another source iteration, another target, other conflicted files, another pre-rebase commit, a lost detection, no Claude expected, another stamp or an unwritable checkpoint refuse it', async () => {
  const cases: Array<[string, (at: Awaited<ReturnType<typeof atCommit>>) => Promise<unknown>]> = [
    ['CC-20', (at) => rewriteRecord(at, { source_iteration: 2 })],
    ['CC-21', (at) => rewriteRecord(at, { target_oid: at.repo.base })],
    // The record's other fields, still valid but not the ones bound to the attempt at the entry.
    ['CC-20b', (at) => rewriteRecord(at, { files: ['b.txt'] })],
    ['CC-20c', (at) => rewriteRecord(at, { pre_rebase_oid: at.repo.base })],
    ['CC-22', async (at) => writeFile(join(at.dir, (await at.store.load())!.attempts[at.attempt]!.resultRef!.path), '{}')],
    ['CC-23', (at) => at.store.amend((next) => ((next.attempts[at.attempt]!.usageKeys = []), true))],
    ['CC-24', (at) => at.store.amend((next) => ((next.attempts[at.attempt]!.turn_stamp = { role: 'rebase', turn: turnId('2026-11-08T11:04:00.000Z'), at: '2026-11-08T11:04:00.000Z', iteration: 2, iterations: 1 }), true))],
    ['CC-25', (at) => at.release()], // the checkpoint can no longer be written by this process
  ];
  for (const [ticket, change] of cases) {
    const at = await atCommit(ticket);
    try {
      assert.equal(await at.enter(), 'entered', ticket);
      const before = (await at.store.load())!.attempts[at.attempt]!.turn_stamp;
      await change(at);
      await assert.rejects(admitConflictTurn(at.ports, at.preparing, takenAt(CONFLICT_TURN)), (error: unknown) => error instanceof FactoryError && error.code === 'workflow_recovery_invalid', ticket);
      assert.deepEqual((await at.store.load())!.attempts[at.attempt]!.turn_stamp, ticket === 'CC-24' ? { role: 'rebase', turn: turnId('2026-11-08T11:04:00.000Z'), at: '2026-11-08T11:04:00.000Z', iteration: 2, iterations: 1 } : before, ticket);
    } finally {
      await at.release();
    }
  }
});

test('through the real Implementer adapter, a conflict turn whose stamp cannot be written fails at its dequeue: no prompt recorded, no provider launched, its idle workflow_recovery_invalid', async () => {
  const at = await atCommit('CC-26');
  try {
    assert.equal(await at.enter(), 'entered');
    await at.release();
    let ended!: (outcome: IdleOutcome) => void;
    const idle = new Promise<IdleOutcome>((resolve) => { ended = resolve; });
    const config = { stateDir: join(at.dir, '..', '..', '..'), maxTurns: 3, claudePath: join(at.dir, 'no-claude-here'), turnLimitContinues: 1, toolStallMin: 0 } as unknown as Config;
    const session = createImplementerSession({ store: at.ports.store, locks: at.ports.locks as never, settings: { ...at.ports.settings, config } as never }, { ...at.preparing, mr_conflict_turn: true }, { workCheckout: at.repo.cwd } as Workspace, async (outcome) => ended(outcome));
    session.sendAdmitted('Resolve the conflicts.', []);
    const outcome = await idle;
    assert.deepEqual([outcome.ok, !outcome.ok && outcome.code], [false, 'workflow_recovery_invalid']);
    const events = await readFile(at.jobs.eventsPath('app', 'CC-26'), 'utf8').catch(() => '');
    assert.equal(events.split('\n').some((line) => line.includes('"prompt":')), false);
    const before = await readFile(join(at.dir, 'workflow.checkpoint.json'), 'utf8');
    assert.equal((await at.store.load())!.attempts[at.attempt]!.turn_stamp, undefined);
    // Its end, still without the checkpoint's lock: nothing to settle, so no change of the checkpoint is tried; the
    // guarded recovery stop, the record and the stopped rebase kept, never MR preparation's own stop.
    const { deps, published } = conflictDeps(at.ports);
    assert.equal(await commitConflictIdle(deps, { ...at.preparing, mr_conflict_turn: true }, liveAt(at.repo.cwd) as never, outcome as never), true);
    const stopped = (await at.jobs.read('app', 'CC-26'))!;
    assert.deepEqual([stopped.error?.code, stopped.error?.message.includes(at.repo.head), published.length, inProgress(at.repo.cwd), (await readConflictRecord(at.dir)).kind], ['workflow_recovery_invalid', true, 0, true, 'valid']);
    assert.equal(await readFile(join(at.dir, 'workflow.checkpoint.json'), 'utf8'), before);
    assert.throws(() => refuseConflictHold(stopped), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state');
  } finally {
    await at.release();
  }
});

test('through the real Implementer adapter, a conflict turn whose session is closed while its end is being settled (its provider done, its result measured): no idle, and Commit is charged that turn once', async () => {
  const at = await atCommit('CC-26b');
  const home = join(temp, 'cc-26b-home');
  await rm(home, { recursive: true, force: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'fake-claude.json'), JSON.stringify({ turns: [{ text: 'Resolved.', costTotal: 0.3 }] }));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(await at.enter(), 'entered');
    await at.jobs.write({ ...at.preparing, mr_conflict_turn: true });
    // The close comes with the first read of the job once the provider's result is in: the adapter's own settlement of the turn.
    let resulted = false;
    let session: ImplementerSession | undefined;
    let closing: Promise<void> | undefined;
    const jobs = new Proxy(at.jobs, {
      get(target, property) {
        if (property === 'appendEvent') {
          return async (...args: Parameters<JobStore['appendEvent']>) => {
            resulted ||= (args[2] as { message?: { type?: string } }).message?.type === 'result';
            return target.appendEvent(...args);
          };
        }
        if (property === 'read') {
          return async (...args: Parameters<JobStore['read']>) => {
            if (resulted && closing === undefined) closing = session!.close();
            return target.read(...args);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    let idled = 0;
    let idleOutcome: IdleOutcome | undefined;
    const config = { stateDir: join(at.dir, '..', '..', '..'), worktreeRoot: join(home, 'worktrees'), maxTurns: 3, claudePath: FAKE, turnLimitContinues: 1, toolStallMin: 0 } as unknown as Config;
    session = createImplementerSession({ store: { ...at.ports.store, jobs }, locks: at.ports.locks as never, settings: { ...at.ports.settings, config } as never }, { ...at.preparing, mr_conflict_turn: true }, { workCheckout: at.repo.cwd } as Workspace, async (outcome) => {
      idled += 1;
      idleOutcome = outcome;
    });
    session.sendAdmitted('Resolve the conflicts.', []);
    await until('the close during the settlement', async () => closing !== undefined || idled > 0);
    assert.ok(closing !== undefined, JSON.stringify(idleOutcome));
    await closing;
    const checkpoint = (await at.store.load())!;
    const stamp = checkpoint.attempts[at.attempt]!.turn_stamp!;
    assert.deepEqual([idled, checkpoint.usage.claude_usd, checkpoint.attempts[at.attempt]!.settled_sessions, checkpoint.attempts[at.attempt]!.disposition], [0, { total: 0.3, complete: true }, [stamp.turn], 'active']);
    // Closed again (an Abort after a Pause): nothing charged twice.
    await session.close();
    assert.deepEqual((await at.store.load())!.usage.claude_usd, { total: 0.3, complete: true });
  } finally {
    process.env.HOME = saved;
    await at.release();
  }
});

test('an admitted turn runs once: a turn limit fails it with no continuation asked or sent, and a stalled call fails it with no resend', async () => {
  const run = async (name: string, turns: unknown[], extra: Partial<SessionOptions>) => {
    const home = join(temp, name);
    await rm(home, { recursive: true, force: true });
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'fake-claude.json'), JSON.stringify({ turns }));
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      const prompts: string[] = [];
      const asked: unknown[] = [];
      const stalls: string[] = [];
      let ended!: (outcome: IdleOutcome) => void;
      const idle = new Promise<IdleOutcome>((resolve) => { ended = resolve; });
      const session = new ImplementerSession({ cwd: home, maxTurns: 5, claudePath: FAKE, turnLimitContinues: 1, ...extra }, {
        message: async () => undefined, prompt: async (text) => void prompts.push(text), admit: async () => undefined,
        turnLimit: async (turn) => (asked.push(turn), { prompt: 'go on' }), toolStalled: async (_stall, action) => void stalls.push(action), idle: async (outcome) => ended(outcome),
      });
      session.sendAdmitted('Resolve the conflicts.', []);
      const outcome = await idle;
      await session.close();
      return { outcome, prompts, asked, stalls };
    } finally {
      process.env.HOME = saved;
    }
  };
  const limited = await run('admitted-limit', [{ maxTurns: true, calls: [{ name: 'Bash', input: { command: 'make' } }] }, {}], {});
  assert.deepEqual([limited.outcome.ok, !limited.outcome.ok && limited.outcome.code, limited.prompts, limited.asked], [false, 'max_turns', ['Resolve the conflicts.'], []]);
  const stalled = await run('admitted-stall', [{ hangTool: {} }, { text: 'never' }], { toolStall: { afterMs: 150, checkMs: 40, probe: async () => 'none' as const } });
  assert.deepEqual([stalled.outcome.ok, !stalled.outcome.ok && stalled.outcome.code, stalled.prompts, stalled.stalls], [false, 'tool_stalled', ['Resolve the conflicts.'], ['stopped']]);
});

test('a turn sent with sendAdmitted: a refused admission (or none) fails it before its prompt is delivered or its provider launched', async () => {
  for (const [admit, code] of [[async () => { throw new FactoryError('workflow_recovery_invalid', 'Not admitted.'); }, 'workflow_recovery_invalid'], [undefined, 'turn_unadmitted']] as const) {
    const prompts: string[] = [];
    let ended!: (outcome: { ok: boolean; code?: string }) => void;
    const idle = new Promise<{ ok: boolean; code?: string }>((resolve) => { ended = resolve; });
    const session = new ImplementerSession({ cwd: tmpdir(), maxTurns: 1 } as SessionOptions, {
      message: async () => undefined, prompt: async (text) => void prompts.push(text), idle: async (outcome) => ended(outcome as { ok: boolean; code?: string }), ...(admit !== undefined ? { admit } : {}),
    });
    session.sendAdmitted('Resolve the conflicts.', []);
    const outcome = await idle;
    assert.deepEqual([outcome.ok, outcome.code, prompts], [false, code, []]);
  }
});

test('the conflict turn\'s end: a failed turn or markers left abort the rebase and stop at mr_conflict on the same attempt (record gone, no Retry); a resolved one publishes against the target, completes Commit and hands the new iteration back to review by the plain decision, counters unchanged, record gone', async () => {
  const failed = await atCommit('CC-8');
  try {
    await enteredAndStamped(failed);
    const { deps } = conflictDeps(failed.ports);
    assert.equal(await commitConflictIdle(deps, failed.preparing, liveAt(failed.repo.cwd) as never, failedTurn() as never), true);
    const checkpoint = (await failed.store.load())!;
    const stopped = (await failed.jobs.read('app', 'CC-8'))!;
    assert.deepEqual([stopped.state, stopped.error?.code, stopped.mr_conflict_turn, checkpoint.attempts[failed.attempt]!.disposition, checkpoint.results.commit?.status], ['needs_human', 'mr_conflict', false, 'completed', 'needs_human']);
    // The stop's decision published with it.
    assert.deepEqual([stopped.workflow_decision, checkpoint.decisions.last?.id], [`result:${failed.attempt}`, `result:${failed.attempt}`]);
    assert.deepEqual([(await readConflictRecord(failed.dir)).kind, execFileSync('git', ['status'], { cwd: failed.repo.cwd, encoding: 'utf8' }).includes('rebase in progress')], ['none', false]);
    assert.equal(jobActions(stopped, NO_FACTS_ENGINE, new Date()).actions.some((action) => action.action === 'retry'), false);
    // Its Say routes on the stock conflict edge, back to the owning step; the Retry finds no route of its own.
    const facts = commandFacts(checkpoint, (await failed.store.snapshot())!.payload.workflow, 'mr_conflict');
    assert.deepEqual([facts.mr_conflict, facts.tests_unavailable], [true, false]);
  } finally {
    await failed.release();
  }
  const marked = await atCommit('CC-9');
  try {
    await enteredAndStamped(marked);
    assert.equal(await commitConflictIdle(conflictDeps(marked.ports).deps, marked.preparing, liveAt(marked.repo.cwd) as never, doneTurn() as never), true);
    const stopped = (await marked.jobs.read('app', 'CC-9'))!;
    assert.deepEqual([stopped.error?.code, stopped.error?.message.includes('conflict markers are left in a.txt')], ['mr_conflict', true]);
  } finally {
    await marked.release();
  }
  const resolved = await atCommit('CC-10');
  try {
    await enteredAndStamped(resolved);
    await writeFile(join(resolved.repo.cwd, 'a.txt'), 'mine and theirs\n');
    const { deps, published, reviews } = conflictDeps(resolved.ports);
    const steps = new WorkflowSteps(resolved.ports);
    Object.assign(resolved.ports.settings, { steps });
    const before = (await resolved.store.load())!.counters;
    assert.equal(await commitConflictIdle(deps, resolved.preparing, liveAt(resolved.repo.cwd) as never, doneTurn() as never), true);
    // The decision's ID marked for the job's move to awaiting_review (Core.transition takes it).
    assert.equal(steps.takeMark(resolved.preparing), `commit-conflict-review:${resolved.attempt}`);
    // One publication against the recorded target, one review started.
    assert.deepEqual([published.length, published[0]!.job.base_commit, published[0]!.job.target_commit, reviews.length, reviews[0]!.state], [1, resolved.repo.target, resolved.repo.target, 1, 'awaiting_review']);
    assert.equal(gitIn(resolved.repo.cwd, 'rev-parse', 'HEAD^'), resolved.repo.target);
    const checkpoint = (await resolved.store.load())!;
    assert.deepEqual(checkpoint.decisions.last, {
      id: `commit-conflict-review:${resolved.attempt}`,
      decision: { source: { stepId: 'commit', attempt: resolved.attempt, iterations: 1, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'back', to: 'review_round', rule: { kind: 'commit_conflict_review' } },
    });
    assert.equal('incrementEdgeIndex' in checkpoint.decisions.last!.decision, false);
    assert.deepEqual([checkpoint.counters, checkpoint.continuations, checkpoint.attempts[resolved.attempt]!.disposition, checkpoint.results.commit?.status], [before, undefined, 'completed', 'needs_human']);
    // A fresh review round begun with its join.
    const round = checkpoint.position.attempt!;
    assert.deepEqual([checkpoint.position.stepId, checkpoint.attempts[round]!.disposition, checkpoint.joins?.[round] !== undefined], ['review_round', 'active', true]);
    assert.deepEqual([(await resolved.jobs.read('app', 'CC-10'))!.state, (await resolved.jobs.read('app', 'CC-10'))!.iteration, (await readConflictRecord(resolved.dir)).kind], ['awaiting_review', 2, 'none']);
  } finally {
    await resolved.release();
  }
});

test('the conflict turn\'s end, continued but failing: a second conflict in the continue saves the resolution diff, aborts the rebase and stops at mr_conflict on the same attempt, record gone; a lost record, a turn its admission refused, another turn\'s end or a changed record take the recovery stop instead, nothing continued or published', async () => {
  const twice = await atCommit('CC-27', { repo: { twice: true } });
  try {
    await enteredAndStamped(twice);
    await writeFile(join(twice.repo.cwd, 'a.txt'), 'resolved\n');
    const { deps, published } = conflictDeps(twice.ports);
    assert.equal(await commitConflictIdle(deps, twice.preparing, liveAt(twice.repo.cwd) as never, doneTurn() as never), true);
    const stopped = (await twice.jobs.read('app', 'CC-27'))!;
    assert.equal(stopped.error?.code, 'mr_conflict');
    const saved = /saved in (.+?), a patch/.exec(stopped.error!.message)?.[1];
    assert.ok(saved !== undefined && (await readFile(saved, 'utf8')).includes('resolved'), stopped.error!.message);
    const checkpoint = (await twice.store.load())!;
    assert.deepEqual([published.length, inProgress(twice.repo.cwd), checkpoint.attempts[twice.attempt]!.disposition, (await readConflictRecord(twice.dir)).kind], [0, false, 'completed', 'none']);
    assert.equal(gitIn(twice.repo.cwd, 'rev-parse', 'HEAD'), twice.repo.head);
  } finally {
    await twice.release();
  }
  const recovery = async (ticket: string, change: (at: Awaited<ReturnType<typeof atCommit>>) => Promise<unknown>, outcome: unknown, words: RegExp) => {
    const at = await atCommit(ticket);
    try {
      await enteredAndStamped(at);
      await writeFile(join(at.repo.cwd, 'a.txt'), 'resolved\n');
      await change(at);
      const { deps, published } = conflictDeps(at.ports);
      assert.equal(await commitConflictIdle(deps, { ...at.preparing, mr_conflict_turn: true }, liveAt(at.repo.cwd) as never, outcome as never), true, ticket);
      const stopped = (await at.jobs.read('app', ticket))!;
      const checkpoint = (await at.store.load())!;
      assert.deepEqual([stopped.error?.code, published.length, inProgress(at.repo.cwd), checkpoint.attempts[at.attempt]!.disposition], ['workflow_recovery_invalid', 0, true, 'active'], ticket);
      assert.match(stopped.error!.message, words, ticket);
      // Nothing staged by a continue (the conflicted file still unmerged); the stamped turn (no reading of it) settled unknown once, whatever the record proves.
      assert.equal(gitIn(at.repo.cwd, 'diff', '--name-only', '--diff-filter=U'), 'a.txt', ticket);
      assert.deepEqual([checkpoint.usage.claude_usd, checkpoint.attempts[at.attempt]!.settled_sessions], [{ total: 0, complete: false }, [turnId(CONFLICT_TURN)]], ticket);
      if (!words.source.includes('commit before')) assert.equal(stopped.error!.message.includes(at.repo.head) || stopped.error!.message.includes(at.repo.base), false, ticket);
    } finally {
      await at.release();
    }
  };
  await recovery('CC-28', (at) => rm(join(at.dir, 'commit-conflict.json')), doneTurn(), /is missing/);
  await recovery('CC-29', async () => undefined, failedTurn({ code: 'workflow_recovery_invalid', message: 'Not admitted.' }), /commit before the rebase was [0-9a-f]{40}/);
  await recovery('CC-30', async () => undefined, doneTurn(attemptId('2026-11-08T11:09:00.000Z')), /commit before the rebase was [0-9a-f]{40}/);
  await recovery('CC-31', (at) => rewriteRecord(at, { target_oid: at.repo.base }), doneTurn(), /does not verify/);
  // Another conflicted file (the real one would go unchecked for markers) or another pre-rebase commit: never used or named.
  await recovery('CC-31b', (at) => rewriteRecord(at, { files: ['b.txt'] }), doneTurn(), /does not verify/);
  await recovery('CC-31c', (at) => rewriteRecord(at, { pre_rebase_oid: at.repo.base }), doneTurn(), /does not verify/);
});

test('the conflict turn\'s end with the rebase no longer stopped (Git continued or aborted it before the idle): the recovery stop naming the pre-rebase commit, the record and the worktree as found, nothing published, the turn settled once', async () => {
  for (const [ticket, git] of [['CC-31d', ['rebase', '--abort']], ['CC-31e', ['-c', 'core.editor=true', 'rebase', '--continue']]] as const) {
    const at = await atCommit(ticket);
    try {
      await enteredAndStamped(at);
      await conflictTurnRecord(at.dir, takenAt(CONFLICT_TURN), 'rebase', 2, 0.25);
      await writeFile(join(at.repo.cwd, 'a.txt'), 'resolved\n');
      gitIn(at.repo.cwd, 'add', 'a.txt');
      gitIn(at.repo.cwd, ...git);
      const head = gitIn(at.repo.cwd, 'rev-parse', 'HEAD');
      const bytes = await readFile(join(at.dir, 'commit-conflict.json'), 'utf8');
      const { deps, published } = conflictDeps(at.ports);
      for (const outcome of [doneTurn(), failedTurn()]) {
        assert.equal(await commitConflictIdle(deps, { ...at.preparing, mr_conflict_turn: true }, liveAt(at.repo.cwd) as never, outcome as never), true, ticket);
      }
      const stopped = (await at.jobs.read('app', ticket))!;
      assert.deepEqual([stopped.error?.code, stopped.error?.message.includes(at.repo.head), published.length], ['workflow_recovery_invalid', true, 0], ticket);
      assert.deepEqual([gitIn(at.repo.cwd, 'rev-parse', 'HEAD'), await readFile(join(at.dir, 'commit-conflict.json'), 'utf8')], [head, bytes], ticket);
      const checkpoint = (await at.store.load())!;
      assert.deepEqual([checkpoint.usage.claude_usd, checkpoint.attempts[at.attempt]!.disposition], [{ total: 0.25, complete: true }, 'active'], ticket);
    } finally {
      await at.release();
    }
  }
});

test('MR preparation\'s failure after a workflow conflict\'s entry: a record left is the recovery stop; a published handoff or stop already durable is kept; otherwise MR preparation\'s own stop', async () => {
  const left = await atCommit('CC-32');
  try {
    await enteredAndStamped(left);
    assert.equal(await conflictFailure(left.ports, left.preparing), true);
    assert.equal((await left.jobs.read('app', 'CC-32'))!.error?.code, 'workflow_recovery_invalid');
    // Published meanwhile (the record gone): the conflict turn's failure keeps the newer durable state; a failure of MR
    // preparation that is not the conflict's (no flag, as after an unreviewed change's hand-off) keeps its own stop.
    await rm(join(left.dir, 'commit-conflict.json'));
    const moved = { ...(await left.jobs.read('app', 'CC-32'))!, state: 'awaiting_review' as const, iteration: 2, error: undefined };
    await left.jobs.write(moved);
    assert.equal(await conflictFailure(left.ports, left.preparing), false);
    assert.equal(await conflictFailure(left.ports, { ...left.preparing, mr_conflict_turn: true }), true);
    assert.deepEqual([(await left.jobs.read('app', 'CC-32'))!.state, (await left.jobs.read('app', 'CC-32'))!.iteration], ['awaiting_review', 2]);
    // Still at the step that failed, no record: MR preparation's own stop; but the conflict turn's flag without its record is the recovery stop.
    await left.jobs.write(left.preparing);
    assert.equal(await conflictFailure(left.ports, left.preparing), false);
    assert.equal(await conflictFailure(left.ports, { ...left.preparing, mr_conflict_turn: true }), true);
    assert.match((await left.jobs.read('app', 'CC-32'))!.error!.message, /is missing/);
    // Nor has a job moved on that is still there at its new iteration (a quick fix judged on the resolution): the same stop, at that iteration.
    await left.jobs.write({ ...left.preparing, iteration: 2 });
    assert.equal(await conflictFailure(left.ports, { ...left.preparing, mr_conflict_turn: true }), true);
    const judged = (await left.jobs.read('app', 'CC-32'))!;
    assert.deepEqual([judged.state, judged.error?.code, judged.iteration], ['needs_human', 'workflow_recovery_invalid', 2]);
  } finally {
    await left.release();
  }
  // The review's start fails after the handoff is durable: MR preparation's ordinary stop from the handed-off job, no
  // conflict stop; the new iteration and the applied decision stay, no record is left and no Retry is offered.
  const handed = await atCommit('CC-32c');
  try {
    await enteredAndStamped(handed);
    await writeFile(join(handed.repo.cwd, 'a.txt'), 'mine and theirs\n');
    const ended = { ...handed.preparing, mr_conflict_turn: true };
    const { deps } = conflictDeps(handed.ports);
    const failingStart = { ...deps, startReview: async () => { throw new Error('the review could not start'); } };
    assert.equal(await commitConflictIdle(failingStart, ended, liveAt(handed.repo.cwd) as never, doneTurn() as never), true);
    const [stopped, checkpoint] = [(await handed.jobs.read('app', 'CC-32c'))!, (await handed.store.load())!];
    assert.deepEqual([stopped.state, stopped.error, stopped.iteration], ['needs_human', { code: 'mr_failed', message: 'MR preparation failed inside the factory: the review could not start' }, 2]);
    assert.deepEqual([checkpoint.decisions.last?.id, checkpoint.position.stepId, (await readConflictRecord(handed.dir)).kind], [`commit-conflict-review:${handed.attempt}`, 'review_round', 'none']);
    assert.equal(jobActions(stopped, NO_FACTS_ENGINE, new Date()).actions.some((action) => action.action === 'retry'), false);
  } finally {
    await handed.release();
  }
  // The recovery's own stop fails once: the job is still stopped from its current durable state, never MR preparation's stop.
  const failing = await atCommit('CC-32b');
  try {
    await enteredAndStamped(failing);
    const transition = failing.ports.store.transition;
    let calls = 0;
    failing.ports.store.transition = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error('disk full');
      return transition(...args);
    };
    assert.equal(await conflictFailure(failing.ports, failing.preparing), true);
    const stopped = (await failing.jobs.read('app', 'CC-32b'))!;
    assert.deepEqual([stopped.state, stopped.error?.code, stopped.error?.message.includes('could not be settled'), (await readConflictRecord(failing.dir)).kind], ['needs_human', 'workflow_recovery_invalid', true, 'valid']);
  } finally {
    await failing.release();
  }
});

test('the conflict turn\'s holds at Commit: a matching prelaunch sandbox refusal and a failed sign-in roll back, settle the same attempt and publish their native codes with Restart and Abort alone; the refusal\'s evidence proves zero (still after cleanup), a wrong-role one does not; a sign-in failure is charged as measured, else unknown', async () => {
  const hold = async (ticket: string, kind: 'sandbox' | 'wrong_role' | 'wrong_attempt' | 'sign_in' | 'sign_in_unknown') => {
    // An infrastructure decision binding frozen: the holds still publish their native stops, no request staged.
    const at = await atCommit(ticket, { infrastructureBinding: true });
    assert.ok(Object.hasOwn((await at.store.snapshot())!.payload.workflow.bindings.decisions ?? {}, 'infra'));
    const turn = await enteredAndStamped(at);
    const ref = kind === 'sign_in_unknown' ? undefined : await conflictTurnRecord(at.dir, turn, 'rebase', 2, kind === 'sign_in' ? 0.4 : null);
    const checkpoint = (await at.store.load())!;
    const context = {
      workspace: 'app', ticket, created_at: at.preparing.created_at, snapshot_digest: checkpoint.snapshot_digest, step_id: 'commit', attempt: kind === 'wrong_attempt' ? attemptId('2026-11-08T11:00:30.000Z') : at.attempt,
      iterations: checkpoint.counters.iterations, executor: { handler: 'commit', vendor: 'claude' }, role: kind === 'wrong_role' ? 'implementer' : 'rebase',
    };
    const refusal = { reason: 'bwrap_missing', launch_id: 'ab'.repeat(16), refused_at: '2026-11-08T11:05:01.000Z', context };
    const held = kind.startsWith('sign_in') ? { kind: 'needs_human', code: 'workflow_auth_refresh_required', message: 'login', vendor: 'claude' } : { kind: 'needs_human', code: 'sandbox_unavailable', message: 'refused', refusal };
    const outcome = failedTurn({ code: held.code, hold: held, settled: { turn: turn.attempt, ...(ref !== undefined ? { ref } : {}) } });
    assert.equal(await commitConflictIdle(conflictDeps(at.ports).deps, at.preparing, liveAt(at.repo.cwd) as never, outcome as never), true);
    return at;
  };
  const sandbox = await hold('CC-11', 'sandbox');
  try {
    const stopped = (await sandbox.jobs.read('app', 'CC-11'))!;
    assert.deepEqual([stopped.error, stopped.mr_conflict_turn], [{ code: 'sandbox_unavailable', message: 'The workflow agent sandbox could not start: bubblewrap (bwrap) is not installed. Restart or Abort the job.' }, false]);
    const checkpoint = (await sandbox.store.load())!;
    const record = checkpoint.attempts[sandbox.attempt]!;
    assert.deepEqual([record.disposition, record.adapterAttempt, record.turn_refusal?.path, checkpoint.usage.claude_usd], ['completed', sandbox.attempt, `agent-refusals/${'ab'.repeat(16)}.json`, { total: 0, complete: true }]);
    assert.deepEqual([(await readConflictRecord(sandbox.dir)).kind, execFileSync('git', ['status'], { cwd: sandbox.repo.cwd, encoding: 'utf8' }).includes('rebase in progress')], ['none', false]);
    // The evidence still proves zero after the record's cleanup, for this turn and attempt alone; no decision request was staged.
    const identity = { attempt: sandbox.attempt, snapshot: checkpoint.snapshot_digest, iterations: 1 };
    assert.deepEqual(record.turn_refusal, { path: `agent-refusals/${'ab'.repeat(16)}.json`, sha256: record.turn_refusal!.sha256, turn: turnId(CONFLICT_TURN), attempt: sandbox.attempt, snapshot_digest: checkpoint.snapshot_digest, iterations: 1 });
    assert.equal(await refusalProvesZero(sandbox.dir, sandbox.preparing, record, identity), true);
    // Copied onto another attempt, or the stamp's turn changed (its time kept): no proof.
    assert.equal(await refusalProvesZero(sandbox.dir, sandbox.preparing, record, { ...identity, attempt: attemptId('2026-11-08T11:00:30.000Z') }), false);
    assert.equal(await refusalProvesZero(sandbox.dir, sandbox.preparing, { ...record, turn_stamp: { ...record.turn_stamp!, turn: attemptId('2026-11-08T11:05:00.500Z') } }, identity), false);
    assert.equal(await refusalProvesZero(sandbox.dir, sandbox.preparing, record, undefined), false);
    // The refusal and its binding agree with each other (iteration 1) but the checkpoint expects another workflow
    // iteration: no proof, so the ended turn's usage reads unknown.
    assert.equal(await refusalProvesZero(sandbox.dir, sandbox.preparing, record, { ...identity, iterations: 2 }), false);
    assert.deepEqual(await attemptSessions(sandbox.jobs, sandbox.preparing, 'commit', record, true, { ...identity, iterations: 2 }), [{ id: turnId(CONFLICT_TURN), readings: { claude: null } }]);
    assert.deepEqual(await attemptSessions(sandbox.jobs, sandbox.preparing, 'commit', record, true, identity), [{ id: turnId(CONFLICT_TURN), readings: { claude: 0 } }]);
    assert.equal(Object.keys(checkpoint.decision_requests ?? {}).length, 0);
    // The hold's decision (Commit's result) published with its state change.
    assert.equal(stopped.workflow_decision, `result:${sandbox.attempt}`);
    assert.ok(checkpoint.decisions.applied.includes(`result:${sandbox.attempt}`));
    assert.deepEqual(jobActions(stopped, NO_FACTS_ENGINE, new Date()).actions.map((action) => action.action), ['restart', 'abort']);
    assert.throws(() => refuseConflictHold(stopped), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && error.message === 'Conflict resolution is stopped. Restart or Abort the job.');
  } finally {
    await sandbox.release();
  }
  for (const [ticket, kind] of [['CC-12', 'wrong_role'], ['CC-12b', 'wrong_attempt']] as const) {
    const wrong = await hold(ticket, kind);
    try {
      const checkpoint = (await wrong.store.load())!;
      assert.deepEqual([checkpoint.attempts[wrong.attempt]!.turn_refusal, checkpoint.usage.claude_usd.complete], [undefined, false], ticket);
    } finally {
      await wrong.release();
    }
  }
  // Another turn's end (not the stamped one) proves nothing: the recovery stop, nothing bound, the rebase left as found.
  const other = await atCommit('CC-12c');
  try {
    const turn = await enteredAndStamped(other);
    const checkpoint = (await other.store.load())!;
    const context = { workspace: 'app', ticket: 'CC-12c', created_at: other.preparing.created_at, snapshot_digest: checkpoint.snapshot_digest, step_id: 'commit', attempt: other.attempt, iterations: 1, executor: { handler: 'commit', vendor: 'claude' }, role: 'rebase' };
    const held = { kind: 'needs_human', code: 'sandbox_unavailable', message: 'refused', refusal: { reason: 'bwrap_missing', launch_id: 'cd'.repeat(16), refused_at: '2026-11-08T11:05:01.000Z', context } };
    const outcome = failedTurn({ code: held.code, hold: held }, attemptId('2026-11-08T11:05:00.500Z'));
    assert.equal(await commitConflictIdle(conflictDeps(other.ports).deps, other.preparing, liveAt(other.repo.cwd) as never, outcome as never), true);
    const after = (await other.store.load())!;
    assert.deepEqual([(await other.jobs.read('app', 'CC-12c'))!.error?.code, after.attempts[other.attempt]!.turn_refusal, after.usage.claude_usd.complete, inProgress(other.repo.cwd)], ['workflow_recovery_invalid', undefined, false, true]);
    assert.notEqual(turn.attempt, attemptId('2026-11-08T11:05:00.500Z'));
  } finally {
    await other.release();
  }
  const signIn = await hold('CC-13', 'sign_in');
  try {
    const stopped = (await signIn.jobs.read('app', 'CC-13'))!;
    assert.deepEqual(stopped.error, { code: 'workflow_auth_refresh_required', message: 'Sign in to the agent on this machine before restarting. Restart or Abort the job.' });
    const checkpoint = (await signIn.store.load())!;
    assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.4, complete: true });
    // Rolled back and settled at Commit, the record gone, its decision published; no request despite the binding.
    assert.deepEqual([checkpoint.attempts[signIn.attempt]!.disposition, stopped.mr_conflict_turn, stopped.workflow_decision, (await readConflictRecord(signIn.dir)).kind, inProgress(signIn.repo.cwd)], ['completed', false, `result:${signIn.attempt}`, 'none', false]);
    assert.equal(Object.keys(checkpoint.decision_requests ?? {}).length, 0);
    assert.deepEqual(jobActions(stopped, NO_FACTS_ENGINE, new Date()).actions.map((action) => action.action), ['restart', 'abort']);
  } finally {
    await signIn.release();
  }
  const unknown = await hold('CC-14', 'sign_in_unknown');
  try {
    assert.deepEqual((await unknown.store.load())!.usage.claude_usd, { total: 0, complete: false });
  } finally {
    await unknown.release();
  }
});

test('pickup of a conflict record left behind: sf serve\'s and the runner\'s stop at workflow_recovery_invalid naming the pre-rebase commit, keep the record and the worktree as found, settle the turn once and refuse every continuation; a durable stop whose cleanup was cut takes the error in place; a malformed record says so', async () => {
  const serveSide = await atCommit('CC-15');
  try {
    const turn = await enteredAndStamped(serveSide);
    await conflictTurnRecord(serveSide.dir, turn, 'rebase', 2, 0.5);
    const recordBytes = await readFile(join(serveSide.dir, 'commit-conflict.json'), 'utf8');
    // sf serve's pickup takes the job's runner lock itself.
    await serveSide.release();
    for (let round = 0; round < 2; round += 1) {
      assert.equal(await servePickup(serveSide.ports, (await serveSide.jobs.read('app', 'CC-15'))!, false), undefined);
    }
    const stopped = (await serveSide.jobs.read('app', 'CC-15'))!;
    assert.equal(stopped.error?.code, 'workflow_recovery_invalid');
    assert.ok(stopped.error!.message.includes(serveSide.repo.head) && stopped.error!.message.endsWith('Restart or Abort the job.'), stopped.error!.message);
    assert.equal(await readFile(join(serveSide.dir, 'commit-conflict.json'), 'utf8'), recordBytes);
    assert.equal(execFileSync('git', ['status'], { cwd: serveSide.repo.cwd, encoding: 'utf8' }).includes('rebase in progress'), true);
    assert.deepEqual((await serveSide.store.load())!.usage.claude_usd, { total: 0.5, complete: true });
    assert.deepEqual(jobActions(stopped, NO_FACTS_ENGINE, new Date()).actions.map((action) => action.action), ['restart', 'abort']);
    assert.throws(() => refuseConflictHold(stopped), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state');
  } finally {
    await serveSide.release();
  }
  // The runner's pickup, at a durable mr_conflict stop whose record's removal was cut off.
  const runnerSide = await atCommit('CC-16');
  try {
    await runnerSide.enter();
    await runnerSide.jobs.write({ ...(await runnerSide.jobs.read('app', 'CC-16'))!, state: 'needs_human', error: { code: 'mr_conflict', message: 'The rebase had conflicts in a.txt.' } });
    await new WorkflowRecovery(runnerSide.ports, () => ({ workspace: 'app', ticket: 'CC-16' }), async () => undefined).recover();
    const stopped = (await runnerSide.jobs.read('app', 'CC-16'))!;
    assert.deepEqual([stopped.state, stopped.error?.code, stopped.error?.message.includes(runnerSide.repo.head)], ['needs_human', 'workflow_recovery_invalid', true]);
    assert.equal((await readConflictRecord(runnerSide.dir)).kind, 'valid');
  } finally {
    await runnerSide.release();
  }
  // A malformed record: the stop names none, the record kept.
  const malformed = await atCommit('CC-17');
  try {
    await writeFile(join(malformed.dir, 'commit-conflict.json'), '{"schema_version":1}\n');
    await malformed.release();
    assert.equal(await servePickup(malformed.ports, malformed.preparing, false), undefined);
    const stopped = (await malformed.jobs.read('app', 'CC-17'))!;
    assert.deepEqual([stopped.error?.code, stopped.error?.message.includes('does not verify')], ['workflow_recovery_invalid', true]);
    assert.equal(await readFile(join(malformed.dir, 'commit-conflict.json'), 'utf8'), '{"schema_version":1}\n');
  } finally {
    await malformed.release();
  }
});

test('sf serve\'s pickup of a conflict record takes the job\'s runner lock itself: a lock a live runner holds leaves the job to that runner; free, a stamped turn with no reading settles unknown once and the stop names the pre-rebase commit', async () => {
  const at = await atCommit('CC-15b');
  try {
    const turn = await enteredAndStamped(at);
    const checkpointBytes = await readFile(join(at.dir, 'workflow.checkpoint.json'), 'utf8');
    // The fixture's lock stands for a live runner's: sf serve leaves the job as it is.
    assert.deepEqual(await servePickup(at.ports, at.preparing, false), at.preparing);
    assert.deepEqual([(await at.jobs.read('app', 'CC-15b'))!.state, await readFile(join(at.dir, 'workflow.checkpoint.json'), 'utf8')], ['preparing_mr', checkpointBytes]);
    // No runner: sf serve's own lock, the turn (no record of it) settled unknown once over two pickups.
    await at.release();
    for (let round = 0; round < 2; round += 1) {
      assert.equal(await servePickup(at.ports, (await at.jobs.read('app', 'CC-15b'))!, false), undefined);
    }
    const stopped = (await at.jobs.read('app', 'CC-15b'))!;
    assert.deepEqual([stopped.error?.code, stopped.error?.message.includes(at.repo.head), inProgress(at.repo.cwd)], ['workflow_recovery_invalid', true, true]);
    const checkpoint = (await at.store.load())!;
    assert.deepEqual([checkpoint.usage.claude_usd, checkpoint.attempts[at.attempt]!.settled_sessions, checkpoint.attempts[at.attempt]!.disposition], [{ total: 0, complete: false }, [turn.attempt], 'active']);
    // The lock was given back: a runner can take it.
    const again = await tryLock(lockPath(at.dir));
    assert.ok('held' in again);
    await again.held.release();
  } finally {
    await at.release();
  }
});

test('pickup across the conflict\'s life: a stamped turn without its record settles unknown once; a stale record (another attempt or run) names no commit; after the continue and after the publication the record and worktree stay as found and the commit is named; a completed stop whose record\'s removal was cut takes the error in place', async () => {
  const stop = async (at: Awaited<ReturnType<typeof atCommit>>): Promise<Job> => {
    await new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: at.preparing.ticket }), async () => undefined).recover();
    return (await at.jobs.read('app', at.preparing.ticket))!;
  };
  const unrecorded = await atCommit('CC-33');
  try {
    const turn = await enteredAndStamped(unrecorded);
    for (let round = 0; round < 2; round += 1) await stop(unrecorded);
    const checkpoint = (await unrecorded.store.load())!;
    assert.deepEqual([checkpoint.usage.claude_usd, checkpoint.attempts[unrecorded.attempt]!.settled_sessions], [{ total: 0, complete: false }, [turn.attempt]]);
  } finally {
    await unrecorded.release();
  }
  // The last one's job is at the turn's own iteration already (a quick fix judged on the resolution, quick-fix-step.ts).
  for (const [ticket, change, iteration] of [['CC-34', { commit_attempt: turnId('2026-11-08T10:59:00.000Z') }, 1], ['CC-35', { created_at: '2026-11-07T10:00:00.000Z' }, 1], ['CC-35d', { created_at: '2026-11-07T10:00:00.000Z' }, 2]] as const) {
    const stale = await atCommit(ticket);
    try {
      const turn = await enteredAndStamped(stale);
      await conflictTurnRecord(stale.dir, turn, 'rebase', 2, 0.4);
      await rewriteRecord(stale, change);
      await stale.jobs.write({ ...stale.preparing, iteration });
      const stopped = await stop(stale);
      assert.deepEqual([stopped.error?.code, stopped.error?.message.includes('does not verify'), stopped.error?.message.includes(stale.repo.head)], ['workflow_recovery_invalid', true, false], ticket);
      // The interrupted turn the checkpoint proves (its Commit, detection and stamp) is still charged, once.
      await stop(stale);
      const checkpoint = (await stale.store.load())!;
      assert.deepEqual([checkpoint.usage.claude_usd, checkpoint.attempts[stale.attempt]!.settled_sessions], [{ total: 0.4, complete: true }, [turn.attempt]], ticket);
    } finally {
      await stale.release();
    }
  }
  // Right after the record's publication, before any turn is stamped: both pickups verify it and name the commit.
  for (const [ticket, side] of [['CC-35b', 'serve'], ['CC-35c', 'runner']] as const) {
    const entered = await atCommit(ticket);
    try {
      assert.equal(await entered.enter(), 'entered');
      await entered.release();
      const stopped = side === 'serve'
        ? (await servePickup(entered.ports, entered.preparing, false), (await entered.jobs.read('app', ticket))!)
        : await stop(entered);
      assert.deepEqual([stopped.error?.code, stopped.error?.message.includes(entered.repo.head), inProgress(entered.repo.cwd)], ['workflow_recovery_invalid', true, true], ticket);
      assert.deepEqual((await entered.store.load())!.usage.claude_usd, { total: 0, complete: true }, ticket);
    } finally {
      await entered.release();
    }
  }
  // After Git's continue, then after the publication (the Commit completed, the new iteration counted): found as they are.
  const continued = await atCommit('CC-36');
  try {
    await enteredAndStamped(continued);
    await writeFile(join(continued.repo.cwd, 'a.txt'), 'resolved\n');
    gitIn(continued.repo.cwd, 'add', 'a.txt');
    gitIn(continued.repo.cwd, '-c', 'core.editor=true', 'rebase', '--continue');
    const head = gitIn(continued.repo.cwd, 'rev-parse', 'HEAD');
    const afterContinue = await stop(continued);
    assert.deepEqual([afterContinue.error?.code, afterContinue.error?.message.includes(continued.repo.head), gitIn(continued.repo.cwd, 'rev-parse', 'HEAD'), (await readConflictRecord(continued.dir)).kind], ['workflow_recovery_invalid', true, head, 'valid']);
    await continued.store.completeAttempt({ stepId: 'commit', attempt: continued.attempt, status: 'needs_human', findings: [] }, { claude: 0 });
    await continued.jobs.write({ ...continued.preparing, iteration: 2, base_commit: continued.repo.target });
    const afterPublish = await stop(continued);
    assert.deepEqual([afterPublish.error?.code, afterPublish.error?.message.includes(continued.repo.head), gitIn(continued.repo.cwd, 'rev-parse', 'HEAD'), (await readConflictRecord(continued.dir)).kind], ['workflow_recovery_invalid', true, head, 'valid']);
  } finally {
    await continued.release();
  }
  // A real mr_conflict stop, its record's removal cut off: the error in place, the aborted rebase as it was, nothing settled again.
  const durable = await atCommit('CC-37');
  try {
    await enteredAndStamped(durable);
    const bytes = await readFile(join(durable.dir, 'commit-conflict.json'));
    await commitConflictIdle(conflictDeps(durable.ports).deps, durable.preparing, liveAt(durable.repo.cwd) as never, failedTurn() as never);
    const usage = (await durable.store.load())!.usage;
    await writeFile(join(durable.dir, 'commit-conflict.json'), bytes);
    const stopped = await stop(durable);
    assert.deepEqual([stopped.state, stopped.error?.code, stopped.error?.message.includes(durable.repo.head), inProgress(durable.repo.cwd), (await durable.store.load())!.usage], ['needs_human', 'workflow_recovery_invalid', true, false, usage]);
  } finally {
    await durable.release();
  }
});

test('Send at a conflict hold whose usage reached the budget refuses with the hold\'s words, before the budget\'s', async () => {
  const at = await atCommit('CC-38', { limits: { cost_usd: 1 } });
  try {
    await enteredAndStamped(at);
    await at.store.amend((next) => ((next.usage.claude_usd.total = 2), true));
    const held = { ...at.preparing, state: 'needs_human' as const, error: { code: 'workflow_auth_refresh_required', message: 'Sign in to the agent on this machine before restarting. Restart or Abort the job.' } };
    await at.jobs.write(held);
    await assert.rejects(new WorkflowRecovery(at.ports, () => ({ workspace: 'app', ticket: 'CC-38' }), async () => undefined).checkSend(held),
      (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && error.message === 'Conflict resolution is stopped. Restart or Abort the job.');
  } finally {
    await at.release();
  }
});
