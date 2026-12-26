// Return a pushed job to Fix on its frozen workflow after an automatic landing fails.
// Check the route and budget before changing Git. Write RECOVER_STARTED before worktree attachment.
// If the job stays pushed, the mark blocks a second recovery over a partly changed checkpoint.
// Recheck the same merge request after the merge check because it may have been retargeted.
import { FactoryError } from '../errors.js';
import type { Forge } from '../forge.js';
import { type Job, type JobAction, type JobMr, type JobState, now, oldRun, sameMr } from '../jobs.js';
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
import { guardFixStep } from './workflow-guard-fix.js';
import { stepWithHandler } from './workflow-last-review-triage.js';

export const RECOVER_STARTED = 'recover_workflow_started';
export const RECOVERED_REVISION = 'recovered_revision';

export interface LandingRoute { store: WorkflowCheckpointStore; workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1; to: string }

// A recovered branch reruns its unsettled tests.
export const recoversOnWorkflow = (job: Job): boolean => job.landing_recovery !== undefined;

// Push clears landing_recovery. The earlier landing record preserves the exact request
// even if the job records a different one.
export function claimFields(job: Job, records: ReadonlyArray<{ record: Pick<LandingRecord, 'key' | 'steps' | 'mr'> }>): Pick<LandingRecord, 'steps' | 'mr'> {
  const origin = job.landing_recovery ?? records.map(({ record }) => record).filter(({ key, steps }) =>
    steps[RECOVER_STARTED] === 1 && key.workspace === job.workspace && key.ticket === job.ticket && key.created_at === job.created_at && key.iteration < job.iteration)
    .sort((a, b) => b.key.iteration - a.key.iteration)[0];
  return origin !== undefined && !oldRun(job) ? { steps: { [RECOVERED_REVISION]: 1 }, mr: origin.mr } : { steps: {}, mr: job.mr === null ? null : identity(job.mr) };
}

// Use the exact request without opening a replacement, even after push clears landing_recovery.
export async function landsRecovered(ports: Pick<WorkflowPorts, 'settings'>, job: Job, landingId: string | undefined): Promise<boolean> {
  return recoversOnWorkflow(job) || (landingId !== undefined && (await readLanding(ports.settings.config.stateDir, landingId))?.steps[RECOVERED_REVISION] === 1);
}

// Call under the operation lock. Undefined means this is an ordinary landing or a ready job.
// Look up the exact request on the host. A job record alone cannot prove it was merged.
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

// Pass a host lookup by exact request and target branch. The merge response omits the target,
// and the commit can reach the base independently of the request.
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

// Keep scratch only when this push may auto-land, so a take-back can resume the session.
// A workspace that enables auto_land after the push must start a fresh session.
export async function keepsSession(resolve: (name: string) => Promise<Pick<Workspace, 'autoLand'>>, job: Job, from: JobState, action: JobAction): Promise<boolean> {
  return job.state === 'pushed' && action === 'push' && from !== 'handed_over' && !oldRun(job) && job.continues === null
    && (job.mr === null || job.mr.state === 'open') && (await resolve(job.workspace).catch(() => undefined))?.autoLand === true;
}

export function checkNotStarted(record: Pick<LandingRecord, 'steps'>): void {
  if (record.steps[RECOVER_STARTED] === 1) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
}

// An undone hand-over can leave an interrupted attempt at the cursor that is safe to leave behind.
export function nothingOutstanding(checkpoint: WorkflowCheckpointV1): boolean {
  const { decisions, position, attempts, decision_requests: requests, continuations } = checkpoint;
  return decisions.pending === null
    && position.attempt !== null && attempts[position.attempt] !== undefined
    && !Object.values(attempts).some((attempt) => attempt.disposition === 'active')
    && !Object.values(requests ?? {}).some((entry) => isPending(entry, requests) || (entry.consumed !== null && !entry.continued))
    && !Object.values(continuations ?? {}).some((continuation) => continuation.continued_at === null)
    && hookStopOf(checkpoint) === undefined;
}

// Clear current results for the top-level node containing last_review and all its descendants.
// This keeps stale review results from triggering triage. Attempt evidence stays available.
export function enteringResults(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): WorkflowCheckpointV1['results'] {
  const placed = place(workflow.flow);
  const review = stepWithHandler(workflow, 'last_review');
  const delivery = placed.find(({ node }) => node.id === review)?.ancestors[1];
  const cleared = new Set(delivery === undefined ? [] : placed.filter(({ ancestors }) => ancestors.includes(delivery)).map(({ node }) => node.id));
  return Object.fromEntries(Object.entries(checkpoint.results).filter(([stepId]) => !cleared.has(stepId)));
}

// Call under the operation lock before changing Git. Invalid recovery data or budget
// refusal leaves the job pushed.
export async function landingRoute(ports: WorkflowPorts, job: Job): Promise<LandingRoute> {
  const { store, snapshot, checkpoint } = await validateRecovery(ports, job);
  const { workflow } = snapshot.payload;
  const to = checkpoint === undefined || !nothingOutstanding(checkpoint) ? undefined : guardFixStep(workflow, checkpoint, job);
  if (checkpoint === undefined || to === undefined) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
  admitBudget(checkpoint, snapshot);
  return { store, workflow, checkpoint, to };
}

export function withFixDue(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): WorkflowCheckpointV1 {
  return { ...checkpoint, context: { ...checkpoint.context, facts: { ...checkpoint.context.facts, fix_due: true } }, results: enteringResults(workflow, checkpoint) };
}

// Call under the operation lock. A merge conflict uses a turn of this same attempt before Fix.
// Save the decision ID for the transition to working, when normal pickup takes over.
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

// Call under the operation lock to restore the saved checkpoint if the job never became working.
export async function leaveFix(ports: Pick<WorkflowPorts, 'settings'>, route: LandingRoute, job: Job): Promise<void> {
  if (ports.settings.steps instanceof WorkflowSteps) ports.settings.steps.takeMark(job);
  await route.store.amend((next) => {
    Object.assign(next, route.checkpoint);
    return true;
  });
}
