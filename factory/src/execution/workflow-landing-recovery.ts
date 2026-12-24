// The workflow engine's route of an automatic landing's recovery (src/execution/auto-land-recovery.ts):
// a pushed job whose merge check conflicted, or failed or timed out on its retry, goes on under its
// frozen workflow, from the end of the flow back to its Implementer step.
//
// The route is chosen before anything changes in Git (landingRoute). A run on the classic engine, or
// pinned to it earlier, has none and recovers the classic way. A run on the workflow engine never leaves
// it: its recovery data verifies, nothing is outstanding at its cursor (nothingOutstanding), and its
// frozen workflow has the Implementer step a message at a stop would enter, with fix_due (guardFixStep);
// otherwise the recovery is refused (workflow_recovery_invalid) with nothing changed. The budget's final
// admission is asked there too, the one the step's begin asks (admitBudget): its refusal ends the recovery
// with nothing changed. The step's session is what its launch resolves: the job's own when this run's
// scratch still owns it and the step resumes, else a new one.
//
// RECOVER_STARTED on the landing's record is written before the worktree is attached. A failure before
// the job works puts the checkpoint back (leaveFix), with the branch. A job still pushed with the mark
// was cut off, or put back, between the take-back and its Fix; a cut leaves its checkpoint anywhere up to
// the begun Fix, so the landing is never taken up again (checkNotStarted).
//
// The re-entry (enterFix), after the take-back: one decision back to the step under
// landing-fix:<landing ID>, which charges no counter and no edge, then its attempt. The current
// results of the pushed delivery go with it (enteringResults; its attempts and their bound results stay),
// so its last review makes no triage due on the recovered iteration, which may run none. A merge that
// conflicts is resolved in a turn of that attempt, before the Fix's own. From the job's change to working
// on, the runner's pickup replays that attempt as any other.
//
// The recovered revision's own landing carries RECOVERED_REVISION and the recovery's request from its
// claim (claimFields): a job with another request by then does not land, and this one is looked
// up exactly, none opened, each time it goes on (takeUpLanding) and once more after its merge check,
// right before the merge (MrPart.mergeMergeRequest), so one retargeted by then is not merged. One merged
// already, by its landing's own merge or not, or whose merge failed, lands only when the host says that
// exact request is merged into the base and the base holds the commit (confirmedMerge): the job's own
// record of it may be a status refresh, and the merge's answer names no base, so one retargeted right
// before it went into another; and the commit may have reached the base another way. A landing found still
// pending by a later pass was cut off, and goes on from where it stood; a push that origin took before the
// job was saved as pushed is found by origin's branch, which is the commit already (checkRecoveryPush).
import { FactoryError } from '../errors.js';
import type { Forge } from '../forge.js';
import { type Job, type JobAction, type JobMr, type JobState, now, sameMr } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { admitBudget } from '../workflow-checkpoint-budget.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { isPending } from '../workflow-decision-records.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { place } from '../workflow-graph.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { identity, type LandingRecord, readLanding } from './auto-land.js';
import { recoveryRequest } from './auto-land-recovery.js';
import type { MrOutcome } from './dto.js';
import { usageKeysOf } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { WorkflowSteps } from './workflow-dispatch-steps.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { guardFixStep } from './workflow-guard-fix.js';
import { stepWithHandler } from './workflow-last-review-triage.js';

// The step of the landing's record that says the workflow route's take-back began.
export const RECOVER_STARTED = 'recover_workflow_started';
// The step of the landing's record that marks the recovered revision's own landing.
export const RECOVERED_REVISION = 'recovered_revision';

// The route as admitted: what the re-entry needs, and the Implementer step it goes back to.
export interface LandingRoute { store: WorkflowCheckpointStore; workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1; to: string }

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

// Whether the job's push, landing and merge look its request up exactly and open none in its place: a
// recovery on the workflow engine, and its landing to the end.
export async function landsRecovered(ports: Pick<WorkflowPorts, 'settings'>, job: Job, landingId: string | undefined): Promise<boolean> {
  return recoversOnWorkflow(ports, job) || (landingId !== undefined && (await readLanding(ports.settings.config.stateDir, landingId))?.steps[RECOVERED_REVISION] === 1);
}

