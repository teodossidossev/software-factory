// Reads facts and binds results at workflow boundaries.
// The evidence check may stage a decision request for a guarded refusal before the gate routes.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { dashboardEligiblePaths } from '../dashboard-screenshots.js';
import type { Config } from '../config.js';
import { readOwnFile } from '../decision-settings.js';
import { claudeReviews, type Job, type JobStore } from '../jobs.js';
import { matchesOwnFiles } from '../own-files.js';
import type { Workspace } from '../registry.js';
import { canonicalResultPath, readOwnStepResult } from '../review-result-store.js';
import { bySignal, type OwnResultDetails, parseResult, type ReviewResult } from '../review-results.js';
import { lastReviewSkills } from '../skills.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { AttemptRecord, BoundResultRef, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { isOwnHandler, OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER, type Step } from '../workflow-schema.js';
import { discoverResult } from './workflow-dispatch-hooks.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { endsOf, rowEnd } from './reader-fix.js';
import type { ClassicPair, ClassicStop } from './workflow-dispatch.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { FLOOR_UNMET, floorRetryTarget, readFloor, requiredChecks } from './workflow-command-adapters.js';
import { guardedEvidence } from './workflow-builtin-guards.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { designFacts, reviewAtCursor } from './workflow-design-proof.js';
import { stepOf } from './workflow-hooks.js';
import { lastReviewTriageDue, triageStep, type VerifiedReview } from './workflow-last-review-triage.js';
import type { StepOutcome, Boundary } from './workflow-dispatch-steps.js';

// The facts that decide which reviews a round gets, and whether it waits for the person instead.
export const reviewFacts = (config: Pick<Config, 'review' | 'gate'>, job: Job): Record<'claude_review_eligible' | 'gate_eligible' | 'review_enabled', boolean> =>
  ({ claude_review_eligible: config.review && claudeReviews(job), gate_eligible: config.gate.on, review_enabled: config.review });

// Require dashboard screenshots if the changed paths cannot be read.
// In a row after Implement a change is due only behind the last step that runs, whichever step asked for
// it, also by a failed command or a No. A reader that failed stops the job, so none is due there.
export async function gateFacts(ports: WorkflowPorts, job: Job, outcome: StepOutcome, boundary: Boundary, stop: ClassicStop, at?: { workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1 }): Promise<Record<string, boolean>> {
  const { config } = ports.settings;
  const workspace: Partial<Workspace> = (await ports.settings.resolve?.(job.workspace).catch(() => undefined)) ?? {};
  const screenshots = await dashboardEligiblePaths(ports.store.jobs, job, { name: job.workspace, product: workspace.product }).then((paths) => paths.length > 0, () => true);
  const facts: Record<string, boolean> = {
    dashboard_screenshots_required: screenshots,
    fix_due: ((boundary === 'review' || boundary === 'skill') && outcome.status === 'findings') || ((boundary === 'tests' || boundary === 'e2e') && outcome.status === 'fail'),
    ...reviewFacts(config, job),
    simplify_due: job.simplify_iteration === job.iteration,
    tests_configured: workspace.testCommand !== undefined,
    e2e_configured: workspace.e2eCommand !== undefined,
    last_review_configured: (await lastReviewSkills(config.stateDir, ports.store.jobs.eventsPath(job.workspace, job.ticket), workspace.lastReviewSkill)) !== undefined,
    handover_due: stop.handoverDue === true, last_review_triage_due: at !== undefined && lastReviewTriageDue(at.workflow, at.checkpoint), ...(await designFacts(ports.store.jobs, job)),
  };
  const row = at === undefined || boundary !== 'skill' ? undefined : rowEnd(at.workflow, at.checkpoint, at.checkpoint.position.stepId, { status: outcome.status, findings: outcome.findings ?? [] }, facts);
  return row === undefined ? facts : { ...facts, fix_due: !row.halted && row.left.length === 0 && row.asked.length > 0 };
}

// True allows routing, including for steps that publish no sidecar.
// False means the expected result could not be verified and routing must stop.
export async function bindStep(ports: { store: Pick<WorkflowPorts['store'], 'jobs'> }, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, attempt: string, stepId: string, published?: string): Promise<boolean> {
  const workflow = (await store.snapshot())!.payload.workflow;
  const handler = stepHandler(workflow, stepId);
  const found = isOwnHandler(handler) ? await sessionResult(job, store.jobDir, checkpoint.attempts[attempt], attempt, stepId, published, handler, stepOf(workflow, stepId) ?? {})
    : await discoverResult(ports.store.jobs, job, store.jobDir, workflow, checkpoint, attempt, stepId, published);
  if (found === null) return true;
  if (found === undefined) {
    console.error(`${job.workspace}/${job.ticket}: the workflow found no unified result of ${stepId} to bind on iteration ${job.iteration}.`);
    return false;
  }
  await store.bindResult(attempt, found);
  return true;
}

