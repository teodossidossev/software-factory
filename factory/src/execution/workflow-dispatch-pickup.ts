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
import type { LedgerEntry } from '../ledger.js';
import { abortRebase } from '../mr.js';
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
import { implementerStep, PICKUP_STATES, RECOVERY_INVALID, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { settleActive } from './workflow-sessions.js';
import { carryingDecisions, pickUpHeld, restoreDecisionHold } from './workflow-decisions.js';
import { publishHookStop } from './workflow-hook-holds.js';
import { interruptDelivery } from './workflow-pin.js';
import type { Admit } from './workflow-batch-admission.js';
import { conflictPickup, conflictRecorded } from './workflow-commit-conflict.js';
import { tryLock } from '../pid-lock.js';
import { lockPath } from '../runner.js';
import { pendingGuardFix } from './continuation-effects.js';
import { commitDue } from './workflow-last-review-triage.js';
import { guardedRetryAt } from './workflow-guarded-retry.js';

// The classic turn of a working job sent again, as Resume sends it: session resume, "Continue where
// you stopped." on the job's session; fresh, a new session with the turn's prompt (the job's rules
// and findings first; the first prompt at iteration 0). Nothing when a turn of the job runs in this
// process; else replace (the interrupted attempt replaced in the checkpoint) first. refused: the prompt
// no session has seen, since its sandbox refused the turn (agent-holds.ts's refusedPrompt): that very
// text goes again in either session. Only under the operation lock.
export type Resend = (job: Job, replace: () => Promise<void>, session: 'resume' | 'fresh', refused?: string) => Promise<void>;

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
  // The classic going on after a decision's settlement (TurnsPart.goOn), under the lock; admit: a batched Yes's admission, also at its replay (workflow-batch-admission.ts).
  goOn?: (job: Job, ledger: LedgerEntry[]) => Promise<unknown>;
  admit?: Admit;
  // An open continuation's classic handler run again (pickUpContinuations), outside the lock.
  replay?: ReplayContinuation;
  // A consumed decision's classic route run again: its native command, pinned, in its journal (resumeDecisions), outside the lock.
  replayClassic?: (job: Job, key: string, kind: 'accept' | 'simplify' | 'retry') => Promise<unknown>;
  // The last review's triage carried out (workflow-last-review-triage.ts): a selection's Fix from the stop (TurnsPart.fix) and a
  // dismissal's MR preparation resumed up to its commit (MrPart.replayPreparation), under the lock.
  triageFix?: (job: Job, content: string, byUser: boolean) => Promise<unknown>;
  resumePrecommit?: (job: Job) => Promise<unknown>;
}

// A held job whose checkpoint a cut left pinned without job.json's mirror (outside a command journal,
// whose replay writes it): the mirror written, its stop kept as it is, so the job's next command is
// the classic engine's; the job as it is now. A run not pinned, and recovery data that fails its
// checks (the stop's to report), change nothing. Only under the operation lock.
export async function repairHeldPin(ports: WorkflowPorts, job: Job): Promise<Job> {
  if (job.state !== 'needs_human' || job.workflow_superseded !== undefined) {
    return job;
  }
  const superseded = (await validateRecovery(ports, job).catch(() => undefined))?.checkpoint?.superseded;
  if (superseded === undefined) {
    return job;
  }
  const pinned: Job = { ...job, workflow_superseded: superseded };
  await ports.store.jobs.write(pinned);
  return pinned;
}

// The replay of a consumed decision's native command (resumeDecisions' route) with a guarded stop's
// Retry (guardedRetryAt) taken as the live dispatch takes it, whoever answered: the classic Retry,
// outside the journal, which so owns no mirror write: a pin a cut left on the checkpoint alone is
// mirrored first (repairHeldPin), or the Retry's own checks refuse the run. A Retry at an agent's hold
// or at a failed step of MR preparation runs that step again as the live dispatch takes it (heldStep:
// WorkflowSide.heldStep, native: the classic Retry too, undefined at any other stop), outside the
// journal too. Any other command goes by its route as it is, its journal replaying its own mirror write.
export function guardedReplay(ports: WorkflowPorts, route: ReplayAdapters['replayClassic'], classic: ReplayAdapters['replayClassic'], heldStep: (job: Job) => Promise<unknown> = async () => undefined): ReplayAdapters['replayClassic'] {
  return route === undefined || classic === undefined ? route : async (job, key, kind) => {
    const held = kind === 'retry' ? await heldStep(job) : undefined;
    if (held !== undefined && held !== 'native') {
      return held;
    }
    return held === 'native' || guardedRetryAt(job, { kind }) ? classic(await ports.locks.locked(() => repairHeldPin(ports, job)), key, kind) : route(job, key, kind);
  };
}

