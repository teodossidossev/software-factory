// The holds a guarded workflow agent session ends with in place of a result
// (src/execution/workflow-agent-launch.ts's AgentHold), seen by every step that runs an agent before
// anything reads the session's end as a result: before the review round's outcome, a Fix section, a
// retry of the last review, the Simplify offer or its skip, the MR text's validation and the commit.
// A hold earns no credit and counts as no failure: no review.json, gate.json, simplify.json or
// last-review.json, no review_failed event, no tokens charged.
//
// - sandbox_unavailable: the launch refused before its provider started. Its refusal is checked
//   against the job as it is now (the run: workspace, ticket, created_at; the verified snapshot's
//   digest; the checkpoint's cursor: its step and attempt, an active child of its join (a parallel
//   round's refusing reviewer), or the prelaunch position's iterations; the step's frozen executor):
//   a refusal of another attempt, run or snapshot is stale and dropped. The request's origin is the
//   refusal's own step and attempt.
//   A current one is recorded (agent-refusals/<launch ID>.json: those fields, its reason and time,
//   no path and no diagnostic) and its SHA-256 is the evidence of the infrastructure_error request
//   decisionRequestFor stages (Retry and Stop, as the binding offers them; stop_message
//   WORKFLOW_SANDBOX_STOP and the reason's words). Without a binding, or on a run whose recovery data
//   proves nothing (a classic or pinned run, a checkpoint that fails its checks), the native
//   sandbox_unavailable stop with the same message. A current mount_unsafe or startup_failed refusal of
//   an Implement or Fix launch that mounts a design claim's prototype (its hold's prototype) is the native
//   stop with the hold's own message ("The workflow agent sandbox could not start (<reason>)."): Go on and
//   Abort, no request. Its other refusals take the path above. So is any current refusal of an Implement
//   or Fix launch whose recovery read a snapshot its checkpoint is not bound to, or failed while the checkpoint
//   alone still named the run (its hold's unbound): its context names the checkpoint's snapshot, cursor and
//   iterations, and its handler, read from another file or none, is not checked.
// - workflow_auth_refresh_required: the provider's login failed. The native stop, with no decision
//   request, decided before the usage limit's and the expired login's parking.
// - skill_unavailable: a pin-bearing launch's pinned skill is missing or corrupt
//   (src/execution/workflow-skill-launch.ts), before its provider started. The native stop, with no
//   decision request; it is no held step (atHeldStep): Restart with the current selection or Abort.
//
// Go on and Retry (sf retry at the native stop, the user's answer to a sandbox refusal's request) run
// the held step again: the phase the stop was published from (the state change's from in events.jsonl,
// heldFrom) tells which. On a run of the workflow engine the job goes back to that phase (heldPhase) and
// the runner's own pickup goes on with the step, the run on its frozen workflow
// (src/execution/workflow-dispatch-recovery.ts's heldStep): no command edge, no continuation, no pin. A
// turn its sandbox refused never reached the agent: the same prompt goes again (refusedPrompt). A user's
// message whose turn a hold ended waits there for one of these commands (awaitsHeldStep). A held Design
// review keeps its own route (src/execution/workflow-design-proof.ts). On the classic engine a review
// round runs its reviewers again (rerunHeldRound), MR preparation is prepared again (heldPreparation),
// and an Implementer turn takes the words Go on as its message. A Retry at a failed step of MR
// preparation, no hold, takes the same way on the workflow engine (leaveHold, retryPreparation).
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { FactoryError } from '../errors.js';
import type { DecisionNote } from '../decision-records.js';
import { type Job, type JobState, type JobStore, now } from '../jobs.js';
import { owedSays, retireSay, type RunnerRequest } from '../runner.js';
import { recordSay } from '../user-actions.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { atOriginalStop } from './continuation-effects.js';
import { retryReady } from './mr-guards.js';
import { canonical, readVerifiedSnapshot } from '../workflow-snapshot.js';
import { readOwnEvidence } from '../decision-settings.js';
import type { WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { refuseOverBudget } from './workflow-budget.js';
import { refuseLostSay } from './workflow-command.js';
import { type ClassicPair, type Phase, phaseOf } from './workflow-dispatch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { atPreparationStop, putPreparationBack } from './workflow-dispatch-pickup.js';
import { RECOVERY_INVALID, type Recovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { DECISION_REQUESTED, decisionRequestFor } from './workflow-decisions.js';
import { SKILL_HELD_REFUSAL, SKILL_UNAVAILABLE, SKILL_UNAVAILABLE_MESSAGE } from './workflow-skill-launch.js';
import {
  AGENT_ROLES, type AgentHold, type AgentRole, AUTH_REFRESH_INSTRUCTION, launchCurrent, SANDBOX_UNAVAILABLE, type SandboxRefusal, type SandboxRefusalReason, VENDOR_OF, WORKFLOW_AUTH_REFRESH_REQUIRED,
  WORKFLOW_SANDBOX_STOP,
} from './workflow-agent-launch.js';

import { HOOK_FAILED } from '../workflow-hook-checkpoint.js';
import { hookStopError } from './workflow-hook-holds.js';
import { HOOK_HELD } from './workflow-hooks.js';
import { REVIEW_ROUND_CHILDREN, REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { atGuardedStop, guardedHold } from './workflow-guarded-decisions.js';
import { rerunRound } from './workflow-dispatch-hooks.js';
import { refuseHeldHook } from './workflow-guarded-retry.js';

export { WORKFLOW_SANDBOX_STOP };

// Where the refusal records are kept, in the job's folder.
export const REFUSALS_DIR = 'agent-refusals';
const LAUNCH_ID = /^[0-9a-f]{32}$/;

// The words of each reason in a stop's message: what failed, never a path or a diagnostic.
export const REASON_WORDS: Readonly<Record<SandboxRefusalReason, string>> = {
  sandbox_disabled: 'the sandbox is turned off on this machine',
  unsupported_host: 'this host cannot run it (Linux only)',
  bwrap_missing: 'bubblewrap (bwrap) is not installed',
  seccomp_missing: 'its socket filter does not support this machine',
  scratch_unsafe: 'its private scratch folder is not safe',
  mount_unsafe: 'a protected or required path is missing or unsafe',
  startup_failed: 'it did not confirm its mounts before the agent started',
};

// The message of a sandbox refusal's stop and of its request's stop_message.
export const sandboxStopMessage = (reason: SandboxRefusalReason): string => `${WORKFLOW_SANDBOX_STOP}: ${REASON_WORDS[reason]}.`;

// Whether a stop is a workflow agent's sandbox refusal (its native stop, or its request's restored code).
export const workflowSandboxStop = (error: { code: string; message: string } | undefined): boolean => error?.code === SANDBOX_UNAVAILABLE && error.message.startsWith(WORKFLOW_SANDBOX_STOP);

// The hold that ends a review round before its outcome (src/execution/reviews.ts's #round): a
// reviewer's hold, the Claude review's first, whatever its sibling ended with: the sibling's findings
// make no Fix and earn no credit.
export const roundHold = (ends: { claude?: { hold?: AgentHold | undefined } | undefined; gate?: { hold?: AgentHold | undefined } | undefined }): AgentHold | undefined => ends.claude?.hold ?? ends.gate?.hold;

// The hold of a session's end: only on a failure that carries one.
export function holdOf(outcome: { ok: boolean; hold?: AgentHold | undefined }): AgentHold | undefined {
  return outcome.ok ? undefined : outcome.hold;
}

// The error a hold publishes: the login's native stop, a pinned skill's (skill_unavailable, its own
// native stop: Restart or Abort), a hook's (below), or the sandbox refusal's (sandboxHold); undefined
// for a sandbox refusal that is stale: its end is dropped.
export async function heldError(ports: WorkflowPorts, job: Job, hold: AgentHold): Promise<ClassicPair | undefined> {
  if (hold.code === WORKFLOW_AUTH_REFRESH_REQUIRED) {
    return { code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION };
  }
  if (hold.code === SKILL_UNAVAILABLE) {
    return { code: SKILL_UNAVAILABLE, message: SKILL_UNAVAILABLE_MESSAGE };
  }
  // A failed before or during hook: the run's durable stop (workflow-hook-holds.ts); its sandbox's
  // typed stop: the step's guarded hold, as a command's (its request, or the native stop).
  if (hold.code === HOOK_HELD) {
    return guardedHold(ports, job, hold.held.stop, hold.held.refusal);
  }
  return hold.code === HOOK_FAILED ? hookStopError(ports, job, hold.usage) : sandboxHold(ports, job, hold);
}

// Whether the job stopped at a pinned skill that is missing or corrupt: only Restart and Abort go
// on from there; every routed command is refused before dispatch (skillHeldRefusal).
export const skillHeld = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === SKILL_UNAVAILABLE;
export const skillHeldRefusal = (): FactoryError => new FactoryError('invalid_state', SKILL_HELD_REFUSAL);

// Where a hold is published: the step's action (publish: an Implementer turn, verdict: a review round,
// mr_turn_end: MR preparation) and the decision row's note.
export interface HoldSite {
  action: 'publish' | 'verdict' | 'mr_turn_end';
  note?: DecisionNote | undefined;
}

// Publishes a hold at a step's end (the file's header): needs_human with heldError's pair; true when
// the hold was the step's end (published, or stale and dropped), false when the outcome carries none.
// Never through the workflow's gate: a hold ends its step before any result (none is bound), as the
// prelaunch gate_budget hold does (src/execution/reviews.ts) and as a staged request is published
// (the gate holds every step while one is pending); the step's attempt stays the checkpoint's cursor,
// which a refusal record names and the held step's Go on or Retry runs again.
export async function publishHold(ports: WorkflowPorts, job: Job, outcome: { ok: boolean; hold?: AgentHold | undefined }, site: HoldSite): Promise<boolean> {
  const hold = holdOf(outcome);
  if (hold === undefined) {
    return false;
  }
  const error = await heldError(ports, job, hold);
  if (error !== undefined) {
    // from: working (publish), awaiting_review (verdict), preparing_mr (mr_turn_end)
    await ports.store.transition(job, 'needs_human', site.action, error, undefined, site.note);
  }
  return true;
}

// The stop of a sandbox refusal (the file's header): the decision_requested pair of its staged
// request, the native pair, or undefined for a stale refusal. Only under the operation lock.
export async function sandboxHold(ports: WorkflowPorts, job: Job, hold: Extract<AgentHold, { code: typeof SANDBOX_UNAVAILABLE }>): Promise<ClassicPair | undefined> {
  const { refusal } = hold;
  // A prototype launch's refusal, or an unbound launch's, keeps its own message (The workflow agent sandbox could not start (<reason>).): the native stop.
  const own = hold.prototype === true || hold.unbound === true;
  const native: ClassicPair = { code: SANDBOX_UNAVAILABLE, message: own ? hold.message : sandboxStopMessage(refusal.reason) };
  const run = refusal.context;
  if (run.workspace !== job.workspace || run.ticket !== job.ticket || run.created_at !== job.created_at) {
    return undefined;
  }
  let recovery;
  try {
    recovery = await validateRecovery(ports, job);
  } catch (error) {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return native;
    }
    throw error;
  }
  const { snapshot, checkpoint } = recovery;
  if (checkpoint === undefined || checkpoint.superseded !== undefined || job.workflow_superseded !== undefined) {
    return native;
  }
  // The cursor's own attempt, or an active child of its join (a parallel round's refusing reviewer: launchPosition).
  // An unbound launch's handler came from the snapshot its checkpoint is not bound to: its run, snapshot, step, attempt and
  // iterations are still checked (a stale attempt's refusal is dropped), its handler is not.
  const current = run.snapshot_digest === snapshot.digest && launchCurrent(checkpoint, run)
    && (run.attempt !== null || run.iterations === checkpoint.counters.iterations) && (hold.unbound === true || (stepHandler(snapshot.payload.workflow, run.step_id) ?? '') === run.executor.handler)
    && (AGENT_ROLES as readonly string[]).includes(run.role) && run.executor.vendor === VENDOR_OF[run.role];
  if (!current || !LAUNCH_ID.test(refusal.launch_id)) {
    return undefined;
  }
  if (own) {
    return native; // Go on and Abort, no decision request
  }
  const proof = await recordSandboxRefusal(ports.store.jobs.dir(job.workspace, job.ticket), refusal);
  const decision: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: { stepId: '', attempt: null, iterations: 0, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: '', reason: { code: 'result_needs_human' } };
  // The request's origin is the refusal's own step and attempt (a child of a parallel round included).
  const origin = { step_id: run.step_id, attempt: run.attempt, iterations: checkpoint.counters.iterations };
  const given = { category: 'infrastructure_error' as const, allowed: ['retry', 'stop'], cause: { kind: 'infrastructure' as const, code: 'sandbox_unavailable' as const, reason: refusal.reason }, extra: [proof], origin };
  return (await decisionRequestFor(ports, job, decision, native, given)) ?? native;
}

// Whether a request's sandbox refusal is proved by its own record: for a sandbox_unavailable cause,
// exactly one refusal record among its evidence, read back with its SHA-256 (no link, one link), naming
// the request's run, snapshot, position (step, attempt, iterations) and reason. Any other cause: true
// (its proof is the evidence's own, evidenceIntact). Arbiter admission and settlement both ask it.
export async function refusalProved(jobDir: string, request: WorkflowDecisionRequestV1): Promise<boolean> {
  const { cause } = request;
  if (cause.kind !== 'infrastructure' || cause.code !== SANDBOX_UNAVAILABLE) {
    return true;
  }
  const records = request.evidence.filter((item) => item.path.startsWith(`${REFUSALS_DIR}/`));
  const item = records.length === 1 ? records[0]! : undefined;
  const launchId = item === undefined ? undefined : /^agent-refusals\/([0-9a-f]{32})\.json$/.exec(item.path)?.[1];
  const read = launchId === undefined ? undefined : await readOwnEvidence(join(jobDir, item!.path)).catch(() => undefined);
  if (read === undefined || read.sha256 !== item!.sha256) {
    return false;
  }
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(read.bytes.toString('utf8')) as Record<string, unknown>;
  } catch { // a record that does not parse proves nothing
    return false;
  }
  // The frozen step's executor: the record's handler is the step's, its vendor its role's, and the
  // snapshot is the request's (verified).
  const snapshot = await readVerifiedSnapshot(jobDir).catch(() => undefined);
  const executor = record.executor as { handler?: unknown; vendor?: unknown } | undefined;
  const role = record.role as AgentRole;
  const frozen = snapshot !== undefined && snapshot.digest === request.snapshot_digest && (AGENT_ROLES as readonly unknown[]).includes(role)
    && executor?.handler === (stepHandler(snapshot.payload.workflow, request.origin.step_id) ?? '') && executor.vendor === VENDOR_OF[role];
  const { origin } = request;
  return frozen && record.schema_version === 1 && record.launch_id === launchId && record.workspace === request.workspace && record.ticket === request.ticket && record.created_at === request.created_at
    && record.snapshot_digest === request.snapshot_digest && record.step_id === origin.step_id && record.attempt === origin.attempt && record.iterations === origin.iterations && record.reason === cause.reason;
}

// The refusal record of a launch, written once (atomically, no symbolic link on the way) in the job's
// folder: its job-relative path and the SHA-256 of its bytes. The same refusal writes the same bytes.
export async function recordSandboxRefusal(jobDir: string, refusal: SandboxRefusal): Promise<{ path: string; sha256: string }> {
  if (!LAUNCH_ID.test(refusal.launch_id)) {
    throw new FactoryError('invalid_input', 'A refusal record needs its launch ID.');
  }
  const dir = join(jobDir, REFUSALS_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new FactoryError('job_invalid', 'The refusal records folder is not a plain folder.');
  }
  const { context } = refusal;
  const record = {
    schema_version: 1, workspace: context.workspace, ticket: context.ticket, created_at: context.created_at, snapshot_digest: context.snapshot_digest,
    step_id: context.step_id, attempt: context.attempt, iterations: context.iterations, executor: context.executor, role: context.role,
    reason: refusal.reason, launch_id: refusal.launch_id, refused_at: refusal.refused_at,
  };
  const bytes = Buffer.from(`${canonical(record)}\n`);
  await writeFileAtomic(join(dir, `${refusal.launch_id}.json`), bytes);
  // The SHA-256 of the bytes, as readOwnEvidence measures them when the request is checked.
  return { path: `${REFUSALS_DIR}/${refusal.launch_id}.json`, sha256: createHash('sha256').update(bytes).digest('hex') };
}

// Whether the job stopped at a hold whose Go on (or Retry) runs the held step again: the login hold,
// or a workflow agent's native sandbox refusal.
export const atHeldStep = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && (job.error?.code === WORKFLOW_AUTH_REFRESH_REQUIRED || workflowSandboxStop(job.error));

// The message Tell it to go on sends (the dashboard's goon, sf say "Go on.").
export const GO_ON_MESSAGE = 'Go on.';

// The two commands that run the step of a workflow run's hold again (atHeldStep). requestId: Go on's own
// queued request, retired as the command is taken: no turn is owed its words.
export type HeldCommand = { kind: 'retry' } | { kind: 'go_on'; requestId: string };

// The hold's command a runner request is, its queue ID given (a Go on that never was on the queue has none
// to retire); undefined for any other request.
export function heldCommand(request: RunnerRequest, id = ''): HeldCommand | undefined {
  if (request.kind === 'say' && request.message.trim() === GO_ON_MESSAGE) {
    return { kind: 'go_on', requestId: id };
  }
  return request.kind === 'retry' ? { kind: 'retry' } : undefined;
}

// Whether a request runs a hold's step again: Go on, sf retry, or the user's answer whose offer is a Retry.
export function runsHeldStep(request: RunnerRequest, checkpoint: WorkflowCheckpointV1): boolean {
  if (request.kind === 'resolve_decision') {
    return checkpoint.decision_requests?.[request.request]?.request.offers.find((offer) => offer.action === request.action)?.handler === 'retry';
  }
  return heldCommand(request) !== undefined;
}

export const HELD_PHASE_UNKNOWN = 'The stopped step cannot be read from the job\'s log. Restart or Abort the job.';

// The phase the step of the job's hold runs again in (heldFrom); refused (invalid_state) when the log
// names none. cursor: the phase of the step the run stands at on its frozen workflow (phaseOf), which a
// hold never leaves. A logged phase that is another is an earlier hold's of the same code, this one's
// own change lost to a cut.
export async function heldPhase(jobs: Pick<JobStore, 'eventsPath'>, job: Job, cursor: Phase | undefined): Promise<Phase> {
  if (cursor === undefined || (await heldFrom(jobs, job)) !== cursor) {
    throw new FactoryError('invalid_state', HELD_PHASE_UNKNOWN);
  }
  return cursor;
}

// Whether the message of an open continuation waits at an agent's hold for Go on or a Retry: the job
// stands at the hold (its native stop, or its request's) and that is the end of the message's turn, not
// the stop the message answered. A request's stop takes no message, so it is never the one answered;
// at a native one, a journal that proves the message's change to working proves it left the stop it
// answered, though the hold may have the same code (atOriginalStop compares the codes alone).
export function awaitsHeldStep(job: Job, checkpoint: WorkflowCheckpointV1, key: string): boolean {
  const record = checkpoint.continuations?.[key];
  if (record?.action !== 'say') {
    return false;
  }
  if (job.state === 'needs_human' && job.error?.code === DECISION_REQUESTED && job.error.message.startsWith(WORKFLOW_SANDBOX_STOP)) {
    return true;
  }
  const left = record.intent?.effects.some((effect) => effect.kind === 'job_write' && effect.selector.startsWith('transition/working/') && effect.done) === true;
  return atHeldStep(job) && (left || !atOriginalStop(job, checkpoint, record, key));
}

// Whether the message of an open continuation is kept held (owed) in a reconcile, since its turn ended at the agent's hold the job
// stands at (awaitsHeldStep): in the runner's pickup (recovering), because a turn that starts there loses its result, and before Go
// on or a Retry (request), whose own pickup (WorkflowRecovery.heldStep) sends the message once. False, nothing kept, before any
// other command and on a pinned run.
export function keptAtHold(job: Job, checkpoint: WorkflowCheckpointV1, key: string, recovering: boolean, request: RunnerRequest | undefined): boolean {
  const message = checkpoint.continuations?.[key]?.input?.request_id;
  const pinned = job.workflow_superseded !== undefined || checkpoint.superseded !== undefined;
  if (pinned || message === undefined || !awaitsHeldStep(job, checkpoint, key) || !(recovering || (request !== undefined && runsHeldStep(request, checkpoint)))) {
    return false;
  }
  owedSays.add(message);
  return true;
}

// The state change of WorkflowRecovery.heldStep, under the lock it is asked in. job: the runner's job as job.json holds it now;
// given: the job the command was judged on; guard: the classic request's state checks. Its refusals come first and change nothing:
// a Retry's own checks, the frozen budget, a phase the log does not name (or an earlier hold's), a turn whose message is lost. Then
// the change is made, with who decided it. Go on's request is retired first and its action recorded as the user's Say with the time
// the change then gets: a cut after the change never leaves it without its action, and one before it leaves the stop, for the next
// Go on. A Retry at a failed step of MR preparation (atPreparationStop) is retryPreparation's.
export async function leaveHold(ports: WorkflowPorts, job: Job | undefined, given: Job, command: HeldCommand, guard: (job: Job, request: { kind: 'retry' }) => void): Promise<Job | 'native' | undefined> {
  const held = job !== undefined && atHeldStep(job);
  if (job === undefined || job.created_at !== given.created_at || !(held || command.kind === 'retry')) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (error instanceof FactoryError && error.code === RECOVERY_INVALID ? undefined : Promise.reject(error)));
  if (recovery?.checkpoint === undefined || recovery.checkpoint.superseded !== undefined) {
    return undefined;
  }
  if (!held) {
    return atPreparationStop(job) ? retryPreparation(ports, job, recovery, recovery.checkpoint, guard) : undefined;
  }
  const { jobs } = ports.store;
  const dir = jobs.dir(job.workspace, job.ticket);
  guard(job, { kind: 'retry' });
  await refuseOverBudget(jobs, job, recovery.snapshot, recovery.checkpoint);
  const phase = await heldPhase(jobs, job, phaseOf(recovery.snapshot.payload.workflow, recovery.checkpoint.position.stepId));
  await (phase === 'working' ? refuseLostSay(dir, recovery.checkpoint) : undefined);
  if (command.kind === 'retry') {
    return toPhase(ports, job, phase, { command: 'retry', actor: 'unknown' });
  }
  await retireSay(dir, command.requestId);
  const at = now();
  await recordSay(jobs, job.workspace, job.ticket, job.iteration, at, job);
  return toPhase(ports, job, phase, { command: 'say', actor: 'user' }, at);
}

