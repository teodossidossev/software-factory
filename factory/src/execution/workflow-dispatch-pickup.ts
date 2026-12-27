// sf serve checks interrupted workflow jobs before deciding whether a runner can replay them.
// Active delivery attempts are interrupted for recovery. A commit yet to start can replay.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { checkBranchFree } from '../handoff.js';
import { type Job, now, oldRun } from '../jobs.js';
import { abortRebase } from '../mr.js';
import { tryLock } from '../pid-lock.js';
import { lockPath } from '../runner.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { place } from '../workflow-graph.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { MR_RETRY_CODES } from './errors.js';
import { phaseOf } from './workflow-dispatch.js';
import { isDeliveryStep, stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { endsHere } from './workflow-dispatch-ends.js';
import { closeCursor, withdrawStaged } from './workflow-command.js';
import type { ReplayContinuation } from './workflow-continuations.js';
import { checkpointStore, implementerStep, PICKUP_STATES, RECOVERY_INVALID, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { settleActive } from './workflow-sessions.js';
import { carryingDecisions, pickUpHeld, restoreDecisionHold } from './workflow-decisions.js';
import { publishHookStop } from './workflow-hook-holds.js';
import type { Admit } from './workflow-batch-admission.js';
import { commitDue } from './workflow-last-review-triage.js';
import { guardedRetryAt } from './workflow-guarded-retry.js';

// Hold the operation lock. If the turn is already running in this process, leave it alone.
// Otherwise replace the interrupted attempt before resending it.
// A refused prompt goes back verbatim in either session because the provider never saw it.
export type Resend = (job: Job, replace: () => Promise<void>, session: 'resume' | 'fresh', refused?: string) => Promise<void>;

// The key belongs to the consumed answer's continuation.
export type AnswerRoute = (job: Job, key: string, kind: 'accept' | 'simplify' | 'retry') => Promise<unknown>;

export interface ReplayAdapters {
  // Go on with the workspace's own steps before the first change. Hold the operation lock.
  walk?: (job: Job) => Promise<void>;
  resend?: Resend;
  // Refresh captures older than captureSince, the preparation or capture attempt's start time.
  // With fresh, rerun E2E even if the iteration already has a result.
  replayPreparation?: (job: Job, captureSince?: string, fresh?: 'e2e') => Promise<void>;
  // Revalidate the saved MR draft and continue from the cursor.
  replayVisual?: (job: Job) => Promise<void>;
  republishTurn?: (job: Job) => Promise<void>;
  replayCheckFix?: (job: Job) => Promise<void>;
  admit?: Admit;
  // Replay runs outside the operation lock. The handler takes it for its changes.
  replay?: ReplayContinuation;
  // Retry runs outside the operation lock.
  retry?: () => Promise<unknown>;
  triageFix?: (job: Job, content: string, byUser: boolean) => Promise<unknown>;
  resumePrecommit?: (job: Job) => Promise<unknown>;
}

// Use the runner's Retry at a guarded stop or when heldStep returns 'native'.
// If heldStep runs the held step itself, return that result as the answer's result.
export function guardedReplay(route: AnswerRoute | undefined, retry: ReplayAdapters['retry'], heldStep: (job: Job) => Promise<unknown> = async () => undefined): AnswerRoute | undefined {
  return route === undefined || retry === undefined ? route : async (job, key, kind) => {
    const held = kind === 'retry' ? await heldStep(job) : undefined;
    if (held !== undefined && held !== 'native') {
      return held;
    }
    return held === 'native' || guardedRetryAt(job, { kind }) ? retry() : route(job, key, kind);
  };
}

// A crash can leave both the command and its issuing decision open. Mark the decision as being
// carried out during command replay so it cannot block its own command.
// The command keeps its saved choices. resumeDecisions settles the issuing decision afterward.
export function carriedReplay(checkpoint: WorkflowCheckpointV1, replay: ReplayContinuation): ReplayContinuation {
  return async (job, key, request) => {
    const command = checkpoint.continuations?.[key];
    const issuer = Object.values(checkpoint.decision_requests ?? {}).map((entry) => {
      const decision = entry.consumed === null || entry.continued ? undefined : checkpoint.continuations?.[`decision:${entry.consumed}`];
      return decision?.route === 'classic' && decision.intent !== undefined && decision.action === command?.action && decision.original_stop.code === command.original_stop.code
        && decision.intent.iteration === command.intent?.iteration ? `decision:${entry.consumed}` : undefined;
    }).find((id) => id !== undefined);
    if (issuer === undefined) {
      return replay(job, key, request);
    }
    carryingDecisions.add(issuer);
    try {
      return await replay(job, key, request);
    } finally {
      carryingDecisions.delete(issuer);
    }
  };
}

// A working job can briefly have invalid recovery data. Read up to four times, 100 ms apart.
// Other errors and invalid data in other states go to the caller at once.
async function pickupRecovery(ports: WorkflowPorts, job: Job): Promise<Recovery> {
  for (let reads = 1; ; reads += 1) {
    try {
      return await validateRecovery(ports, job);
    } catch (error) {
      if (job.state !== 'working' || reads === 4 || !(error instanceof FactoryError) || error.code !== RECOVERY_INVALID) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

// Hold the operation lock. Take the runner lock before interrupting an active delivery attempt
// so a live runner keeps ownership of its checkpoint.
// Record the interruption before restart handling can stop the job or repair a hand-over.
async function interruptDelivery(ports: WorkflowPorts, job: Job): Promise<Job> {
  const taken = await tryLock(lockPath(ports.store.jobs.dir(job.workspace, job.ticket)));
  if ('owner' in taken) {
    return job;
  }
  try {
    const store = await checkpointStore(ports, job);
    const checkpoint = await store.load().catch(() => undefined);
    const snapshot = checkpoint === undefined ? undefined : await store.snapshot();
    const attempt = checkpoint?.position.attempt ?? null;
    const record = attempt === null ? undefined : checkpoint!.attempts[attempt];
    if (record?.disposition === 'active' && snapshot !== undefined && isDeliveryStep(snapshot.payload.workflow, record.stepId)) {
      await store.interruptAttempt(attempt!, {});
    }
    return job;
  } finally {
    await taken.held.release();
  }
}

// Hold the operation lock. Undefined means pickup stopped the job for invalid recovery data.
// A saved hook failure takes precedence over a decision hold or restart stop.
export async function servePickup(ports: WorkflowPorts, job: Job, owned: boolean): Promise<Job | undefined> {
  if (owned) {
    return job;
  }
  if (job.handover !== undefined && job.handover.step !== null) {
    return interruptDelivery(ports, job);
  }
  if (job.state === 'needs_human') {
    return pickUpHeld(ports, job);
  }
  if (!PICKUP_STATES.includes(job.state)) {
    return job;
  }
  let recovery: Recovery;
  try {
    recovery = await pickupRecovery(ports, job);
  } catch (error) {
    if (!(error instanceof FactoryError) || error.code !== RECOVERY_INVALID) {
      throw error;
    }
    await stopInvalidRecovery(ports, job);
    return undefined;
  }
  const { checkpoint, snapshot } = recovery;
  if (checkpoint !== undefined && hookStopOf(checkpoint) !== undefined) {
    return publishHookStop(ports, job);
  }
  // Restore a saved decision before generic restart handling.
  if (checkpoint !== undefined && (await restoreDecisionHold(ports, job, checkpoint, false))) {
    return (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  }
  const cursor = checkpoint?.position.stepId;
  return job.state === 'preparing_mr' && cursor !== undefined && isDeliveryStep(snapshot.payload.workflow, cursor) ? interruptDelivery(ports, job) : job;
}

// Hold the operation lock. Replay can publish an applied decision whose job write was cut off.
export async function workflowReplay(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if (oldRun(job) || (job.state !== 'working' && job.state !== 'running_step' && job.state !== 'preparing_mr')) {
    return false;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  if (recovery !== undefined && recovery.checkpoint === undefined) {
    // Validation allows no checkpoint only when the initial turn is at the head of the queue, or
    // when the workspace's own steps have not entered their workflow.
    return true;
  }
  const checkpoint = recovery?.checkpoint;
  if (checkpoint === undefined || hookStopOf(checkpoint) !== undefined) {
    return false;
  }
  // The walk goes on from any saved place.
  if (job.state === 'running_step') return true;
  const workflow = recovery!.snapshot.payload.workflow;
  const cursor = checkpoint.position.stepId;
  const attempt = checkpoint.position.attempt;
  if (attempt === null || checkpoint.attempts[attempt]?.disposition === 'completed') {
    // A commit can begin on replay if its attempt never started.
    return !isDeliveryStep(workflow, cursor) || (job.state === 'preparing_mr' && commitDue(workflow, checkpoint));
  }
  if (job.state === 'preparing_mr') {
    return !isDeliveryStep(workflow, cursor);
  }
  return implementerStep(workflow, cursor) || phaseOf(workflow, cursor) === 'awaiting_review';
}

// A missing test command leaves no run to retry, so Retry restarts MR preparation in that case.
export function atPreparationStop(job: Job): boolean {
  const code = job.state === 'needs_human' ? job.error?.code : undefined;
  return code !== undefined && MR_RETRY_CODES.includes(code) && code !== 'e2e_unavailable' && (code !== 'tests_unavailable' || isNoTestCommand(job.error!.message));
}

// A missing test command leaves the required check unavailable (ADR 0006, Quality floor).
// Retry uses the stop message to tell a missing command from a run that could not start.
// A previous Retry may have updated the test record before it could clear the stop.
const NO_TEST_COMMAND_BEGINNING = 'The workspace has no test command, so the required tests check cannot be met';
export const NO_TEST_COMMAND = `${NO_TEST_COMMAND_BEGINNING}. Add a test_command to the workspace and run sf retry.`;

// Saved stops can have a longer first sentence and different advice.
export function isNoTestCommand(message: string): boolean {
  return message.startsWith(NO_TEST_COMMAND_BEGINNING);
}

// A tests child with needs_human and no bound result marks a missing test command.
// Use the join to recover that stop after a cut between settlement and publication.
export function recoveredUntestedStop(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1 | undefined, source: string | null): { code: string; message: string } | undefined {
  const tests = source === null ? undefined : checkpoint?.joins?.[source]?.completions.find(({ result }) => stepHandler(workflow, result.stepId) === 'tests')?.result;
  return tests?.status === 'needs_human' && checkpoint!.attempts[tests.attempt]?.resultRef === undefined ? { code: 'tests_unavailable', message: NO_TEST_COMMAND } : undefined;
}

// Hold the operation lock. Settle the open tests child or replay would skip it and strand the join.
// Remove a saved pass so Retry runs tests once a command is configured.
// If the workspace cannot be read, leave it to normal replay.
export async function stoppedUntested(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, group: string): Promise<boolean> {
  const { plan, childAttempts } = checkpoint.joins![group]!;
  const open = plan.childIds.some((id) => stepHandler(workflow, id) === 'tests' && checkpoint.attempts[childAttempts[id]!]?.disposition !== 'completed');
  const workspace = open ? await ports.settings.resolve?.(job.workspace).catch(() => undefined) : undefined;
  if (workspace === undefined || workspace.testCommand !== undefined || ports.settings.steps === undefined) {
    return false;
  }
  const { jobs } = ports.store;
  if ((await jobs.readTests(job.workspace, job.ticket, job.iteration))?.outcome === 'passed') {
    await rm(join(jobs.dir(job.workspace, job.ticket), `tests-${job.iteration}.json`), { force: true });
  }
  await ports.settings.steps.gate(job, 'tests', { status: 'needs_human', unpublished: true }, { classic: { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
  return true;
}

// These stops name the step to retry even when the cursor is elsewhere.
const RETRIED_STEP: Readonly<Record<string, string>> = { dashboard_screenshots_missing: 'dashboard_screenshots', last_review_failed: 'last_review' };

// Keep the cursor in place for a saved Guard Fix so that Fix can finish.
// Clean's gate can reopen settled checks and account for changes to workspace commands.
function cleanGoesOn(job: Job, workflow: EffectiveWorkflow, { position: { stepId, attempt }, attempts, decisions, continuations }: WorkflowCheckpointV1): boolean {
  const entry = `guard-fix:${job.iteration}`;
  if (decisions.pending?.id === entry || decisions.applied.includes(entry)) {
    return true;
  }
  if (attempt === null || attempts[attempt]?.disposition !== 'active') {
    return false;
  }
  return endsHere(workflow, stepId, 'prepare') || Object.values(continuations ?? {}).some((record) => record.route === 'workflow' && record.destination_attempt === attempt);
}

// A commit Retry bypasses Clean, so check branch ownership before aborting a leftover rebase.
// Check again after the abort, which can change the worktree's branch. Commit rechecks later.
async function readyToCommit(ports: WorkflowPorts, job: Job): Promise<void> {
  const workspace = await ports.settings.resolve?.(job.workspace);
  await ports.locks.gitLocked(job.workspace, async () => {
    const free = async (): Promise<void> => (workspace === undefined ? undefined : checkBranchFree(workspace.workCheckout, job.worktree, job.branch, job.ticket));
    await free();
    await ((await abortRebase(job.worktree!)) ? free() : undefined);
  });
}

// Hold the operation lock. Withdraw a staged Say before changing the cursor.
// Start Clean here with its prior start time so it can bind the existing simplification result.
// The job stays at its stop until Retry publishes a state change, so a crash can be retried.
export async function putPreparationBack(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, store: Recovery['store'], checkpoint: WorkflowCheckpointV1, clean: boolean): Promise<void> {
  const placed = place(workflow.flow);
  const { stepId, attempt } = checkpoint.position;
  // Retrying delivery starts at commit even after a failed hand-over. Commit starts from the base.
  const handler = clean ? 'clean' : RETRIED_STEP[job.error!.code] ?? (isDeliveryStep(workflow, stepId) ? 'commit' : undefined);
  const named = handler === undefined ? undefined : placed.find(({ node }) => stepHandler(workflow, node.id) === handler);
  const active = attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active';
  const staged = checkpoint.decisions.pending?.id;
  const message = staged === undefined ? undefined : checkpoint.continuations?.[staged]?.input;
  await (handler === 'commit' ? readyToCommit(ports, job) : undefined);
  if (message !== undefined) {
    await withdrawStaged(store, ports.store.jobs.dir(job.workspace, job.ticket), staged!, message);
  }
  if (clean ? cleanGoesOn(job, workflow, checkpoint) : active && named === undefined) {
    return;
  }
  if (active) {
    await settleActive(ports.store.jobs, job, store, workflow);
    await closeCursor(store);
  }
  const again = named ?? placed.find(({ node }) => node.id === stepId)!;
  const dropped = new Set(placed.filter(({ entry }) => entry >= again.entry).map(({ node }) => node.id));
  const back = await store.amend((next) => {
    next.position = { stepId: again.node.id, attempt: null };
    next.decisions.pending = null;
    next.results = Object.fromEntries(Object.entries(next.results).filter(([id]) => !dropped.has(id)));
    return true;
  });
  if (clean) {
    const before = Object.values(back.attempts).findLast((record) => record.stepId === again.node.id);
    await store.beginAttempt(positionOf(back), before?.startedAt ?? now(), usageKeysOf(workflow, again.node.id));
  }
}