// The replay of a stock command's open continuation (pickUpContinuations') under the authority of the
// consumed decision that issued it, when one did: an arbiter's Accept, Skip, Simplify or Retry, or an
// opted-in Retry, runs through the workflow's own command edge, so a cut leaves both journals open.
// The decision counts as carried out meanwhile (carryingDecisions, as the live dispatch's #carryOut),
// so its own command is not refused; the command keeps its key, its saved choices and its pin, and
// the decision's journal is finalized after it (resumeDecisions finds the job past its stop).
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

// Whether a working job, as sf serve's pickup read it with no runner holding it, is a runner's by now:
// its journal still owes a Guard Fix's turn (pendingGuardFix: an open journal, for which the pickup
// starts the job's runner, which sends it), or, its run pinned, the runner started for that journal
// has sent it since: job.json is no longer as it was read, as the runner writes it before it sends
// the turn (resumeGuardFix). The launch's proof is read before the job, so a turn sent meanwhile is
// never missed. A runner that only settles a journal whose launch was proved before this pickup
// changes nothing of the job: its turn was cut off, and the classic recovery of one goes on. Records
// that stay unreadable over every probe (logged) leave the job to that recovery too: no runner could
// send the turn from them, and its stop shows the job needs the user.
async function runnersGuardFix(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if (job.state !== 'working' || (ports.settings.engine ?? jobEngine)(job) !== 'workflow') {
    return false;
  }
  if ((await pendingGuardFix(ports, job).catch((error: unknown) => void console.error(error))) !== undefined) {
    return true;
  }
  if (job.workflow_superseded === undefined) {
    return false;
  }
  const current = await ports.store.jobs.read(job.workspace, job.ticket);
  return current === undefined || current.created_at !== job.created_at || current.state !== job.state || current.iteration !== job.iteration || current.updated_at !== job.updated_at;
}

// sf serve's pickup of a workflow job at its start or catch-up (StartPart's recover and
// ensureResumable), before the classic handling: a job a live runner owns is left alone, and so is a
// classic one; one whose rebase conflict record at Commit is left behind stops at once, in any state
// (src/execution/workflow-commit-conflict.ts's conflictPickup); a paused or parked one (validated on Resume or the reset) and one not running; a
// running one whose recovery data is invalid stops (undefined: handled). Otherwise the job the
// classic handling goes on with, since the classic parts run the steps: a valid job's mirror of its
// checkpoint's superseded that a crash lost is repaired; a failed hook's durable stop is published
// (a hold staged with it, or the native hook_failed) before anything else is replayed; a commit's or a
// hand-over's attempt that was cut off is marked interrupted before its classic recovery
// (mr_serve_restarted, the hand-over's repair); a working job whose turn died needs the user
// (serve_restarted); a job awaiting review gets a runner, which recovers the workflow when it takes
// the lock, under startRunners false at the catch-up. First, a Guard Fix's turn its journal owes is
// the runner's alone (runnersGuardFix: handled), and a held job's lost pin mirror is written
// (repairHeldPin). Only under the operation lock.
export async function servePickup(ports: WorkflowPorts, job: Job, owned: boolean): Promise<Job | undefined> {
  if (!owned && (await runnersGuardFix(ports, job))) {
    return undefined;
  }
  if (owned || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return job;
  }
  // A rebase conflict's rollback record at Commit left behind: the recovery stop, record and worktree kept, before any pin or replay.
  const conflict = await servedConflict(ports, job);
  if (conflict !== 'none') {
    return conflict === 'stopped' ? undefined : job;
  }
  if (job.handover !== undefined && job.handover.step !== null) {
    return interruptDelivery(ports, job);
  }
  if (job.state === 'needs_human') {
    return pickUpHeld(ports, await repairHeldPin(ports, job));
  }
  if (!PICKUP_STATES.includes(job.state)) {
    return job;
  }
  let checkpoint: WorkflowCheckpointV1 | undefined;
  try {
    ({ checkpoint } = await validateRecovery(ports, job));
  } catch (error) {
    if (!(error instanceof FactoryError) || error.code !== RECOVERY_INVALID) {
      throw error;
    }
    await stopInvalidRecovery(ports, job);
    return undefined;
  }
  if (checkpoint?.superseded !== undefined) {
    const mirrored: Job = { ...job, workflow_superseded: checkpoint.superseded };
    if (job.workflow_superseded === undefined) {
      await ports.store.jobs.write(mirrored);
    }
    return mirrored;
  }
  if (checkpoint !== undefined && hookStopOf(checkpoint) !== undefined) { // a failed hook holds the run before any hold, classic stop or pin
    return publishHookStop(ports, job);
  }
  if (checkpoint !== undefined && (await restoreDecisionHold(ports, job, checkpoint, false))) { // a staged request holds before any classic stop or pin
    return (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  }
  // An interrupted delivery step (commit, hand-over, push) is never replayed: its attempt is marked, and the
  // classic stop follows; an interrupted check or MR text turn is its runner's to replay (workflowReplay).
  const cursor = checkpoint?.position.stepId;
  const workflow = (await readVerifiedSnapshot(ports.store.jobs.dir(job.workspace, job.ticket)))?.payload.workflow;
  return job.state === 'preparing_mr' && cursor !== undefined && workflow !== undefined && isDeliveryStep(workflow, cursor) ? interruptDelivery(ports, job) : job;
}

// sf serve's side of conflictPickup: a job whose folder holds a conflict record is stopped as the owner of its runner lock
// (the checkpoint is the runner's), the job read again under it (still the same run); a lock a live runner holds leaves
// the job to that runner's own pickup (owned). none: no record.
async function servedConflict(ports: WorkflowPorts, job: Job): Promise<'none' | 'stopped' | 'owned'> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  if (!(await conflictRecorded(dir))) {
    return 'none';
  }
  const taken = await tryLock(lockPath(dir));
  if ('owner' in taken) {
    return 'owned';
  }
  try {
    const current = await ports.store.jobs.read(job.workspace, job.ticket);
    return current !== undefined && current.created_at === job.created_at && (await conflictPickup(ports, current)) ? 'stopped' : 'none';
  } finally {
    await taken.held.release();
  }
}