// leaveHold's Retry at a failed step of MR preparation, its refusals first and with nothing changed: the
// Retry's own checks, the frozen budget, a phase the log does not name. A stop published once the
// preparation had begun (from preparing_mr) goes on at the step that failed: the position put back, then
// the state change, and the pickup begins the step. Any other (one of a part's move from
// ready_for_human_review among them) is Clean's refusal, and the classic handler
// runs Clean again (native) from the position as it stands. So it does at tests_unavailable without a test
// command, whatever the phase, but Clean has passed there: the position is put back at it first, as after
// a Retry cut once Clean had passed.
async function retryPreparation(ports: WorkflowPorts, job: Job, { snapshot, store }: Recovery, checkpoint: WorkflowCheckpointV1, guard: (job: Job, request: { kind: 'retry' }) => void): Promise<Job | 'native'> {
  const { jobs } = ports.store;
  guard(job, { kind: 'retry' });
  await retryReady(jobs, job);
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  const from = await heldFrom(jobs, job);
  if (from !== 'awaiting_review' && from !== 'needs_human' && from !== 'preparing_mr' && from !== 'ready_for_human_review') {
    throw new FactoryError('invalid_state', HELD_PHASE_UNKNOWN);
  }
  const clean = from !== 'preparing_mr' || job.error!.code === 'tests_unavailable'; // atPreparationStop takes the latter only without a test command
  await putPreparationBack(ports, job, snapshot.payload.workflow, store, checkpoint, clean);
  return clean ? 'native' : toPhase(ports, job, 'preparing_mr', { command: 'retry', actor: 'unknown' });
}

