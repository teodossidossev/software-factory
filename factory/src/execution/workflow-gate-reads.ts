// Reads facts and binds results at workflow boundaries.
// The evidence check may stage a decision request for a guarded refusal before the gate routes.
import { join } from 'node:path';
import { dashboardEligiblePaths } from '../dashboard-screenshots.js';
import { readResultBytes } from '../decision-settings.js';
import { claudeReviews, type Job } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { canonicalResultPath, readBoundResult } from '../review-result-store.js';
import { lastReviewSkills } from '../skills.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { AttemptRecord, BoundResultRef, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { OWN_STEP_HANDLER } from '../workflow-schema.js';
import { discoverResult } from './workflow-dispatch-hooks.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { ClassicPair, ClassicStop } from './workflow-dispatch.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { FLOOR_UNMET, floorRetryTarget, readFloor, requiredChecks } from './workflow-command-adapters.js';
import { guardedEvidence } from './workflow-builtin-guards.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { designFacts, reviewAtCursor } from './workflow-design-proof.js';
import { lastReviewTriageDue, triageStep, type VerifiedReview } from './workflow-last-review-triage.js';
import type { StepOutcome, Boundary } from './workflow-dispatch-steps.js';

// Require dashboard screenshots if the changed paths cannot be read.
// A published quick fix skips the review steps and bypasses the manual review stop.
export async function gateFacts(ports: WorkflowPorts, job: Job, outcome: StepOutcome, boundary: Boundary, stop: ClassicStop, at?: { workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1 }): Promise<Record<string, boolean>> {
  const { config } = ports.settings;
  const workspace: Partial<Workspace> = (await ports.settings.resolve?.(job.workspace).catch(() => undefined)) ?? {};
  const screenshots = await dashboardEligiblePaths(ports.store.jobs, job, { name: job.workspace, product: workspace.product }).then((paths) => paths.length > 0, () => true);
  const small = job.quick_fix !== undefined;
  return {
    dashboard_screenshots_required: screenshots,
    fix_due: ((boundary === 'review' || boundary === 'skill') && outcome.status === 'findings') || ((boundary === 'tests' || boundary === 'e2e') && outcome.status === 'fail'),
    claude_review_eligible: !small && config.review && claudeReviews(job),
    gate_eligible: !small && config.gate.on,
    review_enabled: small || config.review,
    simplify_due: job.simplify_iteration === job.iteration,
    tests_configured: workspace.testCommand !== undefined,
    e2e_configured: workspace.e2eCommand !== undefined,
    last_review_configured: !small && (await lastReviewSkills(config.stateDir, ports.store.jobs.eventsPath(job.workspace, job.ticket), workspace.lastReviewSkill)) !== undefined,
    handover_due: stop.handoverDue === true, last_review_triage_due: at !== undefined && lastReviewTriageDue(at.workflow, at.checkpoint), ...(await designFacts(ports.store.jobs, job)),
  };
}

// True allows routing, including for steps that publish no sidecar.
// False means the expected result could not be verified and routing must stop.
export async function bindStep(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, attempt: string, stepId: string, published?: string): Promise<boolean> {
  const workflow = (await store.snapshot())!.payload.workflow;
  const found = stepHandler(workflow, stepId) === OWN_STEP_HANDLER ? await sessionResult(job, store.jobDir, checkpoint.attempts[attempt], stepId, published)
    : await discoverResult(ports.store.jobs, job, store.jobDir, workflow, checkpoint, attempt, stepId, published);
  if (found === null) return true;
  if (found === undefined) {
    console.error(`${job.workspace}/${job.ticket}: the workflow found no unified result of ${stepId} to bind on iteration ${job.iteration}.`);
    return false;
  }
  await store.bindResult(attempt, found);
  return true;
}