export interface MarkedAnswer { resultRef: BoundResultRef; result: ReviewResult; own: OwnResultDetails }

// Only an ordinary exit code or a person's answer can tell the workflow what to do next.
// The files must also agree with what the step declared.
export function commandEndFits(declared: readonly string[] | undefined, { exit_code: code, answer, error, files }: OwnResultDetails): boolean {
  if (answer !== undefined) return files === undefined;
  if (typeof code !== 'number' || bySignal(code)) return false;
  if (code === 0 && error === null) return matchesOwnFiles(declared ?? [], files);
  return files === undefined && (code !== 0 || declared !== undefined);
}

// What the frozen step says of its end: the files that it names, and whether it judges.
export interface Declaration { files?: readonly string[]; findings?: Step['findings'] }

// Whether a session's end fits its step with skills: a pass and a judgement hold exactly the declared files, and nothing
// else holds any. Only a step with findings: fail judges. No session ends with an exit code or with a
// person's answer. A result without details of its own can say nothing of files.
export function sessionEndFits({ files: declared, findings }: Declaration, own: OwnResultDetails | undefined): boolean {
  if (own === undefined) return declared === undefined;
  const { exit_code: code, answer, error, files, routable, changes_requested: changes } = own;
  if (code !== undefined || answer !== undefined || (changes !== undefined && findings !== 'fail')) return false;
  return routable && (error === null || changes !== undefined) ? matchesOwnFiles(declared ?? [], files) : files === undefined;
}

// Each kind of step is held to its own form. Only a person's answer answers a question, and it has no
// files.
export function ownEndFits(handler: string | undefined, step: Declaration, own: OwnResultDetails | undefined): boolean {
  if (handler === OWN_COMMAND_HANDLER) return own !== undefined && commandEndFits(step.files, own);
  return handler === OWN_QUESTION_HANDLER ? own?.answer !== undefined && own.files === undefined : sessionEndFits(step, own);
}

// Whether a saved result is that of a session which was cut off or held, or which met a usage limit:
// a failure that asks for nothing and that nothing follows. The step runs afresh after it. Only the
// reason of a cut can stand without an error, because the session may have answered before it.
export function sessionCutShort({ result: { status, reason, findings }, own }: MarkedAnswer): boolean {
  const { exit_code: code, answer, error, files, routable, changes_requested: changes } = own;
  return !routable && [code, answer, files, changes].every((value) => value === undefined)
    && status === 'fail' && findings.length === 0 && (reason === 'cancelled' || (reason === null && error !== null));
}

async function skillResultAt(jobDir: string, iteration: number, session: string, stepId: string): Promise<{ resultRef: BoundResultRef; result: ReviewResult } | undefined> {
  const found = await readOwnStepResult(jobDir, stepId, iteration, session);
  return found === undefined ? undefined : { resultRef: { attempt: session, path: canonicalResultPath('skill', iteration, session)!, step: 'skill', iteration, sha256: found.sha256 }, result: found.result };
}

// A result agrees with itself when its status fits its error and findings. Of the failures only a
// judgement keeps comments, and all of them are advice. A reason of its own is that of a session that
// was cut, which has no answer.
function followable({ status, reason, findings }: ReviewResult, { error, routable, changes_requested: changes }: OwnResultDetails): boolean {
  if (!routable || reason !== null) {
    return false;
  }
  if (status === 'fail') {
    return error !== null && (changes === undefined ? findings.length === 0 : findings.every(({ severity }) => severity === 'advice'));
  }
  return error === null && status === (findings.some(({ severity }) => severity === 'major') ? 'findings' : 'pass');
}

// Whether a step's result may answer for the visit, bound to it or not. A marked visit takes only its
// marked session's own answer. A result with details of its own belongs to a marked launch, so a
// visit without a mark takes only one without them.
export function answersVisit(result: ReviewResult, { own_launch: launch }: Pick<AttemptRecord, 'own_launch'>, visit: string): boolean {
  const { own } = result;
  if (launch === undefined || own === undefined) {
    return launch === undefined && own === undefined;
  }
  return result.attempt === launch.session && result.iteration === launch.iteration && own.workflow_attempt === visit && followable(result, own);
}