// The job from its hold back to the phase of the step that runs again (at: the change's time, when it is recorded already).
function toPhase(ports: WorkflowPorts, job: Job, phase: Phase, by: NonNullable<DecisionNote['by']>, at?: string): Promise<Job> {
  switch (phase) {
    case 'working':
      // from: needs_human (atHeldStep)
      return ports.store.transition(job, 'working', 'say', undefined, undefined, { by }, at);
    case 'awaiting_review':
      // from: needs_human (atHeldStep)
      return ports.store.transition(job, 'awaiting_review', 'review_retry', undefined, undefined, { by }, at);
    case 'preparing_mr':
      // from: needs_human (atHeldStep, atPreparationStop)
      return ports.store.transition(job, 'preparing_mr', 'prepare_mr', undefined, undefined, { by }, at);
  }
}

// The prompt of a turn its sandbox refused, which no session has seen: the last prompt of the job's
// log, when it is of the iteration that turn makes and the turn's hold (the change from working into
// needs_human with the sandbox's words) comes after it. Undefined in every other case: a session has
// seen the prompt, or another turn's prompt came since. A log that cannot be read throws.
export async function refusedPrompt(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<string | undefined> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return '';
  });
  let refused = false;
  for (const line of text.split('\n').reverse()) {
    try {
      const { prompt, iteration, state } = JSON.parse(line) as { prompt?: unknown; iteration?: unknown; state?: { from?: unknown; to?: unknown; error?: { message?: unknown } } };
      refused ||= state?.from === 'working' && state.to === 'needs_human' && typeof state.error?.message === 'string' && state.error.message.startsWith(WORKFLOW_SANDBOX_STOP);
      if (typeof prompt === 'string') {
        return refused && iteration === job.iteration + 1 ? prompt : undefined;
      }
    } catch { // a torn line is neither a prompt nor a state change: the search goes on
      continue;
    }
  }
  return undefined;
}