// An own step can have several sessions. Bind the exact publication being routed.
// Null means that result is bound already. Undefined means the binding cannot be verified.
async function sessionResult(job: Job, jobDir: string, record: AttemptRecord | undefined, stepId: string, published: string | undefined): Promise<{ adapterAttempt: string; resultRef: BoundResultRef } | null | undefined> {
  if (published === undefined || record === undefined) return undefined;
  if (record.adapterAttempt !== undefined) return record.adapterAttempt === published ? null : undefined;
  const { iteration } = job;
  const path = canonicalResultPath('skill', iteration, published)!;
  const sha256 = (await readResultBytes(join(jobDir, path), false).catch(() => undefined))?.sha256;
  if (sha256 === undefined) return undefined;
  const resultRef: BoundResultRef = { attempt: published, path, step: 'skill', iteration, sha256 };
  const result = await readBoundResult(jobDir, resultRef);
  return result?.step === 'skill' && result.step_id === stepId ? { adapterAttempt: published, resultRef } : undefined;
}

// Undefined leaves the step for ordinary dispatch. A wait outcome lets the boundary launch it.
export async function stepRan(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, stepId: string, boundary: Boundary, since?: string): Promise<(StepOutcome & { classic?: ClassicPair; hold?: VerifiedReview }) | undefined> {
  const handler = stepHandler(workflow, stepId);
  if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'last_review_triage') return triageStep(ports, job);
  if (boundary === 'review' && handler === 'clean') {
    // Clean completes at the preparation gate after the reviewed paths are acknowledged.
    return undefined;
  }
  if (boundary === 'prepare' && (handler === 'clean' || handler === 'simplify')) {
    return { status: 'pass' };
  }
  if (boundary === 'mr_text' && handler === 'last_review') {
    // An older last review record cannot satisfy this attempt. Wait for a fresh one.
    const record = await ports.store.jobs.readLastReview(job.workspace, job.ticket, job.iteration).then((found) => (since === undefined || found === undefined || found.started_at >= since ? found : undefined), () => undefined);
    return record === undefined ? { status: 'needs_human', wait: true } : 'comments' in record ? { status: 'pass' } : { status: 'needs_human', classic: { code: 'last_review_failed', message: `The last review of iteration ${job.iteration} did not pass. The MR was not prepared. Retry runs it again with the MR preparation.` } };
  }
  // Capture runs outside the lock and returns at the visual boundary.
  if (boundary === 'mr_text' && handler === 'visual') return { status: 'needs_human', wait: true };
  if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'design_review') return reviewAtCursor(ports, job);
  if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'evidence') {
    return evidenceCheck(ports, job, workflow);
  }
  return undefined;
}

// The frozen quality floor needs eligible results and readable evidence for every required check.
// Use floorRetryTarget to offer Retry only where the same route can actually rerun a check.
async function evidenceCheck(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow): Promise<StepOutcome & { classic?: ClassicPair }> {
  const recovery = await validateRecovery(ports, job);
  const payload = recovery.snapshot.payload;
  const workspace = await ports.settings.resolve?.(job.workspace).catch(() => undefined);
  const floor = await readFloor(ports.store.jobs, job, requiredChecks(payload, (stepId) => stepHandler(workflow, stepId)), workspace, (checks) => guardedEvidence(ports, job, checks));
  if (floor.met) return { status: 'pass' };
  if (floor.refused !== undefined) return { status: 'needs_human', classic: floor.refused };
  // An empty evidence file can satisfy tests. E2E requires nonempty evidence.
  const missing = floor.unmet.length > 0 ? floor.unmet.join('; ') : floor.noEvidence.map(({ id }) => `${id}: no readable evidence`).join('; ') || 'no readable evidence';
  const retryable = recovery.checkpoint !== undefined && typeof floorRetryTarget(payload, recovery.checkpoint, floor, (stepId) => stepHandler(workflow, stepId)) !== 'string';
  const next = retryable ?'Run the checks again with sf retry, or abort the job.' : 'Tell the Implementer what to do, or abort the job.';
  return { status: 'needs_human', classic: { code: FLOOR_UNMET, message: `The quality floor is not met before the commit (${missing}). ${next}` } };
}
