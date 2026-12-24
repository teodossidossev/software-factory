// The workflow engine's route of an automatic landing's recovery (src/execution/auto-land-recovery.ts):
// a pushed job whose merge check failed or timed out on its retry goes on under its frozen workflow,
// from the completed end of the flow back to its fix step.
//
// The route is chosen before anything changes in Git (landingRoute): the landing's record carries the
// retry's outcome (RECOVER_TRIGGERS), the run is on the workflow engine and not pinned, its recovery
// data verifies, its cursor stands at the completed end of the flow with no work or decision
// outstanding, and the frozen fix step is eligible with fix_due and resumes the Implementer session the
// run owns. Any other job takes the classic route. The budget's final admission is asked there too, the
// one the step's begin asks (admitBudget): its refusal ends the recovery with nothing changed.
//
// RECOVER_STARTED on the landing's record is written before the worktree is attached. A job still
// pushed with it was cut off, or rolled back, between the take-back and its Fix: its checkpoint may
// stand anywhere up to the begun Fix, so the landing is never taken up again (checkNotStarted).
//
// The re-entry (enterFix), after the take-back: one decision back to the fix step under
// landing-fix:<landing ID>, which charges no counter and no edge, then the Fix's attempt. The current
// results of the pushed delivery go with it (enteringResults; its attempts and their bound results stay),
// so its last review makes no triage due on the recovered iteration, which may run none. From the
// job's change to working on, the runner's pickup replays that attempt as any other.
//
// The recovered revision's own landing carries RECOVERED_REVISION and the recovery's request from its
// claim (claimFields): a job with another request by then does not land, and this one is looked
// up exactly, none opened, each time it goes on (takeUpLanding) and once more after its merge check,
// right before the merge (MrPart.mergeMergeRequest), so one retargeted by then is not merged. One merged
// already, by its landing's own merge or not, or whose merge failed, lands only when the host says that
// exact request is merged into the base and the base holds the commit (confirmedMerge): the job's own
// record of it may be a status refresh, and the merge's answer names no base, so one retargeted right
// before it went into another; and the commit may have reached the base another way. A landing found
// still pending by a later pass was cut off (INTERRUPTED_LANDING): its run is pinned to classic
// (delivery) before anything else, however far it had come, and its push is checked as any recovered push.
// While a live runner (its screenshot judgement outlives sf serve) keeps the pin off, it stays pending and
// owns its ticket, so nothing else pushes it either (waitsForPin).
//
// A push by hand has no landing to be cut off. One of the recovered iteration recorded as sent while the
// job still waits for its push was: its run is pinned to classic (delivery) before approve, sf mr create or
// a landing goes on (pinCutOffPush), wherever origin's branch is by then. One cut off before its result was
// recorded is known by origin's branch only (checkRecoveryPush), and pinned the same way (pinCutOff).
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ownedImplementerSession } from '../agent-scratch.js';
import { readOwnFile } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import type { Forge } from '../forge.js';
import { type Job, type JobAction, type JobMr, type JobState, now, sameMr } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { parseResult } from '../review-results.js';
import { admitBudget } from '../workflow-checkpoint-budget.js';
import { positionOf, samePosition, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { isPending } from '../workflow-decision-records.js';
import { resolveNode, type WorkflowDecision } from '../workflow-evaluator.js';
import { place } from '../workflow-graph.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { identity, type LandingRecord, readLanding } from './auto-land.js';
import { recoveryRequest } from './auto-land-recovery.js';
import type { MrOutcome } from './dto.js';
import { resolveAgent } from './workflow-agent-session.js';
import { stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { pinDelivery, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { WorkflowSteps } from './workflow-dispatch-steps.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { stepWithHandler } from './workflow-last-review-triage.js';

// The step of the landing's record that names the outcome of the retried merge check.
export const RECOVER_TRIGGERS = { failed: 'recover_trigger:failed', timed_out: 'recover_trigger:timed_out' } as const;
// The step of the landing's record that says the workflow route's take-back began.
export const RECOVER_STARTED = 'recover_workflow_started';
// The steps of the recovered revision's own landing: claimed as one, and cut off before its end.
export const RECOVERED_REVISION = 'recovered_revision';
const INTERRUPTED_LANDING = 'recovered_landing_interrupted';

// The frozen workflow's step the recovery goes back to.
const FIX_STEP = 'fix';

// The route as admitted: what the re-entry needs.
export interface LandingRoute { store: WorkflowCheckpointStore; workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1 }

// Whether the job's run is on the workflow engine and not pinned to classic.
export const onWorkflow = (ports: Pick<WorkflowPorts, 'settings'>, job: Job): boolean => runEngine(ports.settings.engine ?? jobEngine, job) === 'workflow';

// Whether the job is a recovered branch whose run is still on the workflow engine: its unsettled
// tests run fresh (continueCommandChecks).
export const recoversOnWorkflow = (ports: Pick<WorkflowPorts, 'settings'>, job: Job): boolean => job.landing_recovery !== undefined && onWorkflow(ports, job);

// The steps and the merge request a landing is claimed with: RECOVERED_REVISION and the recovery's own
// request for a revision recovered on the workflow engine, its run not pinned; else the job's request.
// Once pushed (by hand too) the job has no landing_recovery; the record of the landing it recovered from,
// the latest of an earlier iteration of the run, still names both, whatever request the job has by then.
export function claimFields(job: Job, records: ReadonlyArray<{ record: Pick<LandingRecord, 'key' | 'steps' | 'mr'> }>): Pick<LandingRecord, 'steps' | 'mr'> {
  const origin = job.landing_recovery ?? records.map(({ record }) => record).filter(({ key, steps }) =>
    steps[RECOVER_STARTED] === 1 && key.workspace === job.workspace && key.ticket === job.ticket && key.created_at === job.created_at && key.iteration < job.iteration)
    .sort((a, b) => b.key.iteration - a.key.iteration)[0];
  return origin !== undefined && runEngine(jobEngine, job) === 'workflow' ? { steps: { [RECOVERED_REVISION]: 1 }, mr: origin.mr } : { steps: {}, mr: job.mr === null ? null : identity(job.mr) };
}

// The steps of a pending landing a later pass finds: a pass always takes its own past pending, so this
// one was cut off.
export const cutOffSteps = (steps: LandingRecord['steps']): LandingRecord['steps'] => (steps[RECOVERED_REVISION] === 1 ? { ...steps, [INTERRUPTED_LANDING]: 1 } : steps);

// Whether the job's push, landing and merge look its request up exactly and open none in its place: a
// recovery on the workflow engine, and its landing to the end, pinned meanwhile (takeUpLanding) or not.
export async function landsRecovered(ports: Pick<WorkflowPorts, 'settings'>, job: Job, landingId: string | undefined): Promise<boolean> {
  return recoversOnWorkflow(ports, job) || (landingId !== undefined && (await readLanding(ports.settings.config.stateDir, landingId))?.steps[RECOVERED_REVISION] === 1);
}

// Whether the job's directory holds the result of a push of its iteration that origin took (settleDelivery).
// A result there that cannot be read may be that one, and counts as it.
async function pushSent(jobDir: string, iteration: number): Promise<boolean> {
  for (const name of (await readdir(jobDir)).filter((each) => /^job\.result-.+\.json$/u.test(each))) {
    const result = await readOwnFile(join(jobDir, name)).then((text) => (text === undefined ? undefined : parseResult(JSON.parse(text), ['handover', 'push']))).catch(() => undefined);
    if (result === undefined || (result.step === 'push' && result.status === 'pass' && result.iteration === iteration)) {
      return true;
    }
  }
  return false;
}

// The job a push goes on with (MrPart.approve, takeUpLanding): a recovered one on the workflow engine, still
// waiting for its push after one of its iteration was sent (pushSent), was cut off before it was saved as
// pushed. Its run is pinned to classic (delivery), or nothing goes on (runner_active). Any other: as it is,
// one with no prepared commit too: until its Fix's turn ends, the iteration is the one its landing pushed.
// Only under the operation lock.
export async function pinCutOffPush(ports: WorkflowPorts, job: Job): Promise<Job> {
  if (!recoversOnWorkflow(ports, job) || job.prepared_commit === null || (job.state !== 'ready_for_human_review' && job.state !== 'needs_human') || !(await pushSent(ports.store.jobs.dir(job.workspace, job.ticket), job.iteration))) {
    return job;
  }
  return pinCutOff(ports, job, 'push');
}

// The pin of a cut-off push or landing that a live runner holds off (runner_active).
class PinWaits extends FactoryError {}

// The run of a push or landing that was cut off pinned to classic (delivery); runner_active (PinWaits) when a runner holds the job.
// Only under the operation lock.
export async function pinCutOff(ports: WorkflowPorts, job: Job, what: 'push' | 'landing'): Promise<Job> {
  const pinned = await pinDelivery(ports, job);
  if (onWorkflow(ports, pinned)) {
    throw new PinWaits('runner_active', `The interrupted ${what} of ${job.workspace}/${job.ticket} waits: a runner still holds the job.`);
  }
  return pinned;
}

// Whether a recovered revision's landing that failed with error stays pending, for a later pass to take up
// again: only a live runner kept its cut-off push or landing from being pinned (settled's refusal of a
// cut-off landing too). job: the landing's, as it is now.
export const waitsForPin = (job: Job | undefined, steps: LandingRecord['steps'], error: unknown): boolean =>
  job !== undefined && steps[RECOVERED_REVISION] === 1 && runEngine(jobEngine, job) === 'workflow'
    && (error instanceof PinWaits || (steps[INTERRUPTED_LANDING] === 1 && error instanceof FactoryError && error.code === 'runner_active'));

// A job taken up (MrPart.createMergeRequest): the job the push goes on with, or outcome when nothing is
// to be pushed. Any but a recovered revision's landing: the job, pinned when a push of it was cut off
// (pinCutOffPush). A recovered one's, in this order: the job is still the landing's run, iteration and
// commit; its run is pinned to classic (delivery) when the landing, or a push by hand before it, was cut
// off, or nothing goes on; the job is ready or pushed, and auto_land
// is on (unless the job has its request as merged); the job's request is the one the landing was claimed
// with (claimFields), not one recorded in its place since (landing_recovery_mismatch); and the request of
// a pushed one is looked up on the host, open or merged already, none opened. Only under the operation lock.
export async function takeUpLanding(ports: WorkflowPorts, job: Job, landingId: string | undefined, forge: (job: Job) => Promise<Forge>): Promise<{ job: Job; outcome?: MrOutcome }> {
  const record = landingId === undefined ? undefined : await readLanding(ports.settings.config.stateDir, landingId);
  if (record?.steps[RECOVERED_REVISION] !== 1) {
    return { job: await pinCutOffPush(ports, job) };
  }
  const { key, steps } = record;
  const changed = (): FactoryError => new FactoryError('job_changed', `The job is ${job.state}, iteration ${job.iteration}; the landing began on iteration ${key.iteration}.`);
  if (job.created_at !== key.created_at || job.iteration !== key.iteration || job.prepared_commit !== key.sha) {
    throw changed();
  }
  const taken = steps[INTERRUPTED_LANDING] === 1 ? await pinCutOff(ports, job, 'landing') : await pinCutOffPush(ports, job);
  if (taken.state !== 'ready_for_human_review' && taken.state !== 'pushed') {
    throw changed();
  }
  if (!(taken.state === 'pushed' && taken.mr?.state === 'merged') && (await ports.settings.resolve?.(taken.workspace))?.autoLand !== true) {
    throw new FactoryError('auto_land_off', 'auto_land is off for the workspace.');
  }
  if (taken.mr === null || record.mr === null || !sameMr(taken.mr, record.mr)) {
    throw new FactoryError('landing_recovery_mismatch', `The automatic landing of ${taken.workspace}/${taken.ticket} refused: its merge request is ${taken.mr === null ? 'not recorded' : `#${taken.mr.number}`}, not ${record.mr === null ? 'known to be the recovery\'s' : `#${record.mr.number}, the one it was recovered for`}.`);
  }
  if (taken.state !== 'pushed') {
    return { job: taken };
  }
  return { job: taken, outcome: { state: taken.state, branch: taken.branch, mr: await recoveryRequest(await forge(taken), taken, true) } };
}

// A recovered revision's request as the host has it now (host: takeUpLanding's lookup, of the exact
// request into the job's base), when it is merged and origin's base contains the attempted commit. One not
// merged: throws failure, what the landing's own merge failed with, else landing_recovery_mismatch.
export async function confirmedMerge(job: Job, sha: string, host: JobMr | undefined, baseContains: () => Promise<boolean>, failure?: unknown): Promise<JobMr> {
  const mismatch = (why: string): FactoryError => new FactoryError('landing_recovery_mismatch', `The merge of ${job.workspace}/${job.ticket} is not confirmed: ${why}.`);
  if (host?.state !== 'merged') {
    throw failure ?? mismatch(`its merge request is not merged into ${job.base} on the host`);
  }
  if (!(await baseContains())) {
    throw mismatch(`merge request #${host.number} is merged on the host, but origin's ${job.base} is not known to contain the attempted ${sha}`);
  }
  return host;
}

// Whether a workflow run's state change to pushed keeps its agents' scratch (Core.transition), for a
// recovery to resume its Implementer session: the factory's push of a run not pinned, that the automatic
// landing may take (its request open, or none yet: the landing opens it) in a workspace that lands by
// itself now. A push from the IDE checkout and a job that continues another's request never land by
// themselves (auto-land-eligibility.ts). Every other push releases it; so does a workspace that cannot be
// read, or that turns auto_land on later: a recovery then goes the classic way.
export async function keepsSession(resolve: (name: string) => Promise<Pick<Workspace, 'autoLand'>>, job: Job, from: JobState, action: JobAction): Promise<boolean> {
  return job.state === 'pushed' && action === 'push' && from !== 'handed_over' && job.workflow_superseded === undefined && job.continues === null
    && (job.mr === null || job.mr.state === 'open') && (await resolve(job.workspace).catch(() => undefined))?.autoLand === true;
}

// Refuses (workflow_recovery_invalid) a landing whose take-back began on the workflow route while its job,
// not pinned, is still pushed (the file's header).
export function checkNotStarted(ports: Pick<WorkflowPorts, 'settings'>, job: Job, record: Pick<LandingRecord, 'steps'>): void {
  if (record.steps[RECOVER_STARTED] === 1 && onWorkflow(ports, job)) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
}

// Whether the run, not pinned, has nothing outstanding: the cursor's attempt has ended (completed, or
// interrupted: a hand-over that was cut off and undone), no attempt is active, no decision is staged, no
// request waits or has its answer not carried out, no continuation is open, and no hook failed.
export function nothingOutstanding(checkpoint: WorkflowCheckpointV1): boolean {
  const { decisions, position, attempts, decision_requests: requests, continuations } = checkpoint;
  return checkpoint.superseded === undefined && decisions.pending === null
    && position.attempt !== null && attempts[position.attempt] !== undefined
    && !Object.values(attempts).some((attempt) => attempt.disposition === 'active')
    && !Object.values(requests ?? {}).some((entry) => isPending(entry, requests) || (entry.consumed !== null && !entry.continued))
    && !Object.values(continuations ?? {}).some((continuation) => continuation.continued_at === null)
    && hookStopOf(checkpoint) === undefined;
}

// Whether the checkpoint stands at the completed end of its flow with nothing outstanding: the last
// decision applied is the completion of the cursor's own completed attempt.
function completed(checkpoint: WorkflowCheckpointV1): boolean {
  const last = checkpoint.decisions.last?.decision;
  return last !== undefined && last.kind === 'advance' && last.to === null && last.rule.kind === 'complete' && samePosition(last.source, positionOf(checkpoint))
    && checkpoint.attempts[checkpoint.position.attempt ?? '']?.disposition === 'completed' && nothingOutstanding(checkpoint);
}

// The checkpoint's current results as a re-entry leaves them (the landing's Fix, or a change the user
// asks for in a finished job): without those of delivery (the last review's top group, or the last
// review alone) and its descendants, as a triage's Fix clears them (triageSettlement).
export function enteringResults(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): WorkflowCheckpointV1['results'] {
  const placed = place(workflow.flow);
  const review = stepWithHandler(workflow, 'last_review');
  const delivery = placed.find(({ node }) => node.id === review)?.ancestors[1];
  const cleared = new Set(delivery === undefined ? [] : placed.filter(({ ancestors }) => ancestors.includes(delivery)).map(({ node }) => node.id));
  return Object.fromEntries(Object.entries(checkpoint.results).filter(([stepId]) => !cleared.has(stepId)));
}

// Whether the frozen fix step runs with fix_due, on the results the re-entry leaves, and resumes the
// job's own Implementer session, the one this run's scratch owns.
async function resumesFix(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  const node = place(workflow.flow).find((placed) => placed.node.id === FIX_STEP)?.node;
  if (node === undefined || stepHandler(workflow, FIX_STEP) !== 'fix' || !usageKeysOf(workflow, FIX_STEP).includes('claude')
    || resolveNode(node, { facts: { ...checkpoint.context.facts, fix_due: true }, results: enteringResults(workflow, checkpoint) }) === undefined) {
    return false;
  }
  const owned = await ownedImplementerSession(ports.store.jobs.dir(job.workspace, job.ticket), job).catch(() => undefined); // unreadable: no session is known to be owned
  if (owned === undefined || owned !== job.session_id) {
    return false;
  }
  const agent = resolveAgent(ports.settings.config, job, workflow, checkpoint, FIX_STEP, owned);
  return agent !== undefined && agent.unsupported === undefined && !agent.fresh;
}

// The workflow route of the landing's recovery (the file's header); undefined: the classic one.
// Nothing is written. Throws the budget's refusal (BudgetRefusal). Only under the operation lock.
export async function landingRoute(ports: WorkflowPorts, job: Job, record: Pick<LandingRecord, 'steps'>): Promise<LandingRoute | undefined> {
  if (!onWorkflow(ports, job) || !Object.values(RECOVER_TRIGGERS).some((trigger) => record.steps[trigger] === 1)) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError) return undefined;
    throw error;
  });
  if (recovery?.checkpoint === undefined) {
    return undefined;
  }
  const { store, snapshot, checkpoint } = recovery;
  const { workflow } = snapshot.payload;
  if (!completed(checkpoint) || !(await resumesFix(ports, job, workflow, checkpoint))) {
    return undefined;
  }
  admitBudget(checkpoint, snapshot);
  return { store, workflow, checkpoint };
}

// The checkpoint as an entry into the fix step leaves its facts and results: a Fix due, the delivery's
// current results gone (enteringResults). The landing's re-entry and a Guard Fix (workflow-guard-fix.ts).
export function withFixDue(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): WorkflowCheckpointV1 {
  return { ...checkpoint, context: { ...checkpoint.context, facts: { ...checkpoint.context.facts, fix_due: true } }, results: enteringResults(workflow, checkpoint) };
}

// The checkpoint moved back to the fix step for the landing, the pushed delivery's current results
// cleared, and the Fix's attempt begun (the file's header). The decision's ID is published with the
// job's change to working. Throws what the store refuses (the budget's refusal at the begin too).
// Only under the operation lock.
export async function enterFix(ports: WorkflowPorts, route: LandingRoute, job: Job, landingId: string): Promise<void> {
  const { store, workflow, checkpoint } = route;
  const id = `landing-fix:${landingId}`;
  const decision: WorkflowDecision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'back', to: FIX_STEP, rule: { kind: 'entry' } };
  await store.stageDecision(id, decision);
  await store.amend((next) => {
    Object.assign(next, withFixDue(workflow, next));
    return true;
  });
  const applied = await store.applyDecision(id);
  await store.beginAttempt(positionOf(applied), now(), usageKeysOf(workflow, FIX_STEP));
  if (ports.settings.steps instanceof WorkflowSteps) ports.settings.steps.markDecision(job, id);
}

// The decision's ID forgotten when the job never became working (its rollback publishes nothing of it).
export function forgetFix(ports: Pick<WorkflowPorts, 'settings'>, job: Job): void {
  if (ports.settings.steps instanceof WorkflowSteps) ports.settings.steps.takeMark(job);
}