// Whether a message is Go on at a hold whose held step was a review round (heldFrom: awaiting_review):
// a reviewer's own hold (atHeldStep), or a reviewer's after hook's guarded stop (atGuardedStop: its
// sandbox, or a protected path changed) while the run is at that round (reviewerHookHold). Any other
// guarded stop published from awaiting_review (Clean's) is not: it keeps its own route.
export async function heldRoundGoOn(ports: WorkflowPorts, job: Job, message: string): Promise<boolean> {
  if (message.trim() !== GO_ON_MESSAGE || !(atHeldStep(job) || atGuardedStop(job)) || job.worktree === null || (await heldFrom(ports.store.jobs, job)) !== 'awaiting_review') {
    return false;
  }
  return atHeldStep(job) || reviewerHookHold(ports, job);
}

// Whether a guarded stop is a review round's after hook's: the verified checkpoint's cursor at the
// review round's group, its join with a reviewer's active attempt (rerunRound began them anew at the
// hold). Recovery data that does not verify proves none.
async function reviewerHookHold(ports: WorkflowPorts, job: Job): Promise<boolean> {
  const checkpoint = await validateRecovery(ports, job).then((recovery) => recovery.checkpoint, () => undefined);
  const group = checkpoint?.position.attempt;
  const join = checkpoint === undefined || group === null || group === undefined || checkpoint.position.stepId !== REVIEW_ROUND_GROUP ? undefined : checkpoint.joins?.[group];
  return join !== undefined && REVIEW_ROUND_CHILDREN.some((id) => checkpoint!.attempts[join.childAttempts[id] ?? '']?.disposition === 'active');
}