// Whether sf serve hands a working or preparing_mr job with no runner to a runner that replays it,
// instead of the classic serve_restarted or mr_serve_restarted: a workflow run, not pinned, whose
// recovery data is valid and whose cursor's attempt did not complete: an Implementer step (implement
// or fix), the review round a turn's applied decision began (its publication cut off), MR
// preparation's group (a check or the MR text turn); or the initial run whose first turn still waits
// at the queue's head (no checkpoint yet: the runner takes the turn). An interrupted delivery step is
// never replayed (servePickup marks it), nor a run a failed hook stopped (servePickup publishes its stop).
// Only under the operation lock.
export async function workflowReplay(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if ((job.state !== 'working' && job.state !== 'preparing_mr') || job.workflow_superseded !== undefined || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return false;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  if (recovery !== undefined && recovery.checkpoint === undefined) {
    // The initial working run whose first turn waits at the queue's head (validateRecovery's rule).
    return true;
  }
  const checkpoint = recovery?.checkpoint;
  if (checkpoint === undefined || checkpoint.superseded !== undefined || hookStopOf(checkpoint) !== undefined) {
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

// The runner's pickup of a run pinned for its Guard Fix whose native command's journal still owes the
// Fix's turn (pendingGuardFix: the Fix written and working published, its turn never queued), after
// the journals were reconciled: job.json's mirror of the checkpoint's pin written when a cut lost it,
// then the classic turn sent once (resend) in a new session, since the pin released the old one's
// scratch and it never heard of the Fix: its prompt carries the saved Fix. It is keyed with the
// continuation, whose journal then finalizes on the launch's proof. Whether a turn was owed. Under
// the operation lock, which it takes; only in the runner.
export function resumeGuardFix(ports: WorkflowPorts, scope: { workspace: string; ticket: string }, resend: Resend | undefined): Promise<boolean> {
  return ports.locks.locked(async () => {
    const job = await ports.store.jobs.read(scope.workspace, scope.ticket);
    const pending = job === undefined || resend === undefined ? undefined : await pendingGuardFix(ports, job).catch((error: unknown) => void console.error(error));
    if (pending === undefined) {
      return false;
    }
    const pinned: Job = { ...job!, workflow_superseded: job!.workflow_superseded ?? pending.superseded, session_id: null, updated_at: now() };
    // Written before the turn is sent, its time new (sf serve's pickup tells by it that this runner has
    // the turn: runnersGuardFix), only once the resend found no turn running here. The prompt's copy alone shows the Fix
    // as left out, so the new session's prompt carries its saved text whole (pendingFixBlock).
    const told: Job = { ...pinned, last_applied_fix: { n: pinned.iteration, visibility: 'omitted' } };
    await resend!(told, () => ports.store.jobs.write(pinned), 'fresh');
    return true;
  });
}

// Whether the job stands at a stop of MR preparation that a repeat may cure and whose Retry neither a
// command edge nor another route takes: a code of MR_RETRY_CODES (no guarded stop and no agent's hold is
// among them), but not a check that could not run (its command edge: e2e_unavailable, and
// tests_unavailable unless the workspace had no test command, where no run exists: NO_TEST_COMMAND).
export function atPreparationStop(job: Job): boolean {
  const code = job.state === 'needs_human' ? job.error?.code : undefined;
  return code !== undefined && MR_RETRY_CODES.includes(code) && code !== 'e2e_unavailable' && (code !== 'tests_unavailable' || job.error!.message === NO_TEST_COMMAND);
}

// The stop of a workflow job whose workspace has no test command (ADR 0006: the required tests check
// is unavailable, never met). Its message tells it from a run that could not happen, whatever a Retry
// cut before its state change has written since: the job keeps the stop until then.
export const NO_TEST_COMMAND = 'The workspace has no test command, so the required tests check cannot be met on the workflow engine. Add a test_command to the workspace and run sf retry, or roll the workspace back to classic.';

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