// What a recovered revision's landing of the job has pushed already (MrPart.createMergeRequest); undefined
// when it is still to be pushed, and for any other push. Checked in this order: the job is still the
// landing's run, iteration and commit, ready or pushed; auto_land is on (unless the job has its request as
// merged); the job's request is the one the landing was claimed with (claimFields), not one recorded in its
// place since (landing_recovery_mismatch); and the request of a pushed one is looked up on the host, open or
// merged already, none opened. Only under the operation lock.
export async function takeUpLanding(settings: WorkflowPorts['settings'], job: Job, landingId: string | undefined, forge: (job: Job) => Promise<Forge>): Promise<MrOutcome | undefined> {
  const record = landingId === undefined ? undefined : await readLanding(settings.config.stateDir, landingId);
  if (record?.steps[RECOVERED_REVISION] !== 1) {
    return undefined;
  }
  const { key } = record;
  if (job.created_at !== key.created_at || job.iteration !== key.iteration || job.prepared_commit !== key.sha || (job.state !== 'ready_for_human_review' && job.state !== 'pushed')) {
    throw new FactoryError('job_changed', `The job is ${job.state}, iteration ${job.iteration}; the landing began on iteration ${key.iteration}.`);
  }
  if (!(job.state === 'pushed' && job.mr?.state === 'merged') && (await settings.resolve?.(job.workspace))?.autoLand !== true) {
    throw new FactoryError('auto_land_off', 'auto_land is off for the workspace.');
  }
  if (job.mr === null || record.mr === null || !sameMr(job.mr, record.mr)) {
    throw new FactoryError('landing_recovery_mismatch', `The automatic landing of ${job.workspace}/${job.ticket} refused: its merge request is ${job.mr === null ? 'not recorded' : `#${job.mr.number}`}, not ${record.mr === null ? 'known to be the recovery\'s' : `#${record.mr.number}, the one it was recovered for`}.`);
  }
  return job.state === 'pushed' ? { state: job.state, branch: job.branch, mr: await recoveryRequest(await forge(job), job, true) } : undefined;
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
// read, or that turns auto_land on later: a recovery then starts a new session.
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

// The workflow route of the landing's recovery (the file's header); undefined: the run is the classic
// engine's. Nothing is written. Throws the header's refusals. Only under the operation lock.
export async function landingRoute(ports: WorkflowPorts, job: Job): Promise<LandingRoute | undefined> {
  if (!onWorkflow(ports, job)) {
    return undefined;
  }
  const { store, snapshot, checkpoint } = await validateRecovery(ports, job);
  const { workflow } = snapshot.payload;
  const to = checkpoint === undefined || !nothingOutstanding(checkpoint) ? undefined : guardFixStep(workflow, checkpoint, job);
  if (checkpoint === undefined || to === undefined) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
  admitBudget(checkpoint, snapshot);
  return { store, workflow, checkpoint, to };
}

// The checkpoint as an entry into the fix step leaves its facts and results: a Fix due, the delivery's
// current results gone (enteringResults). The landing's re-entry and a Guard Fix (workflow-guard-fix.ts).
export function withFixDue(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): WorkflowCheckpointV1 {
  return { ...checkpoint, context: { ...checkpoint.context, facts: { ...checkpoint.context.facts, fix_due: true } }, results: enteringResults(workflow, checkpoint) };
}

// The checkpoint moved back to the route's step for the landing, the pushed delivery's current results
// cleared, and the step's attempt begun (the file's header). The decision's ID is published with the
// job's change to working. Throws what the store refuses (the budget's refusal at the begin too).
// Only under the operation lock.
export async function enterFix(ports: WorkflowPorts, route: LandingRoute, job: Job, landingId: string): Promise<void> {
  const { store, workflow, checkpoint, to } = route;
  const id = `landing-fix:${landingId}`;
  const decision: WorkflowDecision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'back', to, rule: { kind: 'entry' } };
  await store.stageDecision(id, decision);
  await store.amend((next) => {
    Object.assign(next, withFixDue(workflow, next));
    return true;
  });
  const applied = await store.applyDecision(id);
  await store.beginAttempt(positionOf(applied), now(), usageKeysOf(workflow, to));
  if (ports.settings.steps instanceof WorkflowSteps) ports.settings.steps.markDecision(job, id);
}

// The re-entry undone when the job never became working, however far it came: the checkpoint as the route
// found it, the decision's ID published by nothing. Only under the operation lock.
export async function leaveFix(ports: Pick<WorkflowPorts, 'settings'>, route: LandingRoute, job: Job): Promise<void> {
  if (ports.settings.steps instanceof WorkflowSteps) ports.settings.steps.takeMark(job);
  await route.store.amend((next) => {
    Object.assign(next, route.checkpoint);
    return true;
  });
}