// Go on at a hold whose held step was a review round (heldRoundGoOn): the round runs again, its review
// record of the iteration removed first as sf review's retry does; at an after hook's guarded stop the
// gate's record too, since every reviewer then reviews anew (its attempt begun anew: workflow-dispatch-hooks.ts's
// rerunRound); undefined for any other job or message (the Implementer's turn takes it). Only under the job's lock.
// At the after hook's stop the round's rerun first finishes what the hold began (rerunRound since the
// hold's time, heldAt: a stop between the hold and its last write left reviewers on attempts begun
// before it, whose results the rerun must not bind to), before the records rerunRound reads the usage
// of are removed. Any other message, and Go on at any other hold, is refused at an after hook's hold
// of a step that cannot run again (workflow-guarded-retry.ts's refuseHeldHook), before any change.
export async function rerunHeldRound(ports: WorkflowPorts, startReview: (job: Job) => Promise<void>, job: Job, message: string): Promise<{ state: JobState; queued: boolean } | undefined> {
  if (!(await heldRoundGoOn(ports, job, message))) {
    await refuseHeldHook(ports, job);
    return undefined;
  }
  if (atGuardedStop(job)) {
    const since = await heldAt(ports.store.jobs, job);
    const group = (await validateRecovery(ports, job)).checkpoint?.position.attempt ?? null;
    if (since === undefined || group === null) {
      throw new FactoryError('invalid_state', 'The review round\'s hold has no recorded time or round to run again; restart or abort the job.');
    }
    await rerunRound(ports, job, group, since);
  }
  await ports.store.jobs.removeReview(job.workspace, job.ticket, job.iteration);
  await (atGuardedStop(job) ? ports.store.jobs.removeGate(job.workspace, job.ticket, job.iteration) : undefined);
  // from: needs_human (atHeldStep)
  await startReview(await ports.store.transition(job, 'awaiting_review', 'review_retry'));
  return { state: (await ports.store.job(job.workspace, job.ticket)).state, queued: false };
}