// What the launch that a visit's mark names has saved, also an end that nothing may follow.
export async function markedResult(jobDir: string, record: Pick<AttemptRecord, 'stepId' | 'own_launch'>, visit: string): Promise<MarkedAnswer | undefined> {
  const { own_launch: launch, stepId } = record;
  const found = launch === undefined ? undefined : await skillResultAt(jobDir, launch.iteration, launch.session, stepId);
  const own = found?.result.own;
  return own !== undefined && own.workflow_attempt === visit ? { ...found!, own } : undefined;
}

// Whether nothing stands where the launch that a visit's mark names saves its result. A link on the
// way, or a path that cannot be looked at, does not prove that.
export async function nothingSaved(jobDir: string, { session, iteration }: NonNullable<AttemptRecord['own_launch']>): Promise<boolean> {
  let at = jobDir;
  for (const part of canonicalResultPath('skill', iteration, session)!.split('/')) {
    at = join(at, part);
    try {
      if (!(await lstat(at)).isDirectory()) return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }
  return false;
}

// The saved answer of a visit: the result of the session its mark names. Undefined means the visit
// has no answer to follow, whatever other results stand beside it.
export async function markedAnswer(jobDir: string, record: Pick<AttemptRecord, 'stepId' | 'own_launch'>, visit: string): Promise<MarkedAnswer | undefined> {
  const found = await markedResult(jobDir, record, visit);
  return found !== undefined && answersVisit(found.result, record, visit) ? found : undefined;
}

// What is saved under the mark of a visit: the end of a command, or a person's answer. The mark does
// not say which. Only a file that is missing, or one that reads and answers nothing, means that
// nothing is saved. One that cannot be read throws: the job stops with the mark in its place, where no
// new answer is taken, and Retry reads the file again.
export async function savedUnderMark(jobDir: string, record: AttemptRecord, visit: string): Promise<MarkedAnswer | undefined> {
  const found = await markedAnswer(jobDir, record, visit);
  const { own_launch: launch, stepId } = record;
  if (found !== undefined || launch === undefined) {
    return found;
  }
  // markedAnswer says the same of a result that is no answer and of one that it could not read.
  const text = await readOwnFile(join(jobDir, canonicalResultPath('skill', launch.iteration, launch.session)!));
  let result: ReviewResult | undefined;
  try {
    result = text === undefined ? undefined : parseResult(JSON.parse(text));
  } catch { // not JSON: the file reads and holds no answer
    return undefined;
  }
  if (result?.step === 'skill' && result.step_id === stepId && answersVisit(result, record, visit)) {
    throw new Error('its saved result could not be read.');
  }
  return undefined;
}

// The same after Implement, where nothing saved is passed by. Undefined means that nothing stands under
// the mark, or that a command ended there without an exit code, and that no event of that launch says
// otherwise: it is written after the result, so one with an exit code or an answer proves a result that is
// gone. Anything else that is no answer of the step throws too: what it said is lost, and the row does not
// go on without it.
export async function markedEnd(jobs: JobStore, job: Job, record: AttemptRecord, visit: string, handler: string | undefined, step: Declaration): Promise<MarkedAnswer | undefined> {
  const { own_launch: launch, stepId } = record;
  if (launch === undefined) return undefined;
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const found = await markedResult(jobDir, record, visit);
  if (found !== undefined && answersVisit(found.result, record, visit) && ownEndFits(handler, step, found.own)) return found;
  const open = found === undefined ? await nothingSaved(jobDir, launch)
    : handler === OWN_COMMAND_HANDLER && found.own.routable === false && found.own.exit_code === null && found.own.error !== null;
  if (open && !(await endsOf(jobs, job, record)).some((event) => event.attempt === launch.session && (typeof event.exit_code === 'number' || event.answer !== undefined))) return undefined;
  throw new Error(`The saved result of the step ${stepId} is damaged or gone.`);
}

// An own step can have several sessions. Bind the exact publication being routed, marked as judged when
// it asks for changes.
// Null means that result is bound already. Undefined means the binding cannot be verified.
async function sessionResult(job: Job, jobDir: string, record: AttemptRecord | undefined, visit: string, stepId: string, published: string | undefined, handler: string | undefined, step: Declaration): Promise<{ adapterAttempt: string; resultRef: BoundResultRef; judged?: true } | null | undefined> {
  if (published === undefined || record === undefined) return undefined;
  if (record.adapterAttempt !== undefined) return record.adapterAttempt === published ? null : undefined;
  const found = await skillResultAt(jobDir, record.own_launch?.iteration ?? job.iteration, published, stepId);
  const own = found?.result.own;
  return found !== undefined && answersVisit(found.result, record, visit) && ownEndFits(handler, step, own)
    ? { adapterAttempt: published, resultRef: found.resultRef, ...(own?.changes_requested === undefined ? {} : { judged: true as const }) } : undefined;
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
