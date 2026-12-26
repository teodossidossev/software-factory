// sf serve's side of a workflow job's pickup (StartPart's recover and ensureResumable): servePickup,
// before the classic handling, and workflowReplay, whether a running job with no runner goes to a
// runner that replays its checkpoint. The runner's own pickup is WorkflowRecovery.recover
// (src/execution/workflow-dispatch-recovery.ts); where it goes on after a Retry at a failed step of MR
// preparation is put back here (putPreparationBack), and here a preparation whose workspace has no test
// command any more stops (stoppedUntested).
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { checkBranchFree } from '../handoff.js';
import { type Job, now } from '../jobs.js';
import { abortRebase } from '../mr.js';
import { tryLock } from '../pid-lock.js';
import { lockPath } from '../runner.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { place } from '../workflow-graph.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import { readVerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { MR_RETRY_CODES } from './errors.js';
import { jobEngine, phaseOf, runEngine } from './workflow-dispatch.js';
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

// The classic turn of a working job sent again, as Resume sends it: session resume, "Continue where
// you stopped." on the job's session; fresh, a new session with the turn's prompt (the job's rules
// and findings first; the first prompt at iteration 0). Nothing when a turn of the job runs in this
// process; else replace (the interrupted attempt replaced in the checkpoint) first. refused: the prompt
// no session has seen, since its sandbox refused the turn (agent-holds.ts's refusedPrompt): that very
// text goes again in either session. Only under the operation lock.
export type Resend = (job: Job, replace: () => Promise<void>, session: 'resume' | 'fresh', refused?: string) => Promise<void>;

// The route of a consumed answer's command (Accept or Skip, Simplify, Retry; key: the answer's
// continuation) on the frozen workflow (workflow-decision-continue.ts's answerRoute).
export type AnswerRoute = (job: Job, key: string, kind: 'accept' | 'simplify' | 'retry') => Promise<unknown>;

// The classic entry points the runner's pickup replays a workflow job's interrupted step with: the
// turn sent again (resend); MR preparation from its first step not settled (MrPart.replayPreparation);
// a turn's applied decision whose publication was cut off: the job to awaiting_review and its review
// round (republishTurn). Each only under the operation lock, in the runner.
export interface ReplayAdapters {
  resend?: Resend;
  // captureSince: the preparation's or the capture's attempt began then; fresh: the e2e run goes again whatever its record says.
  replayPreparation?: (job: Job, captureSince?: string, fresh?: 'e2e') => Promise<void>;
  // The paired screenshots or the evidence check after them: the MR draft validated again, the walk on from the cursor (MrPart.replayVisual).
  replayVisual?: (job: Job) => Promise<void>;
  republishTurn?: (job: Job) => Promise<void>;
  // A check's Fix decision applied, its Fix turn never sent: the classic Tests or E2E Fix.
  replayCheckFix?: (job: Job) => Promise<void>;
  // A batched Yes's admission, also at its replay (workflow-batch-admission.ts).
  admit?: Admit;
  // An open continuation's classic handler run again (pickUpContinuations), outside the lock.
  replay?: ReplayContinuation;
  // The runner's Retry of the job, for a consumed Retry that no command edge carries (guardedReplay), outside the lock.
  retry?: () => Promise<unknown>;
  // The last review's triage carried out (workflow-last-review-triage.ts): a selection's Fix from the stop (TurnsPart.fix) and a
  // dismissal's MR preparation resumed up to its commit (MrPart.replayPreparation), under the lock.
  triageFix?: (job: Job, content: string, byUser: boolean) => Promise<unknown>;
  resumePrecommit?: (job: Job) => Promise<unknown>;
}

// The replay of a consumed answer's command (resumeDecisions' route) with the Retries that no command
// edge carries taken as the live dispatch takes them (WorkflowDispatch's #carryOut), whoever answered,
// outside the answer's journal. A Retry at an agent's hold or at a failed step of MR preparation runs
// that step again (heldStep: WorkflowSide.heldStep, undefined at any other stop), its outcome the
// answer's. The runner's Retry (retry) takes one that runs Clean again (heldStep's native) and a guarded
// stop's (guardedRetryAt). Any other command goes by its route as it is, and so does each of them
// without retry.
export function guardedReplay(route: AnswerRoute | undefined, retry: ReplayAdapters['retry'], heldStep: (job: Job) => Promise<unknown> = async () => undefined): AnswerRoute | undefined {
  return route === undefined || retry === undefined ? route : async (job, key, kind) => {
    const held = kind === 'retry' ? await heldStep(job) : undefined;
    if (held !== undefined && held !== 'native') {
      return held;
    }
    return held === 'native' || guardedRetryAt(job, { kind }) ? retry() : route(job, key, kind);
  };
}

// The replay of a stock command's open continuation (pickUpContinuations') under the authority of the
// consumed decision that issued it, when one did: an arbiter's Accept, Skip, Simplify or Retry, or an
// opted-in Retry, runs through the workflow's own command edge, so a cut leaves both journals open.
// The decision counts as carried out meanwhile (carryingDecisions, as the live dispatch's #carryOut),
// so its own command is not refused; the command keeps its key and its saved choices, and the
// decision's journal is finalized after it (resumeDecisions finds the job past its stop).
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

// The recovery data of a running job, validated for sf serve's pickup. A read of a working job's data that
// fails its checks may have failed for a moment only: it is read up to four times, 100 ms apart, before the
// failure is the caller's, which stops the job. Another error, and one in another state, is thrown at once.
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

// A workflow job's delivery step (a commit, a hand-over, a push) that was cut off with no runner running it:
// under the job's runner lock, taken for the change (a runner that holds it owns the job), the checkpoint's
// active delivery attempt marked interrupted, before the classic recovery (mr_serve_restarted, the
// hand-over's repair) goes on with the job. The job as it was given. Only under the operation lock, for a run
// on the workflow engine.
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

// sf serve's pickup of a workflow job at its start or catch-up (StartPart's recover and
// ensureResumable), before the classic handling: a job a live runner owns is left alone, and so is an
// old run, a paused or parked one (validated on Resume or the reset) and one not running; a
// running one whose recovery data is invalid (pickupRecovery) stops (undefined: handled). Otherwise the
// job the classic handling goes on with, since the classic parts run the steps: a failed hook's durable
// stop is published (a hold staged with it, or the native hook_failed) before anything else is replayed; a commit's or a
// hand-over's attempt that was cut off is marked interrupted before its classic recovery
// (mr_serve_restarted, the hand-over's repair); a working job whose turn died needs the user
// (serve_restarted); a job awaiting review gets a runner, which recovers the workflow when it takes
// the lock, under startRunners false at the catch-up. Only under the operation lock.
export async function servePickup(ports: WorkflowPorts, job: Job, owned: boolean): Promise<Job | undefined> {
  if (owned || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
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
  let checkpoint: WorkflowCheckpointV1 | undefined;
  try {
    ({ checkpoint } = await pickupRecovery(ports, job));
  } catch (error) {
    if (!(error instanceof FactoryError) || error.code !== RECOVERY_INVALID) {
      throw error;
    }
    await stopInvalidRecovery(ports, job);
    return undefined;
  }
  if (checkpoint !== undefined && hookStopOf(checkpoint) !== undefined) { // a failed hook holds the run before any hold or classic stop
    return publishHookStop(ports, job);
  }
  if (checkpoint !== undefined && (await restoreDecisionHold(ports, job, checkpoint, false))) { // a staged request holds before any classic stop
    return (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  }
  // An interrupted delivery step (commit, hand-over, push) is never replayed: its attempt is marked, and the
  // classic stop follows; an interrupted check or MR text turn is its runner's to replay (workflowReplay).
  const cursor = checkpoint?.position.stepId;
  const workflow = (await readVerifiedSnapshot(ports.store.jobs.dir(job.workspace, job.ticket)))?.payload.workflow;
  return job.state === 'preparing_mr' && cursor !== undefined && workflow !== undefined && isDeliveryStep(workflow, cursor) ? interruptDelivery(ports, job) : job;
}

// Whether sf serve hands a working or preparing_mr job with no runner to a runner that replays it,
// instead of the classic serve_restarted or mr_serve_restarted: a workflow run whose
// recovery data is valid and whose cursor's attempt did not complete: an Implementer step (implement
// or fix), the review round a turn's applied decision began (its publication cut off), MR
// preparation's group (a check or the MR text turn); or the initial run whose first turn still waits
// at the queue's head (no checkpoint yet: the runner takes the turn). An interrupted delivery step is
// never replayed (servePickup marks it), nor a run a failed hook stopped (servePickup publishes its stop).
// Only under the operation lock.
export async function workflowReplay(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if ((job.state !== 'working' && job.state !== 'preparing_mr') || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return false;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  if (recovery !== undefined && recovery.checkpoint === undefined) {
    // The initial working run whose first turn waits at the queue's head (validateRecovery's rule).
    return true;
  }
  const checkpoint = recovery?.checkpoint;
  if (checkpoint === undefined || hookStopOf(checkpoint) !== undefined) {
    return false;
  }
  const workflow = recovery!.snapshot.payload.workflow;
  const cursor = checkpoint.position.stepId;
  const attempt = checkpoint.position.attempt;
  if (attempt === null || checkpoint.attempts[attempt]?.disposition === 'completed') {
    // A decision still to apply or whose next attempt was never begun (the gate or the runner cut
    // off): the runner's recovery applies it and begins that attempt; at a delivery step the commit alone (commitDue).
    return !isDeliveryStep(workflow, cursor) || (job.state === 'preparing_mr' && commitDue(workflow, checkpoint));
  }
  if (job.state === 'preparing_mr') {
    // A check or the MR text turn of MR preparation, the last review or the evidence check a gate was
    // completing, a check's Fix decision whose Fix turn was never sent; never a delivery step.
    return !isDeliveryStep(workflow, cursor);
  }
  // A turn that did not end, or a turn's decision (the review round) whose publication was cut off.
  return implementerStep(workflow, cursor) || phaseOf(workflow, cursor) === 'awaiting_review';
}

// Whether the job stands at a stop of MR preparation that a repeat may cure and whose Retry neither a
// command edge nor another route takes: a code of MR_RETRY_CODES (no guarded stop and no agent's hold is
// among them), but not a check that could not run (its command edge: e2e_unavailable, and
// tests_unavailable unless the workspace had no test command, where no run exists: isNoTestCommand).
export function atPreparationStop(job: Job): boolean {
  const code = job.state === 'needs_human' ? job.error?.code : undefined;
  return code !== undefined && MR_RETRY_CODES.includes(code) && code !== 'e2e_unavailable' && (code !== 'tests_unavailable' || isNoTestCommand(job.error!.message));
}

// The stop of a workflow job whose workspace has no test command (ADR 0006: the required tests check
// is unavailable, never met). Its message tells it from a run that could not happen, whatever a Retry
// cut before its state change has written since: the job keeps the stop until then.
const NO_TEST_COMMAND_FIRST_SENTENCE = 'The workspace has no test command, so the required tests check cannot be met on the workflow engine.';
export const NO_TEST_COMMAND = `${NO_TEST_COMMAND_FIRST_SENTENCE} Add a test_command to the workspace and run sf retry.`;

// Whether a stop's message is that one, by its first sentence: a job record may hold other advice after it.
export function isNoTestCommand(message: string): boolean {
  return message.startsWith(NO_TEST_COMMAND_FIRST_SENTENCE);
}

// That stop as a recovery publishes it, whose runner ended between the gate's settlement of the tests and the stop's
// publication: the decision's source is a join whose tests child ended at needs_human with no result bound,
// which only a workspace without the command leaves. Undefined at any other decision.
export function recoveredUntestedStop(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1 | undefined, source: string | null): { code: string; message: string } | undefined {
  const tests = source === null ? undefined : checkpoint?.joins?.[source]?.completions.find(({ result }) => stepHandler(workflow, result.stepId) === 'tests')?.result;
  return tests?.status === 'needs_human' && checkpoint!.attempts[tests.attempt]?.resultRef === undefined ? { code: 'tests_unavailable', message: NO_TEST_COMMAND } : undefined;
}

// A pickup of MR preparation (its group's attempt) whose tests child is still open in a workspace that has no test
// command any more: the preparation's replay would skip the run and never end the join, so the tests settle as
// Clean's gate settles them, and the job stops there; whether it did. The iteration's pass, when it has one, did not
// settle this child (it was measured before a part's move, say, or its proof was never bound), and the stop's Retry
// cannot tell: its record is removed first, so that the Retry runs the tests. A workspace that cannot be read is left
// to the replay. Only under the operation lock, in the runner.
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

// The handler of the step such a stop's Retry runs again once the preparation had begun, whatever step
// the position stands at; any other stop's runs the step at the position, and at a delivery step the
// commit, also for a hand-over that did not succeed: a commit begins from the job's base every time.
const RETRIED_STEP: Readonly<Record<string, string>> = { dashboard_screenshots_missing: 'dashboard_screenshots', last_review_failed: 'last_review' };

// Whether Clean's gate goes on from the position as it stands: Clean or the simplification pass active,
// the preparation an earlier command began (its destination) active, or a Guard Fix's entry (its decision
// staged or applied, workflow-guard-fix.ts), which the saved Fix finishes. The gate itself renews the
// children of that preparation that a cut left ended, or that the workspace's commands no longer ask for
// (WorkflowSteps' #reopened).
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

// The worktree of a Retry that commits again, before it leaves its stop. It passes no Clean, so what Clean does first is
// done here: the Retry is refused while the user's checkout holds the branch or the worktree is on another one
// (branch_in_checkout, before anything changes), and a rebase that a cut left in progress is aborted (the commit starts
// from the base), the branch checked again on what it leaves. A branch switched after this is the commit's own to find
// (delivery-effects.ts's commitAttempt). Under the workspace's Git lock.
async function readyToCommit(ports: WorkflowPorts, job: Job): Promise<void> {
  const workspace = await ports.settings.resolve?.(job.workspace);
  await ports.locks.gitLocked(job.workspace, async () => {
    const free = async (): Promise<void> => (workspace === undefined ? undefined : checkBranchFree(workspace.workCheckout, job.worktree, job.branch, job.ticket));
    await free();
    await ((await abortRebase(job.worktree!)) ? free() : undefined);
  });
}

// The position of a job at such a stop put back at the step its Retry runs again (agent-holds.ts's
// leaveHold; clean: Clean itself), its old attempt closed (one still active, a group's children first:
// the sessions charged once, then interrupted), a decision a cut left staged and the results from that
// step on dropped, in the flow's order. The pickup begins the new attempt; no pickup runs for Clean, so
// its attempt begins here, dated as the Clean before it: the simplification pass that ran under that one
// does not run again, and its result binds only when it started since Clean's attempt did (discoverResult).
// The position stays as it is where Clean's gate goes on from it (cleanGoesOn), and an active attempt when
// the stop names no step, or one the frozen workflow lacks. A message a cut left staged, never applied, is
// withdrawn first, as before any command (openContinuation). A cut in between leaves the stop, and the next
// Retry puts the position back again. Only under the operation lock.
export async function putPreparationBack(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, store: Recovery['store'], checkpoint: WorkflowCheckpointV1, clean: boolean): Promise<void> {
  const placed = place(workflow.flow);
  const { stepId, attempt } = checkpoint.position;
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