// Whether Go on (or a Retry) at a job's hold runs MR preparation again (sf retry's preparation: the MR
// text, the last review, the commit): the hold's held step was MR preparation's (heldFrom:
// preparing_mr) and no conflict turn ran in it (a rebase's conflict turn goes on as the Implementer's).
export async function heldPreparation(jobs: Pick<JobStore, 'eventsPath'>, job: Job | undefined, message: string): Promise<boolean> {
  return job !== undefined && message.trim() === GO_ON_MESSAGE && atHeldStep(job) && job.mr_conflict_turn !== true && (await heldFrom(jobs, job)) === 'preparing_mr';
}

// The phase the job's latest hold of its code was published from (its state change's from, the last
// one in events.jsonl into needs_human with that code); undefined when the log holds none or cannot
// be read.
// A sandbox refusal answered through its decision request (its Retry restores the job's error to
// sandbox_unavailable without a state change) was published as decision_requested with the sandbox
// words first: that publication counts too.
export async function heldFrom(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'error'>): Promise<JobState | undefined> {
  return (await holdChange(jobs, job))?.from;
}

// The time of the job's latest hold of its code: the ts of the state change heldFrom reads (the last
// one in events.jsonl into needs_human with that code); undefined when the log holds none, cannot be
// read, or that line carries no ts.
export async function heldAt(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'error'>): Promise<string | undefined> {
  return (await holdChange(jobs, job))?.ts;
}

// The state change of the job's latest hold of its code (heldFrom's search): its from and its ts.
async function holdChange(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'error'>): Promise<{ from: JobState | undefined; ts: string | undefined } | undefined> {
  const code = job.error?.code;
  const text = code === undefined ? '' : await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  const requested = workflowSandboxStop(job.error);
  const matches = (error: { code?: string; message?: string } | undefined): boolean => error?.code === code
    || (requested && error?.code === DECISION_REQUESTED && typeof error.message === 'string' && error.message.startsWith(WORKFLOW_SANDBOX_STOP));
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes(`"${code}"`) && !(requested && line.includes(`"${DECISION_REQUESTED}"`))) {
      continue;
    }
    try {
      const event = JSON.parse(line) as { ts?: unknown; state?: { from?: JobState | null; to?: string; error?: { code?: string; message?: string } } };
      const { state } = event;
      if (state?.to === 'needs_human' && matches(state.error)) {
        return { from: state.from ?? undefined, ts: typeof event.ts === 'string' ? event.ts : undefined };
      }
    } catch { // a torn line is no state change: the search goes on
      continue;
    }
  }
  return undefined;
}
