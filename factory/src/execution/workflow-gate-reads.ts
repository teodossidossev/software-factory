// What a gate (src/execution/workflow-dispatch-steps.ts) reads before it decides: the facts of the
// classic template at its boundary (gateFacts), the unified result of a step that ended, bound to its
// attempt (bindStep), and a step the classic part already ran within the boundary, the evidence check
// before the commit among them (stepRan). None of them routes or begins anything; the evidence check may stage
// the decision request of its own refused builtin (guardedEvidence).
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

// The facts of the classic template at a boundary, from the job, the config and the workspace (as
// the registry holds it now, else none of its commands): a Fix due after a round, a workspace's own
// step or a check that asked for one; the reviewers by the job's frozen choice and the config; the simplification pass
// when the classic one ran on the iteration; the commands the workspace has; whether the job has a last review
// (lastReviewSkills: by the list it recorded, else by the workspace's last_review_skill);
// the hand-over as readyStep decided it; the dashboard screenshots when the iteration's files show
// files of the factory's own dashboard (dashboardEligiblePaths; required when its files cannot be read); the
// last review's triage when the run's checkpoint (at) shows it due (lastReviewTriageDue), else not. A job
// with quick_fix is a quick fix found small as its iteration was published (quick-fix-step.ts): no reviewer,
// no last review and no stop for a review by hand, whatever the settings say.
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

// An attempt of the checkpoint bound to the unified result its step published for the job's
// iteration (bindResult; the result found by src/execution/workflow-dispatch-hooks.ts's
// discoverResult, an own step's by sessionResult). readBoundResult reads it back for evaluateCommand
// and an Accept. True when bound, or when the step publishes none (Clean, the evidence check); false
// when no readable sidecar started inside the attempt's start-time bound, or an own step's is not the
// one its attempt is bound to: the caller does not route on it (fail closed, #unbound). published: the attempt id the step says it published (the dashboard's capture, an own
// step's session), bound only as that one.
export async function bindStep(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, attempt: string, stepId: string, published?: string): Promise<boolean> {
  const workflow = (await store.snapshot())!.payload.workflow;
  const found = stepHandler(workflow, stepId) === OWN_STEP_HANDLER ? await sessionResult(job, store.jobDir, checkpoint.attempts[attempt], stepId, published)
    : await discoverResult(ports.store.jobs, job, store.jobDir, workflow, checkpoint, attempt, stepId, published);
  if (found === null) return true;
  if (found === undefined) {
    // The step's result could not be recorded (it logged its gap), none started inside the bound, or an own step's is not the one its attempt is bound to.
    console.error(`${job.workspace}/${job.ticket}: the workflow found no unified result of ${stepId} to bind on iteration ${job.iteration}.`);
    return false;
  }
  await store.bindResult(attempt, found);
  return true;
}

// The binding of an own step's attempt (OWN_STEP_HANDLER) to the result of the session whose answer is
// routed (published): that very result, read back as the step's own on the job's iteration. An attempt
// may have run several sessions, so another result is never taken in its place. null: the attempt is
// bound to it already. Undefined: it does not read back, or the attempt is bound to another one.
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

// A step the classic part already ran when this boundary's gate reaches it: Clean and the simplification pass before MR preparation; the last review (wait while it
// has not run: the boundary launches it) and the evidence check before the commit. Undefined for a step still to run.
export async function stepRan(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, stepId: string, boundary: Boundary, since?: string): Promise<(StepOutcome & { classic?: ClassicPair; hold?: VerifiedReview }) | undefined> {
  const handler = stepHandler(workflow, stepId);
  if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'last_review_triage') return triageStep(ports, job); // the triage (its guarded builtin): an empty review passes, comments hold, missing proof stops
  if (boundary === 'review' && handler === 'clean') {
    // Clean (the reviewed paths acknowledged) is MR preparation's start: completed at its gate.
    return undefined;
  }
  if (boundary === 'prepare' && (handler === 'clean' || handler === 'simplify')) {
    return { status: 'pass' };
  }
  if (boundary === 'mr_text' && handler === 'last_review') {
    // Dispatch reached an eligible last review: passed only by one that ran for this attempt (started since it began: since) and passed (its record's comments), one that failed is the classic stop (Retry runs it again), none yet or an earlier attempt's: wait, the boundary launches it.
    const record = await ports.store.jobs.readLastReview(job.workspace, job.ticket, job.iteration).then((found) => (since === undefined || found === undefined || found.started_at >= since ? found : undefined), () => undefined);
    return record === undefined ? { status: 'needs_human', wait: true } : 'comments' in record ? { status: 'pass' } : { status: 'needs_human', classic: { code: 'last_review_failed', message: `The last review of iteration ${job.iteration} did not pass. The MR was not prepared. Retry runs it again with the MR preparation.` } };
  }
  if (boundary === 'mr_text' && handler === 'visual') return { status: 'needs_human', wait: true }; // its capture runs outside the lock, and its end gates at visual
  if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'design_review') return reviewAtCursor(ports, job); // the review published for exactly this attempt, or wait; it runs outside the lock too
  if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'evidence') {
    return evidenceCheck(ports, job, workflow);
  }
  return undefined;
}

// The frozen quality floor before the commit: each required check (the snapshot's tests and e2e)
// met by a pass of its own run, a pass reused on the same tree and command, or the user's Accept over
// a proved failure (readCommandCheck), and each citing a readable evidence file of its own
// (checkCommandEvidence, as the guarded evidence builtin: guardedEvidence); needs_human otherwise, with what is missing or the builtin's refusal.
// The stop's message names only the commands it takes: Retry where floorRetryTarget finds a check
// to run again (floorRetry takes it then); else the Implementer told what to do.
async function evidenceCheck(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow): Promise<StepOutcome & { classic?: ClassicPair }> {
  const recovery = await validateRecovery(ports, job);
  const payload = recovery.snapshot.payload;
  const workspace = await ports.settings.resolve?.(job.workspace).catch(() => undefined);
  const floor = await readFloor(ports.store.jobs, job, requiredChecks(payload, (stepId) => stepHandler(workflow, stepId)), workspace, (checks) => guardedEvidence(ports, job, checks));
  if (floor.met) return { status: 'pass' };
  if (floor.refused !== undefined) return { status: 'needs_human', classic: floor.refused }; // the guarded evidence builtin's refusal: its own stop
  // Each required check without readable evidence of its own is named (an empty test log counts
  // for the tests, never for the e2e specs).
  const missing = floor.unmet.length > 0 ? floor.unmet.join('; ') : floor.noEvidence.map(({ id }) => `${id}: no readable evidence`).join('; ') || 'no readable evidence';
  const retryable = recovery.checkpoint !== undefined && typeof floorRetryTarget(payload, recovery.checkpoint, floor, (stepId) => stepHandler(workflow, stepId)) !== 'string';
  const next = retryable ?'Run the checks again with sf retry, or abort the job.' : 'Tell the Implementer what to do, or abort the job.';
  return { status: 'needs_human', classic: { code: FLOOR_UNMET, message: `The quality floor is not met before the commit (${missing}). ${next}` } };
}
